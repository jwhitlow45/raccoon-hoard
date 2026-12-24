import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import type { BodyJson } from "#shared/editor/check.ts";
import type { Page } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { Autosave, type SaveOutcome, type SaveRequest } from "./autosave.ts";
import { CopySender } from "./copySender.ts";
import { copyKey, DeviceStore, EPOCH_KEY, keyParts, parseRecord, type Edits, type Guard } from "./deviceStore.ts";
import { holdsAsync, MemoryStorage, ModelClock, QueueLock, settle, testMark } from "./deviceTesting.ts";
import { EpochKeeper } from "./epoch.ts";
import { COPY_WRITE_MS, PageCopy, type Carried } from "./pageCopy.ts";
import { PageStore } from "./pageStore.ts";

/*
 * The device copies' model test (docs/design/m3-pages.md, section 5.6,
 * section 6's client model test from commit 4, and section 12's Device
 * copies row). Two tabs of one browser share one storage, one cookie and
 * one page's lock. Each tab adopts its sign-in's epoch under a ticket, and
 * the tab that holds the lock edits the page with autosave and its copy on
 * the device, as client/editor/session.ts wires them. The steps: typing,
 * time passing, each save's answer arriving, lost before or after the
 * server stored it, or failing, the connection, **Edit here**'s handoff,
 * a tab frozen and resumed, **Discard and edit here** from a frozen
 * holder, a reload, a reload whose page is read before the editor's code
 * is here, so that anything can come between the two (PLAY-1), the editor
 * loading another body on the same hold
 * (shown again, or **Use the newer page**), a background send, sign-out
 * from either tab, a sign-in
 * as the same account or another, a sign-out while the holder's copy
 * write and save wait for `hoard.storage`, a session that ended elsewhere
 * (`401`),
 * the page deleted (`404`), and a device that refuses writes. Named
 * invariants:
 *
 * - **Saved is never lost**: while the tab that edits shows Saved, the
 *   server stores its body.
 * - **Own words are no one else's**: an editor starts on the page as this
 *   device last stored it, so a save of its never meets one of its own as
 *   a change from somewhere else (PLAY-1).
 * - **One epoch**: no copy is written, and no save sent, under an epoch
 *   other than the one its writer started under.
 * - **One holder**: a copy is written only by the tab whose token holds
 *   the page, so a frozen tab that resumes writes nothing, a late answer
 *   after a takeover deletes nothing, and no write but a claim puts edits
 *   where no record is (M3D-ASTRA-01).
 * - **Gone at sign-out**: no copy outlives a sign-out, and none of another
 *   account outlives a sign-in.
 * - **Every edit kept**: 300 ms after an edit, the copy holds the body the
 *   server has not acknowledged, unless the device refused the write.
 * - **Sent as recorded**: the save in flight is the copy's pending save,
 *   exactly, so a reload resends it rather than saving its edits again.
 * - **Nothing left behind**: once the tab that edits has nothing
 *   unacknowledged and its last write is answered, no copy is left.
 */

const BREE = "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01";
const CORIN = "0b5c2a91-3f6e-4d1a-8c7b-2f4e6a9d1b02";
const CAMPAIGN = "33333333-3333-4333-8333-333333333333";
const PAGE = "55555555-5555-4555-8555-000000000001";
const TEXTS = ["a", "ab", "abc", "Mira", "Saltmere"];

function asBody(text: string): BodyJson {
  return { type: "doc", content: [text === "" ? { type: "paragraph" } : { type: "paragraph", content: [{ type: "text", text }] }] };
}

function textOf(doc: unknown): string {
  return ((doc as BodyJson | null)?.content?.[0] as { content?: Array<{ text: string }> } | undefined)?.content?.[0]?.text ?? "";
}

let uuids = 0;
function uuid(): string {
  return `00000000-0000-4000-8000-${String(++uuids).padStart(12, "0")}`;
}

/** The server: one page of Bree's, its sessions, and the device's cookie. */
class Server {
  rev = 0;
  body = "";
  lastSave: string | null = null;
  deleted = false;
  /** The revisions stored by another device, or by a save of this one that landed once its page was let go. */
  readonly elsewhere = new Set<number>();
  readonly sessions = new Map<string, string>();
  cookie: { account: string; session: string } | null = null;

  signIn(account: string): string {
    const session = uuid();
    this.sessions.set(session, account);
    this.cookie = { account, session };
    return session;
  }

  /** A page request under the session `bound`, as the routes check it. */
  #admit(bound: string | null): void {
    const cookie = this.cookie;
    if (cookie === null || !this.sessions.has(cookie.session)) throw new ApiError(401, "no_session", null);
    if (bound !== cookie.session) throw new ApiError(409, "session_changed", null);
    if (cookie.account !== BREE || this.deleted) throw new ApiError(404, "not_found", null);
  }

  elsewhereSince(rev: number): boolean {
    return [...this.elsewhere].some((stored) => stored > rev);
  }

  read(bound: string | null): Page {
    this.#admit(bound);
    return { id: PAGE, type: "place", title: "Saltmere", audience: { kind: "author" }, fields: {}, body: asBody(this.body), bodyRev: this.rev, links: {}, updatedAt: "", canEdit: true, trashed: false, trash: null, images: [], cover: null, secrets: [] };
  }

  save(bound: string | null, req: SaveRequest): { bodyRev: number } {
    this.#admit(bound);
    if (req.saveId === this.lastSave && this.rev === req.baseRev + 1) return { bodyRev: this.rev };
    if (req.baseRev !== this.rev) throw new ApiError(409, "page_changed", null, { bodyRev: this.rev, secrets: [] });
    this.rev += 1;
    this.body = textOf(req.doc);
    this.lastSave = req.saveId;
    return { bodyRev: this.rev };
  }
}

