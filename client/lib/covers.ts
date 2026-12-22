import type { ImageFacts } from "#shared/images.ts";
import type { CoverAnswer, PageCover } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { COVER_WORDS, coverRefusalWords } from "./coverWords.ts";
import type { ImageSource } from "./imageAdds.ts";
import { imageRefusalWords } from "./imageWords.ts";
import type { PageStore } from "./pageStore.ts";

/*
 * A page's cover, as one page screen changes it (docs/design/m4b-covers.md,
 * sections 5.1 and 8): a picture uploaded for the cover through m4b's
 * upload route, with **Cancel**, then the cover route's set, move,
 * describe and remove, the line a removal leaves with **Undo**, which sets
 * the cover removed again while its image lives (D-261211-114), and the
 * refusals in words. A cover is set online alone, so nothing here waits
 * for the connection or reaches a device copy. A plain state machine with
 * no React, timers or network of its own, so the model test
 * (covers.prop.test.ts) drives it through any order of picks, cancels,
 * writes, late answers and ends. The server decides every write again
 * under its locks, and the last write wins (section 6, rule 4).
 */

/** A cover as the route takes it: an image of the page's budget, the part to center, each from 0 to 1, and its description. */
export type CoverWrite = { image: string; x: number; y: number; description: string };

/**
 * The cover **Undo** sets again, and whether the screen showed an alias
 * when it was removed, so the undo goes for the cover it took away, the
 * true one or the page's own, whatever a read shows later
 * (B3-FABLE-17, M4C3-ASTRA-09).
 */
export type CoverUndo = { cover: CoverWrite; sawAlias: boolean };

/** What the screen shows of the cover's changes. */
export type CoversState = {
  /** A cover write out now, so a second tap sends nothing. */
  busy: boolean;
  /** Whether a picture for the cover is on its way to the server. */
  uploading: boolean;
  /** The line a removal or an undo left, and the cover **Undo** sets again, or null after an undo. */
  notice: { words: string; undo: CoverUndo | null } | null;
  /** Why the last write or upload was refused, in words. */
  error: string | null;
};

/** How the cover reaches the server, each call under the page screen's session (client/lib/api.ts). */
export type CoversTransport = {
  /** `sawAlias`: whether the screen showed an alias when the change was begun, which the route checks (B3-FABLE-17). */
  write(cover: CoverWrite | null, sawAlias: boolean): Promise<CoverAnswer>;
  /** A picture's bytes read from where it came, drawn down as the editor's are, and uploaded for the page (`sendImage()`). */
  upload(source: ImageSource, signal: AbortSignal): Promise<ImageFacts>;
};

export type CoversDeps = {
  transport: CoversTransport;
  /** The cover as the screen shows it now. */
  cover: () => PageCover | null;
  /** Whether the screen shows an alias now, which a removal records as its context. */
  sawAlias: () => boolean;
  /** Shows a write's answer at once, with a read of the page behind it (the page store's `cover` event). */
  changed: (answer: CoverAnswer) => void;
  /** A refusal that means the page or the campaign changed: both read again and show why. */
  moved: () => void;
  /** Whether an answer still belongs to the sign-in and the screen it was asked under. */
  stands: () => boolean;
  signedOut: () => void;
  online: () => boolean;
};

/** The refusals that mean the page or the campaign changed under the screen, which then reads both again, an alias set or removed elsewhere among them. */
const MOVED = ["not_found", "read_only", "campaign_archived", "page_in_trash", "alias_changed"];

/**
 * A page screen's cover writes through its page's store: each in the
 * store's queue, as the alias, the values and the reveals go, and the read
 * `changed` queues after it in the same queue. So no read sent before a
 * write answers after it: a read still out from a removal when its
 * **Undo** answered would take the cover away again, and the focus with
 * its button (M4C3-ASTRA-12's rule).
 */
export function storeCovers(store: Pick<PageStore, "sendCover">, write: CoversTransport["write"]): CoversTransport["write"] {
  return (cover, sawAlias) => store.sendCover(() => write(cover, sawAlias));
}

/** A stored cover as the route takes it back. */
export function writeOf(cover: PageCover): CoverWrite {
  return { image: cover.id, x: cover.x, y: cover.y, description: cover.description };
}

/** One page screen's cover changes, as an external store for React. Answers that land after `end()`, or after the sign-in moved on, change nothing. */
export class Covers {
  #state: CoversState = { busy: false, uploading: false, notice: null, error: null };
  readonly #listeners = new Set<() => void>();
  readonly #deps: CoversDeps;
  #upload: AbortController | null = null;
  #ended = false;

