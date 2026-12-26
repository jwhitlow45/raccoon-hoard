import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { runSettings } from "#core/testing/property.ts";
import type { Role } from "#shared/campaigns.ts";
import type { BodyJson } from "#shared/editor/check.ts";
import { cleanTitle, EMPTY_BODY, fieldValue, keptFields, type FieldValue, type Page, type PropertiesInput } from "#shared/pages.ts";
import { fieldOf, type PageType } from "#shared/pageTypes.ts";
import { ApiError } from "./api.ts";
import type { SaveRequest } from "./autosave.ts";
import { editable, initialPage, namesOf, nextToSend, reducePage, requestOf, shownPage, strays, textOf, typeChanging, type Outcome, type PageEvent, type PageState } from "./pageState.ts";
import { CLOSE_BOUND_MS, closeStore, drainingStore, PageStore } from "./pageStore.ts";
import { provesNothing, saveFailure } from "./saveOutcome.ts";

/*
 * A model test of a page screen's client state (commit 2's review, round
 * 2): pageStore.ts and pageState.ts driven by random sequences against a
 * fake server. The user types, submits by Enter, blur or the title's
 * pause, picks a Status, adds and removes Other names (Enter then blur
 * included), changes the type and comes back to the tab. The server
 * processes each request and answers it at separate steps, in any order,
 * refuses a value it does not take ("BAD"), and changes under the screen:
 * another tab renames the page or changes its type, the account's role or
 * the archive changes, the shell learns of that later, the device signs
 * out and in as another DM in this tab or another, requests fail (no
 * connection, a 500, `409 page_space`), and the screen closes and opens
 * again, its new store chained behind the closed one. The server
 * refuses a request named for a session its cookie no longer is with `409
 * session_changed` (D-261202-34). The editor saves the body through the
 * same store, one save at a time as it does, gives one up when its own
 * signal aborts it, asks for one too late, once the page shows read only,
 * reads the page for **Edit here**, and hands its last body save to the
 * store as the screen closes. Another tab saves the body too (commit 3).
 * Named invariants:
 *
 * - **Ended sends nothing**: no request goes out once the sign-in it began
 *   under has ended or the server said `session_changed`, and no read once
 *   the screen has closed (M3B-ASTRA-06, M3B-SEC-02, D-261202-33).
 * - **One at a time across screens**: a reopened page's store sends
 *   nothing while a closed one's write is out, though it may while a closed
 *   one's read is (M3B-ASTRA-16, OPUS-23), and a store stopped by
 *   `session_changed` keeps nothing it read (M3B-ASTRA-18).
 * - **Unreadable never shows**: once the store knows a role that cannot
 *   read the page, the page is not shown (M3B-SEC-01).
 * - **Typing survives**: a field typed since its last submission shows
 *   what was typed while the page stays writable, through answers, reads
 *   and role changes that keep it writable (M3B-ASTRA-01, M3B-ASTRA-09).
 * - **A submission shows**: once submitted, a field shows its value until
 *   the server's changes it (M3B-ASTRA-01, OPUS-14).
 * - **Newest shows**: when nothing is out, every field without a draft
 *   shows the server's value, if nothing changed since the newest answer
 *   (M3B-ASTRA-07, M3B-ASTRA-10, OPUS-13).
 * - **Each edit once, in order**: every Other names write is the names the
 *   server holds with the next user edits applied, one or more, in order,
 *   as the screen sends the whole list it intends (M3D-ASTRA-15), so no
 *   submission applies twice and every removal sticks (M3B-ASTRA-02,
 *   M3B-ASTRA-08).
 * - **A refusal says so**: a field whose last submission the server
 *   refused, or that failed, shows that value with words, even when a
 *   later submission of the same value rode on the refused write, and when
 *   the read that would explain it failed (M3B-ASTRA-12, OPUS-18).
 * - **A failed check says so**: a read that fails while a refused field
 *   waits for the read that would explain it leaves words on screen, the
 *   panel's or the failed page's, and the check waits for the next read
 *   (M3B-ASTRA-12).
 * - **Nothing lost**: when it all settles, the server holds each field's
 *   last submission and every names edit, the screen closed or not, unless
 *   access, the sign-in or another tab's change came after (OPUS-16,
 *   M3B-ASTRA-11).
 * - **One at a time**: no request goes out while another is out, a body
 *   save included.
 * - **The body shows its newest answer**: a body save's answer shows its
 *   body and revision at once, and when nothing is out, the page shows the
 *   body the server stored last, if nothing changed since the newest answer.
 * - **Every body save settles**: each of the editor's saves is answered,
 *   refused or given up, never left waiting, the store's end included, and
 *   so does each read it asks for, with the page as it shows.
 * - **A closing screen sends the body**: the body save the editor hands
 *   over as the screen closes goes with the writes left, under the session
 *   it began under, unless the sign-in or the session moved on, and a save
 *   given up on or asked while the page could not be written never goes.
 */

const { seed, runs } = runSettings(process.env);
const PAGE_ID = "0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b";
const TEXT_KEYS = ["title", "class"] as const;
const KEYS = ["title", "class", "status"] as const;
type Key = (typeof KEYS)[number];
const TITLES = ["Corin", "Corin Ash", "Ash ", "Birch"];
const CLASSES = ["F1", "F2", "F3", "BAD", ""];
const STATUSES = ["", "alive", "dead", "missing"];
const NAMES = ["Ash", "Elm", "Fir"];
const REMOTE_TITLES = ["Remote", "Birch"];
const TYPES: PageType[] = ["character", "person", "lore"];
const ROLES: Role[] = ["dm", "player", "viewer"];

type Account = "A" | "B";
let harnesses = 0;
type Answer = { ok: unknown } | { error: ApiError };
const BODIES = ["", "a", "ab", "Mira"];

type Request = {
  kind: "read" | "write" | "retype" | "body";
  body?: PropertiesInput;
  to?: PageType;
  req?: SaveRequest;
  account: Account;
  session: string;
  /** Which of the page's stores sent it. */
  store: number;
  answer: Answer | null;
  version: number;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};
/** One of the editor's body saves: its request, the signal it may abort, how it settled, and whether it was aborted before it went or asked while the page could not be written. */
type BodyAsk = { req: SaveRequest; abort: AbortController; settled: boolean; abortedUnsent: boolean; unwritable: boolean; saved: boolean; failed: boolean; follows: string | null };

function asBody(text: string): BodyJson {
  return { type: "doc", content: [text === "" ? { type: "paragraph" } : { type: "paragraph", content: [{ type: "text", text }] }] };
}
type NameEdit = { remove: string } | { add: string };

/** A field's text in the form the server stores it. */
function canon(key: Key, text: string): string {
  return key === "title" ? cleanTitle(text) : text.trim();
}

