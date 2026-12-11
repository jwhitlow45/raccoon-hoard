import type { PageImage } from "#shared/images.ts";

/*
 * The facts of the images an editor shows (docs/design/m4b-images.md,
 * section 5.3): each one's size and phone flag, from the page's answer, a
 * save's answer and each upload's, so every picture is sized before its
 * bytes come. The image views read them as they change, as links read the
 * page's link map (client/editor/linkView.ts).
 */
export class ImageFacts {
  readonly #facts = new Map<string, PageImage>();
  readonly #listeners = new Set<() => void>();

  constructor(images: readonly PageImage[] = []) {
    this.set(images);
  }

  /** Adds or updates images' facts. An image the page no longer lists keeps its facts, since an undo may bring it back. */
  set(images: readonly PageImage[]): void {
    let changed = false;
    for (const image of images) {
      const was = this.#facts.get(image.id);
      if (was && was.width === image.width && was.height === image.height && was.phone === image.phone) continue;
      this.#facts.set(image.id, { id: image.id, width: image.width, height: image.height, phone: image.phone });
      changed = true;
    }
    if (changed) for (const listener of [...this.#listeners]) listener();
  }

  /** An image's facts, or null when the editor has none yet, as for one pasted by its ID before its save answers. */
  get(id: string): PageImage | null {
    return this.#facts.get(id) ?? null;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
}
