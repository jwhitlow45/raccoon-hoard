import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { checkDocument } from "#shared/editor/check.ts";
import { ANSWER_MS } from "../lib/api.ts";
import { Autosave, type Halt, type Prepared, type SaveOutcome, type SaveRequest, type SaveStatus, type Temporary } from "../lib/autosave.ts";
import type { CopyState, PageCopy } from "../lib/pageCopy.ts";
import { saveFailure } from "../lib/saveOutcome.ts";
import { renewSharedInJson, type HandleTargets } from "./sharedHandles.ts";

/*
 * One editable page's autosave in a tab (docs/design/m3-pages.md, section
 * 5.5): the rules of client/lib/autosave.ts with real timers, requests,
 * and the browser's connection and visibility. Only the tab that holds the
 * page's Web Lock makes one, and it keeps the page's copy on the device
 * (section 5.6, client/lib/pageCopy.ts) in step: every edit, the document
 * each save carries, and each save's answer.
 */

/** How long a handoff waits for the holder's saves before the holder keeps the page. */
const FLUSH_MS = 10_000;

export type SessionView = { status: SaveStatus; halt: Halt | null; waiting: { why: Temporary; at: number } | null; /** `Autosave.news()`. */ news: number; bytes: number | null; copy: CopyState };

export type SessionOptions = {
  rev: number;
  doc: ProseMirrorNode;
  /** Whether the sign-in that opened the page still stands: false once this device signed out or signed in again. */
  signedIn: () => boolean;
  /** The session on this device ended elsewhere. */
  signedOut: () => void;
  /**
   * Sends a save: the page screen's, one write in the queue of the page's
   * reads and writes (client/lib/pageStore.ts). `after` is the save out
   * that a closing editor's last edits follow.
   */
  send: (req: SaveRequest, signal: AbortSignal, after: SaveRequest | null) => Promise<unknown>;
  /** The page's copy on the device, when this tab keeps one: none when the device keeps no storage or the sign-in has no epoch. */
  copy?: PageCopy<ProseMirrorNode> | null;
  /** The targets of the links this editor made that a body holds, for a save's `newLinks` (section 5.7). */
  newLinks?: (doc: unknown) => Record<string, string>;
  /** The page each of the page's links names and its stored text, for a handle two secrets share, which a save renews (`prepareDocument()`). */
  links?: HandleTargets;
  /** The secrets **Delete secret** deleted that a save of a body names, for its `deleted` (docs/design/m4-audiences.md, section 5.9, client/lib/secretDeletes.ts). */
  deleted?: (doc: unknown) => string[];
  /** Each save as it goes, a save sent again included, so the deletions know what is out. */
  sent?: (req: SaveRequest) => void;
  /** Each save's answer, a closing page's last saves' included, as the copy hears them, so the deletions know what is stored. */
  answered?: (req: SaveRequest, outcome: SaveOutcome) => void;
  /**
   * Whether a deletion of a secret the page may store waits for a stored
   * save to name it: unsaved work even when the body is the one stored,
   * which autosave saves (Autosave's `owes`) and the close never answers
   * as saved (client/lib/secretDeletes.ts).
   */
  owes?: () => boolean;
  /** A save the server stored, with its answer, so the links it made are the map's from then on (M3E-ASTRA-01). */
  saved?: (req: SaveRequest, answer: unknown) => void;
  /**
   * Turns the page links a save's `400 link_refused` named into plain text
   * in the editor, and answers the document it leaves, which the next save
   * carries (section 5.7), or null while a mention it named stays, which
   * the editor holds until the writer removes it, so the refusal stands
   * (docs/design/m4-audiences.md, section 5.11, D-261206-46).
   */
  unlink?: (handles: readonly string[]) => ProseMirrorNode | null;
  /** Makes a change of the app's own to the editor's text, once no input method is putting a word together there (client/editor/composing.ts). Without it each comes at once. */
  onceComposed?: (change: () => void) => void;
  /** Has the editor read what the browser put in a moment ago, which comes back through `edited()`. Asked before the text goes for the last time. */
  readPage?: () => void;
  /** A copy taken up again: its pending save, which goes first and unchanged, or its unsaved body alone (Autosave's `resume`). */
  resume?: { pending: SaveRequest; pendingDoc: ProseMirrorNode } | { pending: null; unsaved: true };
  now?: () => number;
};

