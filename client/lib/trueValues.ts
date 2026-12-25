import { textFieldProblem, type Page, type PagesFieldEntry, type PropertiesInput } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { SETTLE_MS, type PageStore } from "./pageStore.ts";
import { pageRefusal, textProblemWords } from "./pageWords.ts";
import { REVEAL_WORDS } from "./revealWords.ts";
import { valueWords } from "./valueWords.ts";

/*
 * A page's alias and its values only the DMs see, as one page screen
 * writes them (docs/design/m4-audiences.md, section 5.10, Appendix C):
 * **Use an alias** and **Remove alias**, each after a step that says who
 * sees what from then on, and the value under a field, each through the
 * properties route, which decides again under its lock. Only a DM who writes the page uses it. Each write goes in the page's
 * queue, whose answer the page shows, and the page reads itself again after
 * each change in that queue, so the title, the words under it and the panel show what
 * the server stored, never an older read's value after it.
 */

/** What the screen shows of these writes. */
export type TrueValuesState = {
  /** A write out now. A write asked for meanwhile waits for its answer, the newest for each part (`#send()`). */
  busy: boolean;
  /** Why the last write was refused, in words, and which part it was about. An alias's says the name that was refused, for a card that opens again with it. */
  error: { part: string; words: string; alias?: string } | null;
  /** Why the text in a field can't be used, in words, by the field's place (`track()`). None of it was sent. */
  problems: Readonly<Record<string, string>>;
};

/** A field these are typed into, while it shows. */
type Field = {
  draft: FieldDraft;
  /** Saves its text, as leaving the field does. */
  save: () => void;
};

export type TrueValuesDeps = {
  /** Sends a properties write in the page's queue (`storeWrites()`). */
  write: (body: PropertiesInput) => Promise<unknown>;
  /** The page's title as the DM reads it, its real name while an alias stands, for the words. */
  title: () => string;
  /** The page as the screen shows it now, null while it shows none. */
  page: () => Page | null;
  /** The page reads itself again, after a write that was stored or one refused because the page holds something else. */
  changed: () => void;
  /** Sends the page's last writes and answers whether all are stored, before a write that shows players what they left. */
  stored: () => Promise<boolean>;
  /** Whether a real name or a value was written on this screen, by which one it is (`TrueValuePart.valueAt`). */
  wrote: (part: string, valueAt: string) => boolean;
  /** A refusal that means the page or the campaign changed: both read again and show why. */
  moved: () => void;
  /** Whether an answer still belongs to the sign-in and the screen it was asked under. */
  stands: () => boolean;
  signedOut: () => void;
};

/**
 * A page screen's writes through its page's store: each in the store's
 * queue, as the title and fields go, and a read of the page after each
 * stored, in the same queue. So no read sent before a write answers after
 * it, and nothing that shows the page's values, the panel, the header or
 * a field's own control, shows an older value after a newer one is
 * stored (M4C3-ASTRA-12).
 */
export function storeWrites(store: Pick<PageStore, "sendValues" | "dispatch" | "settle" | "wrote">): Pick<TrueValuesDeps, "write" | "changed" | "stored" | "wrote"> {
  return { write: (body) => store.sendValues(body), changed: () => store.dispatch({ type: "read" }), stored: () => store.settle(), wrote: (part, valueAt) => store.wrote(part, valueAt) };
}

/** The refusals that mean the page or the campaign changed under the screen. */
const MOVED = ["not_found", "read_only", "campaign_archived", "page_in_trash"];

/** The part an alias's write is about, for the line under it. */
export const TITLE_PART = "title";

/** Which real name the page has, as its question and its picker say it, or null for a page without an alias. */
export function realNameAt(page: Pick<Page, "values"> | null): string | null {
  return page?.values?.parts.find((p) => p.part === TITLE_PART)?.valueAt ?? null;
}

/** A write that waits for the one out: its body, and who waits on its outcome. */
type Waiting = { body: PropertiesInput; settle: Array<(stored: boolean) => void> };

