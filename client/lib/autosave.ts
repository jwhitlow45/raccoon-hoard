import type { BodyJson } from "#shared/editor/check.ts";

/*
 * Autosave's rules (docs/design/m3-pages.md, section 5.5): when a body
 * save is due, what it carries, what each answer does, and the status the
 * page shows. A plain state machine with no timers and no network, so the
 * model test (autosave.prop.test.ts) drives it through any order of
 * edits, answers, losses and delays. client/editor/session.ts runs it with
 * real timers and requests.
 *
 * The shape follows RaccoonVTT's pending save
 * (client/features/journal/pendingSave.ts at commit 282963d130ec), with
 * the departure Appendix E gives: typing goes on while a save is pending,
 * the next save carries what was typed meanwhile, and a lost answer is
 * matched by the save's ID.
 */

/** The body saves this long after typing stops. */
export const SAVE_PAUSE_MS = 1_000;
/** And at least this often while typing goes on. */
export const SAVE_EVERY_MS = 5_000;
/** The waits before each retry of a temporary failure, then every 30 seconds. */
export const RETRY_STEPS_MS: readonly number[] = [2_000, 4_000, 8_000];
export const RETRY_LATER_MS = 30_000;

/**
 * A save as sent, kept unchanged until it is answered, so a retry resends
 * exactly this (OPUS-2). `deleted` names the secrets **Delete secret**
 * deleted that no stored save has named yet, since a stored secret the
 * document leaves out stays (docs/design/m4-audiences.md, section 5.9,
 * D-261206-20). A save of a copy written before secrets has none.
 */
export type SaveRequest = { baseRev: number; saveId: string; doc: BodyJson; newLinks: Record<string, string>; deleted?: string[] };

/**
 * A save the page sends as it closes, and the save already out that it
 * follows, if any: the page's store gives it that save's revision as its
 * base once that save is stored (D-261202-33).
 */
export type ClosingSave = { req: SaveRequest; after: SaveRequest | null };

/** Why a save waits to be sent again: no answer or a network error, a server error or an answer that is not JSON, a busy server (429), or a server short of space (507). */
export type Temporary = "network" | "server" | "busy" | "storage";

/** Whether two failures read the same to a person: a server error and a busy server both say only when the next try goes. */
const readAlike = (a: Temporary | null, b: Temporary): boolean => a === b || (a !== null && [a, b].every((why) => why === "server" || why === "busy"));

/** What the server's answer to a save meant. */
export type SaveOutcome =
  | { kind: "saved"; bodyRev: number }
  | { kind: "temporary"; why: Temporary; retryAfter: number | null }
  | { kind: "conflict"; bodyRev: number; secrets: readonly string[] }
  | { kind: "refused"; code: string; detail: Readonly<Record<string, unknown>> }
  | { kind: "signed_out" };

/**
 * Why autosave has stopped for the page until the person acts: another
 * revision (a conflict), a refusal from the server, or a body that cannot
 * be sent as it is (past 256 KiB, or outside the schema).
 */
export type Halt =
  | { kind: "conflict"; bodyRev: number }
  | { kind: "refused"; code: string; detail: Readonly<Record<string, unknown>> }
  | { kind: "too_big"; bytes: number; part?: "document" | "secret" }
  | { kind: "invalid"; secrets?: true }
  | { kind: "signed_out" };

/** The page's save status (Appendix G): Saved, Saving…, Offline or Not saved. */
export type SaveStatus = "saved" | "saving" | "offline" | "not_saved";

/**
 * A body ready to send with the targets of the new links it holds and the
 * secrets it deletes, or why it cannot be sent as it is: past a size, the
 * public body's unless `part` names the whole document or a secret, past
 * its 100 secrets, or outside the schema.
 */
export type Prepared =
  | { ok: true; doc: BodyJson; newLinks: Record<string, string>; deleted?: string[] }
  | { ok: false; problem: "too_big"; bytes: number; part?: "document" | "secret" }
  | { ok: false; problem: "too_many_secrets" }
  | { ok: false; problem: "invalid" };

/** A save's request from what `prepare()` gave it, `deleted` only when it names any, so a page with no secret sends what it always did. */
function request(baseRev: number, saveId: string, prepared: Extract<Prepared, { ok: true }>): SaveRequest {
  const req: SaveRequest = { baseRev, saveId, doc: prepared.doc, newLinks: prepared.newLinks };
  if (prepared.deleted !== undefined && prepared.deleted.length > 0) req.deleted = prepared.deleted;
  return req;
}

/** Why a body that cannot be sent stops autosave. */
function haltOf(prepared: Exclude<Prepared, { ok: true }>): Halt {
  switch (prepared.problem) {
    case "too_big":
      return prepared.part === undefined ? { kind: "too_big", bytes: prepared.bytes } : { kind: "too_big", bytes: prepared.bytes, part: prepared.part };
    case "too_many_secrets":
      return { kind: "invalid", secrets: true };
    case "invalid":
      return { kind: "invalid" };
  }
}

