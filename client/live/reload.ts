import { useEffect, useRef } from "react";
import { RELOAD_INDEX_MS, RELOAD_SETTLE_MS, RELOAD_STUCK_MS } from "#shared/live/limits.ts";

/*
 * **Reload** in the live banner, after `4005` or `4003`, and on a screen
 * another sign-in stopped (docs/design/m5-coediting.md, section 5.1). No
 * tab ever reloads by itself, hidden or not. A reload nobody pressed
 * would have to know everything the tab holds, or it would lose words, a
 * deletion owed or a preview without a word, and that list was never
 * complete. So the person presses **Reload**. The press gives the page's
 * open saves a moment to land, without freezing the page, then asks for
 * the index, and reloads only on an answer a reload could go on from,
 * Hoard's `200` or a sign-in in front of it (client/live/tabReload.ts).
 * When something on the page may still be unsaved it asks first, in words
 * that name nothing and promise nothing about the device, so they are
 * true whatever the check below misses. A part that holds what can't be
 * had again after a reload, as a new invite's link, says so in a sentence
 * of its own. The person decides, even when the page became clean or more
 * was typed while they read the question.
 */

/** Where a press of **Reload** stands, for the screen that shows it. */
export type PressView =
  /** Not pressed, or the question's way out was chosen, or the press was cancelled. */
  | "idle"
  /** The page's open saves land, then the index is asked for. */
  | "busy"
  /** Something may still be unsaved: the way out, **Keep editing** or **Wait**, or **Reload**. */
  | "asking"
  /** **Reload** in the question: the question stays, its buttons busy, while the index is asked for again. */
  | "rechecking"
  /** The index gave no answer a reload could go on from within its bound, or the reload never finished within its own, so the page stays. */
  | "unreachable"
  /** The reload is under way, and the page takes no input. */
  | "reloading";

/** What the check found: whether anything may not be saved yet, and the sentences of their own that parts holding something ask to say. */
export type Unsaved = { changes: boolean; notes: readonly string[] };

const NOTHING: Unsaved = { changes: false, notes: [] };

export type PressDeps = {
  /**
   * Sends what the page's open saves hold at once. Its answer is not read,
   * since what is still unsaved is asked after. `signal` aborts once the
   * press stops waiting for it, so a wait it set up goes.
   */
  settle(signal: AbortSignal): Promise<unknown>;
  /** What on the page may not be saved yet. */
  unsaved(): Unsaved;
  /** Whether the index answers so that a reload could go on from it. `signal` aborts the request once its bound passed. */
  reachable(signal: AbortSignal): Promise<boolean>;
  /** Makes the page take no input, and answers how to give it back. */
  freeze(): () => void;
  reload(): void;
  /** Stops a reload still under way. */
  stop(): void;
  schedule(run: () => void, ms: number): () => void;
};

export class ReloadPress {
  readonly #deps: PressDeps;
  readonly #listeners = new Set<() => void>();
  #view: PressView = "idle";
  #question: Unsaved = NOTHING;
  /**
   * The press now, moved on by each press and each cancel. Every step
   * that waited compares it after its wait, so a press cancelled by the
   * question's way out, Escape, a preview or a change of screen does nothing
   * more, above all no reload (M5A1-OPUS-26).
   */
  #press = 0;

