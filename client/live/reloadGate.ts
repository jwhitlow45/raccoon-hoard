import { useEffect, useRef, useSyncExternalStore } from "react";
import { LIVE_VERSION } from "#shared/live/limits.ts";

/*
 * The reload after `4005` (docs/design/m5-coediting.md, section 5.1,
 * D-261223-107). The code that reloads is the old tab's, so the first
 * version shipped must already wait for what the tab holds. Every open
 * page and every form with text registers here. On `4005` the page is
 * frozen, so nothing more can be typed, each holder sends or keeps on the
 * device what it holds, and the tab reloads once every one answers that
 * its edits are saved on the server or kept on the device. A holder that
 * cannot answer that within 10 seconds gives the page back, and the next
 * save tries again. A form whose text has nowhere to be kept holds the
 * reload, unfrozen, until it is sent or cleared. A mark kept for the tab's
 * session, by version, stops a reload that brought the same version back
 * from reloading again.
 */

/** How long the frozen page waits for its holders before it takes typing again. */
export const RELOAD_WAIT_MS = 10_000;

/** What a holder's edits would meet in a reload now. */
export type Settled =
  /** Saved on the server or kept on this device. */
  | "safe"
  /** Not yet: a save is still out, or waits for the connection. */
  | "waiting"
  /** Neither saved nor kept, and no save will take it as it is: what it is, in words, such as the page's title. */
  | { lost: string };

export type ReloadHolder = {
  /** Text the holder can neither send nor keep, as a form not yet sent: the reload waits for it, and nothing freezes. */
  holds?: () => boolean;
  /** Sends at once or keeps on the device what it holds, the page already frozen, and answers once that is done or cannot be. */
  settle?: () => Promise<Settled>;
};

/** What the banner shows while the tab gets ready to reload. */
export type GateView =
  | { phase: "idle" }
  /** Frozen while the holders answer, or waiting for the next save. */
  | { phase: "saving" }
  /** A form holds text that is kept nowhere. */
  | { phase: "typing" }
  /** Edits that can be neither saved nor kept, by what they are: a reload is offered, not made. */
  | { phase: "lost"; what: string[] }
  /** A reload already brought this version back, or the tab can keep no mark: a reload is offered, not made. */
  | { phase: "again" };

export type GateDeps = {
  /** Makes the page take no input, or take it again. */
  freeze(on: boolean): void;
  reload(): void;
  /** The version this tab last reloaded from for a `4005`, kept for the tab's session, or null. */
  readMark(): string | null;
  /** Keeps it, answering false when the browser keeps nothing. */
  writeMark(version: string | null): boolean;
  schedule(run: () => void, ms: number): () => void;
  /** This tab's protocol version. */
  version: string;
};

export class ReloadGate {
  readonly #deps: GateDeps;
  readonly #holders = new Set<ReloadHolder>();
  readonly #listeners = new Set<() => void>();
  #view: GateView = { phase: "idle" };
  #started = false;
  #running = false;
  /**
   * A change came while an attempt ran: a holder came or went, or one's
   * text or saves changed. That attempt's answers may be out of date, so it
   * never reloads, and another runs once it ends.
   */
  #again = false;
  #reloaded = false;

  constructor(deps: GateDeps) {
    this.#deps = deps;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  view(): GateView {
    return this.#view;
  }