function applyEdit(names: string[], edit: NameEdit): string[] | null {
  if ("add" in edit) return [...names, edit.add];
  const at = names.indexOf(edit.remove);
  return at < 0 ? null : names.filter((_, i) => i !== at);
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** The fake server, the device's sign-in, and the model of what the user meant. */
class Harness {
  // The server.
  type: PageType = "character";
  title = "Corin";
  fields: Record<string, FieldValue> = { class: "F1", status: "alive", other_names: ["Ash", "Birch"] };
  version = 0;
  role: Role;
  archived = false;
  readonly audience: "dms" | "author";
  account: Account = "A";
  // The device.
  generation = 0;
  readonly since: number;
  /** The screen closed: its store sends the writes left, and no read (D-261202-33). */
  closed = false;
  /** Every store this page has had, the newest the open screen's, each reopened after the last closed (M3B-ASTRA-16). */
  readonly stores: PageStore[] = [];
  readonly closedStores = new Set<number>();
  readonly sessionChangedStores = new Set<number>();
  /** The step of the last reopen: what the screens before it showed is not this one's. */
  reopenedAt = 0;
  /** This page's key among the draining stores, one per harness, as usePageStore keys a page under one sign-in. */
  readonly key = `model:${++harnesses}`;
  /** The device signed in again in this tab. */
  switched = false;
  /** The session the device's cookie is, which another tab's sign-in changes, and the one the store's requests name. */
  cookieSession = "A1";
  readonly storeSession = "A1";
  /** The store was answered `409 session_changed`. */
  sessionChanged = false;
  /** A field write was refused, and no read has answered since to tell why. */
  awaitingCheck = false;
  /** The device moved on: signed in as another account, or left the page. The user no longer acts on this screen. */
  away = false;
  learned: { role: Role; archived: boolean };
  /** The server's role changed since the store last learned a new one, so what it shows may have been read under either. */
  roleMoved = false;
  readonly requests: Request[] = [];
  readonly timers: Array<{ run: () => void; ms: number; cancelled: boolean }> = [];
  newestSeen = 0;
  store: PageStore;
  // The model.
  step = 0;
  lastDrop = 0;
  typed: Partial<Record<Key, string>> = {};
  /** Fields typed while a type change was on its way, which that change may take away, or whose text waits apart since one did, and goes by itself once the field is back (`strays()`). */
  typedUnsure: Partial<Record<Key, boolean>> = {};
  /** Each field's last submission: `bad` the server refuses, `unsure` sent before the store saw another tab's type change. */
  submitted: Partial<Record<Key, { value: string; bad: boolean; unsure: boolean; writable: boolean; step: number }>> = {};
  /** The server's version when another tab last changed the type, which the store has not seen until an answer at least that new. */
  remoteType = 0;
  remoteAfter: Partial<Record<Key, boolean>> = {};
  refused: Partial<Record<Key, boolean>> = {};
  nameIntent: { value: string; submitted: boolean } | null = null;
  readonly edits: Array<{ edit: NameEdit; step: number; writable: boolean }> = [];
  matched = 0;
  // The body, on the server and in the editor.
  bodyText = "";
  bodyRev = 0;
  bodySave: string | null = null;
  /** The newest body revision an answer has shown the store. */
  bodySeen = 0;
  /** The revision the editor heard last, the base of its next save. */
  bodyKnown = 0;
  /** Typed in the editor and not yet asked for, as autosave holds edits until its pause. */
  bodyUnsent: string | null = null;
  readonly bodyAsks: BodyAsk[] = [];
  bodyIds = 0;
  /** The body saves that went out, by save ID, since the store builds a closing save's base as it sends it. */
  readonly bodiesSent = new Set<string>();
  /** The body saves the server stored, by save ID, whether or not their answer reached the tab. */
  readonly bodiesStored = new Set<string>();
  /** Whether each body save's last answer delivered says what became of it, by save ID: no answer and a refusal that proves nothing do not. */
  readonly bodyKnownOutcome = new Map<string, boolean>();
  /** Another tab saved the body at least once, so a save of this tab's may meet a conflict. */
  remoteBodies = 0;
  /** The body saves each screen's editor handed over as it closed, whether the server would have taken a write then, and when. */
  readonly closingAsks: Array<{ ask: BodyAsk; writable: boolean; step: number }> = [];
  /** Whether the open screen's editor is there: a reopened screen's comes once its page shows, and opens at its revision. */
  editorOpen = true;
  /** The editor's reads, and whether each settled with the page as it showed. */
  readonly readAsks: Array<{ settled: boolean; right: boolean }> = [];

  constructor(audience: "dms" | "author", role: Role) {
    this.audience = audience;
    this.role = role;
    this.learned = { role, archived: false };
    this.since = this.generation;
    this.store = this.#open();
  }

  /** A store for a screen that opens now, after the page's draining store if any, as usePageStore makes it. */
  #open(): PageStore {
    const after = drainingStore(this.key);
    const n = this.stores.length;
    const store = new PageStore(this.learned, {
      transport: {
        read: () => this.#send(n, { kind: "read" }) as Promise<Page>,
        write: (body) => this.#send(n, { kind: "write", body }) as never,
        retype: (to) => this.#send(n, { kind: "retype", to }) as never,
        saveBody: (req) => this.#send(n, { kind: "body", req }),
      },
      generation: () => this.generation,
      schedule: (run, ms) => {
        const timer = { run, ms, cancelled: false };
        this.timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
      signedOut: () => {
        this.generation++;
      },
      retry: () => {},
      after,
    });
    // The screen's editor hands its last edits over as the screen closes, before the store decides what is left to send.
    // Typing made while a save is out goes behind it, built on its answer (D-261202-33).
    store.beforeClose(() => {
      if (this.bodyUnsent === null) return;
      this.#askBody(this.bodyUnsent, this.bodyWaiting() ?? null);
      this.closingAsks.push({ ask: this.bodyAsks.at(-1)!, writable: this.#serverWrites(), step: this.step });
    });
    this.stores.push(store);
    return store;
  }

  /** Which store is the open screen's. */
  get current(): number {
    return this.stores.length - 1;
  }

  get state(): PageState {
    return this.store.snapshot();
  }

  #send(store: number, request: Pick<Request, "kind" | "body" | "to" | "req">): Promise<unknown> {
    // Ended sends nothing.
    assert.equal(this.generation, this.since, `a ${request.kind} went out under a sign-in that had ended`);
    assert.ok(!this.sessionChangedStores.has(store), `a ${request.kind} went out after the server said session_changed`);
    assert.ok(!(this.closedStores.has(store) && request.kind === "read"), "a read went out after the screen closed");
    // One page, one request at a time, across a close and a reopen too (M3B-ASTRA-16), a body save included, but for a
    // closed screen's read, whose answer changes nothing (OPUS-23).
    assert.ok(
      this.requests.every((r) => r.store === store || (r.kind === "read" && this.closedStores.has(r.store))),
      "two screens of one page had requests out at once",
    );
    assert.equal(this.requests.filter((r) => r.store === store).length, 0, `a ${request.kind} went out while another request was out`);
    if (request.kind === "body" && request.req !== undefined) {
      const sent = request.req;
      const ask = this.bodyAsks.find((a) => a.req.saveId === sent.saveId);
      assert.ok(!ask?.abortedUnsent, "a body save went after its editor gave up on it");
      assert.ok(!ask?.unwritable, "a body save asked while the page could not be written went");
      // No save goes from a base while another from that base has an outcome not known (M4C2-ASTRA-08): a closing
      // editor's last edits go only once the save they follow never went, or was answered with what became of it.
      const follows = ask?.follows ?? null;
      if (follows !== null && this.bodiesSent.has(follows)) assert.equal(this.bodyKnownOutcome.get(follows), true, "a save handed over behind another went while that one's outcome was not known");
      this.bodiesSent.add(sent.saveId);
    }
    return new Promise((resolve, reject) => this.requests.push({ ...request, account: this.account, session: this.storeSession, store, answer: null, version: 0, resolve, reject }));
  }

  /** Whether the server would take a write of this store's now: its session the cookie's, and the account a writer. */
  #serverWrites(): boolean {
    return this.cookieSession === this.storeSession && this.canWrite("A");
  }

  canRead(account: Account): boolean {
    if (this.audience === "author") return account === "A";
    return account === "B" || this.role === "dm";
  }

  canWrite(account: Account): boolean {
    if (!this.canRead(account) || this.archived) return false;
    return account === "B" || (this.audience === "dms" ? this.role === "dm" : this.role !== "viewer");
  }

  names(): string[] {
    const names = this.fields.other_names;
    return Array.isArray(names) ? (names as string[]) : [];
  }

  properties() {
    return { id: PAGE_ID, type: this.type, title: this.title, fields: structuredClone(this.fields), updatedAt: `v${this.version}` };
  }

  /** The server processes `request`, as it stands now. */
  process(request: Request): void {
    const refuse = (status: number, code: string, detail: Record<string, unknown> = {}) => ({ error: new ApiError(status, code as never, null, detail) });
    const { account } = request;
    if (request.kind === "write" && request.body?.otherNames !== undefined) this.#matchNames(request.body.otherNames);
    if (request.session !== this.cookieSession) request.answer = refuse(409, "session_changed");
    else if (!this.canRead(account)) request.answer = refuse(404, "not_found");
    else if (request.kind === "read") request.answer = { ok: { ...this.properties(), audience: this.audience === "dms" ? { kind: "dms", readers: [] } : { kind: "author" }, body: asBody(this.bodyText), bodyRev: this.canWrite(account) ? this.bodyRev : null, links: {}, canEdit: this.canWrite(account), trashed: false, trash: null, images: [], cover: null, secrets: [] } satisfies Page };
    else if (request.kind === "body" && request.req !== undefined) request.answer = this.#saveBody(request.req, account);
    else if (this.archived) request.answer = refuse(409, "campaign_archived");
    else if (!this.canWrite(account)) request.answer = refuse(403, "read_only");
    else if (request.kind === "retype" && request.to !== undefined) {
      const { kept } = keptFields(this.type, request.to, this.fields);
      this.fields = Object.fromEntries(Object.entries(this.fields).filter(([key]) => kept.includes(key)));
      this.type = request.to;
      this.version++;
      request.answer = { ok: { properties: this.properties(), links: {} } };
    } else request.answer = this.#write(request.body ?? {});
    request.version = this.version;
  }

  /** The body route's rule, as server/pages/body.ts applies it: a save already applied answers first, by its save ID. */
  #saveBody(req: SaveRequest, account: Account): Answer {
    const refuse = (status: number, code: string, detail: Record<string, unknown> = {}) => ({ error: new ApiError(status, code as never, null, detail) });
    if (this.bodySave === req.saveId && this.bodyRev === req.baseRev + 1) return { ok: { bodyRev: this.bodyRev, links: {} } };
    if (this.archived) return refuse(409, "campaign_archived");
    if (!this.canWrite(account)) return refuse(403, "read_only");
    if (this.bodyRev !== req.baseRev) return refuse(409, "page_changed", { bodyRev: this.bodyRev, secrets: [] });
    this.bodyRev++;
    this.bodyText = (req.doc.content?.[0] as { content?: Array<{ text: string }> } | undefined)?.content?.[0]?.text ?? "";
    this.bodySave = req.saveId;
    this.bodiesStored.add(req.saveId);
    return { ok: { bodyRev: this.bodyRev, links: {} } };
  }

  #write(body: PropertiesInput): Answer {
    // Other names only over the list they were built on, as the route takes them (M4-NAMES-BASE): one screen's lists
    // meet a stored list of another only after a write of its own was stored with its answer lost.
    if (body.otherNames !== undefined) {
      assert.ok(body.otherNamesBase !== undefined, "Other names went without their base");
      const now = this.names();
      const same = (a: readonly string[], b: readonly string[]) => JSON.stringify(a) === JSON.stringify(b);
      if (!same(now, body.otherNamesBase) && !same(now, body.otherNames)) return { error: new ApiError(409, "names_changed", null, { names: [...now] }) };
    }
    for (const [key, value] of Object.entries(body.fields ?? {})) {
      const field = fieldOf(this.type, key);
      if (field === undefined || value === "BAD" || (value !== null && fieldValue(field, value) === undefined)) return { error: new ApiError(400, "invalid_body", null, { field: `fields.${key}` }) };
    }
    if (body.title !== undefined) this.title = body.title;
    for (const [key, value] of Object.entries(body.fields ?? {})) {
      if (value === null) delete this.fields[key];
      // A pages field stores a handle and the title for each page it names, and keeps each handle it is sent as stored, as the server does.
      else {
        const before = Array.isArray(this.fields[key]) ? (this.fields[key] as Array<{ link: string; text: string }>) : [];
        this.fields[key] = Array.isArray(value) ? value.map((entry) => ("link" in entry ? (before.find((e) => e.link === entry.link) ?? { link: entry.link, text: "Saltmere" }) : { link: `link-${entry.pageId}`, text: "Saltmere" })) : value;
      }
    }
    if (body.otherNames !== undefined) {
      if (body.otherNames.length === 0) delete this.fields.other_names;
      else this.fields.other_names = body.otherNames;
    }
    this.version++;
    return { ok: { properties: this.properties(), links: {} } };
  }

  /**
   * The lists the next user edits from `from` can make of `before`, one per
   * prefix, each applied in order: an edit the screen could not take, made
   * while the page was not writable or before a drop, may be left out. Each
   * list counts the fewest edits left out to make it, and `applied` holds
   * those whose prefix's last edit was applied.
   */
  #prefixes(before: string[], from: number): Array<{ end: number; lists: Map<string, number>; applied: Map<string, number> }> {
    let lists = new Map([[JSON.stringify(before), 0]]);
    const out: Array<{ end: number; lists: Map<string, number>; applied: Map<string, number> }> = [];
    const keep = (into: Map<string, number>, list: string, skips: number) => into.set(list, Math.min(skips, into.get(list) ?? Infinity));
    for (let i = from; i < this.edits.length; i++) {
      const { edit, step, writable } = this.edits[i]!;
      const applied = new Map<string, number>();
      const next = new Map<string, number>();
      for (const [raw, skips] of lists) {
        const list = JSON.parse(raw) as string[];
        const made = JSON.stringify(applyEdit(list, edit) ?? list);
        keep(applied, made, skips);
        keep(next, made, skips);
        if (!writable || step <= this.lastDrop) keep(next, raw, skips + 1);
      }
      lists = next;
      out.push({ end: i + 1, lists, applied });
    }
    return out;
  }

  /**
   * Each edit once, in order: a names write is the names the server holds
   * with the next user edits applied, the last of them among them. The run
   * it carried leaves out the fewest edits, and of those it is the longest,
   * as edits that cancel may stand between the edits it carried.
   */
  #matchNames(after: string[]): void {
    const before = this.names();
    const key = JSON.stringify(after);
    let made: { end: number; skips: number } | null = null;
    for (const { end, applied } of this.#prefixes(before, this.matched)) {
      const skips = applied.get(key);
      if (skips !== undefined && (made === null || skips <= made.skips)) made = { end, skips };
    }
    assert.ok(made !== null, `names ${key} from ${JSON.stringify(before)} are no run of the user's next edits`);
    this.matched = made.end;
  }

  /** The request fails before the server sees it, as a lost connection or a 500 does, or a write the server refuses for space. */
  fail(request: Request, how: number): void {
    // A failed names write still was the next user edit, which the failure took with it.
    if (request.kind === "write" && request.body?.otherNames !== undefined) this.#matchNames(request.body.otherNames);
    const failing = request.req?.saveId;
    for (const ask of this.bodyAsks) if (ask.req.saveId === failing) ask.failed = true;
    const errors = [new ApiError(0, "network", null), new ApiError(500, undefined, null), new ApiError(409, "page_space", null, { max: 2_097_152, cap: "player" })];
    request.answer = { error: errors[how % (request.kind === "write" || request.kind === "body" ? 3 : 2)]! };
    request.version = this.version;
  }

  async deliver(request: Request): Promise<void> {
    this.requests.splice(this.requests.indexOf(request), 1);
    const answer = request.answer;
    assert.ok(answer !== null);
    if (request.kind === "body" && request.req !== undefined) {
      const failed = "error" in answer ? saveFailure(answer.error) : null;
      this.bodyKnownOutcome.set(request.req.saveId, failed === null || (failed.kind !== "temporary" && !provesNothing(failed)));
    }
    // What the open screen knows comes from its own store's answers. A closed one's still reach the server.
    const own = request.store === this.current;
    const failedRead = own && request.kind === "read" && "error" in answer && answer.error.code !== "session_changed";
    if ("ok" in answer) {
      if (own && request.kind === "read") this.awaitingCheck = false;
      if (own && request.kind !== "body") this.newestSeen = Math.max(this.newestSeen, request.version);
      const rev = (answer.ok as { bodyRev?: number }).bodyRev;
      if (own && typeof rev === "number") this.bodySeen = Math.max(this.bodySeen, rev);
      // A later write of the same value went through, so the earlier refusal no longer stands.
      for (const key of KEYS) {
        const sent = key === "title" ? request.body?.title : request.body?.fields?.[key];
        if (request.kind === "write" && sent !== undefined && this.submitted[key]?.value === String(sent ?? "")) delete this.refused[key];
      }
      request.resolve(answer.ok);
    } else if (answer.error.code === "session_changed") {
      this.sessionChanged = true;
      this.sessionChangedStores.add(request.store);
      if (own) {
        this.away = true;
        this.drop();
      }
      request.reject(answer.error);
    } else {
      // A field's last submission refused, or failed, says so, and is not stored. A closed screen's write carries
      // only a submission made before the screen open now.
      for (const key of KEYS) {
        const sent = key === "title" ? request.body?.title : request.body?.fields?.[key];
        const last = this.submitted[key];
        if (request.kind === "write" && sent !== undefined && last?.value === String(sent ?? "") && (own || last.step <= this.reopenedAt)) this.refused[key] = true;
      }
      if (own && request.kind === "write" && answer.error.code === "invalid_body" && request.body?.fields !== undefined) this.awaitingCheck = true;
      if (own && request.kind === "read" && answer.error.code === "not_found") this.awaitingCheck = false;
      request.reject(answer.error);
    }
    await flush();
    if (failedRead && this.awaitingCheck && !this.state.ended) {
      const s = this.state;
      // A ready page shows the panel's words, and a failed one its own.
      assert.ok(s.view !== "ready" || s.readError !== null, "a failed read left a refused field's check without words");
      assert.ok(s.checks.length > 0 || s.view === "gone", "a failed read dropped a refused field's check");
    }
    // A store still on its sign-in ends on session_changed, says so and keeps nothing it read, the body included. One
    // whose sign-in ended has ended already.
    if (answer !== null && "error" in answer && answer.error.code === "session_changed" && !this.switched) {
      const ended = this.stores[request.store]!.snapshot();
      assert.ok(ended.sessionChanged && ended.ended, "the store did not end on session_changed");
      assert.equal(ended.server, null, "a store stopped by session_changed kept the page it read");
    }
    // The body shows its newest answer: a body save's answer, at once.
    if (own && request.kind === "body" && "ok" in answer && !this.away && this.state.server !== null) {
      const rev = (answer.ok as { bodyRev: number }).bodyRev;
      assert.equal(this.state.server.bodyRev, rev, "a body save's answer does not show its revision");
      assert.deepEqual(this.state.server.body, request.req?.doc, "a body save's answer does not show its body");
    }
  }

  /**
   * The editor's body save, one at a time, as autosave sends them, or, as
   * the screen closes, one behind the save still out (`after`), from that
   * save's base until the store builds it on that save's answer.
   */
  #askBody(text: string, after: BodyAsk | null = null): void {
    this.bodyUnsent = null;
    const req: SaveRequest = { baseRev: after?.req.baseRev ?? this.bodyKnown, saveId: `save-${++this.bodyIds}`, doc: asBody(text), newLinks: {} };
    // A save asked while the page shows read only or gone, as a late timer of the editor's could, or while it is hidden
    // for an archive or a role that cannot write it, is refused, never sent.
    const s = this.state;
    const unwritable = s.view === "gone" || (s.view === "ready" && !editable(s)) || (s.paused && (s.membership.archived || s.server?.canEdit !== true || s.server.trashed));
    const ask: BodyAsk = { req, abort: new AbortController(), settled: false, abortedUnsent: false, unwritable, saved: false, failed: false, follows: after?.req.saveId ?? null };
    this.bodyAsks.push(ask);
    this.store.saveBody(req, ask.abort.signal, after?.req ?? null).then(
      (answer) => {
        ask.settled = true;
        const rev = (answer as { bodyRev?: number }).bodyRev;
        if (typeof rev === "number") {
          this.bodyKnown = rev;
          ask.saved = true;
        }
      },
      (error: unknown) => {
        ask.settled = true;
        // A conflict tells the editor the newer revision, which Keep my version saves from.
        if (error instanceof ApiError && error.code === "page_changed" && typeof error.detail.bodyRev === "number") this.bodyKnown = error.detail.bodyRev;
      },
    );
  }

  /**
   * Whether the open screen's editor is there to act. A reopened screen
   * draws its editor once its page shows, which waits for the closed
   * screen's store to end, and the editor starts from that page's revision.
   */
  #editorHere(): boolean {
    if (this.editorOpen) return true;
    const page = shownPage(this.state);
    if (page === null) return false;
    this.editorOpen = true;
    this.bodyKnown = page.bodyRev ?? 0;
    return true;
  }

  /** The body save still waiting on the store, if any. */
  bodyWaiting(): BodyAsk | undefined {
    return this.bodyAsks.find((a) => !a.settled);
  }

  /**
   * The next timer that may run. A request is answered within the time a
   * screen waits for the one before it: what a page does once one takes
   * longer has tests of its own (moreSee.test.ts).
   */
  due(): Harness["timers"][number] | undefined {
    return this.timers.find((t) => !t.cancelled && (t.ms < CLOSE_BOUND_MS || this.requests.length === 0));
  }

  /** Everything the store and the server have waiting, run to the end. */
  async settle(): Promise<void> {
    for (let guard = 0; guard < 200; guard++) {
      const timer = this.due();
      if (timer !== undefined) {
        timer.cancelled = true;
        if (timer.ms !== CLOSE_BOUND_MS) this.#submitted("title");
        timer.run();
        await flush();
        continue;
      }
      const request = this.requests[0];
      if (request === undefined) return;
      if (request.answer === null) this.process(request);
      await this.deliver(request);
      this.observe();
      this.check();
    }
    assert.fail("the store never settled");
  }

  /** The model's side of a submission. */
  #submitted(key: Key): void {
    const text = this.typed[key];
    if (text === undefined) return;
    delete this.typed[key];
    // A field submitted before the store has seen another tab's type change may be refused for it, which the notice says.
    const unseen = key !== "title" && (this.newestSeen < this.remoteType || typeChanging(this.state) || this.typedUnsure[key] === true);
    this.submitted[key] = { value: canon(key, text), bad: text === "BAD", unsure: unseen, writable: this.#serverWrites(), step: this.step };
    delete this.typedUnsure[key];
    delete this.remoteAfter[key];
    delete this.refused[key];
  }

  drop(): void {
    this.lastDrop = this.step;
  }

  async act(ev: Ev): Promise<void> {
    this.step++;
    const s = this.state;
    const user = !this.away && editable(s);
    const pick = <T>(list: readonly T[], n: number): T | undefined => list[n % Math.max(1, list.length)];
    switch (ev.e) {
      case "type": {
        if (!user || (ev.key !== "title" && fieldOf(s.server!.type, ev.key) === undefined)) return;
        const values = ev.key === "title" ? TITLES : CLASSES;
        const value = values[ev.v % values.length]!;
        this.typed[ev.key] = value;
        this.typedUnsure[ev.key] = ev.key !== "title" && (typeChanging(s) || this.newestSeen < this.remoteType);
        this.store.dispatch({ type: "type", key: ev.key, value });
        return;
      }
      case "submit":
        if (!user) return;
        this.#submitted(ev.key);
        this.store.dispatch({ type: "submit", key: ev.key });
        return;
      case "choose": {
        if (!user || fieldOf(s.server!.type, "status") === undefined) return;
        const value = STATUSES[ev.v % STATUSES.length]!;
        this.typed.status = value;
        this.#submitted("status");
        this.store.dispatch({ type: "choose", key: "status", value });
        return;
      }
      case "tick": {
        const timer = this.due();
        if (timer === undefined) return;
        timer.cancelled = true;
        if (!this.away && timer.ms !== CLOSE_BOUND_MS) this.#submitted("title");
        timer.run();
        await flush();
        return;
      }
      case "openName":
        if (!user || s.nameDraft !== null || namesOf(s).length >= 10) return;
        this.store.dispatch({ type: "openName" });
        this.nameIntent = { value: "", submitted: false };
        return;
      case "typeName":
        if (!user || s.nameDraft === null) return;
        this.nameIntent = { value: NAMES[ev.v % NAMES.length]!, submitted: false };
        this.store.dispatch({ type: "typeName", value: this.nameIntent.value });
        return;
      case "submitName":
        if (!user || s.nameDraft === null) return;
        if (this.nameIntent !== null && !this.nameIntent.submitted && this.nameIntent.value !== "") this.edits.push({ edit: { add: this.nameIntent.value }, step: this.step, writable: this.#serverWrites() });
        if (this.nameIntent !== null) this.nameIntent = { ...this.nameIntent, submitted: true };
        this.store.dispatch({ type: "submitName" });
        return;
      case "remove": {
        const name = pick(namesOf(s), ev.pick);
        if (!user || name === undefined) return;
        // The screen's list loses it: an add of it not yet sent never goes, as the list goes whole (M3D-OPUS-4).
        this.edits.push({ edit: { remove: name }, step: this.step, writable: this.#serverWrites() });
        this.store.dispatch({ type: "removeName", name });
        return;
      }
      case "retype":
        if (!user) return;
        this.drop();
        void this.store.changeType(TYPES[ev.v % TYPES.length]!);
        return;
      case "tab":
        if (!this.away) this.store.dispatch({ type: "read" });
        return;
      case "typeBody":
        // Only an editor the page shows writable takes typing.
        if (user && this.#editorHere()) this.bodyUnsent = BODIES[ev.v % BODIES.length]!;
        return;
      case "body":
        // Autosave's pause: the edits typed go as one save, and only one is out at a time.
        if (this.away || this.state.ended || this.bodyUnsent === null || this.bodyWaiting() !== undefined || !this.#editorHere()) return;
        this.#askBody(this.bodyUnsent);
        await flush();
        return;
      case "abortBody": {
        const waiting = this.bodyWaiting();
        if (waiting === undefined) return;
        waiting.abortedUnsent = !this.requests.some((r) => r.req?.saveId === waiting.req.saveId);
        waiting.abort.abort();
        await flush();
        return;
      }
      case "readNow": {
        if (this.away || !this.#editorHere()) return;
        const ask = { settled: false, right: true };
        this.readAsks.push(ask);
        const store = this.store;
        void store.readNow().then((page) => {
          ask.settled = true;
          // It answers the page as its own screen shows it then, or null for a read that failed, was dropped or came
          // too late to show, even once a reopened screen shows the page.
          ask.right = page === null || page === shownPage(store.snapshot());
        });
        await flush();
        return;
      }
      case "remoteBody":
        this.remoteBodies++;
        this.bodyRev++;
        this.bodyText = "other";
        this.bodySave = `other-${this.bodyRev}`;
        return;
      case "process": {
        const request = pick(
          this.requests.filter((r) => r.answer === null),
          ev.pick,
        );
        if (request !== undefined) this.process(request);
        return;
      }
      case "deliver": {
        const request = pick(
          this.requests.filter((r) => r.answer !== null),
          ev.pick,
        );
        if (request !== undefined) await this.deliver(request);
        return;
      }
      case "remoteTitle":
        this.title = REMOTE_TITLES[ev.v % REMOTE_TITLES.length]!;
        this.version++;
        this.remoteAfter.title = true;
        return;
      case "remoteType": {
        const to = TYPES[ev.v % TYPES.length]!;
        const { kept } = keptFields(this.type, to, this.fields);
        this.fields = Object.fromEntries(Object.entries(this.fields).filter(([key]) => kept.includes(key)));
        this.type = to;
        this.version++;
        this.remoteType = this.version;
        this.remoteAfter.class = true;
        this.remoteAfter.status = true;
        this.drop();
        return;
      }
      case "role":
        this.role = ROLES[ev.v % ROLES.length]!;
        this.roleMoved = true;
        this.drop();
        return;
      case "archive":
        this.archived = !this.archived;
        this.drop();
        return;
      case "learn":
        if (this.away) return;
        // Only a membership the store has not had starts a new epoch, so only that one rules out reads from before it.
        if (this.learned.role !== this.role || this.learned.archived !== this.archived) this.roleMoved = false;
        this.learned = { role: this.role, archived: this.archived };
        // An archive drops every draft while the page is hidden for its read.
        if (this.archived) {
          this.typed = {};
          this.typedUnsure = {};
          this.nameIntent = null;
        }
        this.drop();
        this.store.dispatch({ type: "membership", ...this.learned });
        return;
      case "fail": {
        const request = pick(
          this.requests.filter((r) => r.answer === null),
          ev.pick,
        );
        if (request !== undefined) this.fail(request, ev.how);
        return;
      }
      case "lose": {
        const request = pick(
          this.requests.filter((r) => r.kind === "body" && r.answer !== null && "ok" in r.answer),
          ev.pick,
        );
        if (request !== undefined) request.answer = { error: new ApiError(0, "network", null) };
        return;
      }
      case "switch":
        this.generation++;
        this.account = "B";
        this.away = true;
        this.switched = true;
        this.drop();
        return;
      case "otherTab":
        // Another tab signs out and in as another DM: the cookie changes, this tab's sign-in does not.
        this.cookieSession = "B1";
        this.account = "B";
        this.drop();
        return;
      case "unmount": {
        if (this.away) return;
        // Closing submits each typed draft, as a blur would, and the name being added, behind a membership's read
        // too, as a field's draft goes (M3B-ASTRA-17).
        for (const key of KEYS) this.#submitted(key);
        if (this.nameIntent !== null && !this.nameIntent.submitted && this.nameIntent.value !== "") this.edits.push({ edit: { add: this.nameIntent.value }, step: this.step, writable: this.#serverWrites() });
        this.closed = true;
        this.closedStores.add(this.current);
        this.away = true;
        closeStore(this.key, this.store);
        await flush();
        return;
      }
      case "reopen":
        // The page opens again in this tab, under the same sign-in, while the last screen's store may still send.
        if (!this.closed || this.switched || this.sessionChanged || this.cookieSession !== this.storeSession) return;
        this.closed = false;
        this.away = false;
        this.reopenedAt = this.step;
        this.typed = {};
        this.typedUnsure = {};
        this.nameIntent = null;
        this.awaitingCheck = false;
        // The closed screen's editor handed its typing over or lost it, and the new one comes with the page.
        this.bodyUnsent = null;
        this.editorOpen = false;
        this.store = this.#open();
        await flush();
        return;
    }
  }

  /** The model follows what the screen dropped: drafts go once the page shows read only or gone. */
  observe(): void {
    const s = this.state;
    if (s.view === "gone" || (s.view === "ready" && !editable(s))) {
      this.drop();
      this.typed = {};
      this.typedUnsure = {};
      this.nameIntent = null;
    }
    if (s.nameDraft === null) this.nameIntent = null;
    if (s.server !== null) {
      for (const key of ["class", "status"] as const) {
        const typed = this.typed[key];
        if (typed === undefined || fieldOf(s.server.type, key) !== undefined) continue;
        if (typed !== "" && !this.typedUnsure[key]) assert.deepEqual(strays(s).find(([k]) => k === key), [key, typed], `${key} lost what was typed with its field`);
        delete this.typed[key];
        this.typedUnsure[key] = true;
      }
    }
    // Once no store intends a list and no names write waits or is out, every edit so far either went or was dropped
    // with the writes: the server's names are what they made, those made before a drop applied or not, and none is
    // left to match, so a later edit of the same name is matched to its own write.
    const namesIdle =
      !this.requests.some((r) => r.kind === "write" && r.body?.otherNames !== undefined) &&
      this.stores.every((store) => {
        const { queue, sent, held, names } = store.snapshot();
        return names === null && ![...queue, ...sent, ...held].some((op) => op.kind === "names");
      });
    if (namesIdle && this.matched < this.edits.length && this.#prefixes(this.names(), this.matched).at(-1)?.lists.has(JSON.stringify(this.names()))) this.matched = this.edits.length;
  }

  /** Whether the screen shows `key` as a writer sees it. */
  #writable(key: Key): boolean {
    const s = this.state;
    return !this.away && editable(s) && s.server !== null && (key === "title" || fieldOf(s.server.type, key) !== undefined);
  }

  check(): void {
    const s = this.state;
    // Unreadable never shows: once the store knows a role that cannot read a DM page, and the server's has not moved since.
    if (!this.away && this.audience === "dms" && this.learned.role !== "dm" && !this.roleMoved) assert.notEqual(s.view, "ready", "a DM page shows to a role that cannot read it");
    for (const key of KEYS) {
      if (!this.#writable(key)) continue;
      const typed = this.typed[key];
      const shown = textOf(s, key);
      // Typing survives.
      if (typed !== undefined && !this.typedUnsure[key]) assert.equal(shown, typed, `${key} lost what was typed`);
      const last = this.submitted[key];
      // A submission shows.
      if (typed === undefined && last !== undefined && !last.unsure && last.step > this.lastDrop && last.step > this.reopenedAt && !this.remoteAfter[key]) assert.equal(canon(key, shown), last.value, `${key} does not show its submission`);
    }
    // Newest shows.
    const idle = s.queue.length === 0 && s.sent.length === 0 && this.requests.length === 0;
    if (idle && !this.away && s.view === "ready" && this.version === this.newestSeen && s.server !== null) {
      for (const key of KEYS) {
        if (!this.#writable(key) || this.typed[key] !== undefined || this.typedUnsure[key] || this.submitted[key]?.bad || this.submitted[key]?.unsure || this.refused[key]) continue;
        const stored = key === "title" ? this.title : (this.fields[key] ?? "");
        assert.equal(canon(key, textOf(s, key)), String(stored), `${key} shows an older value than the newest answer`);
      }
      assert.deepEqual(namesOf(s), this.names(), "the names show an older list than the newest answer");
      // The body shows its newest answer, when nothing changed since.
      const page = shownPage(s);
      if (page !== null && this.bodyRev === this.bodySeen) {
        // A reader receives no revision (docs/design/m4-audiences.md, D-261206-15).
        assert.equal(page.bodyRev, page.canEdit ? this.bodyRev : null, "the body shows an older revision than the newest answer");
        assert.deepEqual(page.body, asBody(this.bodyText), "the body shows an older body than the newest answer");
      }
      // A refusal says so: with the draft's words, or the panel's notice for a field the type took away. One the page
      // holds all the same is saved (SAY-OPUS-12).
      for (const key of KEYS) {
        const last = this.submitted[key];
        if (last?.value === String((key === "title" ? this.title : this.fields[key]) ?? "")) continue;
        if (!this.#writable(key) || this.typed[key] !== undefined || last === undefined || !(last.bad || this.refused[key]) || last.unsure || last.step <= this.lastDrop || last.step <= this.reopenedAt || this.remoteAfter[key]) continue;
        assert.equal(s.drafts[key]?.state, "refused", `${key}'s refused submission does not say so`);
        assert.ok((s.drafts[key]?.error ?? null) !== null || s.notice !== null, `${key}'s refused submission has no words`);
      }
    }
  }

  /** Nothing lost, once everything has settled. */
  final(): void {
    if (this.switched || this.sessionChanged) return;
    for (const n of this.closedStores) assert.ok(this.stores[n]!.snapshot().ended, "a closed screen's store did not end once its writes were answered");
    if (!this.closed && this.state.view !== "ready") return;
    for (const key of KEYS) {
      const last = this.submitted[key];
      if (last === undefined || last.bad || last.unsure || !last.writable || last.step <= this.lastDrop || this.remoteAfter[key] || this.refused[key]) continue;
      if (key !== "title" && fieldOf(this.type, key) === undefined) continue;
      const stored = key === "title" ? this.title : (this.fields[key] ?? "");
      assert.equal(String(stored), last.value, `the server lost ${key}'s last submission`);
    }
    // Every names edit not yet in a write left the names as the server holds them, as an add then its remove does.
    const left = this.#prefixes(this.names(), this.matched).at(-1);
    if (left !== undefined) assert.ok(left.lists.has(JSON.stringify(this.names())), `the names edits ${JSON.stringify(this.edits.slice(this.matched).map((e) => e.edit))} were lost`);
  }
}

type Ev =
  | { e: "type"; key: (typeof TEXT_KEYS)[number]; v: number }
  | { e: "submit"; key: (typeof TEXT_KEYS)[number] }
  | { e: "choose"; v: number }
  | { e: "tick" }
  | { e: "openName" }
  | { e: "typeName"; v: number }
  | { e: "submitName" }
  | { e: "remove"; pick: number }
  | { e: "retype"; v: number }
  | { e: "tab" }
  | { e: "typeBody"; v: number }
  | { e: "body" }
  | { e: "abortBody" }
  | { e: "readNow" }
  | { e: "remoteBody" }
  | { e: "process"; pick: number }
  | { e: "deliver"; pick: number }
  | { e: "remoteTitle"; v: number }
  | { e: "remoteType"; v: number }
  | { e: "role"; v: number }
  | { e: "archive" }
  | { e: "learn" }
  | { e: "fail"; pick: number; how: number }
  /** The server stored a body save, and its answer is lost on the way back. */
  | { e: "lose"; pick: number }
  | { e: "switch" }
  | { e: "otherTab" }
  | { e: "unmount" }
  | { e: "reopen" };

const key = fc.constantFrom(...TEXT_KEYS);
const n = fc.nat({ max: 20 });
const ev: fc.Arbitrary<Ev> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ e: fc.constant("type" as const), key, v: n }) },
  { weight: 4, arbitrary: fc.record({ e: fc.constant("submit" as const), key }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("choose" as const), v: n }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("tick" as const) }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("openName" as const) }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("typeName" as const), v: n }) },
  { weight: 3, arbitrary: fc.record({ e: fc.constant("submitName" as const) }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("remove" as const), pick: n }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("retype" as const), v: n }) },
  { weight: 3, arbitrary: fc.record({ e: fc.constant("tab" as const) }) },
  { weight: 3, arbitrary: fc.record({ e: fc.constant("typeBody" as const), v: n }) },
  { weight: 3, arbitrary: fc.record({ e: fc.constant("body" as const) }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("abortBody" as const) }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("readNow" as const) }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("remoteBody" as const) }) },
  { weight: 10, arbitrary: fc.record({ e: fc.constant("process" as const), pick: n }) },
  { weight: 10, arbitrary: fc.record({ e: fc.constant("deliver" as const), pick: n }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("remoteTitle" as const), v: n }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("remoteType" as const), v: n }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("role" as const), v: n }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("archive" as const) }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("learn" as const) }) },
  { weight: 3, arbitrary: fc.record({ e: fc.constant("fail" as const), pick: n, how: n }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("lose" as const), pick: n }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("switch" as const) }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("otherTab" as const) }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("unmount" as const) }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("reopen" as const) }) },
);

