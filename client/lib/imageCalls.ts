import type { ImageFacts } from "#shared/images.ts";
import { ApiError, fetchImage, uploadImage } from "./api.ts";
import { imageAddress } from "./imageAddress.ts";
import type { ImageSource } from "./imageAdds.ts";
import { animated, BROWSER_DRAWING, PickError, prepareImageUpload } from "./imageUpload.ts";
import { IMAGE_WORDS } from "./imageWords.ts";
import type { ScreenSession } from "./pageSession.ts";
import { useSession } from "./session.ts";

/*
 * The page screen's calls for images (docs/design/m4b-images.md, sections
 * 5.2, 5.5 and 5.6): an upload for the page, and an image added from its
 * address, which the server fetches, each under the session the screen
 * began under, as every page request names it (D-261202-34), and the steps
 * that get an image to add there from where it came.
 */

/**
 * An upload of a picture's bytes for the page, and a fetch of a picture
 * from its address for the page, each answered with the image's facts.
 * `fetch` is null while the server adds no image by address (IMAGE_FETCH
 * is 0), so nothing offers it.
 */
export type ImageCalls = { upload(picture: Blob, signal: AbortSignal): Promise<ImageFacts>; fetch: ((address: string, signal: AbortSignal) => Promise<ImageFacts>) | null };

/** The image calls of a page screen, under its session, with a fetch by address when the server takes one. */
export function imageCalls(session: ScreenSession, campaignId: string, pageId: string, fetches: boolean): ImageCalls {
  return {
    upload: (picture, signal) => session.run((id) => uploadImage(id, campaignId, pageId, picture, signal)),
    fetch: fetches ? (address, signal) => session.run((id) => fetchImage(id, campaignId, pageId, address, signal)) : null,
  };
}

/** Whether the server adds an image from its address, as `GET /api/config` said (section 5.5, D-261208-142). */
export function useImageFetch(): boolean {
  const state = useSession();
  return state.status === "ready" && state.config.imageFetch;
}

/**
 * The bytes of an image of Hoard's, read from its address in its own
 * campaign, which the device may already hold and which answers only while
 * this account reads it, for a copy into another budget or campaign. A
 * read that fails drops the image with words (section 5.6). Hoard's own
 * WebPs with transparency hold compressed transparency, which the server
 * never decodes, so `sendImage()` draws them as it draws a picked one.
 */
export async function readImage(campaignId: string, id: string, signal: AbortSignal): Promise<Blob> {
  let res: Response;
  try {
    res = await fetch(imageAddress(campaignId, id, "full", null), { method: "GET", mode: "same-origin", credentials: "same-origin", signal });
  } catch {
    throw new PickError(IMAGE_WORDS.someDropped);
  }
  if (!res.ok) throw new PickError(IMAGE_WORDS.someDropped);
  return res.blob();
}

/**
 * Sends one image to add: its address to the server's fetch, or its bytes
 * read from where it came, drawn down as the client does first, then
 * uploaded. When the server answers
 * `unsupported_webp` for bytes sent as they were, as when its walk of a
 * WebP's chunks finds what `webpUnread()` missed, the picture is drawn and
 * sent once more, unless the browser cannot draw it, when the same bytes
 * would meet the same refusal (D-261211-13, M4B3-FABLE-13). An animated
 * picture sent as a drawing of its first frame answers as a still, as the
 * server answers for one it read (M4B3-FABLE-14).
 */
export async function sendImage(source: ImageSource, signal: AbortSignal, calls: ImageCalls, prepare = browserPrepare): Promise<ImageFacts> {
  // The server fetches an address itself and decodes what it gets, so nothing of it reaches the browser to draw.
  if (source.kind === "address") {
    if (calls.fetch === null) throw new PickError(IMAGE_WORDS.fetchOff);
    return calls.fetch(source.address, signal);
  }
  const picture = source.kind === "copy" ? await readImage(source.campaign, source.id, signal) : source.kind === "data" ? source.image : source.file;
  const drawn = async (sent: Blob) => ({ ...(await calls.upload(sent, signal)), ...(sent !== picture && (await animated(picture)) ? { still: true } : {}) });
  const sent = await prepare(picture, false);
  try {
    return await drawn(sent);
  } catch (err) {
    // A drawing the server refuses is refused again however it is drawn.
    if (!(err instanceof ApiError && err.code === "unsupported_webp") || sent !== picture) throw err;
    const again = await prepare(picture, true);
    if (again === picture) throw err;
    return drawn(again);
  }
}

function browserPrepare(picture: Blob, redraw: boolean): Promise<Blob> {
  return prepareImageUpload(picture, BROWSER_DRAWING, { redraw });
}