/** One page screen's alias and values only the DMs see, as an external store for React. */
export class TrueValues {
  #state: TrueValuesState = { busy: false, error: null, problems: {} };
  readonly #listeners = new Set<() => void>();
  readonly #deps: TrueValuesDeps;
  #ended = false;
  /** The writes asked for while one is out, by part, in the order first asked, each the newest for its part. */
  readonly #waiting = new Map<string, Waiting>();
  /** Each field on screen by its place, which `settle()`, `unsaved()` and `leave()` read. */
  readonly #fields = new Map<string, Field>();
  /** The screen went with writes left, and the page is read once they are stored. */
  #left = false;
  /** The `settle()` calls not yet answered, which the screen's close answers. */
  readonly #settling = new Set<(stored: boolean) => void>();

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

  /**
   * The screen goes, by **Back**, a link or a role that changed: a text
   * typed and not sent goes out now, as the title's does, and so does each
   * write that waits, all in the page's queue, whose store still sends
   * them.
   */
  leave(): void {
    if (!this.#stands()) return;
    this.#left = true;
    for (const { draft, save } of this.#fields.values()) if (draft.typing()) save();
    for (const [part, { body, settle }] of [...this.#waiting]) {
      this.#waiting.delete(part);
      const answered = (stored: boolean) => {
        for (const each of settle) each(stored);
        if (stored) this.#readLeft();
      };
      this.#deps.write(body).then(
        () => answered(true),
        () => answered(false),
      );
    }
  }

  /** A page that a changed role took from the screen for a moment shows what was stored as it left. */
  #readLeft(): void {
    if (this.#left && this.#deps.stands()) this.#deps.changed();
  }

  /** The screen closed: nothing more shows, and no write that waits goes, which `leave()` sends first. */
  end(): void {
    this.#ended = true;
    this.#listeners.clear();
    this.#dropWaiting();
    for (const settle of [...this.#settling]) settle(false);
  }

  /**
   * Whether a write of these is out or waits, or a value's field on screen
   * shows text the server does not store (`FieldDraft.unsaved()`), for
   * **Reload**'s question (client/live/reload.ts).
   */
  unsaved(): boolean {
    return this.#state.busy || this.#waiting.size > 0 || this.#unsavedField();
  }

  #unsavedField(): boolean {
    return [...this.#fields.values()].some(({ draft }) => draft.unsaved());
  }

  /**
   * Counts the field at `place` in `settle()` and `unsaved()` while it
   * shows. Answers how to stop, as the field goes, which saves what is
   * typed in it: no blur comes from a field taken off the page.
   */
  track(place: string, draft: FieldDraft, save: () => void): () => void {
    const field = { draft, save };
    this.#fields.set(place, field);
    return () => {
      if (this.#fields.get(place) === field) this.#fields.delete(place);
      if (!this.#ended && draft.typing()) save();
      this.problem(place, null);
    };
  }

  /** Saves what is typed in the field at `place`. False when it can't be used, so the field stays and says why. */
  finish(place: string): boolean {
    const field = this.#fields.get(place);
    if (field?.draft.typing() === true) field.save();
    return field?.draft.typing() !== true;
  }

  /** The page as the screen shows it now, for a field that goes: another DM may have taken away what it writes. */
  page(): Page | null {
    return this.#deps.page();
  }

  /** Says why the text in the field at `place` can't be used, or with null that it can. */
  problem(place: string, words: string | null): void {
    const { [place]: now = null, ...problems } = this.#state.problems;
    if (now !== words) this.#set({ problems: words === null ? problems : { ...problems, [place]: words } });
  }

  /**
   * Before a widening (B4-FABLE-2): waits until no write of these is queued
   * or out, at most `ms`, then answers whether every value's field on
   * screen shows what is stored, with none typed and not sent and none
   * refused. False once the screen closed.
   */
  settle(ms = SETTLE_MS): Promise<boolean> {
    if (this.#ended) return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (stored: boolean) => {
        if (!this.#settling.delete(finish)) return;
        clearTimeout(bound);
        this.#listeners.delete(check);
        resolve(stored);
      };
      // A field hears its write's outcome a turn after the last write stops the store being busy, so it is read then.
      const check = () =>
        setTimeout(() => {
          if (this.#ended) finish(false);
          else if (!this.#state.busy) finish(!this.#unsavedField());
        }, 0);
      const bound = setTimeout(() => finish(false), ms);
      this.#settling.add(finish);
      this.#listeners.add(check);
      check();
    });
  }

  /** Clears a refusal's line, as when its form opens again. */
  dismiss(): void {
    this.#set({ error: null });
  }

  /** **Use alias**: the title players see from now on, or a new one. True when stored. */
  setAlias(alias: string): Promise<boolean> {
    return this.#send(TITLE_PART, { alias });
  }

  /**
   * **Remove alias**: the page's real name back for every reader of the
   * page. It goes as a share does (D-261225-16): the page's own writes
   * first, so a name typed just before is the one that goes out, and with
   * `valueAt`, which name the question showed, so one that another DM wrote
   * since is refused.
   */
  async removeAlias(valueAt: string | null): Promise<boolean> {
    this.dismiss();
    if (!(await this.#deps.stored().catch(() => false))) {
      if (this.#stands()) this.#set({ error: { part: TITLE_PART, words: valueWords.notRemovedUnsaved } });
      return false;
    }
    const now = realNameAt(this.page());
    const about = now !== null && this.wrote(TITLE_PART, now) ? now : valueAt;
    return this.#send(TITLE_PART, { alias: null, ...(about === null ? {} : { valueAt: about }) });
  }

  /** Whether the page's real name or a field's value was typed on this screen, by which one it is. */
  wrote(part: string, valueAt: string): boolean {
    return this.#deps.wrote(part, valueAt);
  }

  /** A field's value only the DMs see, a pages field's as its entries, or null to delete it. */
  setValue(key: string, value: string | number | PagesFieldEntry[] | null): Promise<boolean> {
    return this.#send(key, { trueValues: { [key]: value } });
  }

  /**
   * Sends one write, or, while another is out, keeps it until that one
   * answers, so a value typed into a second field while the first's write
   * is out is never dropped (M4C3-ASTRA-02, B3-FABLE-6). A newer write of
   * the same part takes the place of one still waiting, and the older one's
   * caller hears the newer's outcome. True when stored.
   */
  #send(part: string, body: PropertiesInput): Promise<boolean> {
    if (this.#ended) return Promise.resolve(false);
    if (this.#state.busy) {
      return new Promise((settle) => {
        const waiting = this.#waiting.get(part);
        if (waiting === undefined) this.#waiting.set(part, { body, settle: [settle] });
        else this.#waiting.set(part, { body, settle: [...waiting.settle, settle] });
      });
    }
    return this.#go(part, body);
  }

  async #go(part: string, body: PropertiesInput): Promise<boolean> {
    const title = this.#deps.title();
    // A write clears its own part's refusal, never another part's, which a write that waited behind it would hide.
    this.#set({ busy: true, error: this.#state.error?.part === part ? null : this.#state.error });
    let stored = false;
    try {
      await this.#deps.write(body);
      if (!this.#stands()) {
        this.#readLeft();
        return this.#dropWaiting();
      }
      this.#deps.changed();
      stored = true;
    } catch (err) {
      if (!this.#stands()) return this.#dropWaiting();
      this.#set({ error: { part, words: refusal(err, title, body), ...(typeof body.alias === "string" ? { alias: body.alias } : {}) } });
      if (err instanceof ApiError && err.code === "no_session") {
        this.#deps.signedOut();
        this.end();
        return false;
      }
      if (err instanceof ApiError && err.code === "audience_changed") this.#deps.changed();
      if (err instanceof ApiError && MOVED.includes(err.code ?? "")) this.#deps.moved();
    }
    this.#next();
    return stored;
  }

  /** An answer that no longer belongs to this screen's sign-in: nothing that waits goes. */
  #dropWaiting(): false {
    for (const waiting of this.#waiting.values()) for (const settle of waiting.settle) settle(false);
    this.#waiting.clear();
    return false;
  }

  /** The write the first waiting part asked for goes once the one out answered, and the store is busy until none waits. */
  #next(): void {
    const first = this.#waiting.entries().next();
    if (first.done === true) {
      this.#set({ busy: false });
      return;
    }
    const [part, waiting] = first.value;
    this.#waiting.delete(part);
    void this.#go(part, waiting.body).then((stored) => {
      for (const settle of waiting.settle) settle(stored);
    });
  }

  #stands(): boolean {
    return !this.#ended && this.#deps.stands();
  }
}

/**
 * A refused write in words: an alias too long for a page that mentions
 * the page, or no room to change the links to it (D-261206-47), each
 * naming the limit and never the page that met it, a server too busy to
 * save it, another hide in the campaign among the causes (WAITING-OPUS-7),
 * an alias taken away over a real name the screen had not shown,
 * a removal the free-disk floor stopped, a value's text
 * the server refused, in the words the page-wide field's own check gives
 * it with the field's limit, and the page's own words for the rest,
 * milestone 3's for too many in an hour among them. `body` is the write
 * refused.
 */
export function refusal(err: unknown, title: string, body: PropertiesInput = {}): string {
  if (err instanceof ApiError && err.code === "busy") return valueWords.hideBusy;
  if (err instanceof ApiError && err.code === "audience_changed") return REVEAL_WORDS.staleValue;
  if (err instanceof ApiError && err.code === "storage_full" && Object.values(body.trueValues ?? {}).includes(null)) return valueWords.notRemovedShortOfSpace;
  const field = err instanceof ApiError && err.code === "invalid_body" && typeof err.detail.field === "string" ? err.detail.field : "";
  // A value's field checks its text first, so this is for what the server counts another way.
  if (field.startsWith("trueValues.")) {
    const text = body.trueValues?.[field.slice("trueValues.".length)];
    const problem = typeof text === "string" ? textFieldProblem(text) : null;
    if (problem === "long" || problem === "characters") return textProblemWords(problem);
  }
  if (err instanceof ApiError && err.code === "page_too_big" && err.detail.part === "links") return valueWords.aliasTooLong;
  if (err instanceof ApiError && err.code === "page_space" && err.detail.part === "links") return valueWords.noRoomForLinks(title);
  return pageRefusal(err, { change: true });
}

/**
 * What a field's own control shows while a DM writes its value only they
 * see (M4C3-ASTRA-02, B3-FABLE-6, M4C3-ASTRA-10): the stored value until
 * they type, and then their own text, which a read landing meanwhile never
 * replaces while it is typed, waits to go, is out, or was refused, so an
 * older write's read never takes back a newer one and a refused text stays
 * for the DM to fix. Once every write of it has answered and the newest
 * was stored, and they type no more, the next stored value shows again,
 * as it does once they type the stored value back and leave the field.
 */
export class FieldDraft {
  #text: string;
  #typed = false;
  /** Raised by each write of the text, to tell them apart. */
  #sent = 0;
  /** The writes of the text not yet answered, queued or out, by number. */
  readonly #out = new Set<number>();
  /**
   * The last write to answer was refused, so its text stays until another is
   * stored. Writes answer in the order they were made (`TrueValues`), so the
   * last to answer is the newest.
   */
  #refused = false;

  constructor(stored: string) {
    this.#text = stored;
  }

  get text(): string {
    return this.#text;
  }

  /** The DM typed or picked `text`. */
  typed(text: string): void {
    this.#text = text;
    this.#typed = true;
  }

  /** `text` was refused before this field showed, and stays for the DM to fix. */
  cameRefused(text: string): void {
    this.#text = text;
    this.#refused = true;
  }

  /** Whether the DM typed text that no write took yet. */
  typing(): boolean {
    return this.#typed;
  }

  /** Whether a write of the text has not answered yet, so the stored value may be older than it. */
  waiting(): boolean {
    return this.#out.size > 0;
  }

  /** Whether the field may show text the server does not store: typed and not sent, sent and not answered, or refused. */
  unsaved(): boolean {
    return this.#typed || this.#out.size > 0 || this.#refused;
  }

  /**
   * The text as it stands went in a write, queued or sent: typing after this
   * is newer than that write's answer. Answers the call that settles it,
   * with whether the write was stored.
   */
  sent(): (stored: boolean) => void {
    const mine = ++this.#sent;
    this.#typed = false;
    this.#out.add(mine);
    return (stored) => {
      this.#out.delete(mine);
      this.#refused = !stored;
    };
  }

  /**
   * The DM left the text as the field stores it, so no write goes and the
   * next stored value shows, a refused text's included: typing the stored
   * value back gives up what was refused (M4C3-ASTRA-13, B3-FABLE-24).
   */
  kept(): void {
    this.#typed = false;
    this.#refused = false;
  }

  /** A read gave the field's stored value: it shows unless the DM's own text is typed, waiting, out or refused. */
  stored(text: string): void {
    if (!this.#typed && this.#out.size === 0 && !this.#refused) this.#text = text;
  }
}
