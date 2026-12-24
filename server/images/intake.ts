import { createHash } from "node:crypto";
import { mkdir, open, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import type { Readable } from "node:stream";
import { ImageError } from "./errors.ts";

/**
 * Streams a body to a temporary file on the image volume, counting bytes
 * and hashing as it goes (docs/design/m4b-images.md, section 5.2, step 5).
 *
 * Nothing is buffered in memory beyond the stream's own chunks. The body is
 * cut off when it passes `maxBytes`, when it misses its deadline, or when it
 * averages under `minBytesPerSec` once `graceMs` has passed, so nobody can
 * hold an intake slot by trickling bytes.
 *
 * `receiveToFile()` and `UPLOAD_RATE` are copied from raccoon-vtt's
 * server/assets/upload.ts at commit 282963d130ec, with Hoard's error, a
 * file the caller opened (`openIntakeFile()`), a failure of the disk left
 * as the server's own error rather than answered as the client's, and a
 * monotonic clock for the deadline and the rate.
 * `tempFile()` moved to server/images/paths.ts, which builds every path
 * under IMAGE_DIR.
 */
export type BodyLimits = {
  maxBytes: number;
  deadlineMs: number;
  /** 32 KiB/s for uploads. */
  minBytesPerSec: number;
  /** The rate check starts after this long (10 s), so a slow start on a phone is fine. */
  graceMs: number;
  /** How often the rate and deadline are checked. */
  checkEveryMs?: number;
};

export type Received = { size: number; sha256: Buffer };

export const UPLOAD_RATE = { minBytesPerSec: 32 * 1024, graceMs: 10_000 } as const;

/** How long an upload's body may take in all (section 7). */
export const UPLOAD_DEADLINE_MS = 60_000;

/**
 * Opens `path` for writing, which must not exist, making its folder first.
 * A start of another instance deletes an empty temporary folder it finds
 * (section 1), so a folder made a moment ago can be gone by the open: the
 * folder is made again and the open tried once more on `ENOENT`.
 */
export async function openIntakeFile(path: string, fs: { mkdir: typeof mkdir; open: typeof open } = { mkdir, open }): Promise<FileHandle> {
  for (let attempt = 0; ; attempt++) {
    await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try {
      return await fs.open(path, "wx", 0o600);
    } catch (err) {
      if (attempt === 0 && (err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
  }
}

/**
 * Writes `source` to the file `out` holds. The caller owns the file and
 * deletes it however this ends, and this closes `out`.
 *
 * `onAbort` says what to do with the source when the body is refused. An
 * incoming request is only paused: destroying it would destroy the socket,
 * and the refusal could not be answered. A fetched body is destroyed, which
 * closes the outbound connection.
 */
export function receiveToFile(source: Readable, out: FileHandle, limits: BodyLimits, onAbort: "pause" | "destroy" = "pause"): Promise<Received> {
  const hash = createHash("sha256");
  const stream = out.createWriteStream();
  // Not the clock of the day, which can be set while a body comes and would then cut it off or never end it.
  const started = performance.now();
  let size = 0;
  let ended = false;
  let settled = false;

  return new Promise<Received>((resolve, reject) => {
    const cleanup = (): void => {
      clearInterval(timer);
      source.off("data", onData);
      source.off("end", onEnd);
      source.off("error", onSourceError);
      source.off("close", onClose);
      stream.off("error", onDiskError);
      stream.off("finish", onFinish);
    };
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      // Destroying a stream can still emit 'error', and with the listeners
      // gone that would crash the process, so later errors from either
      // stream are ignored.
      source.on("error", ignore);
      stream.on("error", ignore);
      if (onAbort === "destroy") source.destroy();
      else source.pause();
      stream.destroy();
      reject(err);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > limits.maxBytes) {
        fail(new ImageError(413, "too_large"));
        return;
      }
      hash.update(chunk);
      if (!stream.write(chunk)) {
        source.pause();
        stream.once("drain", () => {
          if (!settled) source.resume();
        });
      }
    };
    const onEnd = (): void => {
      ended = true;
      stream.end();
    };
    // The client's side failing is the client's: an upload cut short.
    const onSourceError = (err: unknown): void => fail(new ImageError(400, "upload_aborted", { cause: err }));
    // The disk failing is the server's, and answers as any failure of the server does.
    const onDiskError = (err: unknown): void => fail(err);
    const onClose = (): void => {
      if (!ended) fail(new ImageError(400, "upload_aborted"));
    };
    const onFinish = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ size, sha256: hash.digest() });
    };
    const timer = setInterval(() => {
      const elapsed = performance.now() - started;
      if (elapsed >= limits.deadlineMs) {
        fail(new ImageError(408, "too_slow"));
      } else if (elapsed >= limits.graceMs && size < (limits.minBytesPerSec * elapsed) / 1000) {
        fail(new ImageError(408, "too_slow"));
      }
    }, limits.checkEveryMs ?? 1000);

    source.on("data", onData);
    source.on("end", onEnd);
    source.on("error", onSourceError);
    source.on("close", onClose);
    stream.on("error", onDiskError);
    stream.on("finish", onFinish);
    // A client gone before the body's turn came has already closed its source, which then sends no event at all.
    if (source.destroyed) {
      fail(new ImageError(400, "upload_aborted"));
      return;
    }
    source.resume();
  });
}

function ignore(): void {}
