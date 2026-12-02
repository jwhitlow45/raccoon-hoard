import type { Role } from "#shared/campaigns.ts";
import { cleanTitle, fieldValue, pageTitleProblem, textFieldProblem, type FieldValue, type LinkMap, type Page, type PageProperties, type PropertiesInput } from "#shared/pages.ts";
import { fieldOf, OTHER_NAMES, type PageType } from "#shared/pageTypes.ts";
import { wellFormed } from "#shared/wellFormed.ts";
import { ApiError } from "./api.ts";
import type { SaveRequest } from "./autosave.ts";
import { fieldGoneWords, pageReadWords, pageRefusal, textProblemWords, titleProblemWords } from "./pageWords.ts";

/**
 * What a page's screen knows of its page, and every change to it, as one
 * reducer (docs/design/m3-pages.md, sections 5.3 and 8, and commit 2's
 * review, rounds 1 and 2). pageStore.ts runs it: it sends what
 * `nextToSend()` names and feeds each answer back as an event.
 *
 * - **One request at a time.** Reads and writes wait in one queue and go
 *   one by one, so the server sees them in the order they were made and
 *   each answer is the newest the screen has: no read can overtake a
 *   write, or answer over one (M3B-ASTRA-07).
 * - **`server` is the last answer.** What shows is that page, with each
 *   field's draft over it. Writes are built from `server` when their turn
 *   comes, so a quick second removal builds on the first (M3B-ASTRA-02),
 *   and a failed read leaves the last answer to build on.
 * - **Drafts.** Typing makes a draft, and Enter, blur, the title's pause or
 *   a choice submits it. A draft goes only once its last write is answered,
 *   so neither an answer nor a read replaces newer typing or a newer
 *   submission (M3B-ASTRA-01), a choice shows its pick until then
 *   (OPUS-14), and a draft that keeps what the server stored stays as
 *   typed, with its spaces, until the server's value changes (OPUS-13).
 *   A submission is sent unless a queued write already sets its value,
 *   so a revert while a save is out is sent rather than skipped.
 * - **Access.** A change of role or archive starts a new epoch: the page
 *   hides at once and the writes wait, until a read of the new epoch says
 *   what the account may still do. Drafts and queued writes go only when
 *   the page can no longer be written (M3B-SEC-01, M3B-ASTRA-09). Every
 *   change hides it, a promotion too, since what shows may have been read
 *   under a role the shell never saw, such as a DM's for a moment between
 *   two answers that both said Player.
 * - **Close.** When the screen closes, `close` submits each typed draft
 *   that parses and the name being added, as a blur would, and drops the
 *   reads. The writes still go,
 *   one at a time, each checked against the sign-in before it goes, and the
 *   store ends once none is left (D-261202-33). An edit is never lost to a
 *   tap away during a slow save.
 * - **End.** `end` drops everything unsent. The store ends when the
 *   sign-in it began under has ended, and on `409 session_changed`, which
 *   the server answers to a request named for a session the cookie no
 *   longer is, so the page says another sign-in took over and keeps
 *   nothing it read (M3B-ASTRA-06, D-261202-34, M3B-ASTRA-18).
 * - **The body.** The editor's saves are writes in the same queue
 *   (section 5.5), so a body save never overlaps a read or another write,
 *   waits behind a membership change's read, and goes with the other
 *   writes when the page can no longer be written, and with them when the
 *   screen closes. The editor builds each from its own document and
 *   handles its own refusals, so its answer only sets the body, its
 *   revision and the links on `server`.
 */

/** The draft key of the title. No type has a field of that key. */
export const TITLE = "title";

export type Membership = { role: Role; archived: boolean };

export type Draft = {
  /** What the field shows, as typed. */
  value: string;
  /** Raised by each keystroke, so a write knows which draft it carries. */
  version: number;
  /**
   * `typing`: changed since it was last submitted. `submitted`: its value
   * is queued, sent, or what the queued writes leave. `saved`: the server
   * stores its value, kept as typed. `refused`: its write was refused.
   */
  state: "typing" | "submitted" | "saved" | "refused";
  /** A refusal's words, or a problem found before sending. */
  error: string | null;
};

/** A field write refused as `invalid_body`, read again to tell whether the page's type took the field away. */
export type GoneCheck = { key: string; value: FieldValue | null; type: PageType; words: string };