/** What an answer to a save means, as saveOutcome.ts reads it. */
function outcomeOf(err: unknown): SaveOutcome {
  if (!(err instanceof ApiError)) return { kind: "temporary", why: "server", retryAfter: null };
  if (err.code === "page_changed") return { kind: "conflict", bodyRev: Number(err.detail.bodyRev), secrets: [] };
  if (err.code === "no_session") return { kind: "signed_out" };
  if (err.status === 0) return { kind: "temporary", why: "network", retryAfter: null };
  return { kind: "refused", code: err.code ?? "unknown", detail: err.detail };
}

/** A tab's editor of the page while it holds the page's lock: autosave and the page's copy. */
type Editor = {
  guard: Guard;
  auto: Autosave<string>;
  copy: PageCopy<string>;
  text: string;
  /** The revision and body the server acknowledged to this editor last. */
  acked: string | null;
  inFlight: SaveRequest | null;
  lastEdit: number;
  ended: boolean;
  owner: object;
  /** The save a copy taken up again must send first, unchanged. */
  expectFirst: SaveRequest | null;
  /** Whether another device saved since this editor last heard the server. */
  otherSince: boolean;
};

type World = {
  server: Server;
  storage: MemoryStorage;
  store: DeviceStore;
  clock: ModelClock;
  tabs: Tab[];
  /** The page's lock as it is held now: each time a tab takes it is an acquisition of its own (M3D-ASTRA-23). */
  lock: Acquisition | null;
  /** Each writer's epoch, by its holder token, for the checks of every write. */
  writers: Map<string, string>;
  /** Tokens taking up the page's copy, whose one write may replace another's token. */
  claims: Set<string>;
  /** The acquisition each taking-up token began under, which must still hold the page as its claim lands (M3D-ASTRA-17, M3D-ASTRA-23). */
  claimers: Map<string, Acquisition>;
  /** A background send whose requests wait until `release`, so steps come between a request and its answer. */
  sending: { release: () => void; done: Promise<void> } | null;
  /** The epoch, mark included, under which a request met the page gone (`404`): its copies must go, whoever holds them. */
  goneUnder: string | null;
  /** Each writer's last write's result, by its holder token: one the device refused leaves the record as it was. */
  lastWrite: Map<string, string>;
  violation: string | null;
};

/** One acquisition of the page's lock by a tab. */
type Acquisition = { readonly tab: Tab };

class Tab {
  readonly name: string;
  readonly keeper: EpochKeeper;
  /** The session this tab's sign-in bound, which its page requests name. */
  session: string | null = null;
  account: string | null = null;
  frozen = false;
  editor: Editor | null = null;
  /** The page's screen, which read the page while the editor's code was still on its way. */
  screen: PageStore | null = null;
  /** What happens to this tab once it resumes: another tab took its lock meanwhile. */
  stolen = false;
  /** Signals from other tabs that wait while this tab is frozen. */
  readonly inbox: Array<() => void> = [];
  readonly world: World;

  constructor(name: string, world: World, post: () => void) {
    this.name = name;
    this.world = world;
    this.keeper = new EpochKeeper({ store: world.store, post });
    this.keeper.onLost(() => this.end());
  }

  /** Another tab's signal, heard at once, or once this tab resumes. */
  hear(): void {
    if (this.frozen) this.inbox.push(() => this.keeper.heard());
    else this.keeper.heard();
  }

  /** The editor stops for good: nothing more is written or sent. */
  end(): void {
    if (this.editor === null) return;
    this.editor.ended = true;
    this.editor.copy.end();
    this.editor.auto.end();
    if (this.world.lock?.tab === this) this.world.lock = null;
  }

  /** The tab loads, or loads again: it adopts the cookie's session under a ticket, and opens the page when it may. */
  async start(slow = false): Promise<void> {
    this.end();
    this.screen?.end();
    this.screen = null;
    this.editor = null;
    this.account = null;
    this.session = null;
    const cookie = this.world.server.cookie;
    if (cookie === null || !this.world.server.sessions.has(cookie.session)) return;
    for (let tries = 0; tries < 3; tries++) {
      const ticket = this.keeper.ticket();
      if ((await this.keeper.adopt(ticket, cookie.account, cookie.session)) !== "stale") break;
    }
    this.account = cookie.account;
    this.session = cookie.session;
    if (slow && this.account === BREE) await this.#show();
    else await this.open();
  }