export class PageSession {
  private readonly auto: Autosave<ProseMirrorNode>;
  private readonly opts: SessionOptions;
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  /** Set when the page screen closes or the editor gives the page up: nothing more is sent. */
  private closed = false;
  /** The last save sent, settled with what its answer meant once it is answered. */
  private last: Promise<SaveOutcome | null> = Promise.resolve(null);
  /** The request of the last save sent, to tell whether it carried the editor's document. */
  private lastReq: SaveRequest | null = null;
  /** The editor's document now. */
  private doc: ProseMirrorNode;
  /** The highest revision any of this session's saves was stored as, answers after the close counted. */
  private storedRev: number;
  /** What the close settles with, once asked. */
  private closing: Promise<SaveOutcome | null> | null = null;
  /** The changes of the app's own that wait for a word to be done. */
  private readonly afterWord = new Set<() => void>();
  /** Each save sent and not yet answered, by the signal that gives it up. */
  private readonly out = new Set<AbortController>();
  private bytes: number | null = null;
  private readonly onOnline = () => this.event((now) => this.auto.connection(navigator.onLine, now));
  private readonly onVisible = () => document.visibilityState === "visible" && this.event((now) => this.auto.visible(now));

  constructor(opts: SessionOptions) {
    this.opts = opts;
    this.doc = opts.doc;
    this.storedRev = opts.rev;
    this.auto = new Autosave<ProseMirrorNode>({
      rev: opts.rev,
      doc: opts.doc,
      same: (a, b) => a.eq(b),
      prepare: (doc) => this.prepare(doc),
      newId: () => crypto.randomUUID(),
      live: () => !this.closed && opts.signedIn(),
      ...(opts.owes === undefined ? {} : { owes: opts.owes }),
      ...(opts.resume === undefined ? {} : { resume: opts.resume }),
    });
    this.auto.connection(navigator.onLine, this.now());
    addEventListener("online", this.onOnline);
    addEventListener("offline", this.onOnline);
    document.addEventListener("visibilitychange", this.onVisible);
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /**
   * `checkDocument()` on the editor's document, the public body and each
   * secret checked on its own as the server checks them
   * (docs/design/m4-audiences.md, section 5.9), keeping the public body's
   * size for the size note.
   */
  private prepare(doc: ProseMirrorNode): Prepared {
    return prepareDocument(doc.toJSON(), this.opts, (bytes) => {
      this.bytes = bytes;
    });
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** What the page shows of the session now. A new object only when something changed, as useSyncExternalStore asks. */
  private snapshot: SessionView = { status: "saved", halt: null, waiting: null, news: 0, bytes: null, copy: "none" };
  readonly view = (): SessionView => this.snapshot;

  private emit(): void {
    const copy = this.opts.copy?.state() ?? "unkept";
    const next: SessionView = { status: this.auto.status(), halt: this.auto.halted(), waiting: this.auto.waiting(), news: this.auto.news(), bytes: this.bytes, copy };
    const same = next.status === this.snapshot.status && next.halt === this.snapshot.halt && next.waiting?.at === this.snapshot.waiting?.at && next.waiting?.why === this.snapshot.waiting?.why && next.news === this.snapshot.news && next.bytes === this.snapshot.bytes && next.copy === this.snapshot.copy;
    if (!same) this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  /** The page's copy changed: the status follows. */
  copyChanged(): void {
    if (!this.disposed) this.emit();
  }

  /** Something happened: apply it, send what is due, and tell the page. */
  private event(apply: (now: number) => void): void {
    if (this.disposed) return;
    apply(this.now());
    this.pump();
    this.emit();
  }

  /** The editor's document changed. */
  edited(doc: ProseMirrorNode): void {
    this.doc = doc;
    if (this.disposed) return;
    this.opts.copy?.edited(doc);
    this.event((now) => this.auto.edited(doc, now));
  }

  /** **Keep my version** after a conflict. */
  keepMine(): void {
    this.opts.copy?.keptMine();
    this.event((now) => this.auto.keepMine(now));
  }

  /** Set while a handoff writes the copy: nothing goes meanwhile. */
  private handingOff = false;

  /** Set from a handoff's start until this tab keeps the page again, if it does. */
  private givingUp = false;

  /**
   * Whether this tab still edits the page through this session: false
   * once a handoff began, unless the device refused it and this tab kept
   * the page, and once the session ended. An image whose upload answers
   * meanwhile is not placed, since nothing added then would reach a save
   * or the tab taking the page over (D-261211-23, M4B3-OPUS-10).
   */
  live(): boolean {
    return !this.disposed && !this.closed && !this.givingUp;
  }

  /** Sends the save that is due, and sets a timer for the next one. */
  private pump(): void {
    clearTimeout(this.timer);
    if (this.handingOff) return;
    const now = this.now();
    const req = this.auto.take(now);
    if (req) {
      const doc = this.auto.pendingDocument();
      if (doc !== null) this.opts.copy?.carries(req.saveId, doc);
      this.last = this.send(req);
    }
    const due = this.auto.dueAt();
    if (due !== null) this.timer = setTimeout(() => this.event(() => undefined), Math.max(0, due - now));
  }

  private async send(req: SaveRequest, after: SaveRequest | null = null): Promise<SaveOutcome> {
    this.lastReq = req;
    this.opts.sent?.(req);
    const abort = new AbortController();
    this.out.add(abort);
    const late = setTimeout(() => abort.abort(), ANSWER_MS);
    let outcome: SaveOutcome;
    let answer: { bodyRev?: unknown } | undefined;
    try {
      answer = (await this.opts.send(req, abort.signal, after)) as { bodyRev?: unknown };
      outcome = typeof answer?.bodyRev === "number" ? { kind: "saved", bodyRev: answer.bodyRev } : { kind: "temporary", why: "server", retryAfter: null };
    } catch (err) {
      outcome = saveFailure(err);
    } finally {
      clearTimeout(late);
      this.out.delete(abort);
    }
    if (outcome.kind === "saved") this.storedRev = Math.max(this.storedRev, outcome.bodyRev);
    // The copy follows every answer, a closing page's last saves' too, until it ends, and the deletions it keeps
    // follow first, so the copy's next write and autosave's next step see them.
    this.opts.answered?.(req, outcome);
    this.opts.copy?.answered(req.saveId, outcome);
    // A save answered after the session ended changes nothing else here: the page moved on.
    if (this.disposed) return outcome;
    if (outcome.kind === "signed_out") this.opts.signedOut();
    if (outcome.kind === "saved") this.opts.saved?.(req, answer);
    this.event((now) => this.auto.answered(outcome, now));
    // A link to a page that is gone becomes plain text, and the body goes again without it (section 5.7). The
    // change is an edit, which clears the refusal, as it does when the links had already left the body.
    const refused = outcome.kind === "refused" && outcome.code === "link_refused" ? outcome.detail.links : undefined;
    if (Array.isArray(refused) && this.opts.unlink !== undefined) {
      const handles = refused.filter((h): h is string => typeof h === "string");
      const unlink = () => {
        const doc = this.disposed ? null : this.opts.unlink!(handles);
        if (doc !== null) this.edited(doc);
      };
      const change = () => {
        if (this.afterWord.delete(change)) unlink();
      };
      this.afterWord.add(change);
      if (this.opts.onceComposed === undefined) change();
      else this.opts.onceComposed(change);
    }
    return outcome;
  }

  /** The revision the server acknowledged last. */
  revision(): number {
    return this.auto.revision();
  }

  /**
   * The highest revision any of this session's saves was stored as, those
   * answered after the close included, or the revision **Keep my version**
   * adopted, as text kept from this editor builds on, so it never conflicts
   * with this tab's own save (M3C-OPUS-12, M3C-OPUS-14).
   */
  storedRevision(): number {
    return Math.max(this.storedRev, this.auto.revision());
  }

  /** Takes the letters the editor hasn't read from the page yet, in a session that still sends. */
  private readPage(): void {
    if (!this.disposed) this.opts.readPage?.();
  }

  /** Whether everything the editor holds is stored. */
  settled(): boolean {
    return this.auto.settled();
  }

  /**
   * Finishes the page's saves before the tab gives it up (section 5.5):
   * every save goes at once, and this resolves true once the editor's
   * body is stored, or false when a save fails or stops, or after 10
   * seconds, when the holder keeps the page and saves go back to their
   * usual pace.
   */
  finish(): Promise<boolean> {
    this.readPage();
    if (this.auto.settled() || this.closed) return Promise.resolve(this.auto.settled());
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(bound);
        off();
        if (!ok) this.event(() => this.auto.unflush());
        resolve(ok);
      };
      const bound = setTimeout(() => done(false), FLUSH_MS);
      const off = this.subscribe(() => {
        if (this.auto.settled()) done(true);
        else if (this.closed || this.auto.halted() || this.auto.waiting()) done(false);
      });
      this.event((now) => this.auto.flush(now));
    });
  }

