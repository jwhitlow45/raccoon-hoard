import type { LinkView, ShownTarget } from "./linkView.ts";
import { inOwnTurn, type Composing } from "./composing.ts";

/**
 * What the editor draws of each link. `LinkView` changes the moment a read,
 * a save's answer, a paste or an undo tells it something, which can be
 * while ProseMirror reads the page or applies a step, or while an input
 * method puts a word together. Drawing the text again right then took
 * words away, so the links are drawn again in a turn of their own, once no
 * word is being put together, and show what they showed until then.
 */
export class ShownLinks {
  readonly #view: LinkView;
  /** Each link's target as it is drawn, by handle. */
  readonly #targets = new Map<string, ShownTarget | null>();
  readonly #draws = new Set<() => void>();

  constructor(view: LinkView) {
    this.#view = view;
  }

  /** A link's target as every drawing shows it until the next: as `LinkView` knows it when the link is first drawn. */
  resolve(handle: string): ShownTarget | null {
    const shown = this.#targets.get(handle);
    if (shown !== undefined) return shown;
    const target = this.#view.resolve(handle);
    this.#targets.set(handle, target);
    return target;
  }

  path(pageId: string): string {
    return this.#view.path(pageId);
  }

  /** Calls `draw` each time the links are to be drawn again. Answers what stops it. */
  subscribe(draw: () => void): () => void {
    this.#draws.add(draw);
    return () => this.#draws.delete(draw);
  }

  /**
   * Draws the links again in the editor `pm` shows after each change of
   * `LinkView`, once for all of a turn's changes, and after one that came
   * before the editor showed or while its plugins were set up anew.
   * Answers what stops it.
   */
  follow(pm: Composing): () => void {
    let giveUp: (() => void) | null = null;
    const draw = () => {
      giveUp = null;
      this.#targets.clear();
      for (const each of [...this.#draws]) each();
    };
    const ask = () => {
      giveUp ??= inOwnTurn(pm, draw);
    };
    const unhear = this.#view.subscribe(ask);
    if ([...this.#targets].some(([handle, target]) => this.#view.resolve(handle) !== target)) ask();
    return () => {
      giveUp?.();
      unhear();
    };
  }
}
