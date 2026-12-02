import type { PagePreview } from "#shared/pages.ts";

/*
 * Hover previews (docs/design/m3-pages.md, section 5.8): on a device that
 * can hover, resting the pointer on a mention or a page link for 400 ms,
 * or focusing it with the keyboard, shows a card from the preview route,
 * built from the page as the reader may read it and never from an outside
 * site (D-261202-23). A touch screen opens the page on a tap instead. A
 * plain class with injected timers, so a test drives it.
 */

/** How long the pointer rests on a link before its card shows. */
export const PREVIEW_DELAY_MS = 400;

/** Where the link sits on the screen, which the card stands beside and never covers. */
export type LinkRect = { left: number; top: number; right: number; bottom: number };

export type PreviewState =
  | { open: false }
  | { open: true; pageId: string; rect: LinkRect; answer: { kind: "loading" } | { kind: "ready"; preview: PagePreview } | { kind: "failed" } };

export type PreviewDeps = {
  preview: (pageId: string) => Promise<PagePreview>;
  schedule: (run: () => void, ms: number) => () => void;
};

/** Whether this device hovers, so a resting pointer previews and a tap opens. */
export function canHover(): boolean {
  return typeof matchMedia !== "undefined" && matchMedia("(hover: hover)").matches;
}

export class LinkPreviews {
  readonly #deps: PreviewDeps;
  #state: PreviewState = { open: false };
  readonly #listeners = new Set<() => void>();
  #cancel: (() => void) | null = null;
  /** Counts each link the card was asked for, so a late answer for an earlier one changes nothing. */
  #asked = 0;

  constructor(deps: PreviewDeps) {
    this.#deps = deps;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly get = (): PreviewState => this.#state;

  #set(next: PreviewState): void {
    this.#state = next;
    for (const listener of this.#listeners) listener();
  }

  /** The pointer came to rest on a link, or the keyboard focused it (`now`): the card shows 400 ms later, or at once. */
  enter(pageId: string, rect: LinkRect, now = false): void {
    this.#cancel?.();
    this.#cancel = null;
    const asked = ++this.#asked;
    const show = () => {
      this.#cancel = null;
      if (asked !== this.#asked) return;
      this.#set({ open: true, pageId, rect, answer: { kind: "loading" } });
      this.#deps.preview(pageId).then(
        (preview) => {
          if (asked === this.#asked && this.#state.open) this.#set({ open: true, pageId, rect, answer: { kind: "ready", preview } });
        },
        () => {
          if (asked === this.#asked && this.#state.open) this.#set({ open: true, pageId, rect, answer: { kind: "failed" } });
        },
      );
    };
    if (now) show();
    else this.#cancel = this.#deps.schedule(show, PREVIEW_DELAY_MS);
  }

  /** The pointer or the focus left the link: no card, and none on its way. */
  leave(): void {
    this.#cancel?.();
    this.#cancel = null;
    this.#asked++;
    if (this.#state.open) this.#set({ open: false });
  }

  end(): void {
    this.leave();
    this.#listeners.clear();
  }
}
