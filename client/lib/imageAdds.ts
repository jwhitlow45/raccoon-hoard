import type { ImageFacts } from "#shared/images.ts";
import { ApiError } from "./api.ts";

/*
 * The images an editor is adding (docs/design/m4b-images.md, sections 5.6
 * and 5.8): a queue that sends them one at a time, since an account holds
 * one intake slot, in the order they were added, each answered once. A
 * plain state machine with no timers, network or editor of its own, so the
 * model test (imageAdds.prop.test.ts) drives it through any order of adds,
 * cancels, answers, late answers, busy servers and closes. The editor
 * keeps each image's adding state as a decoration at its place and puts
 * the image there when its answer comes (client/editor/imageAdding.ts).
 */

/**
 * Where an image to add comes from: a file picked, pasted or dropped, a
 * pasted `data:` address, an image of Hoard's copied from another budget or
 * campaign, or the address of a picture elsewhere, which the server fetches
 * (docs/design/m4b-images.md, section 5.5).
 */
export type ImageSource = { kind: "file"; file: Blob } | { kind: "data"; image: Blob } | { kind: "copy"; campaign: string; id: string } | { kind: "address"; address: string };

/** How an image to add ended: placed with its facts, refused with words, cancelled by the writer, or closed with its editor. */
export type AddEnd = { kind: "placed"; image: ImageFacts } | { kind: "refused"; words: string } | { kind: "cancelled" } | { kind: "closed" };

/** A busy server is asked again for this long after its first busy answer, then the image is refused with words (Appendix C). */
export const BUSY_RETRY_MS = 60_000;
/** The wait before asking a busy server again, when its answer names none. */
const BUSY_WAIT_MS = 2_000;

export type ImageAddsDeps = {
  /** Reads the image's bytes, prepares and uploads them, and answers its facts, or throws why it was not added. */
  send(source: ImageSource, signal: AbortSignal): Promise<ImageFacts>;
  /** Called once for each image added, as it ends. */
  ended(id: number, end: AddEnd): void;
  /** Words for a refusal, from the thrown error and where the image came from, since a fetched one's words differ (Appendix C). */
  words(err: unknown, source: ImageSource): string;
  schedule(run: () => void, ms: number): () => void;
  now(): number;
  /** The queue changed, as when an image starts or stops waiting on a busy server. */
  changed?(): void;
};

type Item = { id: number; source: ImageSource; state: "waiting" | "sending" | "retrying"; busySince: number | null; abort: AbortController | null; cancelRetry: (() => void) | null };

export class ImageAdds {
  readonly #deps: ImageAddsDeps;
  /** Every image not yet ended, in the order it was added. */
  readonly #items: Item[] = [];
  #next = 1;
  #closed = false;

  constructor(deps: ImageAddsDeps) {
    this.#deps = deps;
  }

  /**
   * Adds images to send, in order, and answers their IDs. `shown` runs with
   * the IDs before the first is sent, so the editor shows their adding
   * states first and a paste whose transaction never lands sends nothing. A
   * closed queue ends each at once and shows nothing.
   */
  add(sources: readonly ImageSource[], shown?: (ids: number[]) => void): number[] {
    const ids = sources.map((source) => {
      const id = this.#next++;
      if (this.#closed) this.#deps.ended(id, { kind: "closed" });
      else this.#items.push({ id, source, state: "waiting", busySince: null, abort: null, cancelRetry: null });
      return id;
    });
    if (!this.#closed) shown?.(ids);
    this.#pump();
    this.#changed();
    return ids;
  }

  /** **Cancel**: the image ends at once, its request aborted, and whatever answers later changes nothing. */
  cancel(id: number): void {
    const item = this.#items.find((i) => i.id === id);
    if (item === undefined) return;
    this.#end(item, { kind: "cancelled" });
    this.#pump();
    this.#changed();
  }

  /** The editor closes: every image not yet answered ends, nothing more is sent, and no answer places anything. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const item of [...this.#items]) this.#end(item, { kind: "closed" });
    this.#changed();
  }

  /** The editor shows again after a close, as StrictMode remounts it in development: images added from now are sent. */
  open(): void {
    this.#closed = false;
  }

  /** The tab stops editing the page: every image on its way ends refused with `words`, and the queue stays open for when it edits again (D-261211-23). */
  stopAll(words: string): void {
    for (const item of [...this.#items]) this.#end(item, { kind: "refused", words });
    this.#changed();
  }

  /** How many images are still to be added, which a body's 100 images count. */
  pending(): number {
    return this.#items.length;
  }

  /** Whether the image being sent waits to ask a busy server again, for the status line's words. */
  retrying(): boolean {
    return this.#items.some((i) => i.state === "retrying");
  }

  #changed(): void {
    this.#deps.changed?.();
  }

  /** Sends the first image waiting, unless one is being sent or waits to ask again, so one goes at a time, in order. */
  #pump(): void {
    if (this.#closed) return;
    const first = this.#items[0];
    if (first === undefined || first.state !== "waiting") return;
    this.#send(first);
  }

  #send(item: Item): void {
    const abort = new AbortController();
    item.state = "sending";
    item.abort = abort;
    let sent: Promise<ImageFacts>;
    try {
      sent = this.#deps.send(item.source, abort.signal);
    } catch (err) {
      sent = Promise.reject(err);
    }
    sent.then(
      (image) => this.#answered(item, abort, { image }),
      (err: unknown) => this.#answered(item, abort, { err }),
    );
  }

  #answered(item: Item, abort: AbortController, answer: { image: ImageFacts } | { err: unknown }): void {
    // An answer for an image that ended, or for an earlier send of one asked again, changes nothing.
    if (!this.#items.includes(item) || item.abort !== abort) return;
    item.abort = null;
    if ("image" in answer) {
      this.#end(item, { kind: "placed", image: answer.image });
    } else if (answer.err instanceof ApiError && answer.err.code === "busy" && this.#waitsOnBusy(item)) {
      // A Retry-After past the minute, as a proxy may send, is held to what is left of it, so the image is refused on time.
      const asked = answer.err.retryAfter !== null ? answer.err.retryAfter * 1_000 : BUSY_WAIT_MS;
      const left = BUSY_RETRY_MS - (this.#deps.now() - item.busySince!);
      const wait = Math.max(1_000, Math.min(asked, left));
      item.state = "retrying";
      item.cancelRetry = this.#deps.schedule(() => {
        item.cancelRetry = null;
        if (!this.#items.includes(item) || this.#closed) return;
        this.#send(item);
        this.#changed();
      }, wait);
      this.#changed();
      return;
    } else {
      this.#end(item, { kind: "refused", words: this.#deps.words(answer.err, item.source) });
    }
    this.#pump();
    this.#changed();
  }

  /** Whether a busy answer is asked again: for a minute from the image's first busy answer. */
  #waitsOnBusy(item: Item): boolean {
    const now = this.#deps.now();
    item.busySince ??= now;
    return now - item.busySince < BUSY_RETRY_MS;
  }

  /** Ends an image once: its request aborted, its wait to ask again stopped, and the editor told. */
  #end(item: Item, end: AddEnd): void {
    const at = this.#items.indexOf(item);
    if (at === -1) return;
    this.#items.splice(at, 1);
    item.abort?.abort();
    item.abort = null;
    item.cancelRetry?.();
    item.cancelRetry = null;
    this.#deps.ended(item.id, end);
  }
}
