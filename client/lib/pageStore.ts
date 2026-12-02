import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { LinkMap, Page, PageProperties, PropertiesInput } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { ApiError, changePageType, getPage, savePageBody, setPageProperties } from "./api.ts";
import type { SaveRequest } from "./autosave.ts";
import { initialPage, movedOn, nextToSend, reducePage, requestOf, shownPage, TITLE, type Membership, type Op, type Outcome, type PageEvent, type PageState } from "./pageState.ts";
import { screenSession } from "./pageSession.ts";
import { sessionGeneration, signedOut } from "./session.ts";

/** The title saves 1 second after typing stops, as well as on Enter and on blur (docs/design/m3-pages.md, section 5.3). */
export const TITLE_PAUSE_MS = 1_000;

/** The page's four routes, as the store calls them. The model test gives its own. */
export type PageTransport = {
  read(): Promise<Page>;
  write(body: PropertiesInput): Promise<{ properties: PageProperties; links: LinkMap }>;
  retype(to: PageType): Promise<{ properties: PageProperties; links: LinkMap }>;
  /** The body route's answer, `{ bodyRev, links }`, as it came, since the editor reads it itself. `req` is as built when its turn came. */
  saveBody(req: SaveRequest, signal?: AbortSignal): Promise<unknown>;
};

/** A body save that never went: the store ended, or the editor gave up waiting. The editor counts it as no answer. */
function noAnswer(): ApiError {
  return new ApiError(0, "network", null);
}

/** A body save dropped because the page can no longer be written, refused as the route would refuse it, for the reason the page shows. */
function cannotWrite(state: PageState): ApiError {
  if (state.server?.trashed) return new ApiError(409, "page_in_trash", null);
  if (state.membership.archived) return new ApiError(409, "campaign_archived", null);
  return new ApiError(403, "read_only", null);
}

/** An editor's body save waiting on the store: how to settle it, and whether its own signal took it out of the queue. */
type BodyAsk = { resolve: (answer: unknown) => void; reject: (error: unknown) => void; signal: AbortSignal | undefined; aborted: boolean };

export type PageStoreDeps = {
  transport: PageTransport;
  /** The sign-in this device is on now (session.ts). */
  generation: () => number;
  /** Runs `run` after `ms`, answering a way to cancel it. */
  schedule: (run: () => void, ms: number) => () => void;
  /** A `401 no_session` under the sign-in `since`. */
  signedOut: (since: number) => void;
  /** Asks for the campaign again: its counts after **Change type**, or its state after a refusal that says it moved on. */
  retry: () => void;
  /**
   * The store of this page's last screen, closed with a write still queued
   * or out (`drainingStore()`). This store sends nothing until that one has
   * ended, so the page's writes stay one at a time across a close and a
   * reopen and its first read sees them (M3B-ASTRA-16, OPUS-19). A closed
   * store with only a read out is not waited for, since its answer changes
   * nothing (OPUS-23).
   */
  after?: PageStore | null;
};

/**
 * Runs pageState.ts's reducer for one open page: it sends one request at a
 * time, the one `nextToSend()` names, feeds each answer back, and keeps the
 * title's pause. When its screen closes it sends the writes left and then
 * ends (D-261202-33). Before each send it checks that the sign-in it began
 * under is still this tab's, and each request names the session it began
 * under, which the server checks against the cookie, so nothing queued
 * under one account goes out under the next, from this tab or another
 * (M3B-ASTRA-06, M3B-SEC-02, D-261202-34). A store made while the page's
 * last closed store still sends waits for it to end (M3B-ASTRA-16).
 */
export class PageStore {
  #state: PageState;
  readonly #deps: PageStoreDeps;
  readonly #since: number;
  readonly #listeners = new Set<() => void>();
  #cancelTitle: (() => void) | null = null;
  /** **Change type** callers, by op ID, told whether the type changed. */
  readonly #typeWaiters = new Map<number, (changed: boolean) => void>();
  /** Whether the store before this one still has writes to send. */
  #waiting = false;
  /** The editor's reads, by op ID, told the page as it shows once the read answers, or null. */
  readonly #readWaiters = new Map<number, Array<(page: Page | null) => void>>();
  /** The editor's body saves, by the number each call took. */
  readonly #bodyAsks = new Map<number, BodyAsk>();
  #asks = 0;
  /** What runs as the store starts to close: the editor's hand-over of its last save. */
  readonly #beforeClose = new Set<() => void>();