  /** The page's screen opens and reads the page, with no editor yet. */
  async #show(): Promise<void> {
    const { world } = this;
    const refused = () => Promise.reject(new ApiError(400, "invalid_body", null));
    this.screen = new PageStore(
      { role: "player", archived: false },
      {
        transport: { read: async () => world.server.read(this.session), write: refused, retype: refused, saveBody: refused },
        generation: () => 0,
        schedule: () => () => undefined,
        signedOut: () => undefined,
        retry: () => undefined,
        kept: () => world.store.record(BREE, PAGE)?.edits ?? null,
      },
    );
    await settle();
  }

  /** The page the editor opens on: the one its screen read, read again when this device sent something of it since, as PageEditor.tsx asks. */
  async #page(): Promise<Page> {
    const { screen } = this;
    this.screen = null;
    const shown = screen?.snapshot().server ?? null;
    const page = screen === null || shown === null ? this.world.server.read(this.session) : screen.behind() ? await screen.readNow() : shown;
    screen?.end();
    if (page === null) throw new ApiError(0, "network", null);
    return page;
  }

  /**
   * Takes the page's lock when no tab holds it, takes up its copy and opens
   * the editor on it. Its fence is taken before the lock, the epoch with
   * its mark, and holds this acquisition alone (M3D-SEC-12, M3D-ASTRA-23).
   */
  async open(): Promise<void> {
    const { world } = this;
    if (this.account !== BREE || world.lock !== null || this.frozen) return;
    const epoch = this.keeper.mine();
    const acquisition: Acquisition = { tab: this };
    let page: Page;
    if (this.screen === null) {
      try {
        page = world.server.read(this.session);
      } catch {
        return;
      }
      if (epoch === null) return;
      world.lock = acquisition;
    } else {
      world.lock = acquisition;
      const read = epoch === null ? null : await this.#page().catch(() => null);
      if (epoch === null || read === null) {
        if (world.lock === acquisition) world.lock = null;
        return;
      }
      page = read;
    }
    const guard: Guard = { account: BREE, page: PAGE, epoch, token: uuid() };
    world.writers.set(guard.token, epoch);
    world.claims.add(guard.token);
    world.claimers.set(guard.token, acquisition);
    // The take-up's fence, asked again under hoard.storage: this acquisition still holds the page (M3D-ASTRA-17).
    const taken = await world.store.claim(guard, () => world.lock === acquisition && this.keeper.mine() === epoch);
    if (taken.kind !== "ok") {
      if (world.lock === acquisition) world.lock = null;
      return;
    }
    this.editor = this.#editor(guard, page, taken.edits, undefined);
    this.editor.otherSince = world.server.elsewhereSince(page.bodyRev ?? 0);
  }

  /** An editor of the page on `guard`'s hold, from the body read, a copy taken up or what an editor before it carried. */
  #editor(guard: Guard, page: Page, edits: Edits | null, carried: Carried | undefined): Editor {
    const { world } = this;
    const pending = edits?.pending ?? null;
    const since = edits?.body ? textOf(edits.body) : null;
    const resuming = pending !== null || (since !== null && since !== page.body);
    const text = since ?? (pending ? textOf(pending.doc) : null) ?? textOf(page.body);
    const owner = {};
    const editor: Editor = {
      guard,
      text: resuming ? text : textOf(page.body),
      acked: resuming ? null : textOf(page.body),
      inFlight: null,
      lastEdit: world.clock.now,
      ended: false,
      owner,
      expectFirst: pending,
      otherSince: false,
      auto: new Autosave<string>({
        rev: resuming && edits ? edits.ackRev : (page.bodyRev ?? 0),
        doc: resuming ? text : textOf(page.body),
        same: (a, b) => a === b,
        prepare: (t) => ({ ok: true, doc: asBody(t), newLinks: {} }),
        newId: uuid,
        live: () => !editor.ended,
        ...(resuming ? { resume: pending ? { pending, pendingDoc: textOf(pending.doc) } : { pending: null, unsaved: true as const } } : {}),
      }),
      copy: new PageCopy<string>(
        {
          store: world.store,
          guard,
          campaign: CAMPAIGN,
          title: () => "Saltmere",
          same: (a, b) => a === b,
          json: asBody,
          schedule: world.clock.schedule(owner),
          now: () => world.clock.now,
          stopped: () => this.end(),
          changed: () => undefined,
        },
        {
          ackRev: resuming && edits ? edits.ackRev : (page.bodyRev ?? 0),
          ackDoc: resuming ? null : textOf(page.body),
          pending,
          pendingDoc: pending ? textOf(pending.doc) : null,
          latest: resuming && since !== null ? text : null,
          edits: edits === null ? null : { ...edits, body: null, pending: null },
          ...(carried === undefined ? {} : { carried }),
        },
      ),
    };
    return editor;
  }

  /**
   * The editor loads another body on the same hold, as PageEditor.tsx
   * does: shown again with another device's newer body while nothing here
   * is unsaved, or **Use the newer page**, which deletes the edits first.
   * A fresh copy on the same guard takes over, carrying the properties and
   * kept values, and is written at once (M3D-ASTRA-03).
   */
  async reloadBody(useNewer: boolean): Promise<void> {
    const before = this.editor;
    if (before === null || before.ended || this.frozen || before.inFlight !== null || this.world.lock?.tab !== this) return;
    if (!useNewer && (before.acked === null || before.acked !== before.text)) return;
    let page: Page;
    try {
      page = this.world.server.read(this.session);
    } catch {
      return;
    }
    if (useNewer) await before.copy.forgetBody();
    if (before.ended || this.editor !== before) return;
    const carried = before.copy.carry();
    before.ended = true;
    before.copy.end();
    before.auto.end();
    const editor = this.#editor(before.guard, page, null, carried);
    this.editor = editor;
    await editor.copy.flush();
  }

  edit(text: string): void {
    const editor = this.editor;
    if (editor === null || editor.ended || this.frozen) return;
    editor.text = text;
    editor.lastEdit = this.world.clock.now;
    editor.copy.edited(text);
    editor.auto.edited(text, this.world.clock.now);
  }

  /** Sends the save that is due, as PageSession does: its document noted, the copy written, then the request. */
  async pump(): Promise<void> {
    const editor = this.editor;
    if (editor === null || editor.ended || this.frozen || editor.inFlight !== null) return;
    const req = editor.auto.take(this.world.clock.now);
    if (req === null) return;
    const doc = editor.auto.pendingDocument();
    if (doc !== null) editor.copy.carries(req.saveId, doc);
    const go = await editor.copy.sending(req);
    if (!go || editor.ended) {
      editor.auto.answered({ kind: "temporary", why: "network", retryAfter: null }, this.world.clock.now);
      return;
    }
    if (this.world.store.epochRaw() !== editor.guard.epoch) this.world.violation ??= `one epoch: ${this.name} sent a save under an epoch no longer stored`;
    if (editor.expectFirst !== null && JSON.stringify(req) !== JSON.stringify(editor.expectFirst)) this.world.violation ??= "sent as recorded: a copy taken up again sent something before its pending save";
    editor.expectFirst = null;
    const recorded = this.world.store.record(BREE, PAGE)?.edits?.pending ?? null;
    if (!this.world.storage.full && editor.copy.state() !== "unkept" && JSON.stringify(recorded) !== JSON.stringify(req)) this.world.violation ??= "sent as recorded: the save went before the copy recorded it";
    editor.inFlight = req;
  }

  /** The answer to the save in flight: stored or not, and heard or lost. */
  async answer(fate: "ok" | "lost_before" | "lost_after" | "error"): Promise<void> {
    const editor = this.editor;
    const req = editor?.inFlight ?? null;
    if (editor === null || req === null) return;
    editor.inFlight = null;
    let outcome: SaveOutcome;
    try {
      if (fate === "lost_before") throw new ApiError(0, "network", null);
      const answer = this.world.server.save(this.session, req);
      if (this.world.server.lastSave === req.saveId) editor.otherSince = false;
      // A save sent before its editor ended still lands while the session stands, as after a sign-out the server
      // refused: to another tab's editor that is a save from elsewhere, as another device's is.
      if (this.world.server.lastSave === req.saveId) for (const tab of this.world.tabs) if (tab !== this && tab.editor !== null) tab.editor.otherSince = true;
      if (editor.ended) this.world.server.elsewhere.add(this.world.server.rev);
      outcome = fate === "ok" ? { kind: "saved", bodyRev: answer.bodyRev } : fate === "lost_after" ? { kind: "temporary", why: "network", retryAfter: null } : { kind: "temporary", why: "server", retryAfter: null };
    } catch (err) {
      outcome = outcomeOf(err);
    }
    if (outcome.kind === "conflict" && !editor.ended && !this.world.server.elsewhereSince(req.baseRev)) this.world.violation ??= "own words are no one else's: a save met this device's own words as a change from somewhere else";
    if (outcome.kind === "saved" && !editor.ended) editor.acked = textOf(req.doc);
    editor.copy.answered(req.saveId, outcome);
    editor.auto.answered(outcome, this.world.clock.now);
    if (outcome.kind === "refused" && outcome.code === "not_found" && !editor.ended) {
      await editor.copy.discard();
      this.end();
    }
    if (outcome.kind === "signed_out") this.end();
    if (outcome.kind === "refused" && outcome.code === "session_changed") this.end();
  }
}

