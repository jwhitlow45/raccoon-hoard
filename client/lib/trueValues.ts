import type { PropertiesInput } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { pageRefusal } from "./pageWords.ts";
import { valueWords } from "./valueWords.ts";

/*
 * A page's alias and its values only the DMs see, as one page screen
 * writes them (docs/design/m4-audiences.md, section 5.10, Appendix C):
 * **Use an alias** and **Remove alias**, each after a step that says who
 * sees what from then on, and **Add a value only you see** on a field,
 * each through the properties route, which decides again under its lock.
 * Only a DM who writes the page uses it. The page reads itself again after
 * each change, so the title, the chip and the panel show what the server
 * stored.
 */

/** What the screen shows of these writes. */
export type TrueValuesState = {
  /** A write out now, so a second tap sends nothing. */
  busy: boolean;
  /** Why the last write was refused, in words, and which part it was about. */
  error: { part: string; words: string } | null;
};

export type TrueValuesDeps = {
  /** Sends a properties write under the page screen's session. */
  write: (body: PropertiesInput) => Promise<unknown>;
  /** The page's title as the DM reads it, its real name while an alias stands, for the words. */
  title: () => string;
  /** The write was stored: the page reads itself again. */
  changed: () => void;
  /** A refusal that means the page or the campaign changed: both read again and show why. */
  moved: () => void;
  /** Whether an answer still belongs to the sign-in and the screen it was asked under. */
  stands: () => boolean;
  signedOut: () => void;
};

/** The refusals that mean the page or the campaign changed under the screen. */
const MOVED = ["not_found", "read_only", "campaign_archived", "page_in_trash"];

/** The part an alias's write is about, for the line under it. */
export const TITLE_PART = "title";

/** One page screen's alias and values only the DMs see, as an external store for React. */
export class TrueValues {
  #state: TrueValuesState = { busy: false, error: null };
  readonly #listeners = new Set<() => void>();
  readonly #deps: TrueValuesDeps;
  #ended = false;

  constructor(deps: TrueValuesDeps) {
    this.#deps = deps;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly snapshot = (): TrueValuesState => this.#state;

  #set(next: Partial<TrueValuesState>): void {
    if (this.#ended) return;
    this.#state = { ...this.#state, ...next };
    for (const listener of this.#listeners) listener();
  }

  /** The screen closed: nothing more shows. */
  end(): void {
    this.#ended = true;
    this.#listeners.clear();
  }

  /** Clears a refusal's line, as when its form opens again. */
  dismiss(): void {
    this.#set({ error: null });
  }

  /** **Use alias**: the title players see from now on, or a new one. True when stored. */
  setAlias(alias: string): Promise<boolean> {
    return this.#send(TITLE_PART, { alias });
  }

  /** **Remove alias**: the page's real name back for every reader of the page. */
  removeAlias(): Promise<boolean> {
    return this.#send(TITLE_PART, { alias: null });
  }

  /** A field's value only the DMs see, or null to delete it. */
  setValue(key: string, value: string | number | null): Promise<boolean> {
    return this.#send(key, { trueValues: { [key]: value } });
  }

  async #send(part: string, body: PropertiesInput): Promise<boolean> {
    if (this.#state.busy) return false;
    const title = this.#deps.title();
    this.#set({ busy: true, error: null });
    try {
      await this.#deps.write(body);
      if (!this.#stands()) return false;
      this.#set({ busy: false });
      this.#deps.changed();
      return true;
    } catch (err) {
      if (!this.#stands()) return false;
      this.#set({ busy: false, error: { part, words: refusal(err, title) } });
      if (err instanceof ApiError && err.code === "no_session") this.#deps.signedOut();
      else if (err instanceof ApiError && MOVED.includes(err.code ?? "")) this.#deps.moved();
      return false;
    }
  }

  #stands(): boolean {
    return !this.#ended && this.#deps.stands();
  }
}

/**
 * A refused write in words: an alias too long for a page that mentions
 * the page, or no room to change the links to it (D-261206-47), each
 * naming the limit and never the page that met it, and the page's own
 * words for the rest, milestone 3's for too many in an hour among them.
 */
export function refusal(err: unknown, title: string): string {
  if (err instanceof ApiError && err.code === "page_too_big" && err.detail.part === "links") return valueWords.aliasTooLong;
  if (err instanceof ApiError && err.code === "page_space" && err.detail.part === "links") return valueWords.noRoomForLinks(title);
  return pageRefusal(err, { change: true });
}