/** Runs `events` from a page just read, checking after each, then settles and checks what is left. */
async function run(audience: "dms" | "author", role: Role, events: readonly Ev[]): Promise<Harness> {
  const h = new Harness(audience, role);
  await h.settle();
  h.check();
  for (const event of events) {
    await h.act(event);
    h.observe();
    h.check();
  }
  if (!h.away) {
    await h.settle();
    h.store.dispatch({ type: "read" });
    await h.settle();
    h.observe();
    h.check();
    h.final();
  } else {
    // Whatever the store still holds goes out only as the invariants allow, and a closed screen's writes all go.
    for (const timer of h.timers) if (!timer.cancelled && timer.ms < CLOSE_BOUND_MS) timer.run();
    await flush();
    while (h.requests.length > 0) {
      const request = h.requests[0]!;
      if (request.answer === null) h.process(request);
      await h.deliver(request);
      h.observe();
    }
    if (h.closed) assert.ok(h.state.ended, "a closed screen's store did not end once its writes were answered");
    h.final();
  }
  await flush();
  // A save still queued in a store that has not ended, as behind a membership's read that never came before this tab
  // signed in again, is the editor's to give up on: its 30-second wait aborts it (client/editor/session.ts).
  if (!h.state.ended) {
    for (const ask of h.bodyAsks) {
      if (ask.settled) continue;
      ask.abortedUnsent = !h.bodiesSent.has(ask.req.saveId);
      ask.abort.abort();
    }
    await flush();
  }
  // Every body save settles, and so does every read the editor asked for.
  for (const ask of h.bodyAsks) assert.ok(ask.settled, `the body save ${ask.req.saveId} was left waiting`);
  for (const ask of h.readAsks) assert.ok(ask.settled, "a read the editor asked for was left waiting");
  for (const ask of h.readAsks) assert.ok(ask.right, "the editor's read answered another page than the one that shows");
  // A closing screen sends the body its editor handed over, unless the sign-in or the session moved on, or access
  // changed after it closed, which drops what waits as it drops the fields' writes.
  for (const closing of h.closingAsks) {
    if (!closing.writable || closing.ask.unwritable || closing.ask.abortedUnsent || closing.step <= h.lastDrop || h.switched || h.sessionChanged) continue;
    // Behind a save whose outcome stayed unknown, after it went again, the typing stays with the editor, never sent from
    // that base (M4C2-ASTRA-08).
    const follows = closing.ask.follows;
    if (follows !== null && h.bodyKnownOutcome.get(follows) === false) {
      assert.ok(!h.bodiesSent.has(closing.ask.req.saveId), "a save handed over behind one whose outcome is not known went");
      continue;
    }
    assert.ok(h.bodiesSent.has(closing.ask.req.saveId), "the body save handed over at close never went");
    // And it is stored, typing made while a save was out included, unless it failed or another tab saved the body.
    if (!closing.ask.failed && h.remoteBodies === 0) assert.ok(h.bodiesStored.has(closing.ask.req.saveId), `the body save ${closing.ask.req.saveId} handed over at close was not stored`);
  }
  return h;
}