type Step =
  | { kind: "edit"; tab: number; text: string }
  | { kind: "wait"; ms: number }
  | { kind: "answer"; tab: number; fate: "ok" | "lost_before" | "lost_after" | "error" }
  | { kind: "connection"; online: boolean }
  | { kind: "handoff"; to: number }
  | { kind: "freeze"; tab: number }
  | { kind: "resume"; tab: number }
  | { kind: "steal"; to: number }
  | { kind: "reload"; tab: number }
  | { kind: "reload_slow"; tab: number }
  | { kind: "editor_here"; tab: number }
  | { kind: "body_reload"; tab: number; useNewer: boolean }
  | { kind: "send"; tab: number }
  | { kind: "sign_out"; tab: number }
  | { kind: "sign_out_racing"; tab: number }
  | { kind: "sign_out_failed"; tab: number }
  | { kind: "open_racing"; tab: number }
  | { kind: "open_reacquired"; tab: number }
  | { kind: "open_sign_out_failed"; tab: number }
  | { kind: "send_begin"; tab: number }
  | { kind: "send_end" }
  | { kind: "take_from_send"; to: number }
  | { kind: "sign_in"; tab: number; account: string }
  | { kind: "expire" }
  | { kind: "delete" }
  | { kind: "other_device"; text: string }
  | { kind: "clear_site_data" }
  | { kind: "full"; on: boolean };

const TAB = fc.constantFrom(0, 1);
const STEP: fc.Arbitrary<Step> = fc.oneof(
  { weight: 8, arbitrary: fc.record({ tab: TAB, text: fc.constantFrom(...TEXTS) }).map((s): Step => ({ kind: "edit", ...s })) },
  { weight: 8, arbitrary: fc.integer({ min: 0, max: 6_000 }).map((ms): Step => ({ kind: "wait", ms })) },
  { weight: 7, arbitrary: fc.record({ tab: TAB, fate: fc.constantFrom<"ok" | "lost_before" | "lost_after" | "error">("ok", "ok", "ok", "lost_before", "lost_after", "error") }).map((s): Step => ({ kind: "answer", ...s })) },
  { weight: 1, arbitrary: fc.boolean().map((online): Step => ({ kind: "connection", online })) },
  { weight: 2, arbitrary: TAB.map((to): Step => ({ kind: "handoff", to })) },
  { weight: 1, arbitrary: TAB.map((tab): Step => ({ kind: "freeze", tab })) },
  { weight: 2, arbitrary: TAB.map((tab): Step => ({ kind: "resume", tab })) },
  { weight: 1, arbitrary: TAB.map((to): Step => ({ kind: "steal", to })) },
  { weight: 2, arbitrary: TAB.map((tab): Step => ({ kind: "reload", tab })) },
  { weight: 2, arbitrary: TAB.map((tab): Step => ({ kind: "reload_slow", tab })) },
  { weight: 2, arbitrary: TAB.map((tab): Step => ({ kind: "editor_here", tab })) },
  { weight: 1, arbitrary: fc.record({ tab: TAB, useNewer: fc.boolean() }).map((s): Step => ({ kind: "body_reload", ...s })) },
  { weight: 2, arbitrary: TAB.map((tab): Step => ({ kind: "send", tab })) },
  { weight: 1, arbitrary: TAB.map((tab): Step => ({ kind: "sign_out", tab })) },
  { weight: 1, arbitrary: TAB.map((tab): Step => ({ kind: "sign_out_racing", tab })) },
  { weight: 1, arbitrary: TAB.map((tab): Step => ({ kind: "sign_out_failed", tab })) },
  { weight: 1, arbitrary: TAB.map((tab): Step => ({ kind: "open_racing", tab })) },
  { weight: 1, arbitrary: TAB.map((tab): Step => ({ kind: "open_reacquired", tab })) },
  { weight: 1, arbitrary: TAB.map((tab): Step => ({ kind: "open_sign_out_failed", tab })) },
  { weight: 2, arbitrary: TAB.map((tab): Step => ({ kind: "send_begin", tab })) },
  { weight: 2, arbitrary: fc.constant<Step>({ kind: "send_end" }) },
  { weight: 1, arbitrary: TAB.map((to): Step => ({ kind: "take_from_send", to })) },
  { weight: 1, arbitrary: fc.record({ tab: TAB, account: fc.constantFrom(BREE, BREE, CORIN) }).map((s): Step => ({ kind: "sign_in", ...s })) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "expire" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "delete" }) },
  { weight: 1, arbitrary: fc.constantFrom(...TEXTS).map((text): Step => ({ kind: "other_device", text })) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "clear_site_data" }) },
  { weight: 1, arbitrary: fc.boolean().map((on): Step => ({ kind: "full", on })) },
);