  /**
   * The page screen closes, as when the reader leaves the page: every
   * edit not yet sent goes now, once, unless the sign-in has ended, edits
   * made while a save is out in one more save behind it, and nothing
   * follows (Autosave's `close()`). The page's store takes them as it
   * closes, with its other writes (D-261202-33). Settles once the last save
   * sent is answered, with what its answer meant, or with null after 10
   * seconds, so the page's lock is held until the body it leaves is stored.
   * A save stored says the editor's document is only when it carried that
   * document: when autosave had stopped, as past the size bound, or a
   * closing save could not be made, the last save is an older body's, and
   * this settles with null rather than its answer (M3C-ASTRA-09). So it
   * does while a deletion is still owed once every answer is in, as after
   * a save that only some outcomes left needing none, and the text and the
   * deletions are kept for the page's next editor.
   */
  close(): Promise<SaveOutcome | null> {
    if (this.closing) return this.closing;
    this.readPage();
    // No word goes on in a page that closes, and a body that still names a refused link would be refused again.
    for (const change of [...this.afterWord]) change();
    const stored = this.auto.settled();
    if (!this.disposed && !this.closed) {
      for (const { req, after } of this.auto.close(this.now())) {
        if (this.opts.copy && !this.opts.copy.knows(req.saveId)) this.opts.copy.carries(req.saveId, this.auto.document());
        this.last = this.send(req, after);
      }
    }
    const carried = stored || (this.lastReq !== null && this.carries(this.lastReq));
    this.stop();
    this.closing = new Promise((resolve) => {
      const bound = setTimeout(() => resolve(null), FLUSH_MS);
      void this.last.then((outcome) => {
        clearTimeout(bound);
        resolve(outcome?.kind === "saved" && (!carried || this.opts.owes?.() === true) ? null : outcome);
      });
    });
    return this.closing;
  }