test("a page screen's state keeps every invariant through random edits, answers in any order, role and archive changes and sign-outs", async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom("dms" as const, "author" as const), fc.constantFrom(...ROLES), fc.array(ev, { maxLength: 80, size: "medium" }), async (audience, role, events) => {
      // A DM page is a DM's to open.
      await run(audience, audience === "dms" ? "dm" : role, events);
    }),
    { seed, numRuns: runs ?? 3_000 },
  );
});

// Revalidation under failing reads is a few events in a row that the full mix rarely meets: a role change the
// page survives, its read failing, then a submission and a refusal waiting on the read. This mix weights them
// so the search finds M3B-ASTRA-11 and M3B-ASTRA-12 with their fixes removed (OPUS-18).
const revalidating: fc.Arbitrary<Ev> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ e: fc.constant("type" as const), key, v: n }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("submit" as const), key }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("choose" as const), v: n }) },
  { weight: 3, arbitrary: fc.record({ e: fc.constant("tick" as const) }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("tab" as const) }) },
  { weight: 6, arbitrary: fc.record({ e: fc.constant("process" as const), pick: n }) },
  { weight: 6, arbitrary: fc.record({ e: fc.constant("deliver" as const), pick: n }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("remoteType" as const), v: n }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("role" as const), v: n }) },
  { weight: 3, arbitrary: fc.record({ e: fc.constant("learn" as const) }) },
  { weight: 5, arbitrary: fc.record({ e: fc.constant("fail" as const), pick: n, how: n }) },
);

