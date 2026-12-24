import { isIP } from "node:net";
import type { FileHandle } from "node:fs/promises";
import { request, type Dispatcher } from "undici";
import { IMAGE_FETCH_URL_MAX, IMAGE_UPLOAD_MAX_BYTES } from "#shared/images.ts";
import { untilAborted, type PublicWay } from "../egress.ts";
import { ImageError } from "./errors.ts";
import { receiveToFile, type Received } from "./intake.ts";

/*
 * Fetches an image from an address a member pasted
 * (docs/design/m4b-images.md, section 5.5). Every rule here is a second
 * line behind the way out, which looks each name up itself, refuses every
 * reserved address and connects only to the one it checked, and behind
 * squid's public port, which takes a checked address literal alone, so a
 * mistake in one layer does not open the app's network to the internet.
 *
 * `validateImageUrl()` and `fetchPublicImage()` are copied from
 * raccoon-vtt's server/assets/fetchPublic.ts at commit 282963d130ec, with
 * these changes (Appendix G): the user agent, `accept` without
 * `image/avif`, which the server never decodes (D-261208-139), no
 * `sniffImage()` at the end, since the decoder child recognizes the file,
 * no `allowedHost`, since Hoard has no search thumbnails, and each hop
 * asked of the way out for its name, which looks the name up and answers a
 * dispatcher bound to the address it checked, closed after the hop
 * (D-261208-118). The body goes to a file the caller opened, as an
 * upload's does.
 */

/** Redirects followed by hand, each checked as the first (section 7). */
export const MAX_REDIRECTS = 3;
/** Every hop, its lookup and the whole body, together (section 7). */
export const FETCH_TIMEOUT_MS = 10_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** What a fetch asks for: RaccoonVTT's list without AVIF, which the server never decodes. */
export const FETCH_ACCEPT = "image/webp, image/png, image/jpeg, image/gif";
export const FETCH_USER_AGENT = "raccoon-hoard image fetch";

/**
 * Parses and checks one address: `https:` on the default port, no
 * userinfo, at most 2,048 characters, and a DNS name with a dot rather than
 * an IP literal, else `400 bad_url`. The WHATWG parser has already turned
 * spellings like `0x7f.1` or `2130706433` into dotted form by the time the
 * literal is checked. A name without a dot is refused too: no public image
 * host has one, and on a Docker network bare names are what other
 * containers answer to.
 */
export function validateImageUrl(raw: string): URL {
  if (raw.length > IMAGE_FETCH_URL_MAX) throw badUrl();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw badUrl();
  }
  if (url.protocol !== "https:") throw badUrl();
  // The parser drops a port equal to the scheme's default, so an explicit :443 reads back as "" and anything else is
  // a different port.
  if (url.port !== "") throw badUrl();
  if (url.username !== "" || url.password !== "") throw badUrl();
  const host = url.hostname;
  if (host.startsWith("[") || isIP(host) !== 0) throw badUrl();
  if (!host.includes(".") || host.endsWith(".")) throw badUrl();
  return url;
}

export type FetchOptions = {
  /** The public way out, which answers each hop's dispatcher for its name (server/egress.ts). */
  way: PublicWay;
  /** Opens the file the body goes to, which the caller owns and deletes. */
  open: () => Promise<FileHandle>;
  /** Ends the fetch early, as when the asker went away. */
  signal?: AbortSignal;
  maxBytes?: number;
  timeoutMs?: number;
};

/**
 * Downloads one image to the file `opts.open()` gives. Redirects are
 * followed by hand, each hop looked up and checked as the first, at most
 * 3. The 10 seconds cover every hop, its lookup and the whole body. The
 * body is capped by `Content-Length` and again as it streams, since a
 * server may lie or omit it. Compression is refused
 * (`accept-encoding: identity`), so the cap counts the real bytes.
 *
 * Every failure after the address's own check is the same `422
 * fetch_failed`, so the asker cannot learn whether a host was private,
 * refused or slow. A body past the cap is `413 too_large`. No failure
 * carries its cause, which could name the address, so nothing of it can
 * reach a log.
 */
export async function fetchPublicImage(rawUrl: string, opts: FetchOptions): Promise<Received> {
  const maxBytes = opts.maxBytes ?? IMAGE_UPLOAD_MAX_BYTES;
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(opts.signal ? [opts.signal] : [])]);
  const started = performance.now();
  let url = validateImageUrl(rawUrl);

  for (let hop = 0; ; hop++) {
    let way: Awaited<ReturnType<PublicWay["hop"]>>;
    try {
      way = await opts.way.hop(url.hostname, signal);
    } catch {
      throw fetchFailed();
    }
    try {
      let res: Dispatcher.ResponseData;
      try {
        const pending = request(url, {
          dispatcher: way.dispatcher,
          method: "GET",
          headers: { accept: FETCH_ACCEPT, "accept-encoding": "identity", "user-agent": FETCH_USER_AGENT },
          signal,
          headersTimeout: timeoutMs,
          bodyTimeout: timeoutMs,
        });
        res = await untilAborted(pending, signal, discard);
      } catch {
        throw fetchFailed();
      }

      if (REDIRECTS.has(res.statusCode)) {
        discard(res);
        const location = res.headers.location;
        if (hop >= MAX_REDIRECTS || typeof location !== "string") throw fetchFailed();
        try {
          url = validateImageUrl(new URL(location, url).href);
        } catch {
          throw fetchFailed();
        }
        continue;
      }
      if (res.statusCode !== 200) {
        discard(res);
        throw fetchFailed();
      }
      const encoding = res.headers["content-encoding"];
      if (encoding !== undefined && encoding !== "identity") {
        discard(res);
        throw fetchFailed();
      }
      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > maxBytes) {
        discard(res);
        throw new ImageError(413, "too_large");
      }

      let out: FileHandle;
      try {
        out = await opts.open();
      } catch (err) {
        // The disk failing is the server's, and answers as any failure of the server does.
        discard(res);
        throw err;
      }
      try {
        return await receiveToFile(
          res.body,
          out,
          // The overall signal already holds the time. The deadline here is a backstop with the time that is left.
          { maxBytes, deadlineMs: Math.max(1, timeoutMs - (performance.now() - started)), minBytesPerSec: 0, graceMs: Number.POSITIVE_INFINITY },
          "destroy",
        );
      } catch (err) {
        if (err instanceof ImageError && err.code === "too_large") throw new ImageError(413, "too_large");
        if (err instanceof ImageError) throw fetchFailed();
        throw err;
      }
    } finally {
      await way.close();
    }
  }
}

/**
 * Lets go of a response whose body is not wanted. An undici body destroyed
 * before its end emits an abort error, and with no listener that error
 * would end the process, so any address that answers 404 or redirects
 * would take the server down. The error is expected here and dropped.
 */
function discard(res: Dispatcher.ResponseData): void {
  res.body.on("error", () => {});
  res.body.destroy();
}

function badUrl(): ImageError {
  return new ImageError(400, "bad_url");
}

function fetchFailed(): ImageError {
  return new ImageError(422, "fetch_failed");
}
