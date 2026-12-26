import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { AudienceIds, LinkMap, Page, PageProperties, PropertiesInput } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { ApiError, changePageType, getPage, savePageBody, setPageProperties } from "./api.ts";
import { idsOf, sameAudience } from "./audienceIds.ts";
import { RETRY_LATER_MS, RETRY_STEPS_MS, type SaveRequest } from "./autosave.ts";
import { device, onCopies, useWaitingNames } from "./device.ts";
import { sentBetween, type CopyDrafts, type CopyProps, type Edits as DeviceEdits } from "./deviceStore.ts";
import { dmAnswer, fenceNow, forgetCopies, forgetDmCopies, stands, type Fence } from "./fence.ts";
import { alongOf, itemKey, type Own } from "./goesAlong.ts";
import { dropTyped, keepTyped, pageKey, recordedTyped, typedLeft } from "./keptTyped.ts";
import { CopyEnded, editable, heldNameOf, initialPage, movedOn, namesUnread, nextToSend, partsOf, reducePage, requestOf, shownPage, supersededBy, TakenOut, textsLeft, TITLE, typedOf, type Membership, type Op, type Outcome, type PageEvent, type PageState, type PropertiesAnswer } from "./pageState.ts";
import { provesNothing, saveFailure } from "./saveOutcome.ts";
import type { StoredRead } from "./secretDeletes.ts";
import { editsIn, keysOf, latestOf, newEdit, seenIn, takenFrom, textsIn, upTo, withoutEdits, withoutTyped, type Edit, type Edits, type Held, type Typed } from "./typedEdits.ts";
import { linkCalls, type LinkCalls } from "./linkCalls.ts";
import { onTakenOver, screenSession, signInTakenOver, type ScreenSession } from "./pageSession.ts";
import { held, onPreviewChange, onReleased, viewerRead } from "./preview.ts";
import { onShown } from "./readsAgain.ts";
import { accountId, onNewSignIn, sessionGeneration, sessionState, signedOut, useSession } from "./session.ts";

/** The title saves 1 second after typing stops, as well as on Enter and on blur (docs/design/m3-pages.md, section 5.3). */
export const TITLE_PAUSE_MS = 1_000;

/** How long **Duplicate** and a widening wait for the page's last writes, the bound a closing editor waits for its last save. */
export const SETTLE_MS = 10_000;

/** How long a delete, and the page's next screen, wait for its last writes, as a closing editor waits for its last save. */
export const CLOSE_BOUND_MS = 10_000;

/** The page's four routes, as the store calls them. The model test gives its own. */
export type PageTransport = {
  /**
   * `shown` says the page shows already, so an answer that never comes is
   * given up as a write's is, for the writes behind it. `signal` ends a
   * read let go (`readAgain()`), whose late answer would sign out, delete
   * copies or end texts by what was so before the read that took its place.
   */
  read(shown: boolean, signal: AbortSignal): Promise<Page>;
  /** `signal` aborts a copy's properties sent again once the copy is let go, before or while the request goes. */
  write(body: PropertiesInput, signal?: AbortSignal): Promise<PropertiesAnswer>;
  retype(to: PageType): Promise<PropertiesAnswer>;
  /** The body route's answer, `{ bodyRev, links }`, as it came, since the editor reads it itself. `req` is as built when its turn came. */
  saveBody(req: SaveRequest, signal?: AbortSignal): Promise<unknown>;
};

/** One true value among all of a page's: a write gives every part it stores the same time, so the time alone would pass for another part's. */
const partValue = (part: string, valueAt: string) => `${part} ${valueAt}`;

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

/**
 * An editor's body save, a copy's properties, a DM's alias or value only
 * the DMs see, a reveal of an item or a change to the cover, waiting on
 * the store: how to settle it, whether it was taken out of the queue
 * unsent, and for a reveal or a cover how to send it once its turn comes.
 */
type BodyAsk = { resolve: (answer: unknown) => void; reject: (error: unknown) => void; signal: AbortSignal | undefined; aborted: boolean; send?: () => Promise<unknown> };

/**
 * What the page's copy on the device asks of the store while this tab keeps
 * it (docs/design/m3-pages.md, section 5.6): every body save is recorded in
 * the copy, exactly as it goes, before it goes, and none goes when the copy
 * says the sign-in or the page moved on (`false`).
 */