test("a page screen's state keeps every invariant through role changes whose reads fail", async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom("dms" as const, "author" as const), fc.constantFrom(...ROLES), fc.array(revalidating, { maxLength: 40, size: "medium" }), async (audience, role, events) => {
      await run(audience, audience === "dms" ? "dm" : role, events);
    }),
    { seed, numRuns: runs ?? 2_000 },
  );
});

// Each review finding of round 2 as a fixed sequence, so each runs every time.

const processed = (pick = 0): Ev => ({ e: "process", pick });
const deliver = (pick = 0): Ev => ({ e: "deliver", pick });

test("M3B-ASTRA-06: a save held, a second edit queued, a sign-out and a sign-in as another DM, then the answer: nothing of the old queue goes out", async () => {
  const h = await run("dms", "dm", [{ e: "type", key: "class", v: 1 }, { e: "submit", key: "class" }, processed(), { e: "type", key: "title", v: 1 }, { e: "submit", key: "title" }, { e: "switch" }, deliver()]);
  assert.equal(h.requests.length, 0);
  assert.equal(h.title, "Corin", "the queued title never reached the server");
});

test("M3B-ASTRA-09: a promotion keeps an unsaved field and an unsaved title, and the title's pause still saves", async () => {
  const h = new Harness("author", "player");
  await h.settle();
  for (const event of [{ e: "type", key: "class", v: 2 }, { e: "type", key: "title", v: 1 }, { e: "role", v: 0 }, { e: "learn" }] as Ev[]) {
    await h.act(event);
    h.check();
  }
  await h.act(processed());
  await h.act(deliver());
  h.check();
  assert.equal(textOf(h.state, "class"), "F3");
  assert.equal(textOf(h.state, "title"), "Corin Ash");
  await h.act({ e: "tick" });
  await h.settle();
  assert.equal(h.title, "Corin Ash");
});