function makeWorld(): World {
  const storage = new MemoryStorage();
  const world: World = {
    server: new Server(),
    storage,
    // The lock answers at a later turn, as a browser's does, so whatever a test does meanwhile can come first.
    store: new DeviceStore({ storage: () => storage, lock: new QueueLock({ later: true }).lock, mark: testMark, changed: () => world.tabs.forEach((tab) => tab.screen?.copiesChanged()) }),
    clock: new ModelClock(),
    tabs: [],
    lock: null,
    writers: new Map(),
    claims: new Set(),
    claimers: new Map(),
    sending: null,
    goneUnder: null,
    lastWrite: new Map(),
    violation: null,
  };
  const write = world.store.write.bind(world.store);
  world.store.write = async (guard, next) => {
    const result = await write(guard, next);
    world.lastWrite.set(guard.token, result);
    return result;
  };
  // Every write of the page's copy is checked as it lands: by the token that holds the page, under that writer's epoch.
  const set = storage.setItem.bind(storage);
  storage.setItem = (key, value) => {
    const parts = keyParts(key);
    const record = parseRecord(value);
    if (parts !== null && record !== null && !storage.full) {
      const epoch = world.writers.get(record.holder);
      if (epoch !== undefined && storage.items.get(EPOCH_KEY) !== epoch) world.violation ??= "one epoch: a copy was written under an epoch no longer stored";
      const before = parseRecord(storage.items.get(key) ?? null);
      // Only a claim makes a record: a holder whose record went, released, discarded or forgotten, writes nothing.
      if (before === null && record.edits !== null && !world.claims.has(record.holder)) world.violation ??= "one holder: a copy was written where its holder's record had gone";
      const claimer = world.claimers.get(record.holder);
      if (claimer !== undefined && world.claims.has(record.holder) && world.lock !== claimer) world.violation ??= "one holder: a tab took up the page's copy after its hold of the page went";
      if (before !== null && before.holder !== record.holder) {
        if (world.claims.has(record.holder)) world.claims.delete(record.holder);
        else world.violation ??= "one holder: a copy was written by a tab whose page another took";
      } else world.claims.delete(record.holder);
    }
    set(key, value);
  };
  const tabs = [0, 1].map((i) => new Tab(i === 0 ? "A" : "B", world, () => tabs[1 - i]?.hear()));
  world.tabs.push(...tabs);
  return world;
}

/**
 * A background send from `tab`, as sendCopies.ts runs it, holding the
 * page's lock while it sends. With `gate`, each request waits for it, so
 * other steps come between the request and its answer.
 */
async function sendFrom(world: World, tab: Tab, gate: Promise<void> | null = null): Promise<void> {
  if (tab.account === null || tab.frozen) return;
  const epoch = tab.keeper.mine();
  /** The send's acquisition of the page's lock now. */
  let held: Acquisition | null = null;
  const gone = (err: unknown): never => {
    if (err instanceof ApiError && err.code === "not_found" && epoch !== null && world.store.epochRaw() === epoch) world.goneUnder = epoch;
    throw err;
  };
  const sender = new CopySender({
    store: world.store,
    epochs: tab.keeper,
    account: () => tab.account,
    withPageLock: async (_account, _page, run) => {
      if (world.lock !== null) return null;
      const acquisition: Acquisition = { tab };
      world.lock = acquisition;
      held = acquisition;
      try {
        return await run(() => world.lock === acquisition);
      } finally {
        if (world.lock === acquisition) world.lock = null;
      }
    },
    net: {
      read: async () => {
        await gate;
        try {
          return world.server.read(tab.session);
        } catch (err) {
          return gone(err);
        }
      },
      saveBody: async (_c, _p, req) => {
        if (world.store.epochRaw() !== epoch) world.violation ??= "one epoch: a background send went under an epoch no longer stored";
        await gate;
        try {
          const answer = world.server.save(tab.session, req);
          // Stored after another tab took the page from this send: to that tab's editor it is a save from elsewhere.
          if (world.lock !== held) {
            world.server.elsewhere.add(world.server.rev);
            for (const other of world.tabs) if (other.editor !== null) other.editor.otherSince = true;
          }
          return answer;
        } catch (err) {
          return gone(err);
        }
      },
      setProperties: async () => ({}),
    },
    token: () => {
      const token = uuid();
      if (epoch !== null) world.writers.set(token, epoch);
      return token;
    },
    newId: uuid,
    signedOut: () => {
      tab.account = null;
    },
  });
  // The sender takes the copy up, writing its own token over the one before, as a tab that takes the page's lock does.
  const claim = world.store.claim.bind(world.store);
  world.store.claim = (guard, holds) => {
    world.claims.add(guard.token);
    if (!world.claimers.has(guard.token) && held !== null) world.claimers.set(guard.token, held);
    return claim(guard, holds);
  };
  try {
    await sender.run();
  } finally {
    world.store.claim = claim;
  }
}