export type CopyHooks = {
  sending: (req: SaveRequest) => Promise<boolean>;
  /** Whether the copy is still its hold's, checked just before its properties go again (M3D-SEC-03). */
  current: () => Promise<boolean>;
};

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
  /** The edit a keystroke or a pick is, made now (`newEdit()` in a page). */
  edit?: () => Edit;
  /**
   * The person wrote the edits `by` while this tab keeps no copy of the
   * page: a copy another hold keeps, as a background send's, loses the
   * older ones of those keys, so they never go over them (M3D-R4-OPUS-2).
   */
  superseded?: (by: Typed) => void;
  /**
   * The server stored the edits `stored`: the page's copy on the device
   * lets go of those very edits, whichever tab holds it by now, as when a
   * save is answered after its editor let the copy go, so they never go
   * again (TWS-04).
   */
  stored?: (stored: Typed) => void;
  /** What this device keeps of the page now, whoever holds it, or null. Unset, as in a preview, nothing. */
  kept?: () => DeviceEdits | null;
  /** The fence a name takes as it is held (`fenceNow()` in a page): its sign-in and epoch (D-261202-43). */
  fence?: () => Fence;
  /**
   * The store of this page's last screen, closed with a write still queued
   * or out (`drainingStore()`). This store sends nothing until that one has
   * ended, so the page's writes stay one at a time across a close and a
   * reopen and its first read sees them (M3B-ASTRA-16, OPUS-19). A closed
   * store with only a read out is not waited for, since its answer changes
   * nothing (OPUS-23). It waits `CLOSE_BOUND_MS` at most, or a request that
   * never ends would keep the page from its reader for good. What is typed
   * here then goes over what that store has not sent yet (`supersede`), and
   * a write it has out names what it goes over, but for the page's own
   * title and its page-wide values, of which the last stored stands.
   */
  after?: PageStore | null;
  /**
   * This tab's memory of what the page's screens hold unsaved of a real
   * name or a value only some read, until the device recorded that very edit
   * (client/lib/keptTyped.ts): what the last screen left, which this one
   * takes up, what this one holds, and the edits the device has recorded or
   * a read shows stored. Unset, as in a preview, nothing.
   */
  typed?: { left: () => CopyDrafts | null; keep: (drafts: CopyDrafts | null, page: { title: string; own: boolean }, ended: boolean) => void; recorded: (edits: ReadonlySet<string>) => void };
  /**
   * Whether writes wait now: true while the tab previews a campaign, when
   * only reads go (docs/design/m4-audiences.md, section 5.4, OPUS-13).
   * Unset, nothing waits.
   */
  held?: () => boolean;
  /** Calls `run` each time writes may go again, answering how to stop, so the writes that waited go then. */
  onReleased?: (run: () => void) => () => void;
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
  /** Titles of the pages that pages fields named here, by page ID. */
  readonly #named = new Map<string, string>();
  /** **Change type** callers, by op ID, told whether the type changed. */
  readonly #typeWaiters = new Map<number, (changed: boolean) => void>();
  /** Whether this store sends nothing yet, as the one before still has writes to send. */
  #waiting = false;
  /** The page's stored secrets as the newest read made for a DM with no preview gave them, and who hears each. */
  #dmRead: StoredRead | null = null;
  readonly #dmReadListeners = new Set<(read: StoredRead) => void>();
  /** Who hears each body save as it leaves the store, as it goes. */
  readonly #bodyListeners = new Set<(req: SaveRequest) => void>();
  /** The editor's reads, by op ID, told the page as it shows once the read answers, or null. */
  readonly #readWaiters = new Map<number, Array<(page: Page | null) => void>>();
  /** The editor's body saves, by the number each call took. */
  readonly #bodyAsks = new Map<number, BodyAsk>();
  /** The true values this screen's own writes stored, each by `partValue()` (`wrote()`). */
  readonly #wrote = new Set<string>();
  #asks = 0;
  /** What runs as the store starts to close: the editor's hand-over of its last save. */
  readonly #beforeClose = new Set<() => void>();
  /** The page's copy on the device, while this tab keeps it. */
  #copy: CopyHooks | null = null;
  /** Aborted as the copy is let go, or the store ends, so a copy's properties sent again never leave after (M3D-ASTRA-13). */
  #copyAbort = new AbortController();
  /** Ends the read that went last. */
  #readAbort = new AbortController();
  /** The next try of the writes held for the connection, and how many tries met no answer in a row (M3D-ASTRA-08). */
  #retryHeld: (() => void) | null = null;
  #heldTries = 0;
  /** Stops hearing that writes may go again, once the store ends. */
  #stopReleased: (() => void) | null = null;

  constructor(membership: Membership, deps: PageStoreDeps) {
    this.#deps = deps;
    this.#since = deps.generation();
    this.#keptSeen = deps.kept?.() ?? null;
    this.#state = initialPage(membership, textsIn(this.#keptSeen?.props ?? {}));
    this.#stopReleased = deps.onReleased?.(() => this.#pump()) ?? null;
    const before = deps.after;
    if (before && !before.snapshot().ended) {
      this.#waiting = true;
      const goes = () => {
        this.#waiting = false;
        this.#pump();
      };
      const cancel = deps.schedule(goes, CLOSE_BOUND_MS);
      const stop = before.subscribe(() => {
        if (!before.snapshot().ended) return;
        stop();
        cancel();
        // What this screen read once it waited no longer may be from before that store's last write.
        if (this.#waiting) goes();
        else this.dispatch({ type: "read" });
      });
    }
    this.#pump();
  }

  readonly snapshot = (): PageState => this.#state;

  readonly #superseded = new Set<(by: Typed) => void>();
  /** The fence the held name was held under, while there is one. */
  #heldFence: Fence | null = null;
  /** Stops hearing this tab's epoch go, which the store listens for while it holds a name. */
  #stopLost: (() => void) | null = null;
  /** Tells `listener` the edits the person submits, which go over older ones of a copy sent again (M3D-ASTRA-10). */
  onSuperseded(listener: (by: Typed) => void): () => void {
    this.#superseded.add(listener);
    return () => this.#superseded.delete(listener);
  }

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

  /** The last edit of each key another tab of this device took out of the page's copy: neither it nor any before it goes from here, or into the copy again. */
  #gone: Typed = {};

  #isGone(typed: Typed): boolean {
    return Object.entries(typed).some(([key, edit]) => upTo(this.#gone)(key, edit));
  }

  /** `held` without what another tab took out of the copy, which a write of this screen's own may still be out with. */
  stillOurs<H extends Held>(held: H): H {
    return withoutTyped(held, upTo(this.#gone));
  }

  /** Another tab of this device took `edits` out of the page's copy this tab keeps: stored, or gone over by a later one. */
  takenOut(edits: Typed): void {
    this.#gone = latestOf(this.#gone, edits);
    this.dispatch({ type: "takenOut", edits });
    this.#settleWaiters();
  }

  /** The edits the page's copy on the device holds, as this tab last wrote or found them there. */
  #inCopy: Edits = [];

  /** The device took a write of the page's copy, which holds the edits `written` from then on. */
  inCopy(written: Edits): void {
    this.#inCopy = written;
    this.#tellTyped();
    // One it recorded only once this screen was closed and told no more.
    this.#deps.typed?.recorded(this.#recorded());
  }

  /**
   * The page's copy is this tab's again, as `there`. What this screen left
   * in it and still shows, as a value the server refused, goes when it is
   * not there any more.
   */
  copyTaken(there: Held): void {
    const gone = takenFrom(this.#inCopy, there);
    this.#inCopy = editsIn(there);
    if (Object.keys(gone).length > 0) this.takenOut(gone);
  }

  /** The edit made now, each keystroke's its own. */
  #edit(): Edit {
    return (this.#deps.edit ?? newEdit)();
  }

  dispatch(event: PageEvent): void {
    if (!this.#live()) return;
    this.#reduce((event.type === "type" || event.type === "choose") && event.edit === undefined ? { ...event, edit: this.#edit() } : event);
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

  /**
   * **Try again** under a read of this page that failed. A press lets go of
   * a read that hangs, as one that met no answer, so its own goes at once
   * (WORDS-OPUS-10), and ends its request, so nothing hears what it says
   * late (WORDS-10). `byItself`, that one's answer is waited for.
   */
  readAgain(byItself: boolean): void {
    const hangs = this.#state.sent.find((op) => op.kind === "read");
    if (byItself && hangs !== undefined) return;
    this.dispatch({ type: "read", byItself });
    if (hangs === undefined) return;
    this.#readAbort.abort();
    this.#answer(hangs, { error: new ApiError(0, "network", null) });
  }

  /**
   * The tab is shown again, and the page is read again. Where its Other
   * names wait for a read that failed, that is the one **Try again** under
   * them makes by itself, and as that one never before the time the server
   * named (WORDS-07). It goes from here, since a phone's Details may never
   * have been opened to show the button.
   */
  shownAgain(): void {
    const failed = namesUnread(this.#state);
    if (failed === null) this.dispatch({ type: "read" });
    else if (!(failed instanceof ApiError && failed.waits > 0)) this.readAgain(true);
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
    // Through `#reduce`, as what closing submits is newer than a copy's values sent again too (M3D-ASTRA-10).
    this.#reduce({ type: "close" });
    this.#pump();
  }

  /** Applies `event`, and tells the copy's replay the edits it wrote, which its older values never go over. */
  #reduce(event: PageEvent): void {
    if (event.type === "audience" && event.item !== undefined) this.#gave.set(itemKey(event.item), idsOf(event.audience));
    const before = this.#state;
    this.#step(event);
    const superseded = supersededBy(event, before, this.#state);
    if (Object.keys(superseded).length === 0) return;
    for (const listener of [...this.#superseded]) listener(superseded);
    this.#deps.after?.dispatch({ type: "supersede", by: superseded });
    // A copy another of this device's hold of the page keeps, as a background send's, loses them too (M3D-R4-OPUS-2).
    if (!this.#state.keeps) this.#deps.superseded?.(superseded);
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

  /** What sends the editor's last body edits at once, as the editor registers it, for **Duplicate** (`settle()`). */
  readonly #beforeCopy = new Set<() => Promise<boolean>>();

  /**
   * Runs `finish` when the page is about to be copied, so the editor sends
   * its last edits at once rather than after its pause. `finish` answers
   * whether the editor's body is stored. Answers how to stop.
   */
  beforeCopy(finish: () => Promise<boolean>): () => void {
    this.#beforeCopy.add(finish);
    return () => this.#beforeCopy.delete(finish);
  }

  /**
   * Whether the page holds a change the server has not stored, for
   * **Reload**'s question (client/live/reload.ts): a write queued, out or
   * held for the connection, or a title, field or Other name typed,
   * waiting or refused with its words (`stored()`). A refused type or names
   * write is not counted, since the screen shows the server's again.
   */
  unsaved(): boolean {
    return writing(this.#state) || !stored(this.#state, new Set());
  }

  /**
   * Sends the page's last writes before **Duplicate** copies it, so the
   * copy holds what its writer last typed, as **Delete page** sends them
   * before it moves the page (docs/design/m4-audiences.md, section 5.6,
   * D-261202-33), while the screen stays open: the title's pause cut short,
   * the editor's last edits and the writes held for the connection sent at
   * once, then every write queued or out answered. Answers whether all of
   * them are stored (D-261207-11): false when the editor's last save is
   * refused or in conflict, when a write is refused or keeps its error, or
   * when one is still unsent after 10 seconds, the bound a closing editor
   * waits for its last save. The copy is then not made, since it would
   * hold older text than the screen shows.
   */
  settle(): Promise<boolean> {
    if (!this.#live()) return Promise.resolve(false);
    if (this.#cancelTitle !== null) this.dispatch({ type: "submit", key: TITLE });
    if (this.#state.held.length > 0) this.resend();
    return new Promise((resolve) => {
      let done = false;
      /** The kinds of write waited on, so a type or names refusal from before the copy was asked for never refuses it. */
      const waited = new Set<Op["kind"]>();
      /** Whether every `beforeCopy` hook answered true, once all have answered. */
      let hooks: boolean | null = null;
      /** Whether the store ended with writes left, which it drops unsent, as a closed screen's store does with writes it can no longer send. */
      let dropped = false;
      let seen = this.#state;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        cancel();
        stop();
        resolve(ok && !dropped && stored(this.#state, waited));
      };
      const check = () => {
        const now = this.#state;
        if (now.ended && !seen.ended && writing(seen)) dropped = true;
        seen = now;
        for (const op of [...now.sent, ...now.queue, ...now.held]) waited.add(op.kind);
        if (hooks === false || dropped) finish(false);
        else if (hooks === true && (now.ended || (!writing(now) && now.held.length === 0))) finish(true);
      };
      const stop = this.subscribe(check);
      const cancel = this.#deps.schedule(() => finish(false), SETTLE_MS);
      check();
      void Promise.all([...this.#beforeCopy].map((f) => f().then((ok) => ok === true, () => false))).then((answers) => {
        hooks = answers.every(Boolean);
        check();
      });
    });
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
          if (op?.kind !== "body") return;
          entry.aborted = true;
          this.#step({ type: "skip", id: op.id });
          // A save sent again went once already, so its outcome stays unknown, and the saves behind it never go.
          if (op.again === true) this.#holdFollowers(op.req.saveId);
          this.#settleWaiters();
        },
        { once: true },
      );
      this.dispatch({ type: "saveBody", req, ask, ...(follows === null ? {} : { follows: follows.saveId }) });
      // A page that cannot be written queues nothing, and this refuses at once.
      this.#settleWaiters();
    });
  }

  /**
   * A read of the page answered for a DM, sent with no preview header: its
   * revision and the IDs of the secrets it stores, the one source of the
   * editor's stored secrets beside its saves' answers
   * (client/lib/secretDeletes.ts, docs/design/m4-audiences.md, section 5.9).
   * A read older than one heard already changes nothing.
   */
  heardDmRead(read: StoredRead): void {
    if (this.#dmRead !== null && read.rev < this.#dmRead.rev) return;
    this.#dmRead = read;
    for (const listener of [...this.#dmReadListeners]) listener(read);
  }

  /** The newest read heard by `heardDmRead()`, or null. */
  dmRead(): StoredRead | null {
    return this.#dmRead;
  }

  /** Calls `heard` with each read `heardDmRead()` takes. Answers how to stop. */
  onDmRead(heard: (read: StoredRead) => void): () => void {
    this.#dmReadListeners.add(heard);
    return () => this.#dmReadListeners.delete(heard);
  }

  /**
   * Calls `going` with each body save as it leaves the store, just before
   * its request, as it goes: a closing page's last edits from the revision
   * the save they follow was stored as (`followUp()` in pageState.ts), so
   * the editor's deletions know the base each save went from
   * (client/lib/secretDeletes.ts). Answers how to stop.
   */
  onBodySending(going: (req: SaveRequest) => void): () => void {
    this.#bodyListeners.add(going);
    return () => this.#bodyListeners.delete(going);
  }

  /** What the device kept of the page at the last look, and the last op there was as something of it was sent. */
  #keptSeen: DeviceEdits | null;
  #behindFrom: number | null = null;

  /**
   * The copies on this device changed. While this screen does not hold the
   * page's own, a part of it that went was sent by whoever does, this tab's
   * sender or another tab, so the page as read until now may lack it.
   */
  copiesChanged(): void {
    const before = this.#keptSeen;
    this.#keptSeen = this.#deps.kept?.() ?? null;
    if (!this.#state.keeps && sentBetween(before, this.#keptSeen)) this.#behindFrom = this.#state.next;
  }

  /**
   * Whether this device sent something of the page since the last read this
   * screen has began. An editor that started on that read would show the
   * page without the person's own last words, call it Saved, and meet them
   * as somebody else's change (PLAY-1).
   */
  behind(): boolean {
    // Asked again here, as another tab's change may not have been told yet.
    this.copiesChanged();
    return this.#behindFrom !== null;
  }

  /** Reads the page in its turn, for the editor's **Edit here** and **Use the newer page**: the page as it shows once the read answers, or null. */
  readNow(): Promise<Page | null> {
    if (!this.#live()) return Promise.resolve(null);
    this.dispatch({ type: "read" });
    const op = [...this.#state.sent, ...this.#state.queue].filter((o) => o.kind === "read" && o.check === undefined).at(-1);
    if (op === undefined) return Promise.resolve(null);
    return new Promise((resolve) => this.#readWaiters.set(op.id, [...(this.#readWaiters.get(op.id) ?? []), resolve]));
  }

  /**
   * Resolves once no title, name or field is out or next to go, and a
   * closed store has ended, so a copy closed then has heard every answer it
   * can: a page that turned read only sends nothing more, but the write out
   * then may still be stored (TWS-02). At most 10 seconds, as a closing
   * editor waits for its last save. A title or a typed field stored later
   * leaves the device's record instead (`stored`), and any other stays.
   */
  propertiesAnswered(): Promise<void> {
    const waiting = () => {
      const state = this.#state;
      if (state.ended) return false;
      return state.closing || [...state.sent, nextToSend(state)].some((op) => op !== null && ["set", "names", "props"].includes(op.kind));
    };
    if (!waiting()) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(bound);
        stop();
        resolve();
      };
      const bound = setTimeout(done, 10_000);
      const stop = this.subscribe(() => {
        if (!waiting()) done();
      });
    });
  }

  /**
   * This tab keeps the page's copy on the device, or lets it go: while it
   * does, every body save is recorded in the copy before it goes, and a
   * property write that met no answer waits for the connection rather
   * than being refused (section 5.6).
   */
  keepCopies(hooks: CopyHooks | null): void {
    if (hooks === null && this.#copy !== null) {
      this.#copyAbort.abort();
      this.#copyAbort = new AbortController();
    }
    this.#copy = hooks;
    this.dispatch({ type: "keep", on: hooks !== null, recorded: this.#recorded() });
    // Letting the copy go takes its held writes and its properties sent again out of the queue, which settle now.
    this.#settleWaiters();
  }

  /** The connection came back or the tab was shown again: writes held for it go again. */
  resend(): void {
    if (this.#state.closing) return;
    this.#retryHeld?.();
    this.#retryHeld = null;
    this.dispatch({ type: "resend" });
  }

  /** The page-wide name of a page a pages field named here, so a copy holding the change can keep it as text (B5-OPUS-16). */
  nameTarget(pageId: string, title: string): void {
    this.#named.set(pageId.toLowerCase(), title);
  }

  /** The title a pages field named a page by here, or null. */
  targetTitle(pageId: string): string | null {
    return this.#named.get(pageId.toLowerCase()) ?? null;
  }

  /**
   * The title and fields `input` names, sent as one write in the page's
   * queue, settling with the route's answer or its error, as `saveBody()`
   * does: the person's own, as a pages field's pick, newer than any waiting,
   * or with `again` a device copy's, sent again. `again.names` sends the
   * intended Other names with them, which the copy's list joined
   * (`adoptNames`), and `again.stored` hears that they were stored before
   * this store takes the answer, and so before a closed one ends, when a
   * promise would tell the copy too late (TYP-OPUS-1). One left with
   * nothing to send settles as stored.
   */
  sendProperties(input: CopyProps, again?: { names: boolean; stored: () => void }): Promise<{ properties: PageProperties; links: LinkMap } | undefined> {
    if (!this.#live()) return Promise.reject(noAnswer());
    const ask = ++this.#asks;
    return new Promise((resolve, reject) => {
      const stored = (answer: unknown) => {
        again?.stored();
        resolve(answer as { properties: PageProperties; links: LinkMap } | undefined);
      };
      const edits = again === undefined ? { typed: Object.fromEntries(keysOf(input).map((key) => [key, this.#edit()])) } : {};
      // A pick another tab went over since is no refusal to say.
      const over = () => again === undefined && this.#isGone(edits.typed ?? {});
      this.#bodyAsks.set(ask, { resolve: stored, reject: (error) => (over() ? stored(undefined) : reject(error)), signal: undefined, aborted: false });
      this.dispatch({ type: "sendProps", input: { ...input, ...edits }, ask, ...(again === undefined ? {} : { again: true, names: again.names }) });
      this.#settleWaiters();
    });
  }

  /**
   * A DM's alias or value only the DMs see (client/lib/trueValues.ts), in
   * the page's queue as the title and fields go, settling with the route's
   * answer, which the page then shows, or its error. So a read sent before
   * it never answers after it, and nothing on the page shows the value it
   * replaced once it is stored (M4C3-ASTRA-12).
   */
  sendValues(body: PropertiesInput): Promise<PropertiesAnswer> {
    if (!this.#live()) return Promise.reject(noAnswer());
    const ask = ++this.#asks;
    return new Promise((resolve, reject) => {
      this.#bodyAsks.set(ask, { resolve: (answer) => resolve(answer as PropertiesAnswer), reject, signal: undefined, aborted: false });
      this.dispatch({ type: "sendValues", body, ask });
      this.#settleWaiters();
    });
  }

  /**
   * A DM's reveal or hide of one of the page's items (client/lib/reveals.ts),
   * sent by `send` when its turn in the page's queue comes, as an alias's or
   * a value's write goes, settling with the audience route's answer or its
   * error. So a read sent before it never answers after it, and nothing on
   * the page shows the audience the item had once the change is stored. The
   * route answers the item's audience alone, which the caller shows
   * (`audience`), with a read of the page after it, in the same queue.
   */
  sendReveal<T>(send: () => Promise<T>): Promise<T> {
    if (!this.#live()) return Promise.reject(noAnswer());
    const ask = ++this.#asks;
    return new Promise((resolve, reject) => {
      this.#bodyAsks.set(ask, { resolve: (answer) => resolve(answer as T), reject, signal: undefined, aborted: false, send });
      this.dispatch({ type: "sendReveal", ask });
      this.#settleWaiters();
    });
  }

  /**
   * A writer's set, move, description or removal of the page's cover, or
   * its **Undo** (client/lib/covers.ts), sent by `send` in its turn in the
   * page's queue as a reveal goes, settling with the cover route's answer
   * or its error. So a read sent before it never answers after it, and the
   * header never shows the cover a change replaced once the change is
   * stored, as a read out when **Undo** answered would. The caller shows
   * the answer's cover and reads the page again, in the same queue.
   */
  sendCover<T>(send: () => Promise<T>): Promise<T> {
    return this.sendReveal(send);
  }

  /**
   * Whether a part's true value was written on this screen, by which value
   * it is (`TrueValuePart.valueAt`): the DM typed it here, so it is no
   * surprise to a reveal that waited for it (`SharingDeps.wrote`). A real
   * name typed here beside a cover that another DM gave it since is none,
   * as nobody here had seen that cover.
   */
  wrote(part: string, valueAt: string): boolean {
    return this.#wrote.has(partValue(part, valueAt));
  }

  /** What this screen did itself, for what it shares (client/lib/goesAlong.ts). */
  readonly own: Own = {
    wrote: (part, valueAt) => this.wrote(part, valueAt),
    unaliased: (valueAt) => this.#unaliased.has(valueAt),
    gave: (item, audience) => {
      const given = this.#gave.get(itemKey(item));
      return given !== undefined && sameAudience(given, audience);
    },
  };
  /** The real names that came back to their page as this screen took the alias away, by which one each was. */
  readonly #unaliased = new Set<string>();
  /** Whom each item was last shown to here, by its key, until a read says that another DM changed it. */
  readonly #gave = new Map<string, AudienceIds>();

  /** A reveal's or a cover's turn: its own request, whose answer settles its caller and changes nothing on the page. */
  #reveal(ask: number): Promise<Outcome> {
    const send = this.#bodyAsks.get(ask)?.send;
    if (send === undefined) return Promise.reject(noAnswer());
    return this.#settled(ask, send()).then((): Outcome => ({ revealed: true }));
  }

  /** Ends the store: nothing more is sent, and no answer changes it. */
  end(): void {
    if (this.#state.ended) return;
    this.#cancelTitle?.();
    this.#cancelTitle = null;
    this.#retryHeld?.();
    this.#retryHeld = null;
    this.#stopReleased?.();
    this.#stopReleased = null;
    this.#copyAbort.abort();
    // The step that ends the store also stops it hearing this tab's epoch (`#hearLost()`).
    this.#step({ type: "end" });
    this.#settleWaiters();
  }

  /**
   * Applies `event`. A held name carries the fence of the sign-in and epoch
   * it was held under, and goes before anything can add it once that fence
   * fell, as this device's copies go then (D-261202-43, M3D-ASTRA-36).
   */
  #step(event: PageEvent): void {
    if (this.#heldFence !== null && !stands(this.#heldFence)) {
      this.#heldFence = null;
      this.#set(reducePage(this.#state, { type: "dropName" }));
    }
    this.#set(reducePage(this.#state, event));
    const draft = this.#state.nameDraft;
    if (draft?.held !== true || draft.submitted) this.#heldFence = null;
    else this.#heldFence ??= (this.#deps.fence ?? fenceNow)();
    this.#hearLost();
  }

  /**
   * A name held before this tab adopted its epoch carries a fence with no
   * epoch part, so the epoch going, as a sign-out the server refused
   * retires it, would leave the name on an open screen. While it holds a
   * name the store hears that loss itself and lets the name go at once
   * (D-261202-44, M3D-R9-OPUS-1). Another tab's sign-out reaches it too,
   * as the loss of the stored epoch this tab last read, though this tab
   * held none (M4-HELD-CROSS-TAB). An ended store hears nothing, whatever
   * its fence says: its state takes no more events, and its fence stays
   * only so `closeStore()` can carry the name to the page's next screen
   * (ASTRA-TAIL-01).
   */
  #hearLost(): void {
    if (this.#heldFence === null || this.#state.ended) {
      this.#stopLost?.();
      this.#stopLost = null;
      return;
    }
    this.#stopLost ??= device().epochs.onLost(() => {
      if (heldNameOf(this.#state) !== null) this.#step({ type: "dropName" });
    });
  }

  /** The fence the held name was held under, which the page's next screen in this tab carries it with. */
  heldFence(): Fence | null {
    return this.#heldFence;
  }

  /** Types `value` as a name carried from the page's last screen here, under the fence it was held under (D-261202-43). */
  carryName(value: string, fence: Fence): void {
    if (!this.#live() || !stands(fence)) return;
    this.#heldFence = fence;
    this.#hearLost();
    this.#step({ type: "carryName", value });
    this.#pump();
  }

  /** Whether this screen took up what the page's last one in this tab left typed. */
  #tookTyped = false;

  /**
   * Types again what the page's last screen in this tab left unsaved, as it
   * was typed there, and saves it, so its field asks where it must
   * (D-261225-15). Only once the page is read, which waits for that screen's
   * store (`after`), so a refusal still on its way is not missed.
   */
  #takeTyped(): void {
    if (this.#tookTyped || this.#state.closing || !editable(this.#state)) return;
    this.#tookTyped = true;
    // That store may still send them, whose answer changes only what these then meet.
    if (this.#deps.after) this.#deps.after.#tookTyped = false;
    const left = this.#deps.typed?.left() ?? null;
    for (const [key, value] of Object.entries(left?.fields ?? {})) {
      // What the person typed here since goes over it.
      if (left === null || this.#state.drafts[key] !== undefined) continue;
      const edit = left.typed?.[key];
      this.dispatch({ type: "type", key, value, ...(edit === undefined ? {} : { edit }), seen: seenIn(left, key) });
      this.dispatch({ type: "submit", key });
    }
    this.#tellTyped();
  }

  /** The IDs of the edits the device said it recorded. */
  #recorded(): ReadonlySet<string> {
    return new Set(this.#inCopy.map(([, { id }]) => id));
  }

  /** Tells this tab's memory what this screen holds that the device has not recorded, once it took up what the last one left there. */
  #tellTyped(): void {
    if (!this.#tookTyped) return;
    const { server, closing, ended } = this.#state;
    // Closed with nothing left to write, it says so once: what a read still out answers is for the page's next screen,
    // which may hold a newer text by then, or have let this one go (NEVER-OPUS-9).
    const done = ended || (closing && !writing(this.#state));
    this.#deps.typed?.keep(textsLeft(this.#state, this.#recorded()), { title: server?.title ?? "", own: server?.audience.kind === "author" }, done);
    if (done) this.#tookTyped = false;
  }

  #set(next: PageState): void {
    if (next === this.#state) return;
    this.#state = next;
    if (next.ended) {
      this.#cancelTitle?.();
      this.#cancelTitle = null;
    }
    this.#tellTyped();
    for (const listener of this.#listeners) listener();
    // An answer that ends the store, `409 session_changed`, leaves nothing for the editor to wait on.
    if (next.ended) this.#settleWaiters();
  }

  /** Settles at once while writes may go, else once they may again (`held()`, `onReleased()`). */
  #released(): Promise<void> {
    const { held, onReleased } = this.#deps;
    if (held === undefined || onReleased === undefined || !held()) return Promise.resolve();
    return new Promise((resolve) => {
      const stop = onReleased(() => {
        stop();
        resolve();
      });
    });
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
    // A copy's properties held for the connection still wait.
    const asked = new Set([...this.#state.sent, ...this.#state.queue, ...this.#state.held].flatMap((o) => (o.kind === "body" || o.kind === "props" || o.kind === "values" || o.kind === "reveal" ? [o.ask] : [])));
    for (const [ask, entry] of this.#bodyAsks) {
      if (asked.has(ask)) continue;
      this.#bodyAsks.delete(ask);
      entry.reject(entry.aborted || this.#state.ended ? noAnswer() : cannotWrite(this.#state));
    }
  }

  /** Sends a body save, settling the editor's call with the route's own answer, and answers the queue with what it means for the page. */
  #sendBody(request: Extract<ReturnType<typeof requestOf>, { kind: "body" }>): Promise<Outcome> {
    const { req, ask } = request;
    const signal = this.#bodyAsks.get(ask)?.signal;
    const copy = this.#copy;
    // The copy records the save as it goes before it goes, so a reload resends it rather than saving its edits again.
    // Checked again after that write, as the copy may have been let go or the store ended while it waited (M3D-ASTRA-13).
    // That write can wait on another tab's hold of the device's copies, so a preview may have started meanwhile, and
    // the save waits for it to end before it checks (M4E-SOL-01).
    const send = () => {
      for (const going of [...this.#bodyListeners]) going(req);
      return this.#deps.transport.saveBody(req, signal);
    };
    const raw =
      copy === null
        ? send()
        : copy.sending(req).then(async (go) => {
            if (go) await this.#released();
            return go && this.#copy === copy && this.#live() ? send() : Promise.reject(noAnswer());
          });
    // A refusal or no answer settles the editor's call in `#answer`, which may send the save again first.
    raw.then(
      (answer) => this.#settleAsk(ask, (entry) => entry.resolve(answer)),
      () => undefined,
    );
    return raw.then((answer): Outcome => {
      const { bodyRev, links, labels } = (answer ?? {}) as { bodyRev?: unknown; links?: LinkMap; labels?: unknown };
      // An answer without a revision is no answer the page can take, as the editor counts it too. A writer's carries the
      // labels that go with its map, which the page takes with it (M4C3-OPUS-14).
      const labelled = typeof labels === "object" && labels !== null && !Array.isArray(labels) ? { labels: labels as Record<string, string> } : {};
      return typeof bodyRev === "number" ? { bodySaved: { body: req.doc, bodyRev }, links: links ?? {}, ...labelled } : { error: new Error("a body save's answer without a revision") };
    });
  }

  /**
   * The copy's writes go only while the copy is still its hold's, as a
   * body save does, checked just before the request under
   * `hoard.storage`: a copy's properties sent again, and every property
   * write made or held while this tab kept the copy. A copy let go
   * meanwhile sends nothing, and one replaced on the same hold is asked in
   * its turn (M3D-ASTRA-13, M3D-ASTRA-22). A copy's properties sent again
   * carry the signal that letting the copy go aborts, as the next copy
   * brings its own. The person's own write, a page picked too, is asked of
   * that copy, since the copy leaves it to this screen (WYS-SOL-16,
   * NEVER-OPUS-3), and once it went it is left to land, as the copy that let
   * it go may not hold it.
   * One of an edit that another tab took out of the copy, as that check
   * hears, never goes.
   */
  async #copyWrite(op: Op, body: PropertiesInput): Promise<{ properties: PageProperties; links: LinkMap }> {
    const again = op.kind === "props" && op.again === true;
    for (;;) {
      const copy = this.#copy;
      const abort = this.#copyAbort;
      if (copy === null || !this.#live()) throw new CopyEnded(this.#recorded());
      const go = await copy.current();
      // As a body save does, it waits out a preview that started while it asked, then checks again (M4E-SOL-01).
      if (go) await this.#released();
      if (this.#copy !== copy && this.#copy !== null && !(again && abort.signal.aborted)) continue;
      if (!go || this.#copy !== copy || abort.signal.aborted || !this.#live()) throw new CopyEnded(this.#recorded());
      if (this.#isGone(typedOf(op))) throw new TakenOut(new Set(Object.values(typedOf(op)).map(({ id }) => id)));
      return this.#deps.transport.write(body, again ? abort.signal : undefined);
    }
  }

  /**
   * A copy's properties settle their sender's call with the route's own
   * answer once stored. A refusal settles it once the queue has taken the
   * answer (`#answer`), since a write that met no answer is held for the
   * connection, and its call waits with it (M3D-ASTRA-04).
   */
  #settled<T>(ask: number | undefined, sent: Promise<T>): Promise<T> {
    if (ask === undefined) return sent;
    sent.then(
      (answer) => this.#settleAsk(ask, (entry) => entry.resolve(answer)),
      () => undefined,
    );
    return sent;
  }

  #settleAsk(ask: number, done: (entry: BodyAsk) => void): void {
    const entry = this.#bodyAsks.get(ask);
    this.#bodyAsks.delete(ask);
    if (entry !== undefined) done(entry);
  }

  #pump(): void {
    for (;;) {
      if (!this.#live()) return;
      const op = nextToSend(this.#state);
      if (op === null || this.#waiting) break;
      // While the tab previews, a write waits in its turn, and the reads behind it with it, until the preview ends: a
      // closed screen's last writes, held ones and a copy's included (OPUS-13). A previewing screen's store sends reads alone.
      if (op.kind !== "read" && this.#deps.held?.() === true) break;
      const request = requestOf(this.#state, op);
      if (request === null) {
        // A copy's write with nothing left to send, as one whose keys the person wrote over, was stored as far as it goes.
        if (op.kind === "props") this.#settleAsk(op.ask, (entry) => entry.resolve(undefined));
        this.#step({ type: "skip", id: op.id });
        continue;
      }
      this.#step({ type: "sending", id: op.id });
      const { transport } = this.#deps;
      const sent: Promise<Outcome> =
        request.kind === "read"
          ? this.#read().then((page) => ({ page }))
          : request.kind === "write"
            ? this.#settled(request.ask, request.ask === undefined && request.copy !== true ? transport.write(request.body) : this.#copyWrite(op, request.body))
            : request.kind === "body"
              ? this.#sendBody(request)
              : request.kind === "values"
                ? this.#settled(request.ask, transport.write(request.body))
                : request.kind === "reveal"
                  ? this.#reveal(request.ask)
                  : transport.retype(request.to).then(({ properties, links, labels }) => ({ properties, links, ...(labels === undefined ? {} : { labels }) }));
      sent.then(
        (outcome) => this.#answer(op, outcome),
        (error: unknown) => this.#answer(op, { error }),
      );
    }
    // A closed screen's store ends once its last write is answered.
    if (this.#state.closing && this.#state.sent.length === 0 && nextToSend(this.#state) === null) this.end();
    this.#settleWaiters();
  }

  #read(): Promise<Page> {
    this.#readAbort = new AbortController();
    return this.#deps.transport.read(this.#state.server !== null, this.#readAbort.signal);
  }

  /** Takes the body saves that follow `saveId` out of the queue unsent: the editor counts them as no answer, and the copy keeps their edits. */
  #holdFollowers(saveId: string): void {
    for (const follower of this.#state.queue) {
      if (follower.kind !== "body" || follower.follows !== saveId) continue;
      const entry = this.#bodyAsks.get(follower.ask);
      if (entry !== undefined) entry.aborted = true;
      this.#state = reducePage(this.#state, { type: "skip", id: follower.id });
    }
  }

  /**
   * Takes every body save still waiting in the queue out unsent, as the
   * editor's copy on the device is let go after its close: the editor
   * counts them as no answer, and their edits stay in the copy, behind the
   * save it records as the last that went, which the page's next editor
   * sends again first. Sent after the copy was let go, they would leave
   * that copy's pending save older than what this tab sent
   * (docs/design/m4-audiences.md, section 5.9).
   */
  holdUnsent(): void {
    if (this.#state.ended) return;
    for (const op of this.#state.queue) {
      if (op.kind !== "body") continue;
      const entry = this.#bodyAsks.get(op.ask);
      if (entry !== undefined) entry.aborted = true;
      this.#step({ type: "skip", id: op.id });
    }
    this.#pump();
  }

  /**
   * Whether a body save that met no answer goes again before the saves
   * handed over behind it: once, unchanged, while its editor still waits on
   * it. A stored first try answers `200` by its save ID, and one not stored
   * lands then or meets the compare-and-set, so the saves behind it build
   * on a known outcome (docs/design/m4-audiences.md, section 5.9).
   */
  #goesAgain(op: Op, error: unknown): boolean {
    if (op.kind !== "body" || op.again === true || this.#state.ended || this.#deps.generation() !== this.#since) return false;
    const entry = this.#bodyAsks.get(op.ask);
    if (entry === undefined || entry.signal?.aborted === true || saveFailure(error).kind !== "temporary") return false;
    return this.#state.queue.some((o) => o.kind === "body" && o.follows === op.req.saveId);
  }

  #answer(op: Op, outcome: Outcome): void {
    const again = "error" in outcome && this.#goesAgain(op, outcome.error);
    // The editor's call settles with the route's own refusal or error, unless the save goes again for it.
    if (op.kind === "body" && "error" in outcome && !again) this.#settleAsk(op.ask, (entry) => entry.reject(outcome.error));
    if (!this.#live()) return;
    // A read let go says nothing any more, not that nobody is signed in either (`readAgain()`).
    if (!this.#state.sent.some((o) => o.id === op.id)) return;
    if ("error" in outcome && outcome.error instanceof ApiError && outcome.error.code === "no_session") {
      this.#deps.signedOut(this.#since);
      this.end();
      return;
    }
    // No save goes from a base while another from that base has an outcome not known (docs/design/m4-audiences.md,
    // section 5.9). So the saves handed over behind a body save that met no answer wait while it goes again first,
    // and stay unsent when that try meets none either, or when a refusal leaves open whether a try of it was stored:
    // the editor counts them as no answer, its text and the copy keep their edits, and the page's next editor sends
    // that save again first.
    if (op.kind === "body" && "error" in outcome) {
      if (again) {
        this.#step({ type: "answer", id: op.id, outcome });
        this.#step({ type: "sendAgain", req: op.req, ask: op.ask });
        this.#pump();
        return;
      }
      const failed = saveFailure(outcome.error);
      if (failed.kind === "temporary" || provesNothing(failed)) this.#holdFollowers(op.req.saveId);
    }
    const heldBefore = this.#state.held.length;
    if ("page" in outcome && this.#behindFrom !== null && op.id > this.#behindFrom) this.#behindFrom = null;
    if ("page" in outcome) {
      const now = new Map(alongOf(outcome.page).map((a) => [itemKey(a.item), a.from]));
      for (const [item, given] of this.#gave) {
        const from = now.get(item);
        if (from === undefined || !sameAudience(from, given)) this.#gave.delete(item);
      }
    }
    if ("properties" in outcome) {
      const { cover } = outcome.properties;
      const sawCover = cover === undefined || JSON.stringify(cover) === JSON.stringify(this.#state.server?.cover);
      const written = partsOf(op).filter((part) => part !== TITLE || sawCover);
      if (op.kind === "values" && op.body.alias === null && op.body.valueAt !== undefined) this.#unaliased.add(op.body.valueAt);
      for (const { part, valueAt } of outcome.properties.values?.parts ?? []) if (written.includes(part)) this.#wrote.add(partValue(part, valueAt));
    }
    this.#step({ type: "answer", id: op.id, outcome });
    // A read that comes once this screen was closed and told no more may show a text of it stored after all (NL-13).
    if ("page" in outcome) this.#deps.typed?.recorded(new Set(Object.values(this.#state.drafts).flatMap(({ state, edit }) => (state === "saved" ? [edit.id] : []))));
    if (!("error" in outcome) && Object.keys(typedOf(op)).length > 0) this.#deps.stored?.(typedOf(op));
    // A copy's properties held for the connection, or queued again after another device changed the Other names they
    // carried (M4-NAMES-BASE), still go, and their call waits for that answer. Queued again, they may be out already,
    // as a listener of the step above can send them.
    if (op.kind === "props" && "error" in outcome && ![...this.#state.held, ...this.#state.queue, ...this.#state.sent].some((o) => o.id === op.id)) this.#settleAsk(op.ask, (entry) => entry.reject(outcome.error));
    if ((op.kind === "values" || op.kind === "reveal") && "error" in outcome) this.#settleAsk(op.ask, (entry) => entry.reject(outcome.error));
    if (!("error" in outcome)) this.#heldTries = 0;
    if (!("error" in outcome) && this.#state.held.length > 0 && !this.#state.closing) this.resend();
    // A write held for the connection tries again on autosave's steps, even while the browser says it is online and
    // the tab stays in view, as after a server that restarted (M3D-ASTRA-08).
    else if (this.#state.held.length > heldBefore && this.#retryHeld === null && !this.#state.closing) {
      const step = RETRY_STEPS_MS[this.#heldTries] ?? RETRY_LATER_MS;
      this.#heldTries++;
      this.#retryHeld = this.#deps.schedule(() => {
        this.#retryHeld = null;
        if (this.#live()) this.resend();
      }, step);
    }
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
    // A DM's alias, value only the DMs see or reveal asks for the campaign again from its own control, which hears its
    // refusal.
    if ("error" in outcome && op.kind !== "read" && op.kind !== "values" && op.kind !== "reveal" && movedOn(outcome.error)) this.#deps.retry();
    this.#takeTyped();
    this.#pump();
  }
}

/** A page's store's key among the closed ones: the sign-in, the campaign and the page. */
/**
 * The stored secrets a page read tells the editor (client/lib/secretDeletes.ts,
 * docs/design/m4-audiences.md, section 5.9): only a read made for a DM, sent
 * with no preview header, at a revision, says which secrets the page
 * stores, as a DM reads every one. A previewed read is the viewer's, and
 * leaves out the secrets they do not read, so it tells nothing
 * (M4C2-SEC-07).
 */
export function dmReadOf(page: Page, previewed: boolean): StoredRead | null {
  if (previewed || !dmAnswer(page) || page.bodyRev === null) return null;
  return { rev: page.bodyRev, ids: (page.secrets ?? []).map((secret) => secret.id) };
}

export const storeKey = pageKey;

/** Each screen's store's key, as it was made, so closing it early names the sign-in it began under. */
const keys = new WeakMap<PageStore, string>();

/**
 * Closes the page's store before its screen does, as **Delete page** does
 * so the page's last writes go before it moves to the trash
 * (docs/design/m3-pages.md, section 5.10, D-261202-33). Answers once the
 * store has ended, its last write answered, or after 10 seconds, the bound
 * a closing editor waits for its last save, so a write held for the
 * connection never holds the delete.
 *
 * The 10 seconds count only while writes may go. A preview holds the
 * store's last writes (`held()`), so the bound waits with them, and they
 * still go before the move once it ends (docs/design/m4-audiences.md,
 * section 5.4, OPUS-4).
 */
export function closeNow(campaignId: string, pageId: string, store: PageStore): Promise<void> {
  closeStore(keys.get(store) ?? storeKey(campaignId, pageId), store);
  if (store.snapshot().ended) return Promise.resolve();
  return new Promise((resolve) => {
    let left = CLOSE_BOUND_MS;
    let since = 0;
    let bound: ReturnType<typeof setTimeout> | null = null;
    const count = () => {
      if (!held() && bound === null) {
        since = Date.now();
        bound = setTimeout(done, left);
      } else if (held() && bound !== null) {
        clearTimeout(bound);
        bound = null;
        left = Math.max(0, left - (Date.now() - since));
      }
    };
    const stopHeld = onPreviewChange(count);
    const stop = store.subscribe(() => {
      if (store.snapshot().ended) done();
    });
    count();
    function done() {
      if (bound !== null) clearTimeout(bound);
      stopHeld();
      stop();
      resolve();
    }
  });
}

/** Stores whose screen closed with writes left, by sign-in, campaign and page, which the page's next store waits for. */
const draining = new Map<string, PageStore>();

/**
 * Names typed as a page's Other names locked, whose screen closed before
 * they opened, by sign-in, campaign and page, as `draining` is: only this
 * tab's memory, never written anywhere, and gone with their sign-in
 * (D-261202-43).
 */
const heldNames = new Map<string, { value: string; fence: Fence }>();
// They go as this device's copies go: with a new sign-in, and as this tab's epoch is retired or lost, a sign-out
// the server then refused included, which adopts a new mark under the same sign-in (M3D-ASTRA-36, M3D-SEC-23).
// A tab that holds no epoch loses the stored one it last read, so another tab's sign-out clears them there too
// (M4-HELD-CROSS-TAB). They also go as another sign-in takes this tab's over, even one heard only from a refusal,
// as the tab's kept text does, so **Reload** no longer counts them.
onNewSignIn(() => heldNames.clear());
device().epochs.onLost(() => heldNames.clear());
onTakenOver(() => heldNames.clear());

/** The name kept for `key`'s next screen in this tab, if any, left in place. */
export function heldNameWaiting(key: string): string | null {
  return heldNames.get(key)?.value ?? null;
}

/**
 * The page's new store `store` takes up the name typed on its last screen
 * in this tab, if any, typed as it was, while the fence it was held under
 * stands. The entry is the new store's alone from here (D-261202-43).
 */
export function carryHeldName(key: string, store: PageStore): void {
  const held = heldNames.get(key);
  if (held === undefined) return;
  heldNames.delete(key);
  store.carryName(held.value, held.fence);
}

/**
 * Whether a store whose screen closed still has a write to send, or a name
 * typed as a page's names locked waits for its next screen, for
 * **Reload**'s question (client/live/reload.ts). Both outlive their screen
 * in this tab's memory alone (H-M5A1-04).
 */
export function closedUnsaved(): boolean {
  if (heldNames.size > 0) return true;
  for (const store of draining.values()) if (!store.snapshot().ended && writing(store.snapshot())) return true;
  return false;
}

/** The store a page's next screen waits for, by `key`: the last one closed with writes still to send (M3B-ASTRA-16). */
export function drainingStore(key: string): PageStore | null {
  return draining.get(key) ?? null;
}

/** Whether `state` still has a write, a type change or a names edit, queued or out. */
export function writing(state: PageState): boolean {
  return [...state.sent, ...state.queue].some((op) => op.kind !== "read");
}

/**
 * Whether the writes **Duplicate** waited on left the page stored as its
 * screen shows it (D-261207-11): no other sign-in took the device over, no
 * write is held for the connection, no Other name is left typed in its
 * field, and no title or field draft is left typed, waiting or refused
 * with its words. A name left typed counts whatever kept it there: its own
 * check refused it, as for a name past 80 characters, which sends nothing,
 * its write was refused, or it is held while the names are locked
 * (hoard-m4-build6's M4F-SOL-02). A store that ended after its screen
 * closed still counts when it sent everything first. A refused type or
 * names write counts only when it was one of those waited on, since the
 * screen then shows the server's type and names again, which the copy
 * holds anyway. A draft refused with no words is one whose write another
 * tab's **Change type** met, which the panel's notice says, unless it waits
 * for its answer or its field (`asksOf()`, `strays()`).
 */
function stored(state: PageState, waited: ReadonlySet<Op["kind"]>): boolean {
  if (state.sessionChanged || state.held.length > 0) return false;
  if (state.nameDraft !== null && state.nameDraft.value.trim() !== "") return false;
  for (const draft of Object.values(state.drafts)) if (draft.state !== "saved" && !(draft.state === "refused" && draft.error === null && draft.waited !== true)) return false;
  if (waited.has("type") && state.typeError !== null) return false;
  return !(waited.has("names") && state.namesError !== null);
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
  // A name typed as the names locked, which closing could not add, waits for the page's next screen in this tab, and
  // the closing store lets go of it, so no later answer of its adds it (M3D-ASTRA-35). Closing is a step of the store,
  // which lets the name go first if its sign-in or epoch ended, so one held under them never gets here. A sign-in
  // taken over ends no fence, so its names were cleared and none is held again here (M5A1-ASTRA-23).
  const draft = store.snapshot().nameDraft;
  const fence = store.heldFence();
  if (draft?.held === true && !draft.submitted) {
    if (fence !== null && !signInTakenOver()) heldNames.set(key, { value: draft.value, fence });
    store.dispatch({ type: "dropName" });
  }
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
 *
 * Every write waits while the tab previews (`held()`). A screen that
 * previews the page (`preview`, docs/design/m4-audiences.md, section 5.4)
 * reads it through the preview's read helper, and its answers change only
 * that screen (OPUS-27): its `404` deletes no copy, it neither takes up
 * nor waits for this page's names, held names or closing store of the
 * DM's own screen, and it closes under a key of its own.
 */
export function usePageStore(campaignId: string, pageId: string, membership: Membership, retry: () => void, preview = false): { store: PageStore | null; state: PageState | null; calls: LinkCalls | null; session: ScreenSession | null } {
  const [store, setStore] = useState<PageStore | null>(null);
  const [calls, setCalls] = useState<LinkCalls | null>(null);
  const [screen, setScreen] = useState<ScreenSession | null>(null);
  const latest = useRef({ membership, retry });
  latest.current = { membership, retry };

  useEffect(() => {
    // The session this screen starts under, named on each of its requests, which the server holds it to (D-261202-34).
    const session = screenSession();
    const key = preview ? `preview:${storeKey(campaignId, pageId)}` : storeKey(campaignId, pageId);
    // A page this account can no longer read takes its copies on this device with it as the request that met the `404`
    // is answered: those of the sign-in it began under, while its fence stands (section 5.6, M3D-ASTRA-18).
    const gone = (err: unknown, fence: Fence) => {
      if (!(err instanceof ApiError) || err.code !== "not_found") return;
      forgetCopies({ page: pageId }, fence);
      dropTyped(key);
    };
    const asked = <T>(call: (sessionId: string) => Promise<T>): Promise<T> => {
      const fence = fenceNow();
      return session.run(call).catch((err: unknown) => {
        gone(err, fence);
        throw err;
      });
    };
    // A read takes the header and the read generation as the store asks, not as the session binds (OPUS-2). Its `404`
    // acts on the device only once `viewerRead()` has kept the answer: one it drops, sent before a preview started or
    // ended, changes nothing, and a read that went with the header says only that the viewer cannot read the page
    // (D-261207-12). The header and the fence are those of the read as it began.
    const read = (shown: boolean, signal: AbortSignal) => {
      const fence = fenceNow();
      let previewed = false;
      return viewerRead(campaignId, (as) => {
        previewed = as !== null;
        return session.run((id) => getPage(id, campaignId, pageId, as, shown, signal));
      }).then(
        (page) => {
          // An answer not made for a DM says the account is no DM here any more, so its copies of the campaign's DM pages
          // go, as the campaign's read takes them (docs/design/m4-audiences.md, section 5.7, D-261206-42). A previewed one
          // is the viewer's, and changes nothing on the device (OPUS-27).
          if (!previewed && !dmAnswer(page)) {
            forgetDmCopies(campaignId, fence);
            dropTyped(key, page.canEdit);
          }
          const stored = dmReadOf(page, previewed);
          if (stored !== null) made.heardDmRead(stored);
          return page;
        },
        (err: unknown) => {
          if (!previewed) gone(err, fence);
          throw err;
        },
      );
    };
    const made = new PageStore(latest.current.membership, {
      transport: {
        read,
        write: (body, signal) => asked((id) => setPageProperties(id, campaignId, pageId, body, signal)),
        retype: (to) => asked((id) => changePageType(id, campaignId, pageId, to)),
        saveBody: (req, signal) => asked((id) => savePageBody(id, campaignId, pageId, req, signal)),
      },
      generation: sessionGeneration,
      schedule: (run, ms) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      },
      signedOut,
      retry: () => latest.current.retry(),
      superseded: (by) => {
        const fence = fenceNow();
        if (fence.account !== null && fence.epoch !== null && !preview) void device().store.strip(fence.account, fence.epoch, pageId, by);
      },
      kept: () => {
        // The account rather than this tab's epoch, which a sign-in adopts only after the page may have opened.
        const account = accountId();
        return account === null || preview ? null : (device().store.record(account, pageId)?.edits ?? null);
      },
      stored: (stored) => {
        const fence = fenceNow();
        if (fence.account !== null && fence.epoch !== null && !preview) void device().store.amend(fence.account, fence.epoch, pageId, (edits) => withoutEdits(edits, stored));
      },
      after: preview ? null : drainingStore(key),
      ...(preview ? {} : { typed: { left: () => typedLeft(key), keep: (drafts, page, ended) => keepTyped(key, { campaign: campaignId, page: pageId, ...page }, drafts, ended), recorded: (edits) => recordedTyped(key, edits) } }),
      held,
      onReleased,
    });
    // The names wait from the start while this device holds a copy's list of them (D-261202-42), and a name typed as
    // they locked on this page's last screen here is typed again (D-261202-43). A preview takes up neither.
    const owner = sessionState();
    const account = owner.status === "ready" && !preview ? (owner.account?.id ?? null) : null;
    made.dispatch({ type: "deviceNames", list: account === null ? null : device().store.waitingNames(account, pageId) });
    if (!preview) carryHeldName(key, made);
    keys.set(made, key);
    setStore(made);
    // The page's link calls name the same session as its reads and writes (docs/design/m3-pages.md, sections 5.7 and 5.8),
    // and read as the preview's viewer while the tab previews.
    setCalls(linkCalls(session, campaignId));
    // The trash's calls name it too (section 5.10).
    setScreen(session);
    const again = () => {
      if (document.visibilityState === "visible") made.resend();
    };
    // Heard before the read's own listener, so the writes that wait go first.
    document.addEventListener("visibilitychange", again);
    const stopShown = onShown(
      () => made.shownAgain(),
      () => (made.snapshot().view === "failed" ? made.snapshot().error : null),
    );
    const online = () => {
      made.dispatch({ type: "connected" });
      made.resend();
    };
    const stopCopies = onCopies(() => made.copiesChanged());
    addEventListener("online", online);
    return () => {
      document.removeEventListener("visibilitychange", again);
      stopShown();
      removeEventListener("online", online);
      stopCopies();
      closeStore(key, made);
    };
  }, [campaignId, pageId, preview]);

  useEffect(() => store?.dispatch({ type: "membership", role: membership.role, archived: membership.archived }), [store, membership.role, membership.archived]);

  // The names wait while this device holds a copy's list of them that this screen has not taken up (D-261202-42).
  const session = useSession();
  const waiting = useWaitingNames(session.status === "ready" && !preview ? (session.account?.id ?? null) : null, pageId);
  useEffect(() => store?.dispatch({ type: "deviceNames", list: waiting }), [store, waiting]);

  const state = useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.snapshot ?? noState);
  return { store, state, calls, session: screen };
}

function noSubscribe(): () => void {
  return () => {};
}

function noState(): null {
  return null;
}