/**
 * Refusals the next edit clears, since an edit can fix them: a page past
 * its size, its audience's bytes spent, the campaign's secrets at their cap,
 * which removing the new secret fixes, a body the server's check refused,
 * a request past the route's bound (`413 bad_request`), a link to a page
 * that is gone (`400 link_refused`), which the editor turns into plain text
 * itself (section 5.7), or an image the page cannot use (`400
 * image_refused`), which the editor holds until the writer removes it
 * (docs/design/m4b-images.md, section 5.7, D-261208-121). An edit makes a
 * new body, worth one more try (M3C-OPUS-5). The page's words say to
 * reload for any other refusal.
 */
export const EDIT_FIXES: ReadonlySet<string> = new Set(["page_too_big", "page_space", "secret_limit", "invalid_body", "bad_request", "link_refused", "image_refused"]);

export type AutosaveOptions<D> = {
  /** The revision and body the server stored last, as the page was read. */
  rev: number;
  doc: D;
  /** Whether two editor documents are the same body. */
  same: (a: D, b: D) => boolean;
  /** The body to send for a document, in its canonical form, with its new links' targets, or why it cannot be sent: `checkBody()` on the client. */
  prepare: (doc: D) => Prepared;
  /** A new random save ID. */
  newId: () => string;
  /**
   * A copy on the device taken up again (section 5.6): its pending save,
   * which goes first and unchanged, and the document it carries. The
   * editor's document is then the copy's newest, and nothing counts as
   * stored until a save is.
   */
  resume?: { pending: SaveRequest; pendingDoc: D } | { pending: null; unsaved: true };
  /**
   * Whether a secret **Delete secret** deleted may still be stored, so the
   * body counts as unsaved until a stored save names it, even when it is
   * the one stored, as text kept after a stop or a copy taken up can be
   * (client/lib/secretDeletes.ts). The save that names it is then a save
   * that only deletes.
   */
  owes?: () => boolean;
  /**
   * Whether the sign-in and the page screen that made this autosave still
   * stand. Once either has ended, autosave ends: nothing more is sent, not
   * a save, a retry or an edit's next save, so none goes under another
   * account's cookie or for a screen that is gone, and a late answer
   * changes nothing.
   */
  live: () => boolean;
};

/**
 * One page's autosave. Every method takes the time it happens at, so the
 * caller's clock decides when a save is due.
 */
export class Autosave<D> {
  /** The revision and body the server stored last, as far as this tab knows. */
  private ackRev: number;
  private ackDoc: D | null;
  private editorDoc: D;
  /** The save sent and not yet answered, or refused by a temporary failure and waiting to be sent again. */
  private pending: SaveRequest | null = null;
  /** The editor's document the pending save carries. */
  private pendingDoc: D | null = null;
  private inFlight = false;
  /** When a pending save goes out again, after a temporary failure. */
  private retryAt: number | null = null;
  private failures = 0;
  /** Why the last try failed, or null once a save went through. */
  private lastTemporary: Temporary | null = null;
  private newsCount = 0;
  /** When the first and the last edit not yet in a save happened. */
  private firstEdit: number | null = null;
  private lastEdit: number | null = null;
  private halt: Halt | null = null;
  private online = true;
  /** Set by `flush()`: every save is due at once until the editor's body is stored. */
  private flushing = false;
  /** Set once the sign-in or the page screen ended, for good. */
  private ended = false;
  private readonly opts: AutosaveOptions<D>;

  constructor(opts: AutosaveOptions<D>) {
    this.opts = opts;
    this.ackRev = opts.rev;
    this.ackDoc = opts.doc;
    this.editorDoc = opts.doc;
    const resume = opts.resume;
    if (resume !== undefined) {
      // The server's body is not on this device, so only a save's answer says what it stores.
      this.ackDoc = null;
      if (resume.pending !== null) {
        this.pending = resume.pending;
        this.pendingDoc = resume.pendingDoc;
        this.retryAt = 0;
      } else {
        this.firstEdit = -SAVE_EVERY_MS;
        this.lastEdit = -SAVE_PAUSE_MS;
      }
    }
  }

  /** The editor's document changed. An edit clears a refusal it can fix, so saving goes on once the page fits. */
  edited(doc: D, now: number): void {
    this.editorDoc = doc;
    if (this.halt && (this.halt.kind === "too_big" || this.halt.kind === "invalid" || (this.halt.kind === "refused" && EDIT_FIXES.has(this.halt.code)))) {
      this.halt = null;
      if (!this.inFlight) this.dropPending();
    }
    if (this.unsaved()) {
      this.firstEdit ??= now;
      this.lastEdit = now;
    } else if (!this.pending) {
      this.firstEdit = null;
      this.lastEdit = null;
    }
  }