async function run(steps: readonly Step[], after: (world: World) => void = () => undefined): Promise<void> {
  const world = makeWorld();
  const { server, storage, clock, tabs } = world;
  server.signIn(BREE);
  for (const tab of tabs) await tab.start();
  let online = true;
  for (const s of steps) {
    switch (s.kind) {
      case "edit":
        tabs[s.tab]?.edit(s.text);
        break;
      case "wait":
        clock.now += s.ms;
        clock.fire((owner) => tabs.some((t) => t.frozen && t.editor?.owner === owner));
        break;
      case "answer":
        if (online || s.fate !== "ok") await tabs[s.tab]?.answer(s.fate);
        break;
      case "connection":
        online = s.online;
        for (const tab of tabs) tab.editor?.auto.connection(online, clock.now);
        break;
      case "handoff": {
        // **Edit here**: the holder stops, writes its newest edits and pending save to the copy, and lets go once it is written.
        const to = tabs[s.to];
        const holder = world.lock?.tab ?? null;
        if (to === undefined || holder === null || holder === to || holder.frozen || holder.editor === null) break;
        const result = await holder.editor.copy.flush();
        if (result === "ok") {
          holder.end();
          await to.open();
        }
        break;
      }
      case "freeze":
        if (tabs[s.tab]) (tabs[s.tab] as Tab).frozen = true;
        break;
      case "resume": {
        const tab = tabs[s.tab];
        if (tab === undefined || !tab.frozen) break;
        tab.frozen = false;
        // What it queued runs first, then what other tabs said meanwhile, then it learns its lock went.
        clock.fire((owner) => tabs.some((t) => t !== tab && t.frozen && t.editor?.owner === owner));
        await settle();
        for (const heard of tab.inbox.splice(0)) heard();
        if (tab.stolen) {
          tab.stolen = false;
          tab.end();
        }
        break;
      }
      case "steal": {
        // **Discard and edit here** from a holder that cannot answer: the lock moves at once, and the frozen holder hears only once it resumes.
        const to = tabs[s.to];
        const holder = world.lock?.tab ?? null;
        if (to === undefined || holder === null || holder === to || !holder.frozen) break;
        holder.stolen = true;
        world.lock = null;
        await to.open();
        break;
      }
      case "reload":
      case "reload_slow": {
        const tab = tabs[s.tab];
        if (tab === undefined || tab.frozen) break;
        // The browser lets a closed tab's lock go and runs none of its timers.
        tab.end();
        await tab.start(s.kind === "reload_slow");
        break;
      }
      case "editor_here": {
        const tab = tabs[s.tab];
        if (tab !== undefined && tab.screen !== null) await tab.open();
        break;
      }
      case "body_reload":
        await tabs[s.tab]?.reloadBody(s.useNewer);
        break;
      case "send": {
        const tab = tabs[s.tab];
        if (tab !== undefined && online) await sendFrom(world, tab);
        break;
      }
      case "sign_out":
      case "sign_out_racing": {
        const tab = tabs[s.tab];
        if (tab === undefined || tab.frozen || tab.account === null) break;
        // Racing: the holder's copy write and its next save's record already wait for hoard.storage as the sign-out
        // starts, so the sign-out's own removal queues behind them (M3D-ASTRA-13).
        const holder = world.lock?.tab ?? null;
        const racing = s.kind === "sign_out_racing" && holder !== null && !holder.frozen && holder.editor !== null ? [holder.editor.copy.flush(), holder.pump()] : [];
        await tab.keeper.retire();
        await Promise.all(racing);
        if (server.cookie) server.sessions.delete(server.cookie.session);
        server.cookie = null;
        for (const t of tabs) t.account = null;
        if ([...storage.items.keys()].some((k) => keyParts(k) !== null)) world.violation ??= "gone at sign-out: a copy outlived a sign-out";
        break;
      }
      case "sign_out_failed": {
        // **Sign out** whose request the server refused: the epoch went, the session stays, and the tab adopts it
        // again under a new mark, for the same account (SEC-12), then opens the page again.
        const tab = tabs[s.tab];
        const cookie = server.cookie;
        if (tab === undefined || tab.frozen || tab.account === null || cookie === null || !server.sessions.has(cookie.session)) break;
        await tab.keeper.retire();
        await tab.keeper.adopt(tab.keeper.ticket(), cookie.account, cookie.session);
        await tab.open();
        break;
      }
      case "open_racing": {
        // A tab takes the page's lock and waits on its take-up, and the other tab takes the page meanwhile, as
        // **Discard and edit here** does: the first must not take up the copy after it (M3D-ASTRA-17).
        const tab = tabs[s.tab];
        const other = tabs[1 - s.tab];
        if (tab === undefined || other === undefined || tab.frozen || other.frozen || world.lock !== null || tab.editor !== null) break;
        const opening = tab.open();
        // Read again: the open above took the lock as it started.
        if ((world.lock as Acquisition | null)?.tab === tab) {
          world.lock = null;
          other.end();
          await other.open();
        }
        await opening;
        break;
      }
      case "open_reacquired": {
        // A tab's take-up waits, the other tab takes the page and lets it go, and the first takes it back, another
        // acquisition of the same tab, while the first take-up still waits: that one must never take up the copy, as
        // its hold ended for good (M3D-ASTRA-23, M3D-SEC-13).
        const tab = tabs[s.tab];
        const other = tabs[1 - s.tab];
        if (tab === undefined || other === undefined || tab.frozen || other.frozen || world.lock !== null || tab.editor !== null) break;
        const first = tab.open();
        if ((world.lock as Acquisition | null)?.tab !== tab) {
          await first;
          break;
        }
        world.lock = null;
        other.end();
        const between = other.open();
        if ((world.lock as Acquisition | null)?.tab === other) world.lock = null;
        const second = tab.open();
        await Promise.all([first, between, second]);
        break;
      }
      case "open_sign_out_failed": {
        // A tab's take-up waits, and a sign-out in it that the server refused publishes the same account again under a
        // new mark meanwhile: the take-up, fenced before it asked, takes nothing up under the new mark (M3D-SEC-12).
        const tab = tabs[s.tab];
        const cookie = server.cookie;
        if (tab === undefined || tab.frozen || tab.account === null || world.lock !== null || cookie === null || !server.sessions.has(cookie.session)) break;
        const opening = tab.open();
        await tab.keeper.retire();
        await tab.keeper.adopt(tab.keeper.ticket(), cookie.account, cookie.session);
        await opening;
        break;
      }
      case "send_begin": {
        const tab = tabs[s.tab];
        if (tab === undefined || !online || world.sending !== null) break;
        let release = () => {};
        const gate = new Promise<void>((resolve) => (release = resolve));
        world.sending = { release, done: sendFrom(world, tab, gate) };
        await settle();
        break;
      }
      case "send_end": {
        const sending = world.sending;
        if (sending === null) break;
        world.sending = null;
        sending.release();
        await sending.done;
        break;
      }
      case "take_from_send": {
        // Another tab takes the page while a background send's request waits, as **Discard and edit here** does
        // (M3D-SEC-09): the send's run no longer holds it.
        const to = tabs[s.to];
        const holder = world.lock?.tab ?? null;
        if (to === undefined || world.sending === null || holder === null || holder.editor !== null || to.frozen) break;
        world.lock = null;
        await to.open();
        break;
      }
      case "sign_in": {
        const tab = tabs[s.tab];
        if (tab === undefined || tab.frozen) break;
        // The request takes a ticket as it starts, and the tab's own editor stops at its own sign-in.
        const ticket = tab.keeper.ticket();
        tab.end();
        const session = server.signIn(s.account);
        tab.keeper.invalidate();
        const fresh = tab.keeper.fresh(ticket);
        void fresh;
        await tab.keeper.adopt(tab.keeper.ticket(), s.account, session);
        tab.account = s.account;
        tab.session = session;
        if (s.account !== BREE && [...storage.items.keys()].some((k) => keyParts(k)?.account === BREE)) world.violation ??= "gone at sign-out: another account's sign-in left a copy";
        await tab.open();
        break;
      }
      case "expire":
        if (server.cookie) server.sessions.delete(server.cookie.session);
        break;
      case "delete":
        server.deleted = true;
        break;
      case "clear_site_data":
        // A sign-out's `Clear-Site-Data` from the server empties the storage, and no tab hears of it.
        storage.items.clear();
        if (server.cookie) server.sessions.delete(server.cookie.session);
        server.cookie = null;
        break;
      case "other_device":
        server.rev += 1;
        server.body = s.text;
        server.lastSave = `other-${server.rev}`;
        server.elsewhere.add(server.rev);
        for (const tab of tabs) if (tab.editor) tab.editor.otherSince = true;
        break;
      case "full":
        storage.full = s.on;
        break;
    }
    for (const tab of tabs) await tab.pump();
    await settle();
    check(world);
    assert.equal(world.violation, null);
  }
  // The last 300 ms of the run, and a send still waiting, are checked too: its answers come, and every copy write due
  // lands, then the checks run once more.
  const sending = world.sending;
  world.sending = null;
  if (sending !== null) {
    sending.release();
    await sending.done;
  }
  clock.now += COPY_WRITE_MS;
  clock.fire((owner) => tabs.some((t) => t.frozen && t.editor?.owner === owner));
  for (const tab of tabs) await tab.pump();
  await settle();
  check(world);
  assert.equal(world.violation, null);
  after(world);
}