test("M3B-ASTRA-01: F2 then F3 before the first answer shows F3 throughout and stores it, and a revert while a save is out is sent", async () => {
  const h = await run("dms", "dm", [{ e: "type", key: "class", v: 1 }, { e: "submit", key: "class" }, { e: "type", key: "class", v: 2 }, { e: "submit", key: "class" }, processed(), deliver()]);
  assert.equal(textOf(h.state, "class"), "F3");
  assert.equal(h.fields.class, "F3");
  const r = await run("dms", "dm", [{ e: "type", key: "class", v: 1 }, { e: "submit", key: "class" }, { e: "type", key: "class", v: 0 }, { e: "submit", key: "class" }]);
  assert.equal(r.fields.class, "F1", "the revert was sent");
});

test("M3B-ASTRA-07: a read and a write in both orders show the write", async () => {
  // The write held before the server sees it, then the tab returns.
  const a = await run("dms", "dm", [{ e: "type", key: "class", v: 1 }, { e: "submit", key: "class" }, { e: "tab" }, processed(), deliver(), processed(), deliver()]);
  assert.equal(textOf(a.state, "class"), "F2");
  // The tab returns first, its read held, then the write.
  const b = await run("dms", "dm", [{ e: "tab" }, { e: "type", key: "class", v: 1 }, { e: "submit", key: "class" }, processed(), deliver(), processed(), deliver()]);
  assert.equal(textOf(b.state, "class"), "F2");
});

test("M3B-ASTRA-07: a read the server answers before a write that was sent first shows the write", async () => {
  // One request at a time, so the read waits for the write. Were both out, the server could read before it writes.
  const h = await run("dms", "dm", [{ e: "type", key: "class", v: 1 }, { e: "submit", key: "class" }, { e: "tab" }, processed(1), processed(0), deliver(0), deliver(0)]);
  assert.equal(textOf(h.state, "class"), "F2");
});

test("M3B-SEC-01: a read sent before a demotion, answered after the store learned it, never shows the DM page", async () => {
  const h = await run("dms", "dm", [{ e: "tab" }, processed(), { e: "role", v: 1 }, { e: "learn" }, deliver()]);
  assert.equal(h.state.view, "gone");
});

test("M3B-SEC-01: a DM page read under a role the shell never saw hides at the next change the shell learns, a promotion or an archive", async () => {
  const h = await run("dms", "dm", [{ e: "role", v: 1 }, { e: "learn" }, { e: "role", v: 0 }, { e: "archive" }, processed(), deliver(), { e: "role", v: 1 }, { e: "learn" }]);
  assert.equal(h.state.view, "gone");
});

test("a later submission of a value a queued write already carries is refused with it, in words", async () => {
  const h = await run("dms", "dm", [
    { e: "type", key: "title", v: 1 },
    { e: "submit", key: "title" },
    { e: "type", key: "class", v: 3 },
    { e: "submit", key: "class" },
    { e: "type", key: "class", v: 1 },
    { e: "type", key: "class", v: 3 },
    { e: "submit", key: "class" },
  ]);
  assert.equal(h.state.drafts.class?.state, "refused");
  assert.equal(h.fields.class, "F1");
});