  constructor(deps: CoversDeps) {
    this.#deps = deps;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly snapshot = (): CoversState => this.#state;

  #set(next: Partial<CoversState>): void {
    if (this.#ended) return;
    this.#state = { ...this.#state, ...next };
    for (const listener of [...this.#listeners]) listener();
  }

  #stands(): boolean {
    return !this.#ended && this.#deps.stands();
  }

  /** The screen closed, or its sign-in ended: an upload on its way is aborted, and nothing more shows or reaches the page. */
  end(): void {
    this.#upload?.abort();
    this.#upload = null;
    this.#ended = true;
    this.#listeners.clear();
  }

  /** Clears the line, as when the sheet opens again. */
  dismiss(): void {
    this.#set({ notice: null, error: null });
  }

  /**
   * Uploads a picture for the cover. Answers its facts once the server
   * holds it, unused until the cover route uses it, which m4b's 48 hours
   * cover (D-261211-110), or null when it was cancelled, refused with
   * words, or the screen ended. One at a time.
   */
  async upload(source: ImageSource): Promise<ImageFacts | null> {
    if (this.#upload !== null || this.#ended) return null;
    if (!this.#deps.online()) {
      this.#set({ error: COVER_WORDS.offline });
      return null;
    }
    const abort = new AbortController();
    this.#upload = abort;
    this.#set({ uploading: true, error: null, notice: null });
    try {
      const facts = await this.#deps.transport.upload(source, abort.signal);
      if (abort.signal.aborted || !this.#stands()) return null;
      return facts;
    } catch (err) {
      if (abort.signal.aborted || !this.#stands()) return null;
      this.#set({ error: imageRefusalWords(err, source.kind === "address") });
      this.#settle(err);
      return null;
    } finally {
      if (this.#upload === abort) {
        this.#upload = null;
        this.#set({ uploading: false });
      }
    }
  }

  /** **Cancel** over the picture on its way: its request is aborted, and its answer, whenever it lands, places nothing. */
  cancelUpload(): void {
    const abort = this.#upload;
    if (abort === null) return;
    abort.abort();
    this.#upload = null;
    this.#set({ uploading: false });
  }

  /**
   * Sets, moves or describes the cover, for the face the sheet showed when
   * it opened (`sawAlias`). True once the route stored it, or the page
   * already had it, so the sheet closes.
   */
  save(cover: CoverWrite, sawAlias: boolean): Promise<boolean> {
    return this.#send(cover, sawAlias, () => null);
  }

  /** **Remove cover**, which leaves "Cover removed." with **Undo** back to the cover removed, for the face the screen showed. */
  remove(): Promise<boolean> {
    const before = this.#deps.cover();
    if (before === null) return Promise.resolve(false);
    const undo: CoverUndo = { cover: writeOf(before), sawAlias: this.#deps.sawAlias() };
    return this.#send(null, undo.sawAlias, () => ({ words: COVER_WORDS.removed, undo }));
  }

  /** **Undo**: sets the cover removed again, on the face it was removed from, which the route refuses once its image is gone or the alias changed. */
  undo(): Promise<boolean> {
    const back = this.#state.notice?.undo;
    if (back === undefined || back === null) return Promise.resolve(false);
    return this.#send(back.cover, back.sawAlias, () => ({ words: COVER_WORDS.back, undo: null }));
  }

  async #send(cover: CoverWrite | null, sawAlias: boolean, notice: () => CoversState["notice"]): Promise<boolean> {
    if (this.#state.busy || this.#ended) return false;
    if (!this.#deps.online()) {
      this.#set({ error: COVER_WORDS.offline });
      return false;
    }
    this.#set({ busy: true, error: null });
    try {
      const answer = await this.#deps.transport.write(cover, sawAlias);
      if (!this.#stands()) return false;
      this.#deps.changed(answer);
      this.#set({ busy: false, notice: notice() });
      return true;
    } catch (err) {
      if (!this.#stands()) return false;
      // An alias changed since: the **Undo** offered was for the other face, so it goes with the words.
      const aliasMoved = err instanceof ApiError && err.code === "alias_changed";
      this.#set({ busy: false, error: coverRefusalWords(err), ...(aliasMoved ? { notice: null } : {}) });
      this.#settle(err);
      return false;
    }
  }

  /** What a refusal asks of the screen beyond its words. */
  #settle(err: unknown): void {
    if (!(err instanceof ApiError)) return;
    if (err.code === "no_session") this.#deps.signedOut();
    else if (MOVED.includes(err.code ?? "")) this.#deps.moved();
  }
}