  constructor(deps: PressDeps) {
    this.#deps = deps;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly view = (): PressView => this.#view;

  /** What the question says, while it asks. */
  readonly question = (): Unsaved => this.#question;

  /** A press of **Reload**. A press while one runs, asks or reloads does nothing. */
  async press(): Promise<void> {
    if (this.#view !== "idle" && this.#view !== "unreachable") return;
    const press = ++this.#press;
    this.#set("busy");
    // Called inside a promise, so a settle that throws at once fails like one that rejects.
    const waited = new AbortController();
    const settled = Promise.resolve().then(() => this.#deps.settle(waited.signal));
    await this.#within(settled, RELOAD_SETTLE_MS);
    waited.abort();
    if (press !== this.#press) return;
    const reachable = await this.#reachable(press);
    // Compared again here, since a cancel can come between the helper's own look and this step (M5A1-ASTRA-18).
    if (press !== this.#press || !reachable) return;
    const found = this.#unsaved();
    if (found.changes || found.notes.length > 0) {
      this.#question = found;
      this.#set("asking");
      return;
    }
    this.#reload();
  }

  /**
   * The question's answer: **Reload** (true), or its way out, Escape or
   * the backdrop (false), which cancels the press at any moment before the
   * reload and leaves everything as it was.
   */
  async answer(reload: boolean): Promise<void> {
    if (!reload) {
      if (this.#view === "asking" || this.#view === "rechecking") this.cancel();
      return;
    }
    if (this.#view !== "asking") return;
    const press = this.#press;
    // The question stays open meanwhile, so nothing is typed under it. It may have stood a while, so the index is asked for again just before the reload.
    this.#set("rechecking");
    const reachable = await this.#reachable(press);
    if (press !== this.#press || !reachable) return;
    this.#reload();
  }

  /**
   * Ends a press that has not reloaded yet: its steps still waiting do
   * nothing more, and **Reload** is ready again. Called as the question
   * closes, as its **Reload** leaves the screen and as a preview starts or
   * ends. A reload under way goes on, and its own bound gives the page back.
   */
  cancel(): void {
    if (this.#view === "reloading") return;
    this.#press++;
    this.#set("idle");
  }

  /** A check that fails counts as unsaved, so a broken part of the page asks rather than reloads. */
  #unsaved(): Unsaved {
    try {
      return this.#deps.unsaved();
    } catch {
      return { changes: true, notes: [] };
    }
  }

  /** Whether the index answered for `press`, still the press now. A press cancelled meanwhile answers false and changes nothing. */
  async #reachable(press: number): Promise<boolean> {
    const abort = new AbortController();
    const answered = Promise.resolve().then(() => this.#deps.reachable(abort.signal));
    const ok = (await this.#within(answered, RELOAD_INDEX_MS)) === true;
    // A request still out past its bound no longer counts, so it goes.
    abort.abort();
    if (press !== this.#press) return false;
    if (!ok) this.#set("unreachable");
    return ok;
  }

  /**
   * The page takes no input from the tick of the reload, so nothing typed
   * after the decision is taken and lost. A page still there after
   * RELOAD_STUCK_MS, as when the browser's Stop ended the reload, stops
   * it, takes input again, and says it can't reach Hoard, so the person
   * knows the reload did not happen, with its **Reload** ready again
   * (M5A1-OPUS-26, M5A1-FABLE-28, M5A1-FABLE-32).
   */
  #reload(): void {
    this.#set("reloading");
    const thaw = this.#deps.freeze();
    this.#deps.reload();
    this.#deps.schedule(() => {
      this.#deps.stop();
      thaw();
      this.#press++;
      this.#set("unreachable");
    }, RELOAD_STUCK_MS);
  }

  /** `promise`'s answer, or undefined once `ms` passed first or it failed. */
  #within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
    return new Promise((resolve) => {
      const cancel = this.#deps.schedule(() => resolve(undefined), ms);
      promise.then(
        (value) => {
          cancel();
          resolve(value);
        },
        () => {
          cancel();
          resolve(undefined);
        },
      );
    });
  }

  #set(view: PressView): void {
    if (view === this.#view) return;
    this.#view = view;
    for (const listener of [...this.#listeners]) listener();
  }
}

/**
 * What a part of the page may hold that the server has not stored, and
 * what sends it at once. A part with a `note` says that sentence while it
 * holds something, in place of counting as unsaved changes.
 */
export type UnsavedSource = { unsaved(): boolean; settle?(): Promise<unknown>; note?: string };

const sources = new Set<UnsavedSource>();

/** Counts `source` in **Reload**'s check until the function it answers is called. */
export function addUnsaved(source: UnsavedSource): () => void {
  sources.add(source);
  return () => {
    sources.delete(source);
  };
}

/**
 * Counts `source` while the component is mounted. It is read through a
 * ref, so it may close over the component's latest state.
 */
export function useUnsaved(source: UnsavedSource | null): void {
  const ref = useRef(source);
  ref.current = source;
  const on = source !== null;
  const note = source?.note;
  useEffect(() => {
    if (!on) return;
    return addUnsaved({
      unsaved: () => ref.current?.unsaved() ?? false,
      settle: () => ref.current?.settle?.() ?? Promise.resolve(),
      ...(note !== undefined ? { note } : {}),
    });
  }, [on, note]);
}

/** What the sources counted now hold. One whose check fails counts as unsaved changes. */
export function sourcesUnsaved(): Unsaved {
  let changes = false;
  const notes: string[] = [];
  for (const source of sources) {
    let holds: boolean;
    try {
      holds = source.unsaved();
    } catch {
      changes = true;
      continue;
    }
    if (!holds) continue;
    if (source.note === undefined) changes = true;
    else if (!notes.includes(source.note)) notes.push(source.note);
  }
  return { changes, notes };
}

/** Sends what every source counted now holds at once, and settles once each answered, whatever they answered. */
export function settleSources(): Promise<unknown> {
  return Promise.allSettled([...sources].map((source) => Promise.resolve().then(() => source.settle?.())));
}

/** Marks a field whose value saves itself, as the title does, whose store answers for it, so the field check passes it by. */
export const SAVES_ITSELF = { "data-hoard-saves": "" } as const;
/** A field so marked, or one inside an element so marked. */
export const SAVES_ITSELF_SELECTOR = "[data-hoard-saves]";

/** What the field check reads of a field. */
export type FieldReader<F> = {
  /** The field's value now, or null when the check passes it by, as for one that saves itself. */
  value(field: F): string | null;
  /** What the field held before a change no focus, press or `beforeinput` came before: an untouched field of its kind, or null when that can't be told. */
  guess(field: F): string | null;
  /** The fields one change moves together: a radio's group, else the field alone. */
  group(field: F): readonly F[];
  /** Whether the field is still on the page. */
  shown(field: F): boolean;
};

/**
 * The fields a person changed, for **Reload**'s question. One listener on
 * the document for `input` and `change` marks a field, and it counts while
 * it is on the page and not back at its value from before the person's
 * first change. That value is read as the field takes focus, a press or a
 * `beforeinput`, so what a read or the code put there before is never a
 * change. A field a change finds with no value read first measures from
 * what an untouched field of its kind holds, and a select from nothing, so
 * it counts while it shows.
 */
export class FieldChanges<F extends object> {
  readonly #reader: FieldReader<F>;
  /** Each field's value from before the person's first change, while it has none. */
  readonly #before = new WeakMap<F, string>();
  /** The fields the person changed, with their value from before, which null leaves unknown. */
  readonly #changed = new Map<F, string | null>();

  constructor(reader: FieldReader<F>) {
    this.#reader = reader;
  }

  /** The person may be about to change `field`, by focus, a press or `beforeinput`. */
  touching(field: F): void {
    for (const f of this.#reader.group(field)) {
      if (this.#changed.has(f)) continue;
      const value = this.#reader.value(f);
      if (value !== null) this.#before.set(f, value);
    }
  }

  /** `input` or `change` on `field`. */
  changed(field: F): void {
    if (this.#changed.size >= FORGET_PAST) this.#forgetGone();
    for (const f of this.#reader.group(field)) {
      if (this.#changed.has(f) || this.#reader.value(f) === null) continue;
      const before = this.#before.get(f);
      this.#changed.set(f, before !== undefined ? before : this.#reader.guess(f));
    }
  }

  /** Whether a field the person changed is still on the page and not back at its value from before. */
  any(): boolean {
    this.#forgetGone();
    for (const [f, before] of this.#changed) {
      const now = this.#reader.value(f);
      if (now !== null && (before === null || now !== before)) return true;
    }
    return false;
  }

  #forgetGone(): void {
    for (const f of [...this.#changed.keys()]) if (!this.#reader.shown(f)) this.#changed.delete(f);
  }
}

/** How many changed fields are held before those no longer on the page are let go at a change, not only at a check. */
const FORGET_PAST = 64;