test("M3B-ASTRA-08: Enter then blur on one name adds it once, and a deliberate second add still works", async () => {
  const h = await run("dms", "dm", [{ e: "openName" }, { e: "typeName", v: 1 }, { e: "submitName" }, { e: "submitName" }, processed(), deliver(), { e: "openName" }, { e: "typeName", v: 1 }, { e: "submitName" }]);
  assert.deepEqual(h.names(), ["Ash", "Birch", "Elm", "Elm"]);
});

test("M3B-ASTRA-10 / OPUS-13: the title saved as B, another tab's C, then B again, shows B", async () => {
  const h = await run("dms", "dm", [
    { e: "type", key: "title", v: 3 },
    { e: "submit", key: "title" },
    processed(),
    deliver(),
    { e: "remoteTitle", v: 0 },
    { e: "tab" },
    processed(),
    deliver(),
    { e: "remoteTitle", v: 1 },
    { e: "tab" },
    processed(),
    deliver(),
  ]);
  assert.equal(h.title, "Birch");
  assert.equal(textOf(h.state, "title"), "Birch");
});

test("OPUS-14: a Status pick shows while its answer is held", async () => {
  const h = new Harness("dms", "dm");
  await h.settle();
  await h.act({ e: "choose", v: 2 });
  h.check();
  assert.equal(textOf(h.state, "status"), "dead");
  await h.act(processed());
  assert.equal(textOf(h.state, "status"), "dead");
});

// Round 3: closing, the session binding, failed reads and cleared fields.

test("OPUS-16 / D-261202-33: a screen closed while a save is out still sends it, the save queued behind it and a draft still being typed, then ends", async () => {
  const h = await run("dms", "dm", [{ e: "type", key: "class", v: 1 }, { e: "submit", key: "class" }, { e: "choose", v: 2 }, { e: "type", key: "title", v: 3 }, { e: "unmount" }]);
  assert.deepEqual([h.fields.class, h.fields.status, h.title], ["F2", "dead", "Birch"]);
  assert.ok(h.state.ended);
});

test("D-261202-34: a save queued when another tab signs in as another DM goes out under its own session, which the server refuses, and the page says so", async () => {
  const h = await run("dms", "dm", [{ e: "type", key: "class", v: 1 }, { e: "submit", key: "class" }, processed(), { e: "type", key: "title", v: 1 }, { e: "submit", key: "title" }, { e: "otherTab" }, deliver()]);
  await h.act(processed());
  await h.act(deliver());
  assert.equal(h.fields.class, "F2");
  assert.equal(h.title, "Corin", "nothing of the queue after the sign-in was stored");
  assert.ok(h.state.sessionChanged && h.state.ended);
  // And a closed screen's queue stops the same way.
  const c = await run("dms", "dm", [{ e: "type", key: "class", v: 1 }, { e: "submit", key: "class" }, { e: "choose", v: 2 }, { e: "unmount" }, { e: "otherTab" }]);
  assert.equal(c.fields.status, "alive");
});

test("M3B-ASTRA-11: a title whose pause ends while a promotion's read has failed is saved once Try again reads the page", async () => {
  const h = new Harness("author", "player");
  await h.settle();
  for (const event of [{ e: "type", key: "title", v: 1 }, { e: "role", v: 0 }, { e: "learn" }, { e: "fail", pick: 0, how: 0 }, deliver(), { e: "tick" }] as Ev[]) {
    await h.act(event);
    h.observe();
    h.check();
  }
  assert.equal(h.state.view, "failed");
  await h.act({ e: "tab" });
  await h.settle();
  assert.equal(h.title, "Corin Ash");
});

test("M3B-ASTRA-12: a refused field keeps its words while the read that would explain it fails, says the read failed, and the next read runs the check", async () => {
  const h = new Harness("dms", "dm");
  await h.settle();
  for (const event of [{ e: "type", key: "class", v: 3 }, { e: "submit", key: "class" }, processed(), deliver(), { e: "fail", pick: 0, how: 0 }, deliver()] as Ev[]) {
    await h.act(event);
    h.observe();
    h.check();
  }
  assert.equal(h.state.drafts.class?.state, "refused");
  assert.notEqual(h.state.drafts.class?.error ?? null, null);
  assert.notEqual(h.state.readError, null);
  assert.equal(h.state.checks.length, 1);
  await h.act({ e: "tab" });
  await h.settle();
  assert.equal(h.state.readError, null);
  assert.equal(h.state.checks.length, 0);
  assert.notEqual(h.state.drafts.class?.error ?? null, null, "BAD is the field's own refusal, so its words stay");
});

test("M3B-ASTRA-13: a text field or a choice cleared and saved drops its draft, so Add comes back", async () => {
  const h = await run("dms", "dm", [{ e: "type", key: "class", v: 4 }, { e: "submit", key: "class" }, { e: "choose", v: 0 }]);
  assert.equal(h.fields.class, undefined);
  assert.equal(h.fields.status, undefined);
  assert.equal(h.state.drafts.class, undefined);
  assert.equal(h.state.drafts.status, undefined);
});

test("M3B-ASTRA-13: a Session's Date cleared and saved drops its draft too", () => {
  const session: Page = { id: "s1", type: "session", title: "Session 1", audience: { kind: "dms", readers: [] }, fields: { date: "2026-11-30" }, body: EMPTY_BODY, bodyRev: 0, links: {}, updatedAt: "2026-12-01T00:00:00.000Z", canEdit: true, trashed: false, trash: null, images: [], cover: null, secrets: [] };
  let state = initialPage({ role: "dm", archived: false });
  const step = (event: PageEvent) => (state = reducePage(state, event));
  const answerNext = (outcome: Outcome) => {
    const op = nextToSend(state);
    assert.ok(op);
    step({ type: "sending", id: op.id });
    step({ type: "answer", id: op.id, outcome });
  };
  answerNext({ page: session });
  step({ type: "type", key: "date", value: "" });
  step({ type: "submit", key: "date" });
  const op = nextToSend(state);
  assert.ok(op);
  assert.deepEqual(requestOf(state, op), { kind: "write", body: { fields: { date: null } } });
  answerNext({ properties: { id: session.id, type: "session", title: session.title, fields: {}, updatedAt: "2026-12-01T00:00:01.000Z" }, links: {} });
  assert.equal(state.drafts.date, undefined);
  assert.equal(textOf(state, "date"), "");
});

// Round 4's findings as fixed sequences.

test("M3B-ASTRA-16 / OPUS-19: a page reopened while its closed screen still saves waits for it, so the newest title wins, the old save answered before or after the reopen", async () => {
  for (const answeredFirst of [false, true]) {
    const h = new Harness("dms", "dm");
    await h.settle();
    for (const event of [{ e: "type", key: "class", v: 1 }, { e: "submit", key: "class" }, processed(), { e: "type", key: "title", v: 1 }, { e: "submit", key: "title" }, { e: "unmount" }] as Ev[]) await h.act(event);
    if (answeredFirst) await h.act(deliver());
    await h.act({ e: "reopen" });
    assert.ok(
      h.requests.every((r) => r.store === 0),
      "the reopened screen sent nothing while the closed one's save was out",
    );
    assert.equal(h.state.view, "loading");
    await h.settle();
    assert.equal(h.title, "Corin Ash", "the closed screen's queued title went");
    assert.equal(textOf(h.state, "title"), "Corin Ash", "the reopened screen read after it");
    await h.act({ e: "type", key: "title", v: 3 });
    await h.act({ e: "submit", key: "title" });
    await h.settle();
    assert.equal(h.title, "Birch", "the newest title wins");
    assert.equal(textOf(h.state, "title"), "Birch");
    assert.ok(h.stores[0]!.snapshot().ended);
    h.final();
  }
});

test("M3B-ASTRA-17 / M3B-SEC-10: a name being added when the page closes during a promotion's read is sent, the read held or failed", async () => {
  for (const failed of [false, true]) {
    const h = new Harness("author", "player");
    await h.settle();
    for (const event of [{ e: "openName" }, { e: "typeName", v: 1 }, { e: "role", v: 0 }, { e: "learn" }] as Ev[]) await h.act(event);
    if (failed) {
      await h.act({ e: "fail", pick: 0, how: 0 });
      await h.act(deliver());
    }
    assert.notEqual(h.state.view, "ready", "the page is hidden for the promotion's read");
    await h.act({ e: "unmount" });
    await h.settle();
    assert.deepEqual(h.names(), ["Ash", "Birch", "Elm"], "the name was sent");
    assert.ok(h.state.ended);
  }
});

test("M3B-ASTRA-18 / M3B-SEC-11: session_changed keeps nothing the page read, so its title leaves the screen", async () => {
  const h = await run("author", "player", [{ e: "type", key: "class", v: 1 }, { e: "otherTab" }, { e: "submit", key: "class" }, processed(), deliver()]);
  assert.ok(h.state.sessionChanged && h.state.ended);
  assert.equal(h.state.server, null);
  assert.deepEqual(h.state.drafts, {});
  assert.equal(shownPage(h.state), null);
});

test("OPUS-23: a page reopened while its closed screen has only a read out does not wait for it", async () => {
  const h = new Harness("dms", "dm");
  await h.settle();
  for (const event of [{ e: "tab" }, { e: "unmount" }, { e: "reopen" }] as Ev[]) await h.act(event);
  assert.deepEqual(
    h.requests.map((r) => [r.store, r.kind]),
    [
      [0, "read"],
      [1, "read"],
    ],
    "the reopened screen read at once",
  );
  await h.settle();
  assert.equal(h.state.view, "ready");
  assert.ok(h.stores[0]!.snapshot().ended);
});