  /** Whether the editor holds a body or a deletion the server has not stored, as far as this tab knows. */
  unsaved(): boolean {
    return this.ackDoc === null || !this.opts.same(this.editorDoc, this.ackDoc) || this.opts.owes?.() === true;
  }

  /** When the next save goes out, or null when none is due: one at a time, after a pause in typing or a while of it, or when its retry comes. */
  dueAt(): number | null {
    if (!this.stillLive() || this.halt || this.inFlight) return null;
    if (this.pending) return this.retryAt;
    if (!this.unsaved()) return null;
    if (this.flushing) return 0;
    if (this.firstEdit === null || this.lastEdit === null) return null;
    return Math.min(this.lastEdit + SAVE_PAUSE_MS, this.firstEdit + SAVE_EVERY_MS);
  }

  /**
   * The save to send now, or null when none is due. A pending save goes
   * again exactly as it was. A new one starts from the last revision the
   * server acknowledged and carries the editor's whole body, checked first,
   * and a body that cannot be sent stops autosave until an edit fixes it.
   */
  take(now: number): SaveRequest | null {
    const due = this.dueAt();
    if (due === null || now < due) return null;
    if (this.pending) {
      this.inFlight = true;
      this.retryAt = null;
      return this.pending;
    }
    const prepared = this.opts.prepare(this.editorDoc);
    if (!prepared.ok) {
      this.stop(haltOf(prepared));
      return null;
    }
    this.pending = request(this.ackRev, this.opts.newId(), prepared);
    this.pendingDoc = this.editorDoc;
    this.inFlight = true;
    this.firstEdit = null;
    this.lastEdit = null;
    return this.pending;
  }

  /** The pending save's answer. */
  answered(outcome: SaveOutcome, now: number): void {
    if (!this.stillLive() || !this.inFlight || !this.pending) return;
    this.inFlight = false;
    switch (outcome.kind) {
      case "saved":
        this.ackRev = outcome.bodyRev;
        this.ackDoc = this.pendingDoc;
        this.dropPending();
        this.failures = 0;
        this.lastTemporary = null;
        // Edits made while it was in flight wait for the next save, which is due a pause after the newest of them.
        // With nothing left, as after typing undone, the next edit starts its own pause (M3C-OPUS-6).
        if (!this.unsaved()) {
          this.firstEdit = null;
          this.lastEdit = null;
        } else if (this.firstEdit === null) {
          this.firstEdit = now;
          this.lastEdit = now - SAVE_PAUSE_MS;
        }
        return;
      case "temporary": {
        this.failures += 1;
        if (this.online && !readAlike(this.lastTemporary, outcome.why)) this.newsCount += 1;
        this.lastTemporary = outcome.why;
        const step = RETRY_STEPS_MS[this.failures - 1] ?? RETRY_LATER_MS;
        this.retryAt = now + (outcome.retryAfter !== null ? Math.max(step, outcome.retryAfter * 1_000) : step); // The longer, so a busy server's short Retry-After never undoes the steps (WAITING-OPUS-4).
        return;
      }
      case "conflict":
        this.stop({ kind: "conflict", bodyRev: outcome.bodyRev });
        this.dropPending();
        return;
      case "refused":
        this.stop({ kind: "refused", code: outcome.code, detail: outcome.detail });
        this.dropPending();
        return;
      case "signed_out":
        this.stop({ kind: "signed_out" });
        this.dropPending();
        return;
    }
  }

  /**
   * **Keep my version** after a conflict: the editor's body saves from the
   * newer revision, still by compare-and-set, so a save that lands
   * meanwhile conflicts again. Due at once.
   */
  keepMine(now: number): void {
    if (this.halt?.kind !== "conflict") return;
    this.ackRev = this.halt.bodyRev;
    // The newer body is not on this device, so nothing counts as stored until this save is.
    this.ackDoc = null;
    this.halt = null;
    this.firstEdit = now - SAVE_EVERY_MS;
    this.lastEdit = now - SAVE_PAUSE_MS;
  }

  /** The browser's connection came or went. Back online, a save waiting to retry goes at once (OPUS-3). */
  connection(online: boolean, now: number): void {
    this.online = online;
    if (online) this.retryNow(now);
  }

  /** The tab became visible again: a save waiting to retry goes at once. */
  visible(now: number): void {
    this.retryNow(now);
  }

  /**
   * The editor is about to give up the page, as **Edit here** asks of it:
   * a save waiting to retry goes at once, and every save after it too
   * until the editor's body is stored, so the holder finishes its saves
   * before it releases.
   */
  flush(now: number): void {
    this.flushing = true;
    this.retryNow(now);
  }