  /** Whether a save's body is the editor's document, both in the form a save sends them. */
  private carries(req: SaveRequest): boolean {
    const checked = checkDocument(renewSharedInJson(this.doc.toJSON(), this.opts.links).doc);
    return checked.ok && JSON.stringify(checked.doc) === JSON.stringify(req.doc);
  }

  /**
   * **Edit here** asked this tab for the page (section 5.5): its timers
   * stop and nothing more is sent, then its newest edits and its pending
   * save go into the copy at once, which the tab taking over sends first.
   * True once the copy holds them, and this tab gives the page up. False
   * when the device refused the write, and this tab keeps the page and
   * goes on. A tab that keeps no copy finishes its saves first instead.
   */
  async handOff(): Promise<boolean> {
    this.readPage();
    this.givingUp = true;
    const given = await this.giveUp();
    if (!given) this.givingUp = false;
    return given;
  }

  private async giveUp(): Promise<boolean> {
    const copy = this.opts.copy;
    if (!copy || copy.ended()) return this.finish();
    if (this.disposed) return true;
    this.handingOff = true;
    clearTimeout(this.timer);
    const result = await copy.flush();
    this.handingOff = false;
    if (result === "ok") {
      copy.end();
      this.end();
      return true;
    }
    if (!this.disposed) this.event(() => undefined);
    return false;
  }

  /**
   * The editor gave the page up, as when another tab took it: nothing more
   * is sent, and what was not sent is dropped, saves the page's store still
   * holds for it included, whose signals this gives up (M3C-ASTRA-02). A
   * save already on its way may still land. After a handoff the copy holds
   * that save as its pending one, which the next holder sends again first.
   */
  end(): void {
    if (this.disposed) return;
    for (const abort of this.out) abort.abort();
    this.stop();
  }

  /** Stops autosave, its timers and its listeners. The saves handed over as the page closes still go. */
  private stop(): void {
    if (this.disposed) return;
    this.closed = true;
    this.auto.end();
    this.emit();
    this.dispose();
  }

  /** Stops the timers and listeners. A save in flight still lands on the server, and its answer changes nothing here. */
  private dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    removeEventListener("online", this.onOnline);
    removeEventListener("offline", this.onOnline);
    document.removeEventListener("visibilitychange", this.onVisible);
    this.listeners.clear();
  }
}

/**
 * A document as a save sends it, or why it cannot go: each handle a later
 * secret shares with an earlier one renewed, as the editor's step renews
 * it (`renewSharedInJson()`, M4C4-ASTRA-09), so a document that never met
 * that step still saves, then `checkDocument()` on it, then its new
 * links' targets, the renewed handles' among them, and the secrets it
 * deletes. `sized` hears the public body's size, or the size of the part
 * past its bound, for the size note.
 */
export function prepareDocument(json: unknown, opts: { newLinks?: (doc: unknown) => Record<string, string>; deleted?: (doc: unknown) => string[]; links?: HandleTargets }, sized: (bytes: number) => void = () => undefined): Prepared {
  const renewed = renewSharedInJson(json, opts.links);
  const checked = checkDocument(renewed.doc);
  if (checked.ok) {
    sized(checked.bodyBytes);
    return { ok: true, doc: checked.doc, newLinks: { ...renewed.newLinks, ...(opts.newLinks?.(checked.doc) ?? {}) }, deleted: opts.deleted?.(checked.doc) ?? [] };
  }
  switch (checked.problem) {
    case "too_big":
      if (checked.part === "body") {
        sized(checked.bytes);
        return { ok: false, problem: "too_big", bytes: checked.bytes };
      }
      return { ok: false, problem: "too_big", bytes: checked.bytes, part: checked.part };
    case "too_many_secrets":
      return { ok: false, problem: "too_many_secrets" };
    case "invalid":
      return { ok: false, problem: "invalid" };
  }
}