test("a removal dropped when a demotion's read found the page gone is not taken for the same removal made after a promotion, whose failed write says so", async () => {
  // Seed 501's counterexample in round 5, a flaw of the model's own matching, kept so the model stays right.
  const h = await run("dms", "dm", [
    { e: "tab" },
    { e: "remove", pick: 0 },
    { e: "role", v: 1 },
    { e: "tab" },
    processed(),
    deliver(),
    { e: "role", v: 0 },
    processed(),
    deliver(),
    { e: "remove", pick: 0 },
    { e: "fail", pick: 0, how: 0 },
  ]);
  assert.deepEqual(h.names(), ["Ash", "Birch"], "the failed removal stored nothing");
  assert.notEqual(h.state.namesError, null, "and says so");
});

// Commit 3: the body.

test("commit 3: a body typed but not yet due when the screen closes is handed over and goes with the writes left, a save queued behind a write too", async () => {
  const typed = await run("dms", "dm", [{ e: "typeBody", v: 3 }, { e: "unmount" }]);
  assert.equal(typed.bodyText, "Mira", "the closing hand-over stored the body");
  assert.ok(typed.state.ended);
  const queued = await run("dms", "dm", [{ e: "type", key: "class", v: 1 }, { e: "submit", key: "class" }, { e: "typeBody", v: 3 }, { e: "body" }, { e: "unmount" }]);
  assert.equal(queued.bodyText, "Mira");
  assert.equal(queued.fields.class, "F2");
});

test("commit 3: a body save queued when this tab signs in again, or when another tab signs in as another DM, is never stored", async () => {
  const switched = await run("dms", "dm", [{ e: "type", key: "class", v: 1 }, { e: "submit", key: "class" }, { e: "typeBody", v: 3 }, { e: "body" }, { e: "switch" }, { e: "unmount" }]);
  assert.equal(switched.bodyText, "", "nothing of the body went under the next sign-in");
  const other = await run("dms", "dm", [{ e: "type", key: "class", v: 1 }, { e: "submit", key: "class" }, processed(), { e: "typeBody", v: 3 }, { e: "body" }, { e: "otherTab" }, deliver(), processed(), deliver()]);
  assert.equal(other.bodyText, "", "the queued body save went under its own session, which the server refused");
  assert.ok(other.state.sessionChanged && other.state.ended);
  assert.ok(other.bodyAsks.every((a) => a.settled));
  // And a closing screen's hand-over stops the same way.
  const closed = await run("dms", "dm", [{ e: "type", key: "class", v: 1 }, { e: "submit", key: "class" }, processed(), { e: "typeBody", v: 3 }, { e: "unmount" }, { e: "otherTab" }, deliver(), processed(), deliver()]);
  assert.equal(closed.bodyText, "");
});

test("commit 3: a read the tab asks for after a body save waits for it, and shows the saved body", async () => {
  const h = await run("dms", "dm", [{ e: "typeBody", v: 3 }, { e: "body" }, { e: "tab" }, processed(), deliver(), processed(), deliver()]);
  const page = shownPage(h.state);
  assert.equal(page?.bodyRev, 1);
  assert.deepEqual(page?.body, asBody("Mira"));
});

test("commit 3 and M3B-ASTRA-16: a page reopened while its closed screen's body save is out waits for it, opens on that body, and its new editor saves on top", async () => {
  for (const processedFirst of [false, true]) {
    const h = new Harness("dms", "dm");
    await h.settle();
    for (const event of [{ e: "typeBody", v: 3 }, { e: "unmount" }] as Ev[]) await h.act(event);
    if (processedFirst) await h.act(processed());
    await h.act({ e: "reopen" });
    assert.ok(
      h.requests.every((r) => r.store === 0 && r.kind === "body"),
      "the reopened screen sent nothing while the closed one's body save was out",
    );
    assert.equal(h.state.view, "loading");
    await h.act({ e: "typeBody", v: 2 });
    assert.equal(h.bodyUnsent, null, "no editor takes typing before its page shows");
    await h.settle();
    assert.equal(h.bodyText, "Mira", "the closed screen's body save went");
    assert.ok(h.stores[0]!.snapshot().ended);
    assert.equal(shownPage(h.state)?.bodyRev, 1, "the reopened screen read after it");
    assert.deepEqual(shownPage(h.state)?.body, asBody("Mira"));
    for (const event of [{ e: "typeBody", v: 2 }, { e: "body" }] as Ev[]) await h.act(event);
    await h.settle();
    assert.equal(h.bodyText, "ab", "the new editor's save builds on the body the closed screen saved");
    assert.equal(h.bodyRev, 2);
    assert.ok(h.bodyAsks.every((a) => a.settled));
    h.final();
  }
});

test("commit 3 and M3B-ASTRA-18: a body save answered session_changed keeps nothing the page read, its body included, and the editor's save settles", async () => {
  const h = await run("dms", "dm", [{ e: "typeBody", v: 3 }, { e: "body" }, { e: "otherTab" }, processed(), deliver()]);
  assert.ok(h.state.sessionChanged && h.state.ended);
  assert.equal(h.state.server, null, "the body the page read is gone with the rest");
  assert.equal(shownPage(h.state), null);
  assert.equal(h.bodyText, "", "nothing of the save was stored");
  assert.ok(h.bodyAsks.every((a) => a.settled));
});

test("D-261202-33: typing made while a body save is out goes as the screen closes, behind that save and built on its answer, whichever comes first, so nothing is lost", async () => {
  const typed: Ev[] = [{ e: "typeBody", v: 1 }, { e: "body" }];
  const orders: Array<{ name: string; events: Ev[]; rev: number }> = [
    { name: "answered after the close", events: [...typed, { e: "typeBody", v: 3 }, { e: "unmount" }], rev: 2 },
    { name: "stored before the close, answered after", events: [...typed, processed(), { e: "typeBody", v: 3 }, { e: "unmount" }], rev: 2 },
    { name: "answered before the close", events: [...typed, processed(), deliver(), { e: "typeBody", v: 3 }, { e: "unmount" }], rev: 2 },
    // The save out failed before the server saw it: it goes again first, with its own save ID, and the one behind it
    // builds on its answer (M4C2-ASTRA-08).
    { name: "failed", events: [...typed, { e: "fail", pick: 0, how: 0 }, { e: "typeBody", v: 3 }, { e: "unmount" }], rev: 2 },
    // Refused past the revision check, the save out was not stored: the one behind it carries its body too, from its base.
    { name: "refused", events: [...typed, { e: "fail", pick: 0, how: 2 }, { e: "typeBody", v: 3 }, { e: "unmount" }], rev: 1 },
  ];
  for (const { name, events, rev } of orders) {
    const h = await run("dms", "dm", events);
    assert.equal(h.bodyText, "Mira", `${name}: the typing made while the save was out was stored`);
    assert.equal(h.bodyRev, rev, name);
    assert.ok(h.state.ended, name);
    assert.ok(h.bodyAsks.every((a) => a.settled), name);
  }
});

test("M4C2-ASTRA-08: typing handed over behind a save out that met no answer waits while that save goes again with its own save ID, goes on that try's answer, and stays unsent when that try meets none either, never from the same base", async () => {
  for (const second of ["stored", "lost"] as const) {
    const h = new Harness("dms", "dm");
    await h.settle();
    for (const ev of [{ e: "typeBody", v: 1 }, { e: "body" }, { e: "typeBody", v: 3 }, { e: "unmount" }, processed()] as Ev[]) {
      await h.act(ev);
      h.check();
    }
    // The server stored the save out, and its answer was lost.
    const out = h.requests[0]!;
    assert.equal(h.bodyRev, 1);
    out.answer = { error: new ApiError(0, "network", null) };
    await h.deliver(out);
    assert.equal(h.requests.length, 1, "one request at a time");
    assert.deepEqual(h.requests[0]!.req, out.req, `${second}: the save out goes again first, unchanged`);
    const again = h.requests[0]!;
    if (second === "stored") {
      h.process(again);
      await h.deliver(again);
      const behind = h.requests[0]!;
      assert.equal(behind.req?.baseRev, 1, "the typing behind builds on the revision its first try was stored as");
      h.process(behind);
      await h.deliver(behind);
      assert.deepEqual([h.bodyText, h.bodyRev], ["Mira", 2]);
    } else {
      h.fail(again, 0);
      await h.deliver(again);
      await flush();
      assert.equal(h.requests.length, 0, "the typing behind never goes from that base");
      assert.deepEqual([h.bodyText, h.bodyRev], ["a", 1], "the server keeps the save out's body");
      const behind = h.closingAsks[0]!.ask;
      assert.ok(behind.settled && !behind.saved && !h.bodiesSent.has(behind.req.saveId), "the editor hears no answer for it, so its text is kept");
    }
    assert.ok(h.state.ended, second);
    assert.ok(h.bodyAsks.every((a) => a.settled), second);
  }
});

test("D-261202-33: typing handed over behind a save that another tab's save made conflict is refused too, so it never overwrites that body", async () => {
  const h = await run("dms", "dm", [{ e: "typeBody", v: 1 }, { e: "body" }, { e: "remoteBody" }, { e: "typeBody", v: 3 }, { e: "unmount" }]);
  assert.equal(h.bodyText, "other");
  assert.equal(h.bodyRev, 1);
  assert.ok(h.bodyAsks.every((a) => a.settled && !a.saved));
});