  /** Registers what a page or a form holds, until the function it answers is called. */
  hold(holder: ReloadHolder): () => void {
    this.#holders.add(holder);
    this.changed();
    return () => {
      if (!this.#holders.delete(holder)) return;
      this.changed();
    };
  }

  /** A holder saved something, or its text changed. Every holder calls it then, since an attempt reads `holds` only as it starts. */
  changed(): void {
    if (!this.#started || this.#reloaded || this.#view.phase === "again") return;
    if (this.#running) {
      this.#again = true;
      return;
    }
    void this.#attempt();
  }

  /** The server closed `4005`. */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    if (this.#deps.readMark() === this.#deps.version) {
      this.#set({ phase: "again" });
      return;
    }
    void this.#attempt();
  }

  /** The server welcomed this version: a later `4005` is another update, not this one coming back. */
  welcomed(): void {
    if (this.#deps.readMark() !== null) this.#deps.writeMark(null);
  }

  /** **Reload** in the banner: the person chose to, whatever is left. */
  reloadNow(): void {
    this.#reloaded = true;
    this.#deps.writeMark(this.#deps.version);
    this.#deps.reload();
  }

  async #attempt(): Promise<void> {
    this.#running = true;
    this.#again = false;
    let frozen = false;
    try {
      const holders = [...this.#holders];
      if (holders.some((h) => h.holds?.() === true)) {
        this.#set({ phase: "typing" });
        return;
      }
      this.#set({ phase: "saving" });
      this.#deps.freeze(true);
      frozen = true;
      // What the freeze set off lands first: the blur that submits a typed title, the end of a composition.
      await this.#wait(0);
      const answers = await this.#within(Promise.all(holders.map((h) => h.settle?.() ?? Promise.resolve<Settled>("safe"))), RELOAD_WAIT_MS);
      const ready = answers !== null && answers.every((a) => a === "safe");
      if (ready && !this.#again) {
        // Without a mark a reload that brings this version back would reload again for ever, so the person decides.
        if (!this.#deps.writeMark(this.#deps.version)) {
          this.#set({ phase: "again" });
          return;
        }
        this.#reloaded = true;
        frozen = false;
        this.#deps.reload();
        return;
      }
      const lost = (answers ?? []).flatMap((a) => (typeof a === "object" ? [a.lost] : []));
      this.#set(lost.length > 0 ? { phase: "lost", what: lost } : { phase: "saving" });
    } finally {
      if (frozen) this.#deps.freeze(false);
      this.#running = false;
      if (this.#again && !this.#reloaded && this.#view.phase !== "again") void this.#attempt();
    }
  }

  #wait(ms: number): Promise<void> {
    return new Promise((resolve) => this.#deps.schedule(resolve, ms));
  }

  /** `promise`'s answer, or null once `ms` passed first. */
  #within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
    return new Promise((resolve) => {
      const cancel = this.#deps.schedule(() => resolve(null), ms);
      promise.then(
        (value) => {
          cancel();
          resolve(value);
        },
        () => {
          cancel();
          resolve(null);
        },
      );
    });
  }

  #set(view: GateView): void {
    if (JSON.stringify(view) === JSON.stringify(this.#view)) return;
    this.#view = view;
    for (const listener of [...this.#listeners]) listener();
  }
}

/** Where the tab keeps the version it reloaded from, for its session only. */
const MARK = "hoard.reloadedFor";

function browserGate(): ReloadGate {
  return new ReloadGate({
    freeze(on) {
      // Inert takes the page's input and focus away at once, every editor's and form's alike, and changes no state of theirs.
      document.body.inert = on;
    },
    reload: () => location.reload(),
    readMark() {
      try {
        return sessionStorage.getItem(MARK);
      } catch {
        return null;
      }
    },
    writeMark(version) {
      try {
        if (version === null) sessionStorage.removeItem(MARK);
        else sessionStorage.setItem(MARK, version);
        return true;
      } catch {
        return false;
      }
    },
    schedule(run, ms) {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
    version: String(LIVE_VERSION),
  });
}

let gate: ReloadGate | null = null;

/** The tab's one gate, made on first use, since a page outside a browser has none. */
export function reloadGate(): ReloadGate {
  gate ??= browserGate();
  return gate;
}

/** The gate's view, for the banner. */
export function useReloadView(): GateView {
  const g = reloadGate();
  return useSyncExternalStore(g.subscribe, () => g.view());
}

/**
 * Registers `holder` while the component is mounted. The holder is read
 * through a ref, so it may close over the component's latest state.
 */
export function useReloadHold(holder: ReloadHolder | null): void {
  const ref = useRef(holder);
  ref.current = holder;
  const on = holder !== null;
  useEffect(() => {
    if (!on) return;
    return reloadGate().hold({
      holds: () => ref.current?.holds?.() ?? false,
      settle: () => ref.current?.settle?.() ?? Promise.resolve<Settled>("safe"),
    });
  }, [on]);
}

/**
 * A form's text that has nowhere to be kept, as New page's name before it
 * is sent: it holds the reload after `4005` while `held` is true, and its
 * change tells the gate to look again.
 */
export function useHeldText(held: boolean): void {
  const ref = useRef(held);
  ref.current = held;
  useEffect(() => reloadGate().hold({ holds: () => ref.current }), []);
  useEffect(() => reloadGate().changed(), [held]);
}