  /** The holder keeps the page after all, as when its flush failed: saves go back to their usual pace. */
  unflush(): void {
    this.flushing = false;
  }

  /**
   * The page screen closes, as when the reader leaves the page: every edit
   * not yet sent goes now, once, unless autosave stopped (D-261202-33). A
   * pending save waiting to retry goes again unchanged, or the editor's
   * unsent edits go as a new save. Edits made while a save is out, or after
   * the one that goes again, go in one more save behind it, whose base the
   * page's store sets from that save's answer when its turn comes. Then
   * autosave ends, so no retry or later save follows. A page left a moment
   * after typing keeps that typing.
   */
  close(now: number): ClosingSave[] {
    if (!this.stillLive()) return [];
    this.flushing = true;
    this.retryNow(now);
    const saves: ClosingSave[] = [];
    const first = this.take(now);
    if (first) saves.push({ req: first, after: null });
    const out = this.inFlight && this.halt === null ? this.pending : null;
    if (out !== null && this.pendingDoc !== null && !this.opts.same(this.editorDoc, this.pendingDoc)) {
      const prepared = this.opts.prepare(this.editorDoc);
      // Its base is the save it follows, for when that save is not stored: then this one carries its body too.
      if (prepared.ok) saves.push({ req: request(out.baseRev, this.opts.newId(), prepared), after: out });
    }
    this.end();
    return saves;
  }

  /** The sign-in or the page screen ended: nothing more is sent, and a late answer changes nothing. */
  end(): void {
    this.ended = true;
    this.dropPending();
    this.inFlight = false;
    this.flushing = false;
    this.firstEdit = null;
    this.lastEdit = null;
  }

  /** Whether autosave may still send, ending it the first time the sign-in or the page screen is found gone. */
  private stillLive(): boolean {
    if (!this.ended && !this.opts.live()) this.end();
    return !this.ended;
  }

  private retryNow(now: number): void {
    if (this.pending && !this.inFlight && this.retryAt !== null) this.retryAt = Math.min(this.retryAt, now);
  }

  private stop(halt: Halt): void {
    this.halt = halt;
    this.newsCount += 1;
  }

  private dropPending(): void {
    this.pending = null;
    this.pendingDoc = null;
    this.retryAt = null;
  }

  /** Whether everything the editor holds is stored and nothing is in flight, as a handoff waits for. */
  settled(): boolean {
    return !this.pending && !this.inFlight && !this.unsaved();
  }

  /**
   * Saved only while the body the server stored last equals the editor's
   * and no save is in flight, whose body the server may have stored
   * already. Not saved while autosave has stopped. Offline while the
   * browser has no connection and edits wait. Otherwise Saving…, which
   * covers a save due, in flight, or waiting to retry.
   */
  status(): SaveStatus {
    if (this.halt || (this.ended && this.unsaved())) return "not_saved";
    if (this.settled()) return "saved";
    if (!this.online) return "offline";
    return "saving";
  }

  /** Why autosave has stopped, or null. */
  halted(): Halt | null {
    return this.halt;
  }

  /** Why the pending save waits, when it waits after a temporary failure, and when it goes again. */
  waiting(): { why: Temporary; at: number } | null {
    return this.pending && !this.inFlight && this.retryAt !== null && this.lastTemporary !== null ? { why: this.lastTemporary, at: this.retryAt } : null;
  }

  /**
   * How many times saving has failed in a way the person has not been told:
   * for another reason than the last try, for the first time since a save
   * that went through, or for good, each time it stops. The status can read
   * the same before and after. A try under way, the seconds to the next and
   * the same failure again are no news, nor is a try that fails offline,
   * where the status says so from the start.
   */
  news(): number {
    return this.newsCount;
  }

  /** The revision the server acknowledged last, the base of the next new save. */
  revision(): number {
    return this.ackRev;
  }

  /** The save in flight or waiting to be sent again, for the model test. */
  pendingSave(): SaveRequest | null {
    return this.pending;
  }

  /** The document the pending save carries. */
  pendingDocument(): D | null {
    return this.pendingDoc;
  }

  /** The editor's document as autosave knows it. */
  document(): D {
    return this.editorDoc;
  }

  /** Whether a save is in flight. */
  sending(): boolean {
    return this.inFlight;
  }
}

/**
 * Whether an editor loads the body its page screen shows now (section
 * 5.5): only one of a higher revision than the editor knows, since
 * revisions only rise and a read sent before one of the editor's own saves
 * can answer after it, and only while nothing waits to save, since loading
 * it would drop the edit. A body changed elsewhere under unsaved edits
 * meets them as a conflict instead.
 */
export function loadsShownBody(shownRev: number, knownRev: number, unsaved: boolean): boolean {
  return shownRev > knownRev && !unsaved;
}