export type Op =
  | { id: number; epoch: number; kind: "read"; check?: GoneCheck }
  | { id: number; epoch: number; kind: "set"; key: string; value: string | number | null; version: number }
  | { id: number; epoch: number; kind: "names"; edit: { remove: string } | { add: string; version: number } }
  | { id: number; epoch: number; kind: "type"; to: PageType }
  /**
   * `ask` is the store's own number for the editor's call, which its answer
   * settles. `follows` names the body save this one was handed over behind
   * as the screen closed: once that save is stored, this one builds on its
   * revision (D-261202-33).
   */
  | { id: number; epoch: number; kind: "body"; req: SaveRequest; ask: number; follows?: string };

export type PageState = {
  /** The last ID or version given out. */
  next: number;
  /** Raised by each change of membership. */
  epoch: number;
  membership: Membership;
  view: "loading" | "checking" | "ready" | "gone" | "failed";
  /** Why the page could not load, while `view` is `failed`. */
  error: unknown;
  /** The page as the last answer gave it. */
  server: Page | null;
  drafts: Readonly<Record<string, Draft>>;
  /** The Other name being added, open while not null. `submitted` makes Enter then blur one add (M3B-ASTRA-08). */
  nameDraft: { value: string; version: number; submitted: boolean } | null;
  namesError: string | null;
  queue: readonly Op[];
  /** The requests out now: one at most, as `nextToSend()` allows. */
  sent: readonly Op[];
  /** Writes wait for a read of the current epoch, after a change of membership. */
  paused: boolean;
  /** Appendix G's words for a field the type took away, shown at the top of the panel. */
  notice: string | null;
  /** Field checks whose read failed, run again on the next read that answers (M3B-ASTRA-12). */
  checks: readonly GoneCheck[];
  /** Why that read failed, shown with the panel's notice until a read answers. */
  readError: string | null;
  typeError: string | null;
  /** The screen closed: the writes left still go, and the store ends once none is left (D-261202-33). */
  closing: boolean;
  /** Ended by `409 session_changed`: another sign-in took over this device (D-261202-34). */
  sessionChanged: boolean;
  ended: boolean;
};

/** A body save's answer carries the body it sent, since the route answers only the revision and the links. */
export type Outcome = { page: Page } | { properties: PageProperties; links: LinkMap } | { bodySaved: { body: unknown; bodyRev: number }; links: LinkMap } | { error: unknown };

export type PageEvent =
  | { type: "read" }
  | { type: "type"; key: string; value: string }
  | { type: "submit"; key: string }
  | { type: "choose"; key: string; value: string }
  | { type: "openName" }
  | { type: "typeName"; value: string }
  | { type: "submitName" }
  | { type: "removeName"; name: string }
  | { type: "changeType"; to: PageType }
  | { type: "saveBody"; req: SaveRequest; ask: number; follows?: string }
  | { type: "membership"; role: Role; archived: boolean }
  | { type: "close" }
  | { type: "sending"; id: number }
  | { type: "skip"; id: number }
  | { type: "answer"; id: number; outcome: Outcome }
  | { type: "end" };

/** What a queued op sends: a read, a properties write, or **Change type**. */
export type Request = { kind: "read" } | { kind: "write"; body: PropertiesInput } | { kind: "retype"; to: PageType } | { kind: "body"; req: SaveRequest; ask: number };

export function initialPage(membership: Membership): PageState {
  return {
    next: 1,
    epoch: 0,
    membership,
    view: "loading",
    error: null,
    server: null,
    drafts: {},
    nameDraft: null,
    namesError: null,
    queue: [{ id: 1, epoch: 0, kind: "read" }],
    sent: [],
    paused: false,
    notice: null,
    checks: [],
    readError: null,
    typeError: null,
    closing: false,
    sessionChanged: false,
    ended: false,
  };
}