function check(world: World): void {
  const { server, storage, clock } = world;
  // A page gone takes its copy, whoever holds it, while the epoch the request met it under stands (M3D-SEC-09).
  if (server.deleted && world.goneUnder !== null && world.store.epochRaw() === world.goneUnder && world.sending === null && (world.store.record(BREE, PAGE)?.edits ?? null) !== null) {
    world.violation ??= "gone when gone: a copy outlived its page's 404";
  }
  const holder = world.lock?.tab ?? null;
  const editor = holder?.editor ?? null;
  // An editor whose epoch is no longer stored has ended, though it may not know yet: its next write tells it.
  if (holder === null || editor === null || editor.ended || holder.frozen || world.store.epochRaw() !== editor.guard.epoch) return;
  if (editor.auto.status() === "saved" && !server.deleted && editor.acked !== null && !editor.otherSince) {
    if (server.body !== editor.text) world.violation ??= "saved is never lost: Saved showed for a body the server does not store";
  }
  const stored = world.store.record(BREE, PAGE)?.edits ?? null;
  const newest = stored === null ? null : stored.body !== null ? textOf(stored.body) : stored.pending !== null ? textOf(stored.pending.doc) : null;
  const unacked = editor.acked === null || editor.acked !== editor.text;
  if (unacked && !storage.full && editor.copy.state() !== "unkept" && clock.now - editor.lastEdit >= COPY_WRITE_MS && editor.inFlight === null) {
    if (newest !== editor.text) world.violation ??= `every edit kept: the copy holds ${JSON.stringify(newest)} while the editor holds ${JSON.stringify(editor.text)}`;
  }
  // The copy follows the editor within its 300 ms, so an edit back to the stored text leaves the copy's last body until
  // then, and a write the device refused, as while it was full, leaves the record as it was until the next.
  const refused = world.lastWrite.get(editor.guard.token) === "refused" || world.lastWrite.get(editor.guard.token) === "full";
  if (!unacked && editor.inFlight === null && editor.auto.status() === "saved" && !storage.full && !refused && editor.copy.state() !== "unkept" && clock.now - editor.lastEdit >= COPY_WRITE_MS && stored !== null) {
    world.violation ??= "nothing left behind: a copy stayed once everything was acknowledged";
  }
  void copyKey;
}

