import { ImageError } from "./errors.ts";

/**
 * One decode at a time, at most `maxJobs` waiting or running: 8, so one
 * runs and at most 7 wait (docs/design/m4b-images.md, section 5.4). Live
 * uploads go ahead of background work, which Hoard has none of yet, so an
 * import's images will never hold a phone's upload back by more than one
 * job.
 *
 * A full queue answers `503 busy` with Retry-After. The client tries again
 * for a minute, so a burst just waits its turn.
 *
 * Copied from raccoon-vtt's server/assets/process.ts at commit
 * 282963d130ec as it is, with `ImageError`, and one addition: a job may
 * pass a signal, and one aborted while it waits never starts, since its
 * client has gone (section 6, rule 5).
 */
export class ProcessingQueue {
  readonly maxJobs: number;
  #running = false;
  #waiting: Array<{ start: () => void; background: boolean }> = [];

  constructor(maxJobs = 8) {
    this.maxJobs = maxJobs;
  }

  get size(): number {
    return this.#waiting.length + (this.#running ? 1 : 0);
  }

  run<T>(job: () => Promise<T>, opts: { background?: boolean; signal?: AbortSignal } = {}): Promise<T> {
    if (this.size >= this.maxJobs) {
      return Promise.reject(new ImageError(503, "busy", { retryAfter: 5 }));
    }
    const background = opts.background ?? false;
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        if (opts.signal?.aborted) {
          reject(new ImageError(400, "upload_aborted"));
          this.#next();
          return;
        }
        this.#running = true;
        job()
          .then(resolve, reject)
          .finally(() => {
            this.#running = false;
            this.#next();
          });
      };
      const entry = { start, background };
      if (background) {
        this.#waiting.push(entry);
      } else {
        const firstBackground = this.#waiting.findIndex((w) => w.background);
        if (firstBackground === -1) this.#waiting.push(entry);
        else this.#waiting.splice(firstBackground, 0, entry);
      }
      if (!this.#running) this.#next();
    });
  }

  #next(): void {
    if (this.#running) return;
    const entry = this.#waiting.shift();
    entry?.start();
  }
}