/** A stored value as the field's text: "" for none. */
export function asText(value: FieldValue | string | number | null | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

function serverText(page: Page, key: string): string {
  return key === TITLE ? page.title : asText(page.fields[key]);
}

/** A draft's text as a write would send it, or the words that keep it from going, or `gone` for a field the type lacks. */
export function parseDraft(type: PageType, key: string, text: string): { ok: string | number | null } | { problem: string } | { gone: true } {
  if (key === TITLE) {
    const title = cleanTitle(wellFormed(text));
    const problem = pageTitleProblem(title);
    return problem === null ? { ok: title } : { problem: titleProblemWords(problem) };
  }
  const field = fieldOf(type, key);
  switch (field?.kind) {
    case "choice":
    case "date":
      return { ok: text === "" ? null : text };
    case "number": {
      const typed = wellFormed(text).trim();
      if (typed === "") return { ok: null };
      const n = Number(typed);
      if (!/^-?\d+$/.test(typed) || n < field.min || n > field.max) return { problem: `Use a whole number from ${field.min.toLocaleString("en-US")} to ${field.max.toLocaleString("en-US")}.` };
      return { ok: n };
    }
    case "text": {
      const typed = wellFormed(text).trim();
      if (typed === "") return { ok: null };
      const problem = textFieldProblem(typed);
      return problem === null ? { ok: typed } : { problem: textProblemWords(problem) };
    }
    default:
      return { gone: true };
  }
}

/** A draft's text in the form the server would store it, or null when it would not send. */
function canonical(type: PageType, key: string, text: string): string | null {
  const parsed = parseDraft(type, key, text);
  return "ok" in parsed ? asText(parsed.ok) : null;
}

/** Whether the account may write the page as the last answer and the membership say. */
export function editable(state: PageState): boolean {
  return state.view === "ready" && state.server !== null && state.server.canEdit && !state.server.trashed && !state.membership.archived;
}

/**
 * Whether a submission may queue a write: the page is writable, or its
 * writes wait on a membership change's read, out or failed, when the write
 * waits for a read that answers and goes only if the page can still be
 * written. So the title's pause still saves across a role change that
 * keeps the page writable, a failed read and **Try again** included
 * (M3B-ASTRA-09, M3B-ASTRA-11).
 */
function mayQueue(state: PageState): boolean {
  if (editable(state)) return true;
  return state.paused && state.server !== null && state.server.canEdit && !state.server.trashed && !state.membership.archived;
}

/** The page as it shows: null unless ready. */
export function shownPage(state: PageState): Page | null {
  return state.view === "ready" ? state.server : null;
}

/** What a field or the title shows: its draft, else the last answer's value. */
export function textOf(state: PageState, key: string): string {
  const draft = state.drafts[key];
  if (draft !== undefined) return draft.value;
  return state.server === null ? "" : serverText(state.server, key);
}

function pending(state: PageState): Op[] {
  return [...state.sent, ...state.queue];
}

/** The Other names as they show: the last answer's, with the edits not yet answered applied in order. */
export function namesOf(state: PageState): string[] {
  let names = state.server === null ? [] : otherNamesOf(state.server);
  for (const op of pending(state)) if (op.kind === "names") names = applyNames(names, op.edit) ?? names;
  return names;
}

/** Whether **Change type** is waiting on an answer. */
export function typeChanging(state: PageState): boolean {
  return pending(state).some((op) => op.kind === "type");
}

/** The page's Other names, or none. */
export function otherNamesOf(page: Pick<Page, "fields">): string[] {
  const names = page.fields[OTHER_NAMES];
  return Array.isArray(names) ? names.filter((n): n is string => typeof n === "string") : [];
}

/** One edit applied to the names, or null when it changes nothing, such as removing a name already gone. */
function applyNames(names: string[], edit: { remove: string } | { add: string }): string[] | null {
  if ("add" in edit) return [...names, edit.add];
  const at = names.indexOf(edit.remove);
  return at < 0 ? null : names.filter((_, i) => i !== at);
}

/**
 * Whether a field write refused as `invalid_body` was refused because the
 * page's type moved on since the screen drew it: the type changed, or no
 * longer has the field, or no longer takes the value, such as a Status
 * the new type does not list. Otherwise the refusal is the write's own.
 */
export function fieldGone(drawn: Pick<Page, "type">, now: Pick<Page, "type">, key: string, value: FieldValue | null): boolean {
  if (drawn.type !== now.type) return true;
  const field = fieldOf(now.type, key);
  if (field === undefined) return true;
  return value !== null && fieldValue(field, value) === undefined;
}

/**
 * The op the store sends next, if any: none while one is out, only a read
 * while writes wait on a membership change's read, and only writes once
 * the screen has closed, which the server checks for itself.
 */
export function nextToSend(state: PageState): Op | null {
  if (state.ended || state.sent.length > 0) return null;
  if (state.closing) return state.queue.find((op) => op.kind !== "read") ?? null;
  if (state.paused) return state.queue.find((op) => op.kind === "read") ?? null;
  return state.queue[0] ?? null;
}

/** What `op` sends, built from the last answer, or null when it would change nothing. */
export function requestOf(state: PageState, op: Op): Request | null {
  if (op.kind === "read") return { kind: "read" };
  if (state.server === null) return null;
  if (op.kind === "type") return { kind: "retype", to: op.to };
  if (op.kind === "body") return { kind: "body", req: op.req, ask: op.ask };
  if (op.kind === "set") return { kind: "write", body: op.key === TITLE ? { title: asText(op.value) } : { fields: { [op.key]: op.value } } };
  const names = applyNames(otherNamesOf(state.server), op.edit);
  return names === null ? null : { kind: "write", body: { otherNames: names } };
}

export function reducePage(state: PageState, event: PageEvent): PageState {
  if (state.ended) return state;
  switch (event.type) {
    case "read":
      // One read waiting is enough: it goes after the writes before it, and answers for all of them.
      if (state.queue.some((op) => op.kind === "read" && op.check === undefined)) return state;
      return enqueue(state, { kind: "read" });
    case "type": {
      if (!editable(state)) return state;
      const next = state.next + 1;
      return { ...state, next, drafts: { ...state.drafts, [event.key]: { value: event.value, version: next, state: "typing", error: null } } };
    }
    case "submit":
      return submit(state, event.key);
    case "choose":
      return submit(reducePage(state, { type: "type", key: event.key, value: event.value }), event.key);
    case "openName": {
      if (!editable(state) || state.nameDraft !== null) return state;
      const next = state.next + 1;
      return { ...state, next, nameDraft: { value: "", version: next, submitted: false }, namesError: null };
    }
    case "typeName": {
      if (state.nameDraft === null) return state;
      const next = state.next + 1;
      return { ...state, next, nameDraft: { value: event.value, version: next, submitted: false } };
    }
    case "submitName":
      return submitName(state);
    case "removeName":
      if (!editable(state)) return state;
      return enqueue({ ...state, namesError: null, notice: null }, { kind: "names", edit: { remove: event.name } });
    case "changeType":
      if (!editable(state)) return state;
      return enqueue({ ...state, typeError: null }, { kind: "type", to: event.to });
    case "saveBody":
      if (!mayQueue(state)) return state;
      return enqueue(state, { kind: "body", req: event.req, ask: event.ask, ...(event.follows === undefined ? {} : { follows: event.follows }) });
    case "membership":
      return membershipChanged(state, event.role, event.archived);
    case "close": {
      let next: PageState = { ...state, closing: true };
      for (const [key, draft] of Object.entries(next.drafts)) if (draft.state === "typing") next = submit(next, key);
      if (next.nameDraft !== null && !next.nameDraft.submitted) next = submitName(next);
      // Nothing will show a read now.
      return { ...next, queue: next.queue.filter((op) => op.kind !== "read") };
    }
    case "sending": {
      const op = state.queue.find((o) => o.id === event.id);
      return op === undefined ? state : { ...state, sent: [...state.sent, op], queue: state.queue.filter((o) => o.id !== event.id) };
    }
    case "skip":
      return { ...state, queue: state.queue.filter((o) => o.id !== event.id) };
    case "answer": {
      const op = state.sent.find((o) => o.id === event.id);
      if (op === undefined) return state;
      return answered({ ...state, sent: state.sent.filter((o) => o.id !== event.id) }, op, event.outcome);
    }
    case "end":
      return { ...state, ended: true, queue: [], sent: [] };
  }
}

type NewOp = Op extends infer O ? (O extends Op ? Omit<O, "id" | "epoch"> : never) : never;

function enqueue(state: PageState, op: NewOp, front = false): PageState {
  if (state.closing && op.kind === "read") return state;
  const next = state.next + 1;
  const made = { ...op, id: next, epoch: state.epoch } as Op;
  return { ...state, next, queue: front ? [made, ...state.queue] : [...state.queue, made] };
}

function setDraft(state: PageState, key: string, draft: Draft | null): PageState {
  const drafts = { ...state.drafts };
  if (draft === null) delete drafts[key];
  else drafts[key] = draft;
  return { ...state, drafts };
}

/** The value the last write of `key` not yet answered sets, or with `queued` the last not yet sent, or null when there is none. */
function waitingValue(state: PageState, key: string, queued = false): string | null {
  const writes = (queued ? [...state.queue] : pending(state)).filter((op): op is Extract<Op, { kind: "set" }> => op.kind === "set" && op.key === key);
  const last = writes.at(-1);
  return last === undefined ? null : asText(last.value);
}

function submit(state: PageState, key: string): PageState {
  const draft = state.drafts[key];
  if (draft === undefined || draft.state !== "typing" || !mayQueue(state) || state.server === null) return state;
  const parsed = parseDraft(state.server.type, key, draft.value);
  if ("gone" in parsed) return setDraft(state, key, null);
  if ("problem" in parsed) return setDraft(state, key, { ...draft, error: parsed.problem });
  const settled = { ...draft, state: "submitted" as const, error: null };
  state = { ...state, notice: null };
  // A write queued with this value sets it after anything another tab does. A value typed back to what the last
  // answer said, or to a write already out, is still sent, since another tab may have changed it since, and the
  // server writes nothing for a change of nothing.
  if (asText(parsed.ok) === waitingValue(state, key, true)) return setDraft(state, key, settled);
  return enqueue(setDraft(state, key, settled), { kind: "set", key, value: parsed.ok, version: draft.version });
}

function submitName(state: PageState): PageState {
  const draft = state.nameDraft;
  // As for a field, a name goes behind a membership's read too, which the server then allows or refuses (M3B-ASTRA-17).
  if (draft === null || draft.submitted || !mayQueue(state)) return state;
  const name = cleanTitle(wellFormed(draft.value));
  if (name === "") return { ...state, nameDraft: null };
  const problem = pageTitleProblem(name);
  if (problem !== null) return { ...state, namesError: titleProblemWords(problem) };
  return enqueue({ ...state, nameDraft: { ...draft, submitted: true }, namesError: null, notice: null }, { kind: "names", edit: { add: name, version: draft.version } });
}

/** Drafts, the Other name being added and every queued write go, as no write of this page can be saved. */
function dropWrites(state: PageState): PageState {
  return { ...state, drafts: {}, nameDraft: null, queue: state.queue.filter((op) => op.kind === "read") };
}

function membershipChanged(state: PageState, role: Role, archived: boolean): PageState {
  const before = state.membership;
  if (before.role === role && before.archived === archived) return state;
  let next: PageState = { ...state, membership: { role, archived }, epoch: state.epoch + 1 };
  if (archived) next = dropWrites(next);
  // One read under the new membership, ahead of everything waiting, replaces any read already queued.
  next = { ...next, queue: next.queue.filter((op) => op.kind !== "read" || op.check !== undefined) };
  next = enqueue(next, { kind: "read" }, true);
  return { ...next, paused: true, view: next.view === "ready" ? "checking" : next.view };
}

/** The last answer is `page`: drafts of fields its type lacks go, and so do kept drafts whose stored value changed. */
function withServer(state: PageState, page: Page): PageState {
  const drafts: Record<string, Draft> = {};
  for (const [key, draft] of Object.entries(state.drafts)) {
    if (key !== TITLE && !["text", "number", "date", "choice"].includes(fieldOf(page.type, key)?.kind ?? "")) continue;
    if (draft.state === "saved" && canonical(page.type, key, draft.value) !== serverText(page, key)) continue;
    drafts[key] = draft;
  }
  return { ...state, server: page, drafts };
}

/**
 * A body save handed over behind `saveId` as the screen closed builds on
 * the revision that save was stored as, as every write is built from the
 * last answer when its turn comes. One whose predecessor was not stored
 * keeps that save's base, and carries its body too, since each save carries
 * the whole body (D-261202-33).
 */
function followUp(state: PageState, saveId: string, bodyRev: number): PageState {
  if (!state.queue.some((o) => o.kind === "body" && o.follows === saveId)) return state;
  return { ...state, queue: state.queue.map((o) => (o.kind === "body" && o.follows === saveId ? { ...o, req: { ...o.req, baseRev: bodyRev } } : o)) };
}

function answered(state: PageState, op: Op, outcome: Outcome): PageState {
  if ("error" in outcome) return refused(state, op, outcome.error);
  if ("page" in outcome) return readAnswered(state, op, outcome.page);
  if ("bodySaved" in outcome) {
    const next = op.kind === "body" ? followUp(state, op.req.saveId, outcome.bodySaved.bodyRev) : state;
    return next.server === null ? next : withServer(next, { ...next.server, ...outcome.bodySaved, links: outcome.links });
  }
  if (state.server === null) return state;
  let next = withServer(state, { ...state.server, ...outcome.properties, links: outcome.links });
  if (op.kind === "set") {
    const draft = next.drafts[op.key];
    // The draft goes once its last write is answered, kept as typed while it says what the server stores. A field
    // emptied goes back to **Add**, so its draft goes too, while the title keeps the spaces typed (M3B-ASTRA-13).
    if (draft?.state === "submitted" && !pending(next).some((o) => o.kind === "set" && o.key === op.key) && next.server !== null) {
      const kept = canonical(next.server.type, op.key, draft.value);
      next = setDraft(next, op.key, kept === serverText(next.server, op.key) && (op.key === TITLE || kept !== "") ? { ...draft, state: "saved" } : null);
    }
  }
  if (op.kind === "names") {
    next = { ...next, namesError: null };
    if ("add" in op.edit && next.nameDraft?.version === op.edit.version) next = { ...next, nameDraft: null };
  }
  if (op.kind === "type") next = { ...next, typeError: null, notice: null };
  return next;
}

/** `op`'s field check kept for the next read that answers, when this one cannot run it. */
function keepCheck(state: PageState, op: Op): PageState {
  return op.kind === "read" && op.check !== undefined ? { ...state, checks: [...state.checks, op.check] } : state;
}

function readAnswered(state: PageState, op: Op, page: Page): PageState {
  // A read sent before the membership changed is never shown, nor builds on.
  if (state.paused && op.epoch < state.epoch) return keepCheck(state, op);
  const checks = op.kind === "read" && op.check !== undefined ? [...state.checks, op.check] : state.checks;
  let next = withServer({ ...state, view: "ready", error: null, paused: false, checks: [], readError: null }, page);
  if (!editable(next)) next = dropWrites(next);
  for (const { key, value, type, words } of checks) {
    const draft = next.drafts[key];
    if (fieldGone({ type }, page, key, value)) {
      next = { ...next, notice: fieldGoneWords(fieldOf(type, key)?.label ?? key, page.type) };
      if (draft?.state === "refused") next = setDraft(next, key, { ...draft, error: null });
    } else if (draft?.state === "refused") {
      next = setDraft(next, key, { ...draft, error: words });
    }
  }
  return next;
}

/**
 * Another sign-in took over (D-261202-34): the store ends, and everything it
 * read or held goes at once, the page's title included, since the screen
 * may now be another account's (M3B-ASTRA-18, M3B-SEC-11).
 */
function sessionEnded(state: PageState): PageState {
  return { ...state, sessionChanged: true, ended: true, queue: [], sent: [], server: null, drafts: {}, nameDraft: null, notice: null, checks: [], readError: null, typeError: null, namesError: null, error: null };
}

/** A refusal that means the page or the campaign moved on, so the page is read again. */
export function movedOn(error: unknown): boolean {
  return error instanceof ApiError && ["not_found", "read_only", "campaign_archived", "page_in_trash"].includes(error.code ?? "");
}

function refused(state: PageState, op: Op, error: unknown): PageState {
  if (error instanceof ApiError && error.code === "session_changed") return sessionEnded(state);
  if (op.kind === "read") {
    if (state.paused && op.epoch < state.epoch) return keepCheck(state, op);
    if (error instanceof ApiError && error.code === "not_found") return { ...dropWrites(state), view: "gone", server: null, paused: false, checks: [], readError: null };
    // A field check waits for the next read that answers, and the panel says this one failed.
    const next = keepCheck(state, op);
    const waiting = next.checks.length > 0 ? { readError: pageReadWords(error) } : {};
    return next.view === "ready" ? { ...next, ...waiting } : { ...next, ...waiting, view: "failed", error };
  }
  const words = pageRefusal(error, { change: true });
  let next = movedOn(error) ? reducePage(state, { type: "read" }) : state;
  // The editor says why its own save was refused.
  if (op.kind === "body") return next;
  if (op.kind === "type") return { ...next, typeError: words };
  // A refused name stays submitted, as a refused field does: an edit to it sends it again, so a blur after the
  // refusal does not.
  if (op.kind === "names") return { ...next, namesError: words };
  const draft = next.drafts[op.key];
  // A submitted draft with no write left waiting was carried by this one: a draft typed back to the value it sent included.
  const latest = draft !== undefined && draft.state === "submitted" && waitingValue(next, op.key) === null;
  const field = error instanceof ApiError && error.code === "invalid_body" ? error.detail.field : undefined;
  if (field === `fields.${op.key}` && next.server !== null) {
    // Read again, first, to tell a field another tab's Change type took away from a value of its own. The
    // refusal's own words show until that read answers, so they show even when it fails (M3B-ASTRA-12).
    next = enqueue(next, { kind: "read", check: { key: op.key, value: op.value, type: next.server.type, words } }, true);
    return latest && draft !== undefined ? setDraft(next, op.key, { ...draft, state: "refused", error: words }) : next;
  }
  return latest && draft !== undefined ? setDraft(next, op.key, { ...draft, state: "refused", error: words }) : next;
}