  constructor(membership: Membership, deps: PageStoreDeps) {
    this.#deps = deps;
    this.#since = deps.generation();
    this.#state = initialPage(membership);
    const before = deps.after;
    if (before && !before.snapshot().ended) {
      this.#waiting = true;
      const stop = before.subscribe(() => {
        if (!before.snapshot().ended) return;
        stop();
        this.#waiting = false;
        this.#pump();
      });
    }
    this.#pump();
  }

  readonly snapshot = (): PageState => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Whether this store may still act: not ended, and the sign-in it began under is still this device's. */
  #live(): boolean {
    if (this.#state.ended) return false;
    if (this.#deps.generation() === this.#since) return true;
    this.end();
    return false;
  }

  dispatch(event: PageEvent): void {
    if (!this.#live()) return;
    this.#set(reducePage(this.#state, event));
    if (event.type === "type" && event.key === TITLE) {
      this.#cancelTitle?.();
      this.#cancelTitle = this.#deps.schedule(() => this.dispatch({ type: "submit", key: TITLE }), TITLE_PAUSE_MS);
    }
    if (event.type === "submit" && event.key === TITLE) {
      this.#cancelTitle?.();
      this.#cancelTitle = null;
    }
    this.#pump();
  }

  /** **Change type**: true once the page is the new type, false when it was refused or dropped. */
  changeType(to: PageType): Promise<boolean> {
    const before = this.#state.next;
    this.dispatch({ type: "changeType", to });
    const op = [...this.#state.sent, ...this.#state.queue].find((o) => o.kind === "type" && o.id > before);
    if (op === undefined) return Promise.resolve(false);
    return new Promise((resolve) => this.#typeWaiters.set(op.id, resolve));
  }

  /**
   * The screen closed: each typed draft that parses is submitted, as a blur
   * would, the title's pause is cancelled, and the writes left go one at a
   * time, without reads, before the store ends (D-261202-33). The editor
   * hands over its last body save first (`beforeClose`), so it goes with
   * them.
   */
  close(): void {
    if (this.#state.ended || this.#state.closing) return;
    for (const run of [...this.#beforeClose]) run();
    this.#beforeClose.clear();
    if (this.#state.ended) return;
    this.#cancelTitle?.();
    this.#cancelTitle = null;
    this.#set(reducePage(this.#state, { type: "close" }));
    this.#pump();
  }

  /**
   * Runs `run` as the store starts to close, before it decides what is
   * left to send. The page's screen closes its store before the editor
   * inside it closes, as React cleans up a parent before its children, so
   * this is how the editor's last body save joins the writes the store
   * sends on close rather than finding it ended. Answers how to stop.
   */
  beforeClose(run: () => void): () => void {
    this.#beforeClose.add(run);
    return () => this.#beforeClose.delete(run);
  }

  /**
   * The editor's body save (section 5.5), one more write in the page's
   * queue. It settles as the route's request would: with its answer or its
   * error, refused as the route would when the page can no longer be
   * written (`page_in_trash`, `campaign_archived` or `read_only`),
   * and with no answer when the store ended or `signal` aborted it before
   * it went. `follows`, the save in flight a closing editor's last edits
   * came after, gives this one that save's revision as its base once it is
   * stored (D-261202-33).
   */
  saveBody(req: SaveRequest, signal?: AbortSignal, follows: SaveRequest | null = null): Promise<unknown> {
    if (!this.#live()) return Promise.reject(noAnswer());
    const ask = ++this.#asks;
    return new Promise((resolve, reject) => {
      const entry: BodyAsk = { resolve, reject, signal, aborted: false };
      this.#bodyAsks.set(ask, entry);
      signal?.addEventListener(
        "abort",
        () => {
          const op = this.#state.queue.find((o) => o.kind === "body" && o.ask === ask);
          if (op === undefined) return;
          entry.aborted = true;
          this.#set(reducePage(this.#state, { type: "skip", id: op.id }));
          this.#settleWaiters();
        },
        { once: true },
      );
      this.dispatch({ type: "saveBody", req, ask, ...(follows === null ? {} : { follows: follows.saveId }) });
      // A page that cannot be written queues nothing, and this refuses at once.
      this.#settleWaiters();
    });
  }

  /** Reads the page in its turn, for the editor's **Edit here** and **Use the newer page**: the page as it shows once the read answers, or null. */
  readNow(): Promise<Page | null> {
    if (!this.#live()) return Promise.resolve(null);
    this.dispatch({ type: "read" });
    const op = [...this.#state.sent, ...this.#state.queue].filter((o) => o.kind === "read" && o.check === undefined).at(-1);
    if (op === undefined) return Promise.resolve(null);
    return new Promise((resolve) => this.#readWaiters.set(op.id, [...(this.#readWaiters.get(op.id) ?? []), resolve]));
  }

  /** Ends the store: nothing more is sent, and no answer changes it. */
  end(): void {
    if (this.#state.ended) return;
    this.#cancelTitle?.();
    this.#cancelTitle = null;
    this.#set(reducePage(this.#state, { type: "end" }));
    this.#settleWaiters();
  }

  #set(next: PageState): void {
    if (next === this.#state) return;
    this.#state = next;
    if (next.ended) {
      this.#cancelTitle?.();
      this.#cancelTitle = null;
    }
    for (const listener of this.#listeners) listener();
    // An answer that ends the store, `409 session_changed`, leaves nothing for the editor to wait on.
    if (next.ended) this.#settleWaiters();
  }

  /** A **Change type**, a read or a body save whose op left the queue without an answer was dropped. */
  #settleWaiters(): void {
    const waiting = (id: number) => this.#state.sent.some((o) => o.id === id) || this.#state.queue.some((o) => o.id === id);
    for (const [id, resolve] of this.#typeWaiters) {
      if (waiting(id)) continue;
      this.#typeWaiters.delete(id);
      resolve(false);
    }
    for (const [id, resolvers] of this.#readWaiters) {
      if (waiting(id)) continue;
      this.#readWaiters.delete(id);
      for (const resolve of resolvers) resolve(null);
    }
    // A save on its way when the store ends settles now too: the editor has closed or its sign-in has ended.
    const asked = new Set([...this.#state.sent, ...this.#state.queue].flatMap((o) => (o.kind === "body" ? [o.ask] : [])));
    for (const [ask, entry] of this.#bodyAsks) {
      if (asked.has(ask)) continue;
      this.#bodyAsks.delete(ask);
      entry.reject(entry.aborted || this.#state.ended ? noAnswer() : cannotWrite(this.#state));
    }
  }

  /** Sends a body save, settling the editor's call with the route's own answer, and answers the queue with what it means for the page. */
  #sendBody(request: Extract<ReturnType<typeof requestOf>, { kind: "body" }>): Promise<Outcome> {
    const { req, ask } = request;
    const raw = this.#deps.transport.saveBody(req, this.#bodyAsks.get(ask)?.signal);
    const settle = (done: (entry: BodyAsk) => void) => {
      const entry = this.#bodyAsks.get(ask);
      this.#bodyAsks.delete(ask);
      if (entry !== undefined) done(entry);
    };
    raw.then(
      (answer) => settle((entry) => entry.resolve(answer)),
      (error: unknown) => settle((entry) => entry.reject(error)),
    );
    return raw.then((answer): Outcome => {
      const { bodyRev, links } = (answer ?? {}) as { bodyRev?: unknown; links?: LinkMap };
      // An answer without a revision is no answer the page can take, as the editor counts it too.
      return typeof bodyRev === "number" ? { bodySaved: { body: req.doc, bodyRev }, links: links ?? {} } : { error: new Error("a body save's answer without a revision") };
    });
  }

  #pump(): void {
    for (;;) {
      if (!this.#live()) return;
      if (this.#waiting) break;
      const op = nextToSend(this.#state);
      if (op === null) break;
      const request = requestOf(this.#state, op);
      if (request === null) {
        this.#set(reducePage(this.#state, { type: "skip", id: op.id }));
        continue;
      }
      this.#set(reducePage(this.#state, { type: "sending", id: op.id }));
      const { transport } = this.#deps;
      const sent: Promise<Outcome> =
        request.kind === "read"
          ? transport.read().then((page) => ({ page }))
          : request.kind === "write"
            ? transport.write(request.body)
            : request.kind === "body"
              ? this.#sendBody(request)
              : transport.retype(request.to).then(({ properties, links }) => ({ properties, links }));
      sent.then(
        (outcome) => this.#answer(op, outcome),
        (error: unknown) => this.#answer(op, { error }),
      );
    }
    // A closed screen's store ends once its last write is answered.
    if (this.#state.closing && this.#state.sent.length === 0 && nextToSend(this.#state) === null) this.end();
    this.#settleWaiters();
  }

  #answer(op: Op, outcome: Outcome): void {
    if (!this.#live()) return;
    if ("error" in outcome && outcome.error instanceof ApiError && outcome.error.code === "no_session") {
      this.#deps.signedOut(this.#since);
      this.end();
      return;
    }
    this.#set(reducePage(this.#state, { type: "answer", id: op.id, outcome }));
    const readers = this.#readWaiters.get(op.id);
    if (readers !== undefined) {
      this.#readWaiters.delete(op.id);
      const page = "page" in outcome ? shownPage(this.#state) : null;
      for (const resolve of readers) resolve(page);
    }
    if (op.kind === "type") {
      const changed = !("error" in outcome);
      this.#typeWaiters.get(op.id)?.(changed);
      this.#typeWaiters.delete(op.id);
      // The index counts each type's pages, and this one just moved.
      if (changed) this.#deps.retry();
    }
    if ("error" in outcome && op.kind !== "read" && movedOn(outcome.error)) this.#deps.retry();
    this.#pump();
  }
}

/** Stores whose screen closed with writes left, by sign-in, campaign and page, which the page's next store waits for. */
const draining = new Map<string, PageStore>();

/** The store a page's next screen waits for, by `key`: the last one closed with writes still to send (M3B-ASTRA-16). */
export function drainingStore(key: string): PageStore | null {
  return draining.get(key) ?? null;
}

/** Whether `state` still has a write, a type change or a names edit, queued or out. */
function writing(state: PageState): boolean {
  return [...state.sent, ...state.queue].some((op) => op.kind !== "read");
}

/**
 * Closes `store` as its screen goes, and keeps it as `key`'s draining store
 * while it still has a write queued or out. A store that ends at once, as
 * one still waiting for an earlier store does, or that has only a read
 * out, leaves an earlier one in place, so a later screen still waits for
 * that (OPUS-23).
 */
export function closeStore(key: string, store: PageStore): void {
  store.close();
  if (store.snapshot().ended || !writing(store.snapshot())) return;
  draining.set(key, store);
  const stop = store.subscribe(() => {
    const state = store.snapshot();
    if (!state.ended && writing(state)) return;
    stop();
    if (draining.get(key) === store) draining.delete(key);
  });
}

/**
 * The store of the page `pageId` while its screen is open: made when the
 * screen mounts, closed when it unmounts, told each change of the
 * account's role and the campaign's archive, and asked to read again when
 * the tab is shown again. A store reopened while the last one for the page
 * still sends waits for it. Null until the first effect has run.
 */
export function usePageStore(campaignId: string, pageId: string, membership: Membership, retry: () => void): { store: PageStore | null; state: PageState | null } {
  const [store, setStore] = useState<PageStore | null>(null);
  const latest = useRef({ membership, retry });
  latest.current = { membership, retry };

  useEffect(() => {
    // The session this screen starts under, named on each of its requests, which the server holds it to (D-261202-34).
    const session = screenSession();
    const key = `${sessionGeneration()}:${campaignId}:${pageId}`;
    const made = new PageStore(latest.current.membership, {
      transport: {
        read: () => session.run((id) => getPage(id, campaignId, pageId)),
        write: (body) => session.run((id) => setPageProperties(id, campaignId, pageId, body)),
        retype: (to) => session.run((id) => changePageType(id, campaignId, pageId, to)),
        saveBody: (req, signal) => session.run((id) => savePageBody(id, campaignId, pageId, req, signal)),
      },
      generation: sessionGeneration,
      schedule: (run, ms) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      },
      signedOut,
      retry: () => latest.current.retry(),
      after: drainingStore(key),
    });
    setStore(made);
    const again = () => {
      if (document.visibilityState === "visible") made.dispatch({ type: "read" });
    };
    document.addEventListener("visibilitychange", again);
    return () => {
      document.removeEventListener("visibilitychange", again);
      closeStore(key, made);
    };
  }, [campaignId, pageId]);

  useEffect(() => store?.dispatch({ type: "membership", role: membership.role, archived: membership.archived }), [store, membership.role, membership.archived]);

  const state = useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.snapshot ?? noState);
  return { store, state };
}

function noSubscribe(): () => void {
  return () => {};
}

function noState(): null {
  return null;
}