test("two tabs' copies across handoffs, frozen tabs, reloads, background sends, sign-outs, sign-ins, a 401, a 404 and a full device keep every invariant", async () => {
  await holdsAsync(
    fc.asyncProperty(fc.array(STEP, { minLength: 20, maxLength: 90 }), async (steps) => {
      await run(steps);
    }),
    300,
  );
});

test("a frozen holder whose lock another tab took writes nothing when it resumes, its queued copy write included (OPUS-29)", async () => {
  await run([{ kind: "edit", tab: 0, text: "Mira" }, { kind: "freeze", tab: 0 }, { kind: "steal", to: 1 }, { kind: "edit", tab: 1, text: "Saltmere" }, { kind: "wait", ms: 400 }, { kind: "resume", tab: 0 }, { kind: "wait", ms: 400 }]);
});

for (const [how, between] of [
  ["sent by its own tab", [{ kind: "send", tab: 0 }]],
  ["sent by another tab", [{ kind: "send", tab: 1 }]],
  ["on its way from its own tab as the editor asks for the page", [{ kind: "send_begin", tab: 0 }, { kind: "editor_here", tab: 0 }, { kind: "send_end" }]],
] as const) {
  test(`a page reloaded in the middle of writing, its kept words ${how} before the editor's code is here, opens on those words as saved, and writing on meets no change from somewhere else (PLAY-1)`, async () => {
    await run([{ kind: "edit", tab: 0, text: "Mira" }, { kind: "wait", ms: 400 }, { kind: "reload_slow", tab: 0 }, ...between, { kind: "editor_here", tab: 0 }, { kind: "edit", tab: 0, text: "Mira Vell" }, { kind: "wait", ms: 1_200 }, { kind: "answer", tab: 0, fate: "ok" }], (world) => {
      assert.equal(world.server.body, "Mira Vell");
      assert.equal(world.tabs[0]!.editor!.auto.status(), "saved");
    });
  });
}

test("a tab asked to go writes a change still inside its 300 ms at once, and nothing when none waits (PLAY-1)", async () => {
  const world = makeWorld();
  world.server.signIn(BREE);
  const tab = world.tabs[0]!;
  await tab.start();
  tab.edit("Mira");
  await settle();
  const kept = () => world.store.record(BREE, PAGE)?.edits?.body ?? null;
  assert.equal(kept(), null);
  tab.editor!.copy.leaving();
  await settle();
  assert.equal(textOf(kept()), "Mira");
  let writes = 0;
  const write = world.store.write.bind(world.store);
  world.store.write = (guard, next) => {
    writes += 1;
    return write(guard, next);
  };
  tab.editor!.copy.leaving();
  world.clock.now += COPY_WRITE_MS;
  world.clock.fire(() => false);
  await settle();
  assert.equal(writes, 0);
});

test("after Clear-Site-Data, which no tab hears of, an editor's next copy write finds no epoch and writes nothing", async () => {
  await run([{ kind: "edit", tab: 0, text: "Mira" }, { kind: "wait", ms: 400 }, { kind: "clear_site_data" }, { kind: "edit", tab: 0, text: "Saltmere" }, { kind: "wait", ms: 400 }]);
});

test("a save lost after the server stored it, then a reload, resends that save first and unchanged, and the edits since build on it", async () => {
  await run([{ kind: "edit", tab: 0, text: "Mira" }, { kind: "wait", ms: 1_200 }, { kind: "edit", tab: 0, text: "Mira Vell" }, { kind: "answer", tab: 0, fate: "lost_after" }, { kind: "reload", tab: 0 }, { kind: "answer", tab: 0, fate: "ok" }, { kind: "wait", ms: 1_200 }, { kind: "answer", tab: 0, fate: "ok" }]);
});

test("a body loaded on the same hold gets a copy of its own carrying the properties, the drafts and the kept values, and Use the newer page deletes the body first (M3D-ASTRA-03)", async () => {
  const world = makeWorld();
  world.server.signIn(BREE);
  const tab = world.tabs[0]!;
  await tab.start();
  const editor = tab.editor;
  assert.ok(editor !== null);
  const kept = [{ key: "status", label: "Status", value: "dead" }];
  editor.copy.props({ title: "Birch" });
  editor.copy.drafts({ fields: { class: "F9" } });
  editor.copy.keep(kept);
  tab.edit("Mira");
  await editor.copy.flush();
  assert.equal(textOf(world.store.record(BREE, PAGE)?.edits?.body), "Mira");
  // Use the newer page: the body goes from the device at once, and the rest stays.
  await editor.copy.forgetBody();
  const forgot = world.store.record(BREE, PAGE)?.edits;
  assert.equal(forgot?.body, null);
  assert.deepEqual(forgot?.props, { title: "Birch" });
  // The newer page loads on the same hold, with a copy of its own written at once.
  await tab.reloadBody(true);
  await settle();
  assert.notEqual(tab.editor, editor);
  assert.equal(editor.copy.ended(), true);
  const edits = world.store.record(BREE, PAGE)?.edits;
  assert.equal(edits?.body, null);
  assert.equal(edits?.pending, null);
  assert.deepEqual(edits?.props, { title: "Birch" });
  assert.deepEqual(edits?.drafts, { fields: { class: "F9" } });
  assert.deepEqual(edits?.kept, kept);
  assert.equal(world.violation, null);
});

test("a frozen holder whose record went meanwhile, deleted by a background send that stored it, writes nothing when it resumes (M3D-ASTRA-01)", async () => {
  await run([
    { kind: "edit", tab: 0, text: "Mira" },
    { kind: "freeze", tab: 0 },
    { kind: "steal", to: 1 },
    { kind: "edit", tab: 1, text: "Saltmere" },
    { kind: "wait", ms: 400 },
    { kind: "handoff", to: 0 },
    { kind: "send", tab: 1 },
    { kind: "resume", tab: 0 },
    { kind: "wait", ms: 400 },
  ]);
});
