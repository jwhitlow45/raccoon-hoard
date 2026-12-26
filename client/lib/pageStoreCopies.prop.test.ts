import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import type { BodyJson } from "#shared/editor/check.ts";
import type { LinkMap, Page, PageProperties, PropertiesInput } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import type { SaveRequest } from "./autosave.ts";
import { holdsAsync, MemoryStorage, QueueLock, testMark, untyped } from "./deviceTesting.ts";
import { EpochKeeper } from "./epoch.ts";
import { keptNames, PageCopy, withKept } from "./pageCopy.ts";
import { OTHER_NAMES } from "#shared/pageTypes.ts";
import { EDITOR_WORDS, keptFieldWords } from "./editorWords.ts";
import { followProps, Replay } from "./copyProps.ts";
import { DeviceStore, EPOCH_KEY, MAX_KEPT, parseRecord, type CopyDrafts, type CopyProps, type Guard, type KeptField } from "./deviceStore.ts";
import { goesAgain, heldNameOf, namesLocked, namesOf, otherNamesOf, unsentDrafts, unsentProperties, type PageState } from "./pageState.ts";
import { carryHeldName, closedUnsaved, closeStore, heldNameWaiting, PageStore } from "./pageStore.ts";
import type { Typed } from "./typedEdits.ts";
import { sessionGeneration, signedOut } from "./session.ts";
import { signOutDevice } from "./signOut.ts";
import { device } from "./device.ts";
import { screenSession, signInTakenOver } from "./pageSession.ts";
import { fenceNow, type Fence } from "./fence.ts";
import { Hold } from "./hold.ts";
import { PAGE_REFUSED } from "./linkWords.ts";
import { PAGE_WORDS, pageRefusal } from "./pageWords.ts";

/*
 * The page store while this tab keeps the page's copy on the device
 * (docs/design/m3-pages.md, section 5.6): a title, a field or Other names
 * changed while offline is held for the connection rather than refused,
 * the copy holds every property write not yet acknowledged, and a body
 * save is recorded in the copy before it goes. Random submissions of the
 * title and a field, Other names added and removed, a copy's properties
 * sent again (one naming a field the type lost), the editor loading
 * another body on the same hold, answers, lost connections, answers lost
 * after the server stored the write, server errors, the connection coming
 * back, the copy let go and taken again, and the screen closing with a
 * body save out. Named invariants:
 *
 * - **Held, not refused**: a write that met no answer while the copy is
 *   kept never shows refusal words.
 * - **The copy keeps it**: every submission not yet acknowledged is in the
 *   store's unsent properties, which the copy writes.
 * - **Nothing lost after the connection**: once the connection is back and
 *   every request answered, the server holds each field's last submission,
 *   and the Other names as the panel showed them after the person's last
 *   edit of them or a copy's list taken up, so a name removed while its add
 *   was held never comes back (M3D-OPUS-4, M3D-ASTRA-15).
 * - **One list, kept whole**: while the screen intends a list of Other
 *   names the server may not hold, the copy keeps that whole list
 *   (M3D-ASTRA-15).
 * - **Never older over newer**: no write of a field reaches the server
 *   after a newer submission of that field was stored, a copy's value
 *   sent again counting as written when it was sent (M3D-ASTRA-10).
 * - **Sent again, stored or kept**: a copy's value sent again, and not
 *   written over since, is stored, or still in the copy, and a field value
 *   the type lost is kept apart in the hold's copy now (M3D-ASTRA-11).
 * - **Recorded first**: every body save is recorded before it goes, and
 *   when the save out meets no answer as the screen closes, it goes again
 *   first, and the save handed over behind it goes only on that try's
 *   answer, else stays in the copy, unsent, rather than conflicting with
 *   it.
 */

const PAGE_ID = "0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b";
const TITLES = ["Corin", "Corin Ash", "Birch"];
const CLASSES = ["F1", "F2", "F3"];
const NAMES = ["Ash", "The Grey"];

function asBody(text: string): BodyJson {
  return { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

type Pending = { kind: "read" | "write" | "body"; body?: PropertiesInput; req?: SaveRequest; version?: number; fromCopy?: boolean; resolve: (v: unknown) => void; reject: (e: unknown) => void };

/** How a request is answered: stored and heard, no answer, an answer lost after the server stored it, or a server error. */
type How = "ok" | "network" | "lost" | "server";

/** What a copy's title was typed over in these tests: the title the model's page starts with. */
const OVER_CORIN = { title: ["Corin"] };

class Model {
  title = "Corin";
  cls = "F1";
  names: string[] = [];
  /** The Other names as the panel showed them after the person's last edit or a copy's list taken up, or null once handed over. */
  expectNames: string[] | null = null;
  rev = 0;
  lastSave: string | null = null;
  readonly pending: Pending[] = [];
  readonly store: PageStore;
  /** Each key's last submission, and the order they were made in. `replay` marks a copy's value sent again. */
  readonly submitted: Partial<Record<"title" | "class", { value: string; at: number; replay?: boolean }>> = {};
  /** Every properties write the server was sent, and the signal each carried. */
  readonly writes: PropertiesInput[] = [];
  readonly signals: Array<AbortSignal | undefined> = [];
  /** The copy this tab keeps now, and its properties' follower. */
  copy: FakeCopy | null = null;
  follower: { stop: () => void; replay: Replay } | null = null;
  /** The copy's properties sent last named a field the type lost, which can never be stored, only kept. */
  goneSent = false;
  /** The version of the write each field's stored value came from: writes carry their drafts' versions, which rise with each submission. */
  readonly storedVersion: Partial<Record<"title" | "class", number>> = {};
  at = 0;
  keeps = false;
  online = true;
  /** The body saves the copy recorded, in order. */
  readonly recorded: string[] = [];
  readonly bodiesSent: string[] = [];

  constructor(opts: { fence?: () => Fence } = {}) {
    this.store = new PageStore(
      { role: "dm", archived: false },
      {
        transport: {
          read: () => this.#ask({ kind: "read" }) as Promise<Page>,
          write: (body, signal) => {
            this.writes.push(body);
            this.signals.push(signal);
            // The store marks the op it sends before it calls the transport. A copy's properties sent again count as
            // written when they were sent, so the op's number orders them among the drafts' versions.
            const op = this.store.snapshot().sent.at(-1);
            const version = op?.kind === "set" ? op.version : op?.kind === "props" ? op.id : undefined;
            return this.#ask({ kind: "write", body, fromCopy: op?.kind === "props", ...(version === undefined ? {} : { version }) }) as Promise<{ properties: PageProperties; links: LinkMap }>;
          },
          retype: () => Promise.reject(new ApiError(400, "invalid_body", null)),
          saveBody: (req) => {
            this.bodiesSent.push(req.saveId);
            if (this.keeps && !this.recorded.includes(req.saveId)) throw new Error("a body save went before the copy recorded it");
            return this.#ask({ kind: "body", req });
          },
        },
        generation: () => 0,
        schedule: (run, ms) => {
          const timer = { run, ms };
          this.timers.push(timer);
          return () => {
            const at = this.timers.indexOf(timer);
            if (at >= 0) this.timers.splice(at, 1);
          };
        },
        signedOut: () => undefined,
        retry: () => undefined,
        superseded: (by) => this.stripped.push(by),
        ...(opts.fence === undefined ? {} : { fence: opts.fence }),
      },
    );
  }

  /** What the person wrote while this tab kept no copy, which a copy another hold keeps then loses or takes. */
  readonly stripped: Typed[] = [];

  /** The store's timers: its title pause and the held writes' next try. */
  readonly timers: Array<{ run: () => void; ms: number }> = [];

  #ask(p: Omit<Pending, "resolve" | "reject">): Promise<unknown> {
    return new Promise((resolve, reject) => this.pending.push({ ...p, resolve, reject }));
  }

  page(): Page {
    return { id: PAGE_ID, type: "character", title: this.title, audience: { kind: "dms", readers: [] }, fields: { class: this.cls, ...(this.names.length > 0 ? { [OTHER_NAMES]: [...this.names] } : {}) }, body: asBody("b"), bodyRev: this.rev, links: {}, updatedAt: "", canEdit: true, trashed: false, trash: null, images: [], cover: null, secrets: [] };
  }

  /** Whether the copy is still this tab's hold's, as the store checks before a copy's properties go again. */
  copyCurrent = true;

  /** Fields whose held writes this tab let go with the copy, for the tab that takes the page next to send. */
  readonly handedOver = new Set<string>();

  keep(on: boolean): void {
    // Every write the copy kept is the copy's now, for the next holder to send, and so is the intended list of names.
    const s = this.store.snapshot();
    if (!on) for (const op of [...s.held, ...s.sent, ...s.queue]) if (op.kind === "set" && op.kept === true) this.handedOver.add(op.key);
    if (!on && s.names !== null) this.expectNames = null;
    this.keeps = on;
    this.store.keepCopies(
      on
        ? {
            sending: async (req) => {
              this.recorded.push(req.saveId);
              return true;
            },
            current: async () => this.copyCurrent,
          }
        : null,
    );
  }

  submit(key: "title" | "class", value: string): void {
    const s = this.store.snapshot();
    if (s.view !== "ready" || s.ended || s.closing) return;
    this.store.dispatch({ type: "type", key, value });
    this.store.dispatch({ type: "submit", key });
    this.submitted[key] = { value, at: ++this.at };
    this.handedOver.delete(key);
  }

  /** **Add a name**, typed and submitted, for a name the page does not show, as the panel allows. */
  addName(name: string): void {
    const s = this.store.snapshot();
    if (s.view !== "ready" || s.ended || s.closing || s.nameDraft !== null || namesOf(s).includes(name)) return;
    this.store.dispatch({ type: "openName" });
    this.store.dispatch({ type: "typeName", value: name });
    this.store.dispatch({ type: "submitName" });
    if (this.#unchangedWhileWaiting(s)) return;
    this.expectNames = namesOf(this.store.snapshot());
  }

  /** **Remove** on a name the page shows. */
  removeName(name: string): void {
    const s = this.store.snapshot();
    if (s.view !== "ready" || s.ended || s.closing || !namesOf(s).includes(name)) return;
    this.store.dispatch({ type: "removeName", name });
    if (this.#unchangedWhileWaiting(s)) return;
    this.expectNames = namesOf(this.store.snapshot());
  }

  /** While the names wait for a copy's list this screen has not taken up, an edit changes nothing and sends nothing (D-261202-42). */
  #unchangedWhileWaiting(before: PageState): boolean {
    if (!namesLocked(before)) return false;
    const after = this.store.snapshot();
    assert.deepEqual(namesOf(after), namesOf(before), "a names edit went through while the names waited for a copy's list");
    assert.equal(after.names, before.names);
    assert.equal(after.queue.length, before.queue.length, "a names edit queued a write while the names waited");
    return true;
  }

  /** This device's copy of the page holds the Other names `list` now, or none, as the page screen reads it from the record. */
  deviceNames(list: readonly string[] | null): void {
    const before = this.store.snapshot();
    this.store.dispatch({ type: "deviceNames", list });
    const after = this.store.snapshot();
    // The copy's list went without a take-up: the names stay as they were, read only, until a read shows them as
    // stored, which is asked for now (M3D-R7-OPUS-1).
    if (!before.ended && !before.closing && namesLocked(before) && !before.keeps && list === null) {
      assert.equal(namesLocked(after), true, "the names opened before the read that shows them as stored");
      assert.deepEqual(namesOf(after), namesOf(before));
      assert.ok([...after.queue, ...after.sent].some((op) => op.kind === "read"), "the names wait for no read");
    }
  }

  /** The fields of the last write that met no answer while the copy was kept. */
  lostWhileKept: string[] = [];
  /** How many times another DM renamed the page, and the names they gave it that this screen has read. */
  renames = 0;
  readonly read = new Set<string>();
  /** How many of a copy's titles met `409 title_changed`. */
  titlesChanged = 0;

  /** Another DM gives the page a name nobody here typed. A title of this screen's stored by then is no longer the last. */
  rename(): void {
    if (this.submitted.title?.value === this.title) delete this.submitted.title;
    this.title = `Theirs ${++this.renames}`;
  }

  /** How many names writes met `409 names_changed`. */
  namesChanged = 0;
  /** The names' refusal words before the last answer, which an earlier refusal may have left. */
  namesErrorBefore: string | null = null;

  async answer(how: How): Promise<void> {
    // A write the copy kept asks it first, so its request goes a moment later.
    await flush();
    const p = this.pending.shift();
    if (p === undefined) return;
    this.lostWhileKept = [];
    this.namesErrorBefore = this.store.snapshot().namesError;
    const names = p.kind === "write" && p.body?.otherNames !== undefined;
    // Without the copy a names write that fails is refused with words, and the person acts again.
    if (names && !this.keeps && (how !== "ok" || !this.online)) this.expectNames = null;
    // A field the page's type lost is refused by name, before anything is stored.
    if (p.kind === "write" && p.body?.fields?.standing !== undefined && how !== "network" && this.online) {
      p.reject(new ApiError(400, "invalid_body", null, { field: "fields.standing" }));
      await flush();
      return;
    }
    // A copy's title goes only with the titles it knows of, and never over another (D-261223-47).
    const known = p.body?.base?.title;
    if (p.kind === "write" && p.body?.title !== undefined && how !== "network" && how !== "server" && this.online) {
      assert.equal(known !== undefined, p.fromCopy === true, "a copy's title alone goes with the titles it knows of");
      if (known !== undefined && this.title !== p.body.title && !known.includes(this.title)) {
        this.titlesChanged++;
        assert.ok(this.renames > 0, "this device's own title was taken for another writer's");
        p.reject(new ApiError(409, "title_changed", null));
        await flush();
        return;
      }
    }
    // The lists a device keeps of its own sends never go to the server (M4-NAMES-BASE).
    assert.equal((p.body as CopyProps | undefined)?.otherNamesSent, undefined, "a copy's sent lists went to the server");
    // A base never goes without its list, which the route refuses (M4-NAMES-BASE).
    if (p.kind === "write" && p.body?.otherNamesBase !== undefined && p.body.otherNames === undefined && how !== "network" && how !== "server" && this.online) {
      p.reject(new ApiError(400, "invalid_body", null, { field: "otherNamesBase" }));
      await flush();
      return;
    }
    // Other names only over the list they were built on, as the route takes them, refused before anything is stored
    // (M4-NAMES-BASE). No other writer changes them here, so only a list this screen stored with its answer lost meets it.
    if (names && how !== "network" && how !== "server" && this.online) {
      assert.ok(p.body?.otherNamesBase !== undefined, "Other names went without their base");
      const same = (a: readonly string[], b: readonly string[]) => JSON.stringify(a) === JSON.stringify(b);
      if (!same(this.names, p.body.otherNamesBase) && !same(this.names, p.body.otherNames!)) {
        this.namesChanged++;
        p.reject(new ApiError(409, "names_changed", null, { names: [...this.names] }));
        await flush();
        return;
      }
    }
    if (how === "lost" && this.online && p.kind === "write") {
      // Stored, and the answer lost on its way back.
      this.#write(p);
      if (this.keeps && p.fromCopy !== true) this.lostWhileKept = [...(p.body?.title !== undefined ? ["title"] : []), ...(p.body?.fields?.class !== undefined ? ["class"] : []), ...(names ? ["names"] : [])];
      p.reject(new ApiError(0, "network", null));
    } else if (how === "network" || how === "lost" || (!this.online && how === "ok")) {
      if (this.keeps && p.kind === "write" && p.fromCopy !== true) this.lostWhileKept = [...(p.body?.title !== undefined ? ["title"] : []), ...(p.body?.fields?.class !== undefined ? ["class"] : []), ...(names ? ["names"] : [])];
      p.reject(new ApiError(0, "network", null));
    } else if (how === "server") {
      p.reject(new ApiError(500, undefined, null));
    }
    else if (p.kind === "read") {
      this.read.add(this.title);
      p.resolve(this.page());
    }
    else if (p.kind === "body" && p.req) {
      if (p.req.baseRev !== this.rev && !(p.req.saveId === this.lastSave && this.rev === p.req.baseRev + 1)) p.reject(new ApiError(409, "page_changed", null, { bodyRev: this.rev, secrets: [] }));
      else {
        if (p.req.saveId !== this.lastSave) {
          this.rev += 1;
          this.lastSave = p.req.saveId;
        }
        p.resolve({ bodyRev: this.rev, links: {} });
      }
    } else {
      this.#write(p);
      this.read.add(this.title);
      const page = this.page();
      p.resolve({ properties: { id: page.id, type: page.type, title: page.title, fields: page.fields, updatedAt: "" }, links: {} });
    }
    await flush();
  }

  /** The server stores a properties write. */
  #write(p: Pending): void {
    for (const key of ["title", "class"] as const) {
      const sent = key === "title" ? p.body?.title : p.body?.fields?.class;
      if (sent === undefined || sent === null) continue;
      // Never older over newer: no write lands after one made from a later submission of its field.
      if (p.version !== undefined && (this.storedVersion[key] ?? 0) > p.version) throw new Error(`an older ${key} reached the server after a newer one was stored`);
      if (key === "title") this.title = String(sent);
      else this.cls = String(sent);
      if (p.version !== undefined) this.storedVersion[key] = p.version;
    }
    if (p.body?.otherNames !== undefined) this.names = [...p.body.otherNames];
  }

  /** A copy taken up again sends its properties: they count as the newest written, until the person writes over them. */
  replay(title: string | null, cls: string | null, gone: boolean, names: readonly string[] | null = null, based = true): void {
    const s = this.store.snapshot();
    // A copy is taken up with the page's lock, so the store keeps it as its properties go again.
    if (s.view !== "ready" || s.ended || s.closing || !this.keeps) return;
    // As at a page's opening, where a copy is taken up: no property write of this screen is waiting yet. Newer
    // submissions interleave after it.
    if (s.names !== null || [...s.held, ...s.sent, ...s.queue].some((op) => op.kind === "set" || op.kind === "names" || op.kind === "props")) return;
    const props: CopyProps = {};
    if (title !== null) {
      props.title = title;
      // Typed over the title this screen last read, unless the copy is from before copies kept it.
      if (based) props.base = { title: [s.server?.title ?? ""] };
    }
    const fields: Record<string, string> = {};
    if (cls !== null) fields.class = cls;
    if (gone) fields.standing = "Ruined";
    if (Object.keys(fields).length > 0) props.fields = fields;
    if (names !== null) props.otherNames = [...names];
    if (Object.keys(props).length === 0) return;
    // A key the person typed in since the store began is newer than the copy's value, which never goes (M3D-R4-OPUS-2).
    const written = Object.keys(this.store.snapshot().typed);
    if (written.includes("title")) title = null;
    // A copy from before copies kept a title's base is done once the page as read holds its title.
    if (!based && title === s.server?.title) title = null;
    if (written.includes("class")) cls = null;
    // A value an earlier copy still holds unstored would go again with this one at a real opening; this model's copy
    // starts from the values the event names, so the earlier ones are no longer this model's to check.
    for (const key of ["title", "class"] as const) if (this.submitted[key]?.replay === true && (key === "title" ? title : cls) === null) this.handedOver.add(key);
    this.follower?.stop();
    if (this.copy !== null) this.copy.isEnded = true;
    this.copy = new FakeCopy();
    this.follower = followProps(this.store, this.copy.hooks(), { props, drafts: null });
    // The copy's list joined the one the screen intends: the panel shows it, and it is the list to store.
    if (names !== null) this.expectNames = namesOf(this.store.snapshot());
    this.goneSent = gone;
    if (title !== null) this.submitted.title = { value: title, at: ++this.at, replay: true };
    if (cls !== null) this.submitted.class = { value: cls, at: ++this.at, replay: true };
    if (title !== null) this.handedOver.delete("title");
    if (cls !== null) this.handedOver.delete("class");
  }

  /** The editor loads another body on the same hold: a copy of its own takes over, sending nothing again. */
  replace(): void {
    if (this.follower === null || this.copy === null) return;
    this.follower.stop();
    const before = this.copy;
    before.isEnded = true;
    this.copy = new FakeCopy();
    this.copy.props = before.props;
    this.copy.kept = before.kept;
    this.follower = followProps(this.store, this.copy.hooks(), { props: null, drafts: null }, this.follower.replay);
  }

  check(): void {
    const s = this.store.snapshot();
    if (s.view !== "ready" || s.ended) return;
    const unsent = unsentProperties(s);
    for (const key of ["title", "class"] as const) {
      const last = this.submitted[key];
      const stored = key === "title" ? this.title : this.cls;
      if (last === undefined) continue;
      const draft = s.drafts[key];
      // Held, not refused: with the copy kept, a lost connection never shows refusal words.
      if (this.lostWhileKept.includes(key) && draft?.state === "refused") throw new Error(`${key} was refused for a lost connection while the copy was kept`);
      // The copy keeps it: a last submission the server does not hold is in what the copy writes.
      if (this.keeps && draft?.state === "submitted" && last.value !== stored) {
        const kept = key === "title" ? unsent?.title : unsent?.fields?.class;
        assert.equal(kept, last.value, `${key}'s last submission is not in the copy`);
      }
    }
    // What the copy keeps of its title's base: never a name another DM gave that this screen has not read, and, while
    // none did, always the title the server holds, though its answer was lost (D-261223-47).
    if (unsent?.title !== undefined && unsent.base?.title !== undefined) {
      for (const title of unsent.base.title) if (title.startsWith("Theirs")) assert.ok(this.read.has(title), `the copy knows of ${title}, which no answer here said`);
      if (this.renames === 0) assert.ok(this.title === unsent.title || unsent.base.title.includes(this.title), "the copy does not know this device's own title");
    }
    if (this.lostWhileKept.includes("names") && s.namesError !== null && this.namesErrorBefore === null) throw new Error("an Other name was refused for a lost connection while the copy was kept");
    // While they wait, the names show the copy's list.
    if (namesLocked(s)) assert.deepEqual(namesOf(s), s.namesWait?.list);
    // The copy keeps it, for names: the names the page shows, while the last answer's differ, are in what the copy
    // writes. The last answer, not the server: an answer lost after the server stored a write leaves them apart.
    const answered = s.server === null ? [] : otherNamesOf(s.server);
    if (this.keeps && !namesLocked(s) && JSON.stringify(namesOf(s)) !== JSON.stringify(answered) && s.namesError === null) assert.deepEqual(unsent?.otherNames, namesOf(s), "the names shown are not in the copy");
    // One list, kept whole: what the copy writes holds the whole list the screen intends, not part of it.
    if (this.keeps && this.copy !== null && !this.copy.isEnded && s.names !== null) assert.deepEqual(this.copy.props?.otherNames, [...s.names], "the copy does not keep the whole intended list");
  }
}

type Ev =
  | { e: "submit"; key: "title" | "class"; v: number }
  | { e: "addName" | "removeName"; v: number }
  | { e: "replay"; t: number | null; c: number | null; gone: boolean; n: string[] | null; based: boolean }
  | { e: "rename" }
  | { e: "replace" }
  | { e: "answer"; how: How }
  | { e: "online"; on: boolean }
  | { e: "keep"; on: boolean }
  | { e: "device"; n: string[] | null }
  | { e: "body"; v: number };

const EV: fc.Arbitrary<Ev> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ e: fc.constant("submit" as const), key: fc.constantFrom<"title" | "class">("title", "class"), v: fc.nat({ max: 2 }) }) },
  { weight: 3, arbitrary: fc.record({ e: fc.constantFrom<"addName" | "removeName">("addName", "removeName"), v: fc.nat({ max: 1 }) }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("replay" as const), t: fc.option(fc.nat({ max: 2 })), c: fc.option(fc.nat({ max: 2 })), gone: fc.boolean(), n: fc.option(fc.subarray(NAMES)), based: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant<Ev>({ e: "rename" }) },
  { weight: 1, arbitrary: fc.constant<Ev>({ e: "replace" }) },
  { weight: 8, arbitrary: fc.record({ e: fc.constant("answer" as const), how: fc.constantFrom<How>("ok", "ok", "network", "lost", "server") }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("online" as const), on: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("keep" as const), on: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("device" as const), n: fc.option(fc.subarray(NAMES)) }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("body" as const), v: fc.nat({ max: 3 }) }) },
);

async function run(events: readonly Ev[]): Promise<void> {
  const m = new Model();
  m.keep(true);
  await m.answer("ok");
  let bodies = 0;
  for (const ev of events) {
    switch (ev.e) {
      case "submit": {
        const value = ev.key === "title" ? TITLES[ev.v % TITLES.length]! : CLASSES[ev.v % CLASSES.length]!;
        m.submit(ev.key, value);
        break;
      }
      case "addName":
        m.addName(NAMES[ev.v % NAMES.length]!);
        break;
      case "replay":
        m.replay(ev.t === null ? null : TITLES[ev.t % TITLES.length]!, ev.c === null ? null : CLASSES[ev.c % CLASSES.length]!, ev.gone, ev.n, ev.based);
        break;
      case "rename":
        m.rename();
        break;
      case "replace":
        m.replace();
        break;
      case "removeName":
        m.removeName(NAMES[ev.v % NAMES.length]!);
        break;
      case "answer":
        await m.answer(ev.how);
        break;
      case "online":
        m.online = ev.on;
        if (ev.on) m.store.resend();
        break;
      case "keep":
        m.keep(ev.on);
        break;
      case "device":
        m.deviceNames(ev.n);
        break;
      case "body":
        if (m.store.snapshot().view === "ready") void m.store.saveBody({ baseRev: m.rev, saveId: `save-${++bodies}`, doc: asBody(`b${ev.v}`), newLinks: {} }).catch(() => undefined);
        break;
    }
    await flush();
    m.check();
  }
  // The connection comes back and every request is answered: nothing the copy kept is lost.
  m.online = true;
  m.keep(true);
  for (let i = 0; i < 100 && (m.pending.length > 0 || m.store.snapshot().held.length > 0); i++) {
    m.store.resend();
    await flush();
    await m.answer("ok");
  }
  for (let i = 0; i < 5; i++) await flush();
  const s = m.store.snapshot();
  for (const key of ["title", "class"] as const) {
    const last = m.submitted[key];
    const draft = s.drafts[key];
    const stored = key === "title" ? m.title : m.cls;
    if (last?.replay === true) {
      // Sent again, stored or kept: a refusal or a copy let go leaves the value in the copy for its next opening.
      const kept = (props: CopyProps | null) => (key === "title" ? props?.title : props?.fields?.class) === last.value;
      // A title is kept apart instead once another DM renamed the page, or when its copy could not say what it went over.
      const aside = key === "title" && (m.copy?.kept.some((k) => k.key === "title" && k.value === last.value) ?? false);
      assert.ok(stored === last.value || aside || kept(m.copy?.props ?? null) || kept(m.follower?.replay.input() ?? null) || m.handedOver.has(key), `sent again, stored or kept: ${key} ${last.value} is neither stored nor in the copy`);
      continue;
    }
    // A submission refused by a server error says so and waits for the person, as before copies, and one let go
    // with the copy is the next holder's to send.
    if (last === undefined || draft?.state === "refused" || m.handedOver.has(key)) continue;
    assert.equal(stored, last.value, `nothing lost after the connection: ${key}'s last submission is not stored`);
  }
  // A field value the type lost is kept apart in the hold's copy now, whichever copy that is, or still waits in the copy.
  if (m.goneSent && m.copy !== null) {
    const waits = m.copy.props?.fields?.standing !== undefined || m.follower?.replay.input()?.fields?.standing !== undefined;
    assert.ok(waits || m.copy.kept.some((k) => k.key === "standing"), "sent again, stored or kept: the field the type lost is neither kept apart nor in the copy");
  }
  // The names as the panel showed them after the last edit or copy taken up, unless they were handed over since.
  if (m.expectNames !== null) assert.deepEqual(m.names, m.expectNames, "nothing lost after the connection: the Other names");
}

test("with the page's copy kept, property writes that meet no answer wait for the connection, and every invariant holds", async () => {
  await holdsAsync(
    fc.asyncProperty(fc.array(EV, { minLength: 5, maxLength: 60 }), async (events) => {
      await run(events);
    }),
    500,
  );
});

test("a title changed offline is held, not refused, kept in the copy, and stored once the connection is back", async () => {
  const m = new Model();
  m.keep(true);
  await m.answer("ok");
  m.submit("title", "Birch");
  await m.answer("network");
  const s = m.store.snapshot();
  assert.equal(s.drafts.title?.state, "submitted");
  assert.equal(s.held.length, 1);
  assert.deepEqual(untyped(unsentProperties(s)), { title: "Birch", base: { title: ["Corin", "Birch"] } });
  m.store.resend();
  await flush();
  await m.answer("ok");
  assert.equal(m.title, "Birch");
  assert.equal(unsentProperties(m.store.snapshot()), null);
});

test("a newer submission of a field drops its older held write, so the older never lands after it", async () => {
  const m = new Model();
  m.keep(true);
  await m.answer("ok");
  m.submit("class", "F2");
  await m.answer("network");
  m.submit("class", "F3");
  await m.answer("ok");
  m.store.resend();
  await flush();
  await m.answer("ok");
  assert.equal(m.cls, "F3");
});

test("without the copy, a lost connection is refused with words, as before", async () => {
  const m = new Model();
  await m.answer("ok");
  m.submit("class", "F2");
  await m.answer("network");
  assert.equal(m.store.snapshot().drafts.class?.state, "refused");
  assert.equal(m.store.snapshot().held.length, 0);
});

test("a save out that meets no answer as the screen closes goes again first with its own save ID, the save handed over behind it goes on that try's answer, and when it meets none either stays unsent, for the copy to resend after it (M4C2-ASTRA-08)", async () => {
  for (const again of ["answered", "lost"] as const) {
    const m = new Model();
    m.keep(true);
    await m.answer("ok");
    const first: SaveRequest = { baseRev: 0, saveId: "save-a", doc: asBody("first"), newLinks: {} };
    const out = m.store.saveBody(first).catch((e: unknown) => e);
    await flush();
    const behind = m.store.saveBody({ baseRev: 0, saveId: "save-b", doc: asBody("first and more"), newLinks: {} }, undefined, first).catch((e: unknown) => e);
    m.store.close();
    // The first save reached the server, and its answer was lost.
    const p = m.pending.shift();
    m.rev = 1;
    m.lastSave = "save-a";
    p?.reject(new ApiError(0, "network", null));
    await flush();
    assert.deepEqual(m.bodiesSent, ["save-a", "save-a"], `${again}: it goes again first, unchanged`);
    if (again === "answered") {
      // Answered by its save ID: the save behind it builds on the revision it was stored as.
      await m.answer("ok");
      assert.deepEqual(await out, { bodyRev: 1, links: {} }, "its call settles with that try's answer");
      assert.equal(m.pending[0]?.req?.baseRev, 1);
      await m.answer("ok");
      assert.deepEqual(await behind, { bodyRev: 2, links: {} });
      assert.deepEqual(m.bodiesSent, ["save-a", "save-a", "save-b"]);
    } else {
      await m.answer("network");
      assert.equal(((await out) as ApiError).code, "network");
      const err = (await behind) as ApiError;
      assert.equal(err.code, "network");
      assert.deepEqual(m.bodiesSent, ["save-a", "save-a"], "the save behind never goes from the same base");
    }
    assert.equal(m.store.snapshot().ended, true);
  }
});

test("the save handed over behind a save out is taken out unsent as the copy is let go after the close's bound, so it never goes after the copy that keeps its edits (M4C2-ASTRA-08)", async () => {
  const m = new Model();
  m.keep(true);
  await m.answer("ok");
  const first: SaveRequest = { baseRev: 0, saveId: "save-a", doc: asBody("first"), newLinks: {} };
  const out = m.store.saveBody(first).catch((e: unknown) => e);
  await flush();
  const behind = m.store.saveBody({ baseRev: 0, saveId: "save-b", doc: asBody("first and more"), newLinks: {} }, undefined, first).catch((e: unknown) => e);
  m.store.close();
  // The close's bound passed with the save out still on the wire: the editor lets its copy go, which keeps the edits.
  m.store.holdUnsent();
  assert.equal(((await behind) as ApiError).code, "network", "the editor hears no answer for it");
  await m.answer("ok");
  assert.deepEqual(await out, { bodyRev: 1, links: {} }, "the save out still lands");
  assert.deepEqual(m.bodiesSent, ["save-a"], "the save behind never went");
  assert.equal(m.store.snapshot().ended, true);
});

/** A page copy's properties, drafts and kept values, as the editor's copy would keep them. */
/** What a page's copy was told, but for which edits those are. */
class FakeCopy {
  props: CopyProps | null = null;
  drafts: CopyDrafts | null = null;
  kept: KeptField[] = [];
  /** Ended, as a PageCopy after a takeover or a later body: it takes nothing more. */
  isEnded = false;
  hooks() {
    return {
      props: (props: CopyProps | null) => void (this.isEnded || (this.props = untyped(props))),
      drafts: (drafts: CopyDrafts | null) => void (this.isEnded || (this.drafts = untyped(drafts))),
      keep: (fields: readonly KeptField[]) => void (this.isEnded || (this.kept = [...this.kept.filter((k) => !fields.some((f) => f.key === k.key)), ...fields])),
      ended: () => this.isEnded,
    };
  }
}

async function opened(): Promise<Model> {
  const m = new Model();
  m.keep(true);
  await m.answer("ok");
  return m;
}

test("a title answered after its page closed leaves the copy when it was stored, and stays in it when it was refused or met no answer, since nobody read why", async () => {
  for (const how of ["stored", "refused", "network"] as const) {
    const m = await opened();
    const copy = new FakeCopy();
    followProps(m.store, copy.hooks(), { props: null, drafts: null });
    m.submit("title", "Birch");
    m.store.close();
    await flush();
    assert.deepEqual(copy.props, { title: "Birch", base: { title: ["Corin", "Birch"] } }, "kept while its write is out");
    if (how === "refused") m.pending.shift()!.reject(new ApiError(409, "page_in_trash", null));
    else await m.answer(how === "stored" ? "ok" : "network");
    await flush();
    assert.equal(m.store.snapshot().ended, true);
    assert.equal(m.title, how === "stored" ? "Birch" : "Corin");
    // One refused for good is no title the page may hold (TWS-05).
    assert.deepEqual(copy.props, how === "stored" ? null : { title: "Birch", base: { title: how === "refused" ? ["Corin"] : ["Corin", "Birch"] } }, how);
    assert.equal(copy.drafts, null);
  }
});

test("Other names answered after their page closed leave the copy when they were stored, and stay in it when they were refused", async () => {
  for (const how of ["stored", "refused"] as const) {
    const m = await opened();
    const copy = new FakeCopy();
    followProps(m.store, copy.hooks(), { props: null, drafts: null });
    m.addName("Ash");
    m.submit("title", "Birch");
    m.store.close();
    await flush();
    if (how === "refused") m.pending.shift()!.reject(new ApiError(403, "read_only", null));
    else await m.answer("ok");
    await m.answer("ok");
    await flush();
    assert.equal(m.store.snapshot().ended, true);
    assert.equal(m.title, "Birch", "the write after a refused one still goes");
    assert.deepEqual(copy.props, how === "stored" ? null : { otherNames: ["Ash"], otherNamesBase: [] }, how);
  }
});

test("a copy's properties sent again that meet no answer are held for the connection, stay in the copy, and go once it is back (M3D-ASTRA-04)", async () => {
  const m = await opened();
  const copy = new FakeCopy();
  followProps(m.store, copy.hooks(), { props: { title: "Birch", base: OVER_CORIN }, drafts: null });
  await flush();
  await m.answer("network");
  assert.equal(m.store.snapshot().held.length, 1, "held, not refused");
  assert.deepEqual(copy.props, { title: "Birch", base: OVER_CORIN }, "the copy keeps them");
  m.store.resend();
  await flush();
  await m.answer("ok");
  await flush();
  assert.equal(m.title, "Birch");
  assert.equal(copy.props, null);
});

test("a copy's properties sent again with Other names another device changed since merge once onto the stored list and go again in the same call, which settles then (M4-NAMES-BASE)", async () => {
  const m = await opened();
  // Another device's change, after this screen read the page.
  m.names = ["Vell"];
  const copy = new FakeCopy();
  let settled = false;
  const { replay } = followProps(m.store, copy.hooks(), { props: { title: "Birch", base: OVER_CORIN, otherNames: ["Mira"], otherNamesBase: [] }, drafts: null });
  replay.listen(() => (settled = replay.input() === null));
  await flush();
  await m.answer("ok");
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(m.namesChanged, 1);
  assert.equal(settled, false, "the call waits for the write sent again");
  assert.deepEqual(namesOf(m.store.snapshot()), ["Vell", "Mira"]);
  await m.answer("ok");
  for (let i = 0; i < 3; i++) await flush();
  assert.deepEqual(
    m.writes.map((w) => [w.title, w.otherNames, w.otherNamesBase]),
    [
      ["Birch", ["Mira"], []],
      ["Birch", ["Vell", "Mira"], ["Vell"]],
    ],
  );
  assert.deepEqual(m.names, ["Vell", "Mira"]);
  assert.equal(m.title, "Birch");
  assert.equal(settled, true);
  assert.equal(copy.props, null, "stored, the copy keeps nothing");
  assert.equal(m.store.snapshot().namesError, null);
});

test("a copy's Other names go on the base the copy kept, so a name another device added since its list was made stays (M4-NAMES-BASE)", async () => {
  // The copy was made over Old. Another device added Vell since, which this screen read.
  const m = new Model();
  m.names = ["Old", "Vell"];
  m.keep(true);
  await m.answer("ok");
  const copy = new FakeCopy();
  followProps(m.store, copy.hooks(), { props: { otherNames: ["Old", "Mira"], otherNamesBase: ["Old"] }, drafts: null });
  for (let i = 0; i < 3; i++) await m.answer("ok");
  for (let i = 0; i < 3; i++) await flush();
  assert.deepEqual(m.writes[0]?.otherNamesBase, ["Old"], "sent on the copy's base, not the list this screen read");
  assert.deepEqual(m.names, ["Old", "Vell", "Mira"]);
  assert.equal(copy.props, null);
});

test("a copy's Other names the server holds already go nowhere, and its title goes without their base (M4-NAMES-BASE)", async () => {
  const m = new Model();
  m.names = ["Old"];
  m.keep(true);
  await m.answer("ok");
  const copy = new FakeCopy();
  followProps(m.store, copy.hooks(), { props: { title: "Birch", base: OVER_CORIN, otherNames: ["Old"], otherNamesBase: [] }, drafts: null });
  await m.answer("ok");
  for (let i = 0; i < 3; i++) await flush();
  assert.deepEqual(m.writes.at(-1), { title: "Birch", base: OVER_CORIN });
  assert.equal(m.title, "Birch");
  assert.equal(copy.props, null);
});

test("ASTRA-01: a name stored with its answer lost, then removed offline, stays removed after a reload, as the copy keeps the list that went (M4-NAMES-BASE)", async () => {
  const m = await opened();
  const copy = new FakeCopy();
  followProps(m.store, copy.hooks(), { props: null, drafts: null });
  m.addName("Ash");
  await m.answer("lost");
  assert.deepEqual(m.names, ["Ash"], "stored");
  m.removeName("Ash");
  for (let i = 0; i < 3; i++) await flush();
  // The list that met no answer, and the removal's write out now, are both kept as sent.
  assert.deepEqual(copy.props, { otherNames: [], otherNamesBase: [], otherNamesSent: [["Ash"], []] });
  // The page is reloaded: a new screen reads the page as stored and takes the copy up.
  m.store.end();
  const again = new Model();
  again.names = ["Ash"];
  again.keep(true);
  await again.answer("ok");
  const next = new FakeCopy();
  followProps(again.store, next.hooks(), { props: copy.props, drafts: null });
  for (let i = 0; i < 4; i++) await again.answer("ok");
  for (let i = 0; i < 3; i++) await flush();
  assert.deepEqual(again.names, [], "the removal stuck");
  assert.deepEqual(namesOf(again.store.snapshot()), []);
  assert.equal(next.props, null);
});

test("OPUS-1: a copy's Other names given up at a second names_changed are kept apart in the copy with the words, while its title goes (M4-NAMES-BASE)", async () => {
  const m = await opened();
  m.names = ["Vell"];
  const copy = new FakeCopy();
  followProps(m.store, copy.hooks(), { props: { title: "Birch", base: OVER_CORIN, otherNames: ["Mira"], otherNamesBase: [] }, drafts: null });
  await flush();
  await m.answer("ok");
  for (let i = 0; i < 3; i++) await flush();
  m.names = ["Vell", "Corin"];
  await m.answer("ok");
  for (let i = 0; i < 3; i++) await flush();
  await m.answer("ok");
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(m.namesChanged, 2);
  assert.equal(m.title, "Birch");
  assert.deepEqual(m.names, ["Vell", "Corin"]);
  assert.deepEqual(
    copy.kept.map((k) => [k.value, k.why]),
    [["Mira", PAGE_WORDS.namesChanged]],
  );
  assert.equal(copy.props, null);
  assert.deepEqual(m.store.snapshot().namesAside, [], "the copy took them");
  assert.equal(
    keptFieldWords("Other names", "person", PAGE_WORDS.namesChanged, false, undefined, "Mira"),
    "Adding Mira to Other names wasn't saved. Other names changed on another device. Check them, then add yours again. It's kept on this device.",
  );
});

test("a copy's list past the bound once joined with this screen's names keeps the names that did not fit apart with Up to 10 names (M4-NAMES-BASE)", async () => {
  const m = new Model();
  m.names = ["N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9"];
  m.keep(true);
  await m.answer("ok");
  const copy = new FakeCopy();
  // Built on none: two names to add onto a list with room for one.
  followProps(m.store, copy.hooks(), { props: { otherNames: ["Mine", "Yours"], otherNamesBase: [] }, drafts: null });
  for (let i = 0; i < 3; i++) await m.answer("ok");
  for (let i = 0; i < 3; i++) await flush();
  assert.deepEqual(m.names, ["N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9", "Mine"]);
  assert.deepEqual(
    copy.kept.map((k) => [k.value, k.why]),
    [["Yours", PAGE_WORDS.upToTen]],
  );
});

for (const [name, error] of [["read_only", new ApiError(403, "read_only", null)]] as const) {
  test(`a copy's properties sent again and refused with ${name} stay in the copy for the page's next opening (M3D-ASTRA-04)`, async () => {
    const m = await opened();
    const copy = new FakeCopy();
    followProps(m.store, copy.hooks(), { props: { title: "Birch", base: OVER_CORIN, fields: { class: "F2" } }, drafts: null });
    await flush();
    m.pending.shift()?.reject(error);
    await flush();
    await flush();
    assert.deepEqual(copy.props, { title: "Birch", base: OVER_CORIN, fields: { class: "F2" } });
    assert.equal(m.store.snapshot().held.length, 0);
    // Closed and opened again: the copy's properties go again, and this time they are stored.
    m.store.close();
    await flush();
    const again = await opened();
    followProps(again.store, copy.hooks(), { props: copy.props, drafts: null });
    await flush();
    await again.answer("ok");
    await flush();
    assert.equal(again.title, "Birch");
    assert.equal(again.cls, "F2");
    assert.equal(copy.props, null);
  });
}

for (const [name, error] of [
  ["a server error", new ApiError(500, undefined, null)],
  ["429", new ApiError(429, "rate_limited", null)],
  ["507", new ApiError(507, "storage_full", null)],
  ["an answer that could not be read (M3D-ASTRA-26)", new SyntaxError("Unexpected token < in JSON at position 0")],
] as const) {
  test(`a copy's properties sent again and refused for now with ${name} are held on the store's clock, as on no answer, and go again (M3D-R4-OPUS-4)`, async () => {
    const m = await opened();
    const copy = new FakeCopy();
    followProps(m.store, copy.hooks(), { props: { title: "Birch", base: OVER_CORIN, otherNames: ["Old"] }, drafts: null });
    await flush();
    m.pending.shift()?.reject(error);
    for (let i = 0; i < 3; i++) await flush();
    const s = m.store.snapshot();
    assert.equal(s.held.length, 1, "held, not dropped");
    assert.deepEqual(namesOf(s), ["Old"], "the copy's names still show");
    // On the list the screen read, as the copy kept no base of its own, and recorded as sent, since a write that met
    // no answer may be stored (M4-NAMES-BASE).
    assert.deepEqual(copy.props, { title: "Birch", base: OVER_CORIN, otherNames: ["Old"], otherNamesBase: [], otherNamesSent: [["Old"]] });
    assert.equal(m.timers.length > 0, true, "the store's clock tries again");
    m.timers.shift()?.run();
    await flush();
    await m.answer("ok");
    for (let i = 0; i < 3; i++) await flush();
    assert.equal(m.title, "Birch");
    assert.deepEqual(m.names, ["Old"]);
    assert.equal(copy.props, null);
  });
}

for (const how of ["signed out", "taken over"] as const) {
  test(`a copy's properties queued behind another request never go once the tab is ${how} (M3D-ASTRA-04)`, async () => {
    const m = await opened();
    m.submit("class", "F2");
    await flush();
    const copy = new FakeCopy();
    followProps(m.store, copy.hooks(), { props: { title: "Birch", base: OVER_CORIN }, drafts: null });
    await flush();
    if (how === "signed out") m.keep(false);
    else m.copyCurrent = false;
    await m.answer("ok");
    for (let i = 0; i < 5; i++) await flush();
    assert.equal(
      m.pending.some((p) => p.body?.title !== undefined),
      false,
      "the copy's title is never sent",
    );
    await m.answer("ok");
    assert.equal(m.title, "Corin");
  });
}

for (const lost of ["before", "after"] as const) {
  test(`Remove on an Other name whose add is held, its answer lost ${lost} the server stored it, waits behind the add, so the name never comes back with the connection (M3D-OPUS-4, M3D-ASTRA-14)`, async () => {
    const m = await opened();
    m.addName("Ash");
    await flush();
    await m.answer(lost === "before" ? "network" : "lost");
    assert.deepEqual(m.names, lost === "before" ? [] : ["Ash"]);
    assert.equal(m.store.snapshot().held.length, 1);
    m.removeName("Ash");
    await flush();
    assert.deepEqual(namesOf(m.store.snapshot()), [], "the page shows the name gone");
    m.store.resend();
    await flush();
    for (let i = 0; i < 4; i++) await m.answer("ok");
    assert.deepEqual(m.names, []);
  });
}

test("Remove on an Other name whose add never left takes the add back and sends nothing (M3D-OPUS-4)", async () => {
  const m = await opened();
  m.submit("class", "F2");
  m.addName("Ash");
  m.removeName("Ash");
  await flush();
  for (let i = 0; i < 3; i++) await m.answer("ok");
  assert.equal(m.pending.length, 0);
  assert.deepEqual(m.names, []);
  assert.equal(m.writes.some((w) => w.otherNames !== undefined), false, "no names write went");
});

test("a write held for the connection tries again on autosave's steps while the tab stays online and in view, and the steps start over once one is stored (M3D-ASTRA-08)", async () => {
  const m = await opened();
  m.submit("class", "F2");
  await flush();
  const steps: number[] = [];
  for (let i = 0; i < 4; i++) {
    await m.answer("network");
    const timer = m.timers.at(-1);
    assert.ok(timer !== undefined, "a next try is set");
    steps.push(timer.ms);
    m.timers.splice(m.timers.indexOf(timer), 1);
    timer.run();
    await flush();
  }
  assert.deepEqual(steps, [2_000, 4_000, 8_000, 30_000]);
  await m.answer("ok");
  assert.equal(m.cls, "F2");
  m.submit("class", "F3");
  await flush();
  await m.answer("network");
  assert.equal(m.timers.at(-1)?.ms, 2_000);
});

test("the page counts its requests in a row that met no answer, an answer ends the row, and what failed offline counts as one once the connection is back (D-261225-25)", async () => {
  const m = await opened();
  const counts = () => [m.store.snapshot().unanswered, goesAgain(m.store.snapshot())];
  const again = async () => {
    const timer = m.timers.at(-1)!;
    m.timers.splice(m.timers.indexOf(timer), 1);
    timer.run();
    await flush();
  };
  m.submit("class", "F2");
  await flush();
  assert.deepEqual(counts(), [0, false], "a first try is no news");
  await m.answer("network");
  assert.deepEqual(counts(), [1, true]);
  await again();
  assert.deepEqual(counts(), [1, true], "out again, it is still not stored");
  await m.answer("network");
  assert.deepEqual(counts(), [2, true]);
  m.store.dispatch({ type: "connected" });
  assert.deepEqual(counts(), [1, true]);
  await again();
  await m.answer("ok");
  assert.deepEqual(counts(), [0, false]);
});

test("a copy's drafts show in their fields at once and go once its properties are settled, the title with those: one that parses is submitted, one that does not stays a draft, and one the type lacks is kept apart (M3D-ASTRA-06)", async () => {
  const m = await opened();
  const copy = new FakeCopy();
  // Class and level takes at most 200 characters, and a Character has no Standing.
  const long = "x".repeat(201);
  followProps(m.store, copy.hooks(), { props: { fields: { class: "F2" } }, drafts: { fields: { title: "Birch", class: long, standing: "Ruined" }, name: "Ash", base: OVER_CORIN } });
  const shown = m.store.snapshot();
  assert.equal(shown.drafts.class?.value, long);
  assert.equal(shown.nameDraft?.value, "Ash");
  assert.deepEqual(copy.kept, [{ key: "standing", label: "Standing", value: "Ruined" }]);
  await flush();
  // Nothing typed goes before the copy's own properties are stored, but the title, checked and sent with them.
  assert.deepEqual(m.pending.map((p) => p.body), [{ title: "Birch", base: OVER_CORIN, fields: { class: "F2" } }]);
  await m.answer("ok");
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(m.cls, "F2");
  for (let i = 0; i < 4 && m.pending.length > 0; i++) await m.answer("ok");
  assert.equal(m.title, "Birch");
  assert.deepEqual(m.names, ["Ash"]);
  const after = m.store.snapshot();
  assert.equal(after.drafts.class?.state, "typing", "a draft that does not parse stays one");
  assert.notEqual(after.drafts.class?.error, null);
  assert.deepEqual(copy.drafts, { fields: { class: long } }, "and stays in the copy");
});

test("text typed and not yet submitted follows into the copy, apart from the values submitted (M3D-ASTRA-06)", async () => {
  const m = await opened();
  const copy = new FakeCopy();
  followProps(m.store, copy.hooks(), { props: null, drafts: null });
  m.store.dispatch({ type: "type", key: "class", value: "F9" });
  m.store.dispatch({ type: "openName" });
  m.store.dispatch({ type: "typeName", value: "The Grey" });
  assert.deepEqual(copy.drafts, { fields: { class: "F9" }, name: "The Grey" });
  assert.equal(copy.props, null);
  assert.deepEqual(untyped(unsentDrafts(m.store.snapshot())), copy.drafts);
  m.store.dispatch({ type: "submit", key: "class" });
  assert.deepEqual(copy.drafts, { name: "The Grey" });
  assert.deepEqual(copy.props, { fields: { class: "F9" } });
});

test("a copy's properties queued as the tab lets the copy go never go under the copy it takes next (M3D-SEC-03)", async () => {
  const m = await opened();
  m.submit("class", "F2");
  await flush();
  const copy = new FakeCopy();
  followProps(m.store, copy.hooks(), { props: { title: "Birch", base: OVER_CORIN }, drafts: null });
  await flush();
  // Another tab takes the page, and this one takes it back, with a copy of its own, before the request ahead answers.
  m.keep(false);
  m.keep(true);
  await m.answer("ok");
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(
    m.pending.some((p) => p.body?.title !== undefined),
    false,
    "the first copy's title is never sent",
  );
});

test("a copy made for another body on the same hold keeps the properties sent again and not yet stored, until a 200 takes them out (M3D-ASTRA-03, M3D-ASTRA-04)", async () => {
  const m = await opened();
  const first = new FakeCopy();
  const follower = followProps(m.store, first.hooks(), { props: { title: "Birch", base: OVER_CORIN }, drafts: null });
  await flush();
  m.pending.shift()?.reject(new ApiError(500, undefined, null));
  for (let i = 0; i < 3; i++) await flush();
  // The editor loads another body: the copy before ends, and one of its own takes over, sending nothing again.
  follower.stop();
  const next = new FakeCopy();
  next.props = first.props;
  followProps(m.store, next.hooks(), { props: null, drafts: null }, follower.replay);
  await flush();
  assert.deepEqual(next.props, { title: "Birch", base: OVER_CORIN }, "a refusal's input stays");
  assert.equal(m.pending.length, 0, "nothing is sent again");
  // Held for the connection instead, then stored after the body changed: the new copy lets it go.
  const m2 = await opened();
  const before = new FakeCopy();
  const held = followProps(m2.store, before.hooks(), { props: { title: "Birch", base: OVER_CORIN }, drafts: null });
  await flush();
  await m2.answer("network");
  held.stop();
  const after = new FakeCopy();
  after.props = before.props;
  followProps(m2.store, after.hooks(), { props: null, drafts: null }, held.replay);
  m2.store.resend();
  await flush();
  await m2.answer("ok");
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(m2.title, "Birch");
  assert.equal(after.props, null);
});

for (const [name, fail] of [
  ["no answer", "network"],
  ["a 500", new ApiError(500, undefined, null)],
  ["a 429", new ApiError(429, "rate_limited", null)],
  ["a 507", new ApiError(507, "storage_full", null)],
] as const) {
  test(`a copy's title sent again that meets ${name}, then a newer title, never lands over it, now or at the next opening (M3D-ASTRA-10)`, async () => {
    const m = await opened();
    const copy = new FakeCopy();
    followProps(m.store, copy.hooks(), { props: { title: "Birch", base: OVER_CORIN }, drafts: null });
    await flush();
    if (fail === "network") await m.answer("network");
    else m.pending.shift()?.reject(fail);
    for (let i = 0; i < 3; i++) await flush();
    m.submit("title", "Corin Ash");
    await flush();
    m.store.resend();
    for (let i = 0; i < 6 && m.pending.length > 0; i++) await m.answer("ok");
    for (let i = 0; i < 3; i++) await flush();
    assert.equal(m.title, "Corin Ash");
    assert.equal(copy.props?.title, undefined, "the copy no longer holds the older title");
    // Opened again with what the copy holds: the newer title stays.
    m.store.close();
    await flush();
    const again = await opened();
    again.title = m.title;
    followProps(again.store, new FakeCopy().hooks(), { props: copy.props, drafts: null });
    await flush();
    for (let i = 0; i < 3 && again.pending.length > 0; i++) await again.answer("ok");
    assert.equal(again.writes.some((w) => w.title === "Birch"), false);
  });
}

test("a copy's properties sent again never go once a sign-out in this tab ends the copy while its check waits for hoard.storage (M3D-ASTRA-13)", async () => {
  const storage = new MemoryStorage();
  const device = new DeviceStore({ storage: () => storage, lock: new QueueLock({ later: true }).lock, mark: testMark });
  const epochs = new EpochKeeper({ store: device, post: () => undefined });
  assert.equal(await epochs.adopt(epochs.ticket(), "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", "11111111-1111-4111-8111-111111111111"), "adopted");
  const guard: Guard = { account: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", page: PAGE_ID, epoch: epochs.mine() ?? "", token: "t" };
  assert.equal((await device.claim(guard)).kind, "ok");
  const m = new Model();
  await m.answer("ok");
  const copy = realCopy(device, guard);
  m.store.keepCopies({ sending: (req) => copy.sending(req), current: () => copy.current() });
  epochs.onLost(() => {
    copy.end();
    m.store.keepCopies(null);
  });
  followProps(m.store, copy, { props: { title: "Birch", base: OVER_CORIN }, drafts: null });
  // The replay's check is queued for hoard.storage; the sign-out comes before it is granted.
  await epochs.retire();
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(m.writes.length, 0, "nothing went");
  assert.equal(m.pending.length, 0);
});

test("a field the type lost, refused after the editor loaded another body on the same hold, is kept apart in the copy the hold has now (M3D-ASTRA-11)", async () => {
  const storage = new MemoryStorage();
  const device = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
  const epochs = new EpochKeeper({ store: device, post: () => undefined });
  await epochs.adopt(epochs.ticket(), "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", "11111111-1111-4111-8111-111111111111");
  const guard: Guard = { account: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", page: PAGE_ID, epoch: epochs.mine() ?? "", token: "t" };
  assert.equal((await device.claim(guard)).kind, "ok");
  const m = await opened();
  const first = realCopy(device, guard);
  const follower = followProps(m.store, first, { props: { fields: { standing: "Ruined", class: "F2" } }, drafts: null });
  await flush();
  assert.equal(m.pending.length, 1, "the replay is out");
  // Another body loads on the same hold: the first copy ends, and one of its own takes over.
  follower.stop();
  const next = realCopy(device, guard, first.carry());
  first.end();
  followProps(m.store, next, { props: null, drafts: null }, follower.replay);
  m.pending.shift()?.reject(new ApiError(400, "invalid_body", null, { field: "fields.standing" }));
  for (let i = 0; i < 4; i++) await flush();
  await m.answer("ok");
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(next.carry().kept.map((k) => [k.key, k.value]), [["standing", "Ruined"]]);
  assert.deepEqual(device.record(guard.account, PAGE_ID)?.edits?.kept.map((k) => k.key), ["standing"], "and on the device");
  assert.equal(m.cls, "F2");
});

test("a copy's properties refused by a refusal no edit fixes are kept apart with its words at the opening, not held unseen (M3D-R2-OPUS-2)", async () => {
  const m = await opened();
  const copy = new FakeCopy();
  followProps(m.store, copy.hooks(), { props: { title: "Birch", base: OVER_CORIN, fields: { class: "F2" } }, drafts: null });
  await flush();
  m.pending.shift()?.reject(new ApiError(409, "page_space", null, { cap: "dm", max: 268435456 }));
  for (let i = 0; i < 4; i++) await flush();
  assert.equal(copy.props, null, "no longer sent again unseen");
  assert.deepEqual(
    copy.kept.map((k) => [k.key, k.value]),
    [
      ["title", "Birch"],
      ["class", "F2"],
    ],
  );
  assert.match(copy.kept[0]?.why ?? "", /the most this server allows/);
});

test("a pages field among properties a refusal keeps apart is kept as the titles its entries showed (B5-OPUS-16)", async () => {
  const m = await opened();
  const copy = new FakeCopy();
  const link = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
  followProps(m.store, copy.hooks(), { props: { fields: { factions: [{ link }] } }, drafts: null, titles: { factions: "Tide Wardens" } });
  await flush();
  m.pending.shift()?.reject(new ApiError(409, "page_space", null, { cap: "dm", max: 268435456 }));
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(
    copy.kept.map((k) => [k.key, k.value]),
    [["factions", "Tide Wardens"]],
  );
});

test("a pages field a refusal keeps apart for its page says so in the field's own words, while the rest of the write keeps the shared ones (m3e round 1 leftover)", async () => {
  const m = await opened();
  const copy = new FakeCopy();
  const link = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
  followProps(m.store, copy.hooks(), { props: { title: "Birch", base: OVER_CORIN, fields: { factions: [{ link }] } }, drafts: null, titles: { factions: "Tide Wardens" } });
  await flush();
  m.pending.shift()?.reject(new ApiError(400, "link_refused", null, { field: "fields.factions" }));
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(
    copy.kept.map((k) => [k.key, k.value, k.why]),
    [
      ["title", "Birch", pageRefusal(new ApiError(400, "link_refused", null, { field: "fields.factions" }), { change: false })],
      ["factions", "Tide Wardens", PAGE_REFUSED],
    ],
  );
  assert.notEqual(copy.kept[0]?.why, PAGE_REFUSED);
});

test("a copy's properties refused for a reason that may pass, or that the page says itself, stay in the copy (M3D-R2-OPUS-2)", async () => {
  for (const error of [new ApiError(500, undefined, null), new ApiError(403, "read_only", null)]) {
    const m = await opened();
    const copy = new FakeCopy();
    followProps(m.store, copy.hooks(), { props: { title: "Birch", base: OVER_CORIN }, drafts: null });
    await flush();
    m.pending.shift()?.reject(error);
    for (let i = 0; i < 4; i++) await flush();
    assert.deepEqual(copy.props, { title: "Birch", base: OVER_CORIN });
    assert.deepEqual(copy.kept, []);
  }
});

/** A real page copy on `device`, for the store's model, its documents strings. */
function realCopy(device: DeviceStore, guard: Guard, carried?: ReturnType<PageCopy<string>["carry"]>): PageCopy<string> {
  return new PageCopy<string>(
    {
      store: device,
      guard,
      campaign: "33333333-3333-4333-8333-333333333333",
      title: () => "Corin",
      same: (a, b) => a === b,
      json: asBody,
      schedule: () => () => undefined,
      now: () => 0,
      stopped: () => undefined,
      changed: () => undefined,
    },
    { ackRev: 0, ackDoc: "b", pending: null, pendingDoc: null, latest: null, edits: null, ...(carried === undefined ? {} : { carried }) },
  );
}

test("a copy that ends while its check waits for hoard.storage answers that it is no longer its hold's, though its write landed first (M3D-ASTRA-13)", async () => {
  const storage = new MemoryStorage();
  const device = new DeviceStore({ storage: () => storage, lock: new QueueLock({ later: true }).lock, mark: testMark });
  const epochs = new EpochKeeper({ store: device, post: () => undefined });
  await epochs.adopt(epochs.ticket(), "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", "11111111-1111-4111-8111-111111111111");
  const guard: Guard = { account: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", page: PAGE_ID, epoch: epochs.mine() ?? "", token: "t" };
  assert.equal((await device.claim(guard)).kind, "ok");
  const checked = realCopy(device, guard);
  checked.props({ title: "Birch" });
  const checking = checked.current();
  checked.end();
  assert.equal(await checking, false);
  const saving = realCopy(device, guard);
  const sending = saving.sending({ baseRev: 0, saveId: "save-a", doc: asBody("x"), newLinks: {} });
  saving.end();
  assert.equal(await sending, false);
});

/** A copy's hooks whose checks wait until the test answers them, as a copy's write waits for hoard.storage. */
function slowHooks(): { checks: Array<(go: boolean) => void>; saves: Array<(go: boolean) => void>; hooks: { sending: () => Promise<boolean>; current: () => Promise<boolean> } } {
  const checks: Array<(go: boolean) => void> = [];
  const saves: Array<(go: boolean) => void> = [];
  return {
    checks,
    saves,
    hooks: {
      sending: () => new Promise<boolean>((resolve) => saves.push(resolve)),
      current: () => new Promise<boolean>((resolve) => checks.push(resolve)),
    },
  };
}

test("a copy's properties sent again whose copy the store let go while its check waited do not go, though the check said yes (M3D-ASTRA-13)", async () => {
  const m = await opened();
  const slow = slowHooks();
  m.store.keepCopies(slow.hooks);
  followProps(m.store, new FakeCopy().hooks(), { props: { title: "Birch", base: OVER_CORIN }, drafts: null });
  await flush();
  assert.equal(slow.checks.length, 1, "the check waits");
  m.store.keepCopies(null);
  slow.checks.shift()?.(true);
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(m.writes.length, 0);
});

test("a copy's properties sent again carry a signal that letting the copy go aborts while the request is out (M3D-ASTRA-13)", async () => {
  const m = await opened();
  followProps(m.store, new FakeCopy().hooks(), { props: { title: "Birch", base: OVER_CORIN }, drafts: null });
  await flush();
  assert.equal(m.writes.length, 1);
  const signal = m.signals.at(-1);
  assert.equal(signal?.aborted, false);
  m.store.keepCopies(null);
  assert.equal(signal?.aborted, true);
});

test("a copy's properties sent again whose copy another on the same hold replaced while the check waited ask the new copy, and go (M3D-ASTRA-13)", async () => {
  const m = await opened();
  const first = slowHooks();
  m.store.keepCopies(first.hooks);
  followProps(m.store, new FakeCopy().hooks(), { props: { title: "Birch", base: OVER_CORIN }, drafts: null });
  await flush();
  const next = slowHooks();
  m.store.keepCopies(next.hooks);
  first.checks.shift()?.(true);
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(next.checks.length, 1, "the new copy is asked");
  next.checks.shift()?.(true);
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(m.writes.length, 1);
  await m.answer("ok");
  assert.equal(m.title, "Birch");
});

test("a body save whose copy the store let go while its record was written does not go (M3D-ASTRA-13)", async () => {
  const m = await opened();
  const slow = slowHooks();
  m.store.keepCopies(slow.hooks);
  const out = m.store.saveBody({ baseRev: 0, saveId: "save-a", doc: asBody("x"), newLinks: {} }).catch((e: unknown) => e);
  await flush();
  assert.equal(slow.saves.length, 1, "the record's write waits");
  m.store.keepCopies(null);
  slow.saves.shift()?.(true);
  await out;
  assert.deepEqual(m.bodiesSent, []);
});

/** A store whose copy is a real one on a device store, so the record the next opening reads is the one checked. */
async function onDevice(): Promise<{ m: Model; device: DeviceStore; guard: Guard; copy: PageCopy<string> }> {
  const m = await opened();
  const storage = new MemoryStorage();
  const device = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
  const epochs = new EpochKeeper({ store: device, post: () => undefined });
  await epochs.adopt(epochs.ticket(), "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", "11111111-1111-4111-8111-111111111111");
  const guard: Guard = { account: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", page: PAGE_ID, epoch: epochs.mine() ?? "", token: "t" };
  assert.equal((await device.claim(guard)).kind, "ok");
  return { m, device, guard, copy: realCopy(device, guard) };
}

for (const second of ["stays out", "meets no answer", "meets a 500"] as const) {
  test(`a copy's Other names sent again that meet a 500, then a name added whose request ${second}, keep both in the record the next opening reads (M3D-ASTRA-15)`, async () => {
    const { m, device, guard, copy } = await onDevice();
    followProps(m.store, copy, { props: { otherNames: ["Old"] }, drafts: null });
    await flush();
    m.pending.shift()?.reject(new ApiError(500, undefined, null));
    for (let i = 0; i < 3; i++) await flush();
    m.addName("Ash");
    await flush();
    assert.deepEqual(namesOf(m.store.snapshot()), ["Old", "Ash"], "the copy's names with the name added");
    // The store's clock sends the list again, held for the 500, while the new name's request goes too.
    m.timers.shift()?.run();
    await flush();
    if (second === "meets no answer") await m.answer("network");
    else if (second === "meets a 500") {
      await flush();
      m.pending.shift()?.reject(new ApiError(500, undefined, null));
    }
    for (let i = 0; i < 3; i++) await flush();
    await copy.flush();
    // The next opening reads the record as stored.
    const props = device.record(guard.account, PAGE_ID)?.edits?.props ?? null;
    assert.deepEqual(props?.otherNames, ["Old", "Ash"], "the record keeps the whole list");
    const again = await opened();
    followProps(again.store, new FakeCopy().hooks(), { props, drafts: null });
    await flush();
    for (let i = 0; i < 3 && again.pending.length > 0; i++) await again.answer("ok");
    assert.deepEqual(again.names, ["Old", "Ash"]);
  });
}

test("ten Other names a copy sends again, as the panel counts them, refuse an 11th at its field with the words that say the bound (M3D-SEC-14)", async () => {
  const ten = Array.from({ length: 10 }, (_, i) => `Name ${i + 1}`);
  const { m, device, guard, copy } = await onDevice();
  followProps(m.store, copy, { props: { otherNames: ten }, drafts: null });
  await flush();
  m.pending.shift()?.reject(new ApiError(500, undefined, null));
  for (let i = 0; i < 3; i++) await flush();
  m.store.dispatch({ type: "openName" });
  m.store.dispatch({ type: "typeName", value: "Eleventh" });
  m.store.dispatch({ type: "submitName" });
  await flush();
  const s = m.store.snapshot();
  assert.deepEqual(namesOf(s), ten);
  assert.equal(s.namesError, "Up to 10 names.");
  assert.deepEqual(s.nameDraft && { value: s.nameDraft.value, submitted: s.nameDraft.submitted }, { value: "Eleventh", submitted: false }, "the name stays in its field, not taken");
  assert.equal(await copy.flush(), "ok", "the copy's record still reads back");
  assert.deepEqual(device.record(guard.account, PAGE_ID)?.edits?.props?.otherNames, ten);
});

test("a name added while the editor loads, over a copy's ten names, keeps the list within ten and says the bound (M3D-SEC-14)", async () => {
  const ten = Array.from({ length: 10 }, (_, i) => `Name ${i + 1}`);
  const m = await opened();
  m.addName("Ash");
  await flush();
  const copy = new FakeCopy();
  followProps(m.store, copy.hooks(), { props: { otherNames: ten }, drafts: null });
  await flush();
  const s = m.store.snapshot();
  assert.deepEqual(namesOf(s), ten);
  assert.equal(s.namesError, "Up to 10 names.");
  assert.deepEqual(copy.props?.otherNames, ten, "the copy never keeps more than the record takes");
});

test("a names write that failed without the copy, though the server stored it, leaves the screen unsure of the list, so a copy's list taken up later still goes (M3D-ASTRA-14)", async () => {
  const m = new Model();
  await m.answer("ok");
  m.addName("Ash");
  await m.answer("lost");
  assert.deepEqual(m.names, ["Ash"], "the server stored it, and the answer was lost");
  assert.deepEqual(namesOf(m.store.snapshot()), [], "the screen shows the last answer it had");
  m.keep(true);
  followProps(m.store, new FakeCopy().hooks(), { props: { otherNames: [] }, drafts: null });
  for (let i = 0; i < 3 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.deepEqual(m.names, [], "the copy's list went, though it matched the last answer");
});

test("a copy's Other names waiting to go again take a Remove of one of them, and keep the rest (M3D-ASTRA-15)", async () => {
  const m = await opened();
  followProps(m.store, new FakeCopy().hooks(), { props: { otherNames: ["Old", "Ash"] }, drafts: null });
  await flush();
  await m.answer("network");
  for (let i = 0; i < 3; i++) await flush();
  m.removeName("Old");
  await flush();
  m.store.resend();
  await flush();
  for (let i = 0; i < 4 && m.pending.length > 0; i++) await m.answer("ok");
  assert.deepEqual(m.names, ["Ash"]);
});

test("a name edit made while the editor loads, before a copy is taken up, goes over the copy's list, not lost to it (M3D-R4-OPUS-1)", async () => {
  const m = await opened();
  m.addName("Ash");
  await flush();
  const copy = new FakeCopy();
  followProps(m.store, copy.hooks(), { props: { otherNames: ["Old"] }, drafts: null });
  await flush();
  assert.deepEqual(namesOf(m.store.snapshot()), ["Old", "Ash"]);
  for (let i = 0; i < 4 && m.pending.length > 0; i++) await m.answer("ok");
  for (let i = 0; i < 3; i++) await flush();
  assert.deepEqual(m.names, ["Old", "Ash"]);
});

const BREE_ID = "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01";

/** A real device store under Bree's epoch, holding a copy of the page whose properties are `props`, written by `holder`. */
async function deviceWith(props: CopyProps | null, holder = "earlier"): Promise<{ device: DeviceStore; epochs: EpochKeeper; guard: Guard; storage: MemoryStorage }> {
  const storage = new MemoryStorage();
  const device = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
  const epochs = new EpochKeeper({ store: device, post: () => undefined });
  await epochs.adopt(epochs.ticket(), BREE_ID, "11111111-1111-4111-8111-111111111111");
  const guard: Guard = { account: BREE_ID, page: PAGE_ID, epoch: epochs.mine() ?? "", token: holder };
  assert.equal((await device.claim(guard)).kind, "ok");
  if (props !== null) assert.equal(await device.write(guard, { campaign: "33333333-3333-4333-8333-333333333333", title: "Corin", at: 1, ackRev: 0, pending: null, body: null, newLinks: {}, props, kept: [], lines: [], stuck: null }), "ok");
  return { device, epochs, guard, storage };
}

/** The page screen reads the record, as its hook does on each change of it (D-261202-42). */
function follow(m: Model, device: DeviceStore): void {
  m.deviceNames(device.waitingNames(BREE_ID, PAGE_ID));
}

test("while the editor loads over a copy whose list is Old, the names are read only and show it, then the take-up makes the list Old alone, and a name added after saves once (M3D-R6-OPUS-1, M3D-ASTRA-28, M3D-SEC-19)", async () => {
  const { device, epochs } = await deviceWith({ otherNames: ["Old"] });
  const m = new Model();
  await m.answer("ok");
  follow(m, device);
  const s = m.store.snapshot();
  assert.equal(namesLocked(s), true);
  assert.deepEqual(namesOf(s), ["Old"], "the copy's list shows");
  m.addName("Ash");
  m.removeName("Old");
  assert.equal(m.pending.length, 0, "nothing goes");
  // The editor takes the copy up.
  const guard: Guard = { account: BREE_ID, page: PAGE_ID, epoch: epochs.mine() ?? "", token: "editor" };
  const claimed = await device.claim(guard);
  assert.equal(claimed.kind, "ok");
  m.keep(true);
  followProps(m.store, realCopy(device, guard), { props: claimed.kind === "ok" ? (claimed.edits?.props ?? null) : null, drafts: null });
  await flush();
  assert.equal(namesLocked(m.store.snapshot()), false);
  assert.deepEqual(namesOf(m.store.snapshot()), ["Old"]);
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.deepEqual(m.names, ["Old"]);
  m.addName("Ash");
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.deepEqual(m.names, ["Old", "Ash"], "Ash once");
});

for (const how of ["its send succeeds", "it is discarded"] as const) {
  test(`while a background send holds the page with a names list, the names wait, and open once ${how}, read again to show the list as stored (D-261202-42)`, async () => {
    const { device, guard } = await deviceWith({ otherNames: ["Old"] }, "sender");
    const m = new Model();
    await m.answer("ok");
    follow(m, device);
    assert.equal(namesLocked(m.store.snapshot()), true);
    // The send stores the list and lets the copy go, or Discard my changes deletes it.
    if (how === "its send succeeds") m.names = ["Old"];
    assert.equal(await device.discard(guard), "ok");
    follow(m, device);
    const s = m.store.snapshot();
    assert.equal(namesLocked(s), true, "still waiting, for the read");
    assert.deepEqual(namesOf(s), ["Old"]);
    assert.equal([...s.queue, ...s.sent].some((op) => op.kind === "read"), true, "the page is read again");
    await m.answer("ok");
    assert.equal(namesLocked(m.store.snapshot()), false);
    assert.deepEqual(namesOf(m.store.snapshot()), how === "its send succeeds" ? ["Old"] : []);
    m.addName("Ash");
    await m.answer("ok");
    assert.deepEqual(m.names, how === "its send succeeds" ? ["Old", "Ash"] : ["Ash"]);
  });
}

test("a sign-out the server refused while the names wait deletes the copy and opens them, and a take-up under the new mark has no list to bring (M3D-ASTRA-29)", async () => {
  const { device, epochs } = await deviceWith({ otherNames: ["Old"] });
  const m = new Model();
  await m.answer("ok");
  follow(m, device);
  assert.equal(namesLocked(m.store.snapshot()), true);
  // Sign out deletes the epoch and every copy before the server hears. It refuses, and the tab adopts again under a new mark.
  await epochs.retire();
  follow(m, device);
  await epochs.adopt(epochs.ticket(), BREE_ID, "11111111-1111-4111-8111-111111111111");
  follow(m, device);
  await m.answer("ok");
  assert.equal(namesLocked(m.store.snapshot()), false, "open once the page is read again");
  const guard: Guard = { account: BREE_ID, page: PAGE_ID, epoch: epochs.mine() ?? "", token: "editor" };
  const claimed = await device.claim(guard);
  assert.equal(claimed.kind === "ok" && claimed.edits, null, "nothing was kept under the new mark");
  m.keep(true);
  followProps(m.store, realCopy(device, guard), { props: null, drafts: null });
  m.addName("Ash");
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.deepEqual(m.names, ["Ash"]);
});

test("a copy's list is this account's only under its epoch: under another account's, or none, it keeps no names waiting (D-261202-42)", async () => {
  const { device, epochs, storage } = await deviceWith({ otherNames: ["Old"] });
  assert.deepEqual(device.waitingNames(BREE_ID, PAGE_ID), ["Old"]);
  // Left behind under another account's epoch, as a store that could not delete it would leave it.
  const epoch = storage.getItem(EPOCH_KEY);
  storage.setItem(EPOCH_KEY, JSON.stringify({ account: "7e1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c02", session: "22222222-2222-4222-8222-222222222222", mark: "m" }));
  assert.equal(device.waitingNames(BREE_ID, PAGE_ID), null);
  storage.removeItem(EPOCH_KEY);
  assert.equal(device.waitingNames(BREE_ID, PAGE_ID), null);
  storage.setItem(EPOCH_KEY, epoch ?? "");
  assert.deepEqual(device.waitingNames(BREE_ID, PAGE_ID), ["Old"]);
  // Another account's sign-in deletes the copy too.
  await epochs.adopt(epochs.ticket(), "7e1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c02", "22222222-2222-4222-8222-222222222222");
  assert.equal(device.waitingNames(BREE_ID, PAGE_ID), null);
});

test("a name typed before the names began to wait is not added while they wait, and goes once they open (D-261202-42)", async () => {
  const { device } = await deviceWith({ otherNames: ["Old"] }, "another tab");
  const m = new Model();
  await m.answer("ok");
  m.store.dispatch({ type: "openName" });
  m.store.dispatch({ type: "typeName", value: "Ash" });
  // Another tab takes the page with a copy's list meanwhile.
  follow(m, device);
  m.store.dispatch({ type: "submitName" });
  const s = m.store.snapshot();
  assert.deepEqual(namesOf(s), ["Old"]);
  assert.equal(s.names, null);
  assert.equal(m.pending.length, 0, "nothing goes");
  assert.equal(s.nameDraft?.value, "Ash", "the name typed stays, to go once the names open");
  m.names = ["Old"];
  m.deviceNames(null);
  await m.answer("ok");
  m.store.dispatch({ type: "submitName" });
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.deepEqual(m.names, ["Old", "Ash"]);
});

test("while another tab holds the page with a names list, this screen's names wait, and open once that tab's copy is sent (D-261202-42)", async () => {
  const { device, guard: mine } = await deviceWith(null, "this tab");
  const m = await opened();
  const copy = realCopy(device, mine);
  followProps(m.store, copy, { props: { otherNames: ["Old"] }, drafts: null });
  await flush();
  await copy.flush();
  follow(m, device);
  assert.equal(namesLocked(m.store.snapshot()), false, "this screen holds the copy, and its list is this screen's");
  // Another tab asks with Edit here and takes the page, with the list in the copy.
  m.keep(false);
  const other: Guard = { ...mine, token: "another tab" };
  assert.equal((await device.claim(other)).kind, "ok");
  follow(m, device);
  assert.equal(namesLocked(m.store.snapshot()), true);
  assert.deepEqual(namesOf(m.store.snapshot()), ["Old"]);
  // That tab sends it, and lets the copy go.
  m.names = ["Old"];
  assert.equal(await device.discard(other), "ok");
  follow(m, device);
  assert.equal(namesLocked(m.store.snapshot()), true, "still waiting, for the read");
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.equal(namesLocked(m.store.snapshot()), false);
  assert.deepEqual(namesOf(m.store.snapshot()), ["Old"]);
});

test("a copy with no list of names keeps none waiting, and the names are free (D-261202-42)", async () => {
  const { device } = await deviceWith({ title: "Older" });
  const m = new Model();
  await m.answer("ok");
  follow(m, device);
  assert.equal(namesLocked(m.store.snapshot()), false);
  m.addName("Ash");
  await m.answer("ok");
  assert.deepEqual(m.names, ["Ash"]);
});

/** The names writes the server was sent. */
function namesWrites(m: Model): PropertiesInput[] {
  return m.writes.filter((w) => w.otherNames !== undefined);
}

/** A model whose names locked over a name typed on it, Ash, for a copy whose list is Old another hold keeps, then went as that hold sent it. */
async function sentWhileTyping(): Promise<{ m: Model; device: DeviceStore }> {
  const { device, guard } = await deviceWith({ otherNames: ["Old"] }, "sender");
  const m = new Model();
  await m.answer("ok");
  m.store.dispatch({ type: "openName" });
  m.store.dispatch({ type: "typeName", value: "Ash" });
  follow(m, device);
  assert.equal(m.store.snapshot().nameDraft?.held, true, "the name typed is kept as the names lock");
  // The send stores Old, which the screen's last read had not, and lets the copy go.
  m.names = ["Old"];
  assert.equal(await device.discard(guard), "ok");
  follow(m, device);
  return { m, device };
}

test("after a send stored Old, which the screen's last read had not, the names stay read only showing Old until the page's read answers: an add, a Remove and Enter change nothing and send nothing, then the name typed is added on Old (M3D-R7-OPUS-1, M3D-ASTRA-33, M3D-SEC-20)", async () => {
  const { m } = await sentWhileTyping();
  m.store.dispatch({ type: "openName" });
  m.store.dispatch({ type: "typeName", value: "Ashe" });
  m.removeName("Old");
  m.store.dispatch({ type: "submitName" });
  const s = m.store.snapshot();
  assert.equal(namesLocked(s), true);
  assert.deepEqual(namesOf(s), ["Old"], "the copy's list still shows, not the last answer's");
  assert.equal(s.names, null, "nothing is intended on the list from before");
  assert.deepEqual(m.pending.map((p) => p.kind), ["read"], "only the read goes");
  assert.equal(s.nameDraft?.value, "Ash");
  await m.answer("ok");
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.deepEqual(m.names, ["Old", "Ash"]);
  assert.equal(namesWrites(m).length, 1, "Ash once");
});

test("a read the names wait for that fails keeps them read only, with its refusal, also while a read by itself is out, and Try again opens them once it answers (M3D-R7-OPUS-1)", async () => {
  const { m } = await sentWhileTyping();
  m.pending.shift()?.reject(new ApiError(500, undefined, null));
  await flush();
  let s = m.store.snapshot();
  assert.equal(namesLocked(s), true);
  const refusal = () => {
    const { namesWait } = m.store.snapshot();
    return namesWait?.until === "read" && namesWait.error instanceof ApiError && namesWait.error.status;
  };
  assert.equal(refusal(), 500, "the read's refusal shows");
  assert.equal(namesWrites(m).length, 0);
  m.store.readAgain(true);
  assert.deepEqual([m.pending.length, refusal()], [1, 500]);
  m.pending.shift()?.reject(new ApiError(503, "busy", 30));
  await flush();
  assert.equal(refusal(), 503);
  m.store.readAgain(false);
  s = m.store.snapshot();
  assert.equal(s.namesWait?.until === "read" && s.namesWait.error, null, "Try again clears it");
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.equal(namesLocked(m.store.snapshot()), false);
  assert.deepEqual(m.names, ["Old", "Ash"]);
});

test("a tab shown again reads the names whose read failed no sooner than the server asked for, once, and keeps why it failed until the answer (WORDS-07)", async (t) => {
  let now = 1_000;
  t.mock.method(performance, "now", () => now);
  const { m } = await sentWhileTyping();
  m.pending.shift()?.reject(new ApiError(503, "busy", 30));
  await flush();
  assert.equal(m.store.snapshot().view, "ready");
  now += 29_999;
  m.store.shownAgain();
  await flush();
  assert.equal(m.pending.length, 0, "30 seconds aren't over");
  now += 1;
  m.store.shownAgain();
  // **Try again** under the names, where it shows, hears the same return to the tab.
  m.store.readAgain(true);
  await flush();
  assert.equal(m.pending.length, 1);
  const { namesWait } = m.store.snapshot();
  assert.equal(namesWait?.until === "read" && namesWait.error instanceof ApiError && namesWait.error.status, 503);
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.equal(namesLocked(m.store.snapshot()), false);
  m.store.shownAgain();
  await flush();
  assert.deepEqual(m.pending.map((p) => p.kind), ["read"], "a page with nothing that failed is read again as before");
});

test("a read sent before the copy's list went, answered after with the list from before, does not open the names: the read asked for after does (M3D-R7-OPUS-1)", async () => {
  const { device, guard } = await deviceWith({ otherNames: ["Old"] }, "sender");
  const m = new Model();
  const before = m.page();
  follow(m, device);
  m.names = ["Old"];
  assert.equal(await device.discard(guard), "ok");
  follow(m, device);
  // The first read, out all along, answers with the page as it was before the send.
  m.pending.shift()?.resolve(before);
  await flush();
  assert.equal(namesLocked(m.store.snapshot()), true, "still waiting, for the read asked for once the list went");
  await m.answer("ok");
  assert.equal(namesLocked(m.store.snapshot()), false);
  assert.deepEqual(namesOf(m.store.snapshot()), ["Old"]);
});

test("closing while the names wait for their read sends no names write, and keeps the name typed for the page's next screen in this tab (M3D-R7-OPUS-1, D-261202-43)", async () => {
  const { m } = await sentWhileTyping();
  const key = `0:${crypto.randomUUID()}:${PAGE_ID}`;
  closeStore(key, m.store);
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(namesWrites(m).length, 0);
  assert.equal(m.pending.some((p) => p.kind === "write"), false);
  const next = new Model();
  carryHeldName(key, next.store);
  assert.equal(next.store.snapshot().nameDraft?.value, "Ash");
});

test("a name typed as the names locked, the screen closed before they opened, is typed again on the page's next screen in this tab and stored once, after its names open and their fresh read lands (M3D-ASTRA-34, M3D-SEC-21, D-261202-43)", async () => {
  const { device, guard } = await deviceWith({ otherNames: ["Old"] }, "another tab");
  const key = `0:${crypto.randomUUID()}:${PAGE_ID}`;
  const first = new Model();
  await first.answer("ok");
  first.store.dispatch({ type: "openName" });
  first.store.dispatch({ type: "typeName", value: "Ash" });
  // Another tab takes the page with Edit here, with a list in its copy: the names lock over the name typed.
  follow(first, device);
  assert.equal(first.store.snapshot().nameDraft?.held, true);
  closeStore(key, first.store);
  assert.equal(first.store.snapshot().ended, true, "no write keeps the closed screen's store");
  assert.equal(namesWrites(first).length, 0, "nothing goes while the page is closed");
  // The page opens again in this tab: the name shows typed while the names wait.
  const next = new Model();
  const stale = next.page();
  follow(next, device);
  carryHeldName(key, next.store);
  assert.equal(next.store.snapshot().nameDraft?.value, "Ash");
  assert.equal(namesLocked(next.store.snapshot()), true);
  // That tab sends its list and lets the copy go. The first read, answered with the page from before, opens nothing.
  next.names = ["Old"];
  assert.equal(await device.discard(guard), "ok");
  follow(next, device);
  next.pending.shift()?.resolve(stale);
  await flush();
  assert.equal(namesWrites(next).length, 0, "not added before the fresh read lands");
  for (let i = 0; i < 4 && (await flush(), next.pending.length > 0); i++) await next.answer("ok");
  assert.deepEqual(next.names, ["Old", "Ash"]);
  assert.equal(namesWrites(next).length, 1, "stored once");
  // Taken: a later screen of the page has nothing to type again.
  const later = new Model();
  carryHeldName(key, later.store);
  assert.equal(later.store.snapshot().nameDraft, null);
});

test("a name carried to the page's next screen, with no copy on the device, waits for the page's first read before it is added (D-261202-43)", async () => {
  const key = `0:${crypto.randomUUID()}:${PAGE_ID}`;
  const { m: first } = await sentWhileTyping();
  closeStore(key, first.store);
  const next = new Model();
  next.names = ["Old"];
  carryHeldName(key, next.store);
  await flush();
  assert.equal(next.store.snapshot().nameDraft?.submitted, false, "not before the page is read");
  assert.equal(namesWrites(next).length, 0);
  for (let i = 0; i < 4 && (await flush(), next.pending.length > 0); i++) await next.answer("ok");
  assert.deepEqual(next.names, ["Old", "Ash"]);
});

test("a take-up while the names wait for their read keeps them waiting, as the copy taken up brings no list, until the read answers (M3D-R7-OPUS-1)", async () => {
  const { m, device } = await sentWhileTyping();
  const guard: Guard = { account: BREE_ID, page: PAGE_ID, epoch: device.epochRaw() ?? "", token: "editor" };
  assert.equal((await device.claim(guard)).kind, "ok");
  m.keep(true);
  followProps(m.store, realCopy(device, guard), { props: null, drafts: null });
  await flush();
  assert.equal(namesLocked(m.store.snapshot()), true);
  assert.equal(namesWrites(m).length, 0);
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.equal(namesLocked(m.store.snapshot()), false);
  assert.deepEqual(m.names, ["Old", "Ash"]);
});

test("a name kept for the page's next screen goes with its sign-in, so the next sign-in's screen never types it (D-261202-43)", async () => {
  const { device } = await deviceWith({ otherNames: ["Old"] }, "another tab");
  const key = `0:${crypto.randomUUID()}:${PAGE_ID}`;
  const first = new Model();
  await first.answer("ok");
  first.store.dispatch({ type: "openName" });
  first.store.dispatch({ type: "typeName", value: "Ash" });
  follow(first, device);
  closeStore(key, first.store);
  signedOut();
  const next = new Model();
  carryHeldName(key, next.store);
  assert.equal(next.store.snapshot().nameDraft, null);
});

/**
 * The sign-out route answering `status`, every other request failing, while
 * `run` runs. A refused sign-out retires this tab's epoch, which is what
 * these tests hold the held names to. Outside a browser the device keeps no
 * storage and the session shows no account, so `adoptAgain()` adopts no new
 * mark here whatever `/api/account` answers. The browser's own test of a
 * refused sign-out sees the new mark (`e2e/copies.e2e.ts`, M3D-SEC-12).
 */
async function withSignOut<T>(status: number, run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL) =>
    String(input) === "/api/session"
      ? Promise.resolve(status === 204 ? new Response(null, { status }) : new Response(JSON.stringify({ error: "internal" }), { status, headers: { "content-type": "application/json" } }))
      : Promise.reject(new TypeError("no answer here"))) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = real;
  }
}

/** A model whose names locked over Ash, typed on it, for another hold's copy whose list is Old. */
async function heldAsh(fence?: () => Fence): Promise<{ m: Model; device: DeviceStore; guard: Guard }> {
  const { device, guard } = await deviceWith({ otherNames: ["Old"] }, "another tab");
  const m = new Model(fence === undefined ? {} : { fence });
  await m.answer("ok");
  m.store.dispatch({ type: "openName" });
  m.store.dispatch({ type: "typeName", value: "Ash" });
  follow(m, device);
  assert.equal(m.store.snapshot().nameDraft?.held, true);
  return { m, device, guard };
}

test("a held name kept for the page's next screen goes with a sign-out the server refused, which retires this tab's epoch under the same sign-in: the page opened again types nothing and sends nothing (M3D-ASTRA-36, M3D-SEC-23)", async () => {
  const { m, device, guard } = await heldAsh();
  const key = `0:${crypto.randomUUID()}:${PAGE_ID}`;
  closeStore(key, m.store);
  const since = sessionGeneration();
  assert.equal(await withSignOut(500, () => signOutDevice().then(() => "out", () => "refused")), "refused");
  assert.equal(sessionGeneration(), since, "the same sign-in");
  const next = new Model();
  next.names = ["Old"];
  carryHeldName(key, next.store);
  assert.equal(next.store.snapshot().nameDraft, null, "nothing typed");
  assert.equal(await device.discard(guard), "ok");
  follow(next, device);
  for (let i = 0; i < 4 && (await flush(), next.pending.length > 0); i++) await next.answer("ok");
  assert.equal(namesWrites(next).length, 0);
});

test("a screen open across a sign-out the server refused lets go of its held name: its names opening adds nothing, and closing it keeps nothing (M3D-ASTRA-36, M3D-SEC-23)", async () => {
  // This tab's epoch, which a page keeps in localStorage, is a hold here that its retirement ends, as the new mark does.
  const epoch = new Hold();
  const stop = device().epochs.onLost(() => epoch.end());
  try {
    const { m, device: local, guard } = await heldAsh(() => fenceNow(epoch));
    assert.equal(await withSignOut(500, () => signOutDevice().then(() => "out", () => "refused")), "refused");
    // The other hold sends its list, and the names open on their read: the held name is not added under the new mark.
    m.names = ["Old"];
    assert.equal(await local.discard(guard), "ok");
    follow(m, local);
    for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
    assert.equal(namesLocked(m.store.snapshot()), false);
    assert.equal(namesWrites(m).length, 0);
    assert.equal(m.store.snapshot().nameDraft, null, "it went with the epoch");
    const key = `0:${crypto.randomUUID()}:${PAGE_ID}`;
    closeStore(key, m.store);
    const next = new Model();
    carryHeldName(key, next.store);
    assert.equal(next.store.snapshot().nameDraft, null);
  } finally {
    stop();
  }
});

test("a name held before this tab adopted its epoch goes at once with a sign-out the server refused, on a screen that stays open with nothing else happening (D-261202-44, M3D-R9-OPUS-1)", async () => {
  // Outside a browser the tab adopts no epoch, so the held name's fence has no epoch part, as before an adoption.
  const { m } = await heldAsh();
  assert.equal(heldNameOf(m.store.snapshot()), "Ash");
  assert.equal(await withSignOut(500, () => signOutDevice().then(() => "out", () => "refused")), "refused");
  assert.equal(m.store.snapshot().nameDraft, null, "it went with the epoch, though no step of the store came after");
});

test("a name held before this tab adopted its epoch goes when another tab's sign-out takes the stored epoch away, though the server refuses it, on an open screen and kept for the page's next one (M4-HELD-CROSS-TAB)", async () => {
  // Outside a browser the device keeps no storage, so the epoch another tab stores and removes is read through a stand-in.
  const { store, epochs } = device();
  const other = JSON.stringify({ account: BREE_ID, session: "11111111-1111-4111-8111-111111111111", mark: "other tab" });
  let stored: string | null = null;
  let ended: string | null = null;
  store.epochRaw = () => stored;
  store.endedRaw = () => ended;
  try {
    const { m: open } = await heldAsh();
    const { m: closed } = await heldAsh();
    const key = `0:${crypto.randomUUID()}:${PAGE_ID}`;
    closeStore(key, closed.store);
    assert.equal(heldNameWaiting(key), "Ash");
    // Another tab adopts its epoch, which this tab never did, then signs out.
    stored = other;
    epochs.heard();
    assert.equal(heldNameOf(open.store.snapshot()), "Ash", "an epoch stored takes nothing away");
    assert.equal(epochs.mine(), null);
    stored = null;
    ended = "signed out";
    epochs.heard();
    assert.equal(open.store.snapshot().nameDraft, null, "the open screen's name went");
    assert.equal(heldNameWaiting(key), null, "and the one kept for the next screen");
    const next = new Model();
    carryHeldName(key, next.store);
    assert.equal(next.store.snapshot().nameDraft, null);
  } finally {
    delete (store as { epochRaw?: unknown }).epochRaw;
    delete (store as { endedRaw?: unknown }).endedRaw;
    // The tab reads the device as it is again, so no later test meets the stand-ins' values.
    epochs.heard();
  }
});

/** Counts the listeners page stores add to this tab's epoch, which a store adds while it holds a name. */
function countEpochListeners(): { active: () => number; restore: () => void } {
  const epochs = device().epochs;
  const real = epochs.onLost;
  let active = 0;
  epochs.onLost = (listener) => {
    const stop = real.call(epochs, listener);
    active++;
    let stopped = false;
    return () => {
      if (!stopped) active--;
      stopped = true;
      stop();
    };
  };
  return { active: () => active, restore: () => void (epochs.onLost = real) };
}

test("a page closed while idle with a held name stops hearing this tab's epoch, and the name still reaches the page's next screen (ASTRA-TAIL-01)", async () => {
  const counted = countEpochListeners();
  try {
    const { m } = await heldAsh();
    assert.equal(counted.active(), 1, "the held name listens");
    const key = `0:${crypto.randomUUID()}:${PAGE_ID}`;
    closeStore(key, m.store);
    assert.equal(m.store.snapshot().ended, true, "closed with nothing to send");
    assert.equal(counted.active(), 0, "back to none");
    assert.equal(closedUnsaved(), true, "the name waiting for the page's next screen counts for Reload's question (H-M5A1-04)");
    const next = new Model();
    carryHeldName(key, next.store);
    assert.equal(next.store.snapshot().nameDraft?.value, "Ash", "carried to the next screen");
    assert.equal(closedUnsaved(), false, "carried, it is the next screen's to count");
  } finally {
    counted.restore();
  }
});

test("a store ended while it holds a name stops hearing this tab's epoch, and keeps the fence the name was held under (ASTRA-TAIL-01)", async () => {
  const counted = countEpochListeners();
  try {
    const { m } = await heldAsh();
    assert.equal(counted.active(), 1);
    m.store.end();
    assert.equal(counted.active(), 0, "back to none");
    assert.notEqual(m.store.heldFence(), null, "the fence stays readable");
  } finally {
    counted.restore();
  }
});

test("an old screen that closes after a sign-out keeps nothing for the next sign-in, though the map was cleared before it closed (M3D-SEC-23)", async () => {
  const { m } = await heldAsh();
  const key = `0:${crypto.randomUUID()}:${PAGE_ID}`;
  assert.equal(await withSignOut(204, () => signOutDevice().then(() => "out", () => "refused")), "out");
  closeStore(key, m.store);
  assert.equal(heldNameWaiting(key), null, "no entry");
  const next = new Model();
  carryHeldName(key, next.store);
  assert.equal(next.store.snapshot().nameDraft, null);
});

test("a name kept for the page's next screen is not typed there once the epoch it was held under ended, whatever else cleared or did not (M3D-ASTRA-36)", async () => {
  const epoch = new Hold();
  const { m } = await heldAsh(() => fenceNow(epoch));
  const key = `0:${crypto.randomUUID()}:${PAGE_ID}`;
  closeStore(key, m.store);
  assert.equal(heldNameWaiting(key), "Ash");
  epoch.end();
  const next = new Model();
  carryHeldName(key, next.store);
  assert.equal(next.store.snapshot().nameDraft, null);
});

test("a list of names this screen writes into the copy it holds is its own, and never locks its names (M3D-ASTRA-37)", async () => {
  const { m, device, copy } = await onDevice();
  followProps(m.store, copy, { props: null, drafts: null });
  m.addName("Ash");
  await flush();
  await copy.flush();
  assert.deepEqual(device.waitingNames(BREE_ID, PAGE_ID), ["Ash"], "the copy holds this screen's list");
  follow(m, device);
  assert.equal(namesLocked(m.store.snapshot()), false);
  m.removeName("Ash");
  assert.deepEqual(namesOf(m.store.snapshot()), [], "its own edit goes through");
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.deepEqual(m.names, []);
});

test("only a held name shows as held while the names wait, never a draft of spaces (M3D-R8-OPUS-2)", async () => {
  const { device } = await deviceWith({ otherNames: ["Old"] }, "another tab");
  const m = new Model();
  await m.answer("ok");
  m.store.dispatch({ type: "openName" });
  m.store.dispatch({ type: "typeName", value: "   " });
  follow(m, device);
  assert.equal(namesLocked(m.store.snapshot()), true);
  assert.equal(heldNameOf(m.store.snapshot()), null);
  const { m: other } = await heldAsh();
  assert.equal(heldNameOf(other.store.snapshot()), "Ash");
});

test("a held name handed to the page's next screen as the screen closes is not added by the closing store's late read, and the next screen adds it once (M3D-ASTRA-35, M3D-SEC-22)", async () => {
  const { m, device } = await sentWhileTyping();
  assert.equal(m.pending.some((p) => p.kind === "read"), true, "the fresh read is out");
  const key = `0:${crypto.randomUUID()}:${PAGE_ID}`;
  closeStore(key, m.store);
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.equal(namesWrites(m).length, 0, "the closing store adds nothing");
  const next = new Model();
  next.names = ["Old"];
  follow(next, device);
  carryHeldName(key, next.store);
  for (let i = 0; i < 4 && (await flush(), next.pending.length > 0); i++) await next.answer("ok");
  assert.deepEqual(next.names, ["Old", "Ash"]);
  assert.equal(namesWrites(next).length, 1, "once");
});

test("at a take-up, a held Ash is added on the copy's list Old, never on the server's empty one: no write carries Ash alone, and Old and Ash are stored (M3D-ASTRA-37, M3D-R8-OPUS-1)", async () => {
  const { device } = await deviceWith({ otherNames: ["Old"] });
  const m = new Model();
  await m.answer("ok");
  m.store.dispatch({ type: "openName" });
  m.store.dispatch({ type: "typeName", value: "Ash" });
  follow(m, device);
  const guard: Guard = { account: BREE_ID, page: PAGE_ID, epoch: device.epochRaw() ?? "", token: "editor" };
  const claimed = await device.claim(guard);
  m.keep(true);
  await flush();
  assert.equal(namesLocked(m.store.snapshot()), true, "taking the copy up alone opens nothing");
  assert.equal(namesWrites(m).length + m.pending.length, 0);
  followProps(m.store, realCopy(device, guard), { props: claimed.kind === "ok" ? (claimed.edits?.props ?? null) : null, drafts: null });
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.equal(namesWrites(m).some((w) => JSON.stringify(w.otherNames) === JSON.stringify(["Ash"])), false);
  assert.deepEqual(m.names, ["Old", "Ash"]);
});

test("at a take-up of a copy of ten names, a held Ash is not added: it stays typed with the limit's words, and nothing drops it or the copy's names (M3D-ASTRA-37)", async () => {
  const ten = Array.from({ length: 10 }, (_, i) => `Name ${i + 1}`);
  const { device } = await deviceWith({ otherNames: ten });
  const m = new Model();
  await m.answer("ok");
  m.store.dispatch({ type: "openName" });
  m.store.dispatch({ type: "typeName", value: "Ash" });
  follow(m, device);
  const guard: Guard = { account: BREE_ID, page: PAGE_ID, epoch: device.epochRaw() ?? "", token: "editor" };
  const claimed = await device.claim(guard);
  m.keep(true);
  followProps(m.store, realCopy(device, guard), { props: claimed.kind === "ok" ? (claimed.edits?.props ?? null) : null, drafts: null });
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  const s = m.store.snapshot();
  assert.deepEqual(m.names, ten);
  assert.ok(namesWrites(m).every((w) => JSON.stringify(w.otherNames) === JSON.stringify(ten)), "every write sends the ten");
  assert.equal(s.nameDraft?.value, "Ash");
  assert.equal(s.nameDraft?.submitted, false);
  assert.equal(s.nameDraft?.held, undefined, "typed, as any name being added");
  assert.equal(s.namesError, PAGE_WORDS.upToTen);
});

test("a name typed and never blurred, as the screen closes, joins the list the screen intends and is sent (M3D-ASTRA-31)", async () => {
  const m = await opened();
  m.store.dispatch({ type: "openName" });
  m.store.dispatch({ type: "typeName", value: "Ash" });
  m.store.close();
  assert.deepEqual(m.store.snapshot().names, ["Ash"]);
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.deepEqual(m.names, ["Ash"]);
});

test("a name whose write failed without a copy, which the screen took back with words, is not added again with a copy's list taken up later (M3D-ASTRA-30)", async () => {
  const m = new Model();
  await m.answer("ok");
  m.addName("Ash");
  await m.answer("server");
  assert.deepEqual(namesOf(m.store.snapshot()), [], "the screen took it back");
  m.keep(true);
  followProps(m.store, new FakeCopy().hooks(), { props: { otherNames: ["Old"] }, drafts: null });
  for (let i = 0; i < 4 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.deepEqual(m.names, ["Old"]);
});

test("a name added whose write meets an answer that could not be read is held, kept in the copy and not refused, and goes again on the store's clock (M3D-ASTRA-26)", async () => {
  const m = await opened();
  const copy = new FakeCopy();
  followProps(m.store, copy.hooks(), { props: null, drafts: null });
  await flush();
  m.addName("Ash");
  await flush();
  m.pending.shift()?.reject(new SyntaxError("Unexpected token < in JSON at position 0"));
  for (let i = 0; i < 3; i++) await flush();
  const s = m.store.snapshot();
  assert.deepEqual(namesOf(s), ["Ash"], "the name still shows");
  assert.equal(s.namesError, null, "and is not refused");
  assert.deepEqual(copy.props?.otherNames, ["Ash"], "the copy keeps it");
  assert.equal(m.timers.length > 0, true, "the store's clock tries again");
  m.timers.shift()?.run();
  await flush();
  await m.answer("ok");
  assert.deepEqual(m.names, ["Ash"]);
});

test("a name added or removed while this tab keeps no copy hands nothing to a copy another hold keeps, whose list keeps this screen's names waiting instead (D-261202-42)", async () => {
  const m = new Model();
  m.names = ["Old"];
  await m.answer("ok");
  m.addName("Ash");
  m.removeName("Old");
  assert.deepEqual(m.stripped, []);
});

test("a title submitted while the editor loads, before a copy is taken up, is never written over by the copy's older one (M3D-R4-OPUS-2)", async () => {
  const m = await opened();
  m.submit("title", "Birch");
  await m.answer("ok");
  followProps(m.store, new FakeCopy().hooks(), { props: { title: "Corin Ash", base: OVER_CORIN, fields: { class: "F2" } }, drafts: null });
  for (let i = 0; i < 3 && (await flush(), m.pending.length > 0); i++) await m.answer("ok");
  assert.equal(m.title, "Birch");
  assert.equal(m.cls, "F2");
  assert.equal(m.writes.some((w) => w.title === "Corin Ash"), false, "the copy's older title never went");
});

for (const how of ["left empty", "refused as written"] as const) {
  test(`a name ${how} while a copy's Other names wait to go again leaves them as they were (M3D-ASTRA-16)`, async () => {
    const m = await opened();
    followProps(m.store, new FakeCopy().hooks(), { props: { otherNames: ["Old"] }, drafts: null });
    await flush();
    m.pending.shift()?.reject(new ApiError(500, undefined, null));
    for (let i = 0; i < 3; i++) await flush();
    assert.deepEqual(namesOf(m.store.snapshot()), ["Old"]);
    m.store.dispatch({ type: "openName" });
    m.store.dispatch({ type: "typeName", value: how === "left empty" ? "" : "x".repeat(300) });
    m.store.dispatch({ type: "submitName" });
    await flush();
    assert.deepEqual(namesOf(m.store.snapshot()), ["Old"]);
    assert.deepEqual(unsentProperties(m.store.snapshot())?.otherNames, ["Old"]);
  });
}

test("a title typed while a copy's title sent again waits, submitted as the screen closes, takes the older one out of the copy (M3D-ASTRA-10)", async () => {
  const m = await opened();
  const copy = new FakeCopy();
  const { replay } = followProps(m.store, copy.hooks(), { props: { title: "Birch", base: OVER_CORIN }, drafts: null });
  await flush();
  m.pending.shift()?.reject(new ApiError(500, undefined, null));
  for (let i = 0; i < 3; i++) await flush();
  assert.deepEqual(replay.input(), { title: "Birch", base: OVER_CORIN });
  m.store.dispatch({ type: "type", key: "title", value: "Corin Ash" });
  m.store.close();
  await flush();
  assert.equal(replay.input(), null, "the replay no longer holds the older title");
  assert.equal(copy.props?.title, "Corin Ash");
});

test("Remove on an Other name whose add went out, met no answer and waits queued to go again, removes it after the add, whose success was lost (M3D-ASTRA-14)", async () => {
  const m = await opened();
  // The title goes first, so the add waits behind it: the title meets no answer, the add's success is lost.
  m.submit("title", "Birch");
  m.addName("Ash");
  await flush();
  await m.answer("network");
  await flush();
  await m.answer("lost");
  assert.deepEqual(m.names, ["Ash"], "the server stored the add");
  assert.equal(m.store.snapshot().held.length, 2);
  // Back online: the title goes again, and the add waits queued behind it, marked as sent once.
  m.store.resend();
  await flush();
  assert.equal(m.store.snapshot().queue.some((op) => op.kind === "names"), true);
  m.removeName("Ash");
  for (let i = 0; i < 6 && m.pending.length > 0; i++) await m.answer("ok");
  for (let i = 0; i < 3; i++) await flush();
  assert.deepEqual(m.names, []);
});

test("an Other name's add sent again, which an answer shows the server holds already, is not sent again, and the name's field closes (M3D-ASTRA-14)", async () => {
  const m = await opened();
  m.submit("title", "Birch");
  m.addName("Ash");
  await flush();
  await m.answer("network");
  await flush();
  await m.answer("lost");
  m.store.resend();
  await flush();
  // The title's answer carries the names the server holds, the lost add's among them.
  await m.answer("ok");
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(m.pending.length, 0, "the add is not sent again");
  assert.deepEqual(m.names, ["Ash"]);
  assert.equal(m.store.snapshot().nameDraft, null);
});

for (const when of ["no copy is attached", "the attached copy has ended"] as const) {
  test(`a field refused while ${when} waits in the replay for the next copy on the hold (M3D-ASTRA-11)`, async () => {
    const storage = new MemoryStorage();
    const device = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
    const epochs = new EpochKeeper({ store: device, post: () => undefined });
    await epochs.adopt(epochs.ticket(), "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", "11111111-1111-4111-8111-111111111111");
    const guard: Guard = { account: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", page: PAGE_ID, epoch: epochs.mine() ?? "", token: "t" };
    assert.equal((await device.claim(guard)).kind, "ok");
    const m = await opened();
    const first = realCopy(device, guard);
    const follower = followProps(m.store, first, { props: { fields: { standing: "Ruined", class: "F2" } }, drafts: null });
    await flush();
    const carried = first.carry();
    first.end();
    if (when === "no copy is attached") follower.stop();
    m.pending.shift()?.reject(new ApiError(400, "invalid_body", null, { field: "fields.standing" }));
    for (let i = 0; i < 4; i++) await flush();
    if (when === "the attached copy has ended") follower.stop();
    const next = realCopy(device, guard, carried);
    followProps(m.store, next, { props: null, drafts: null }, follower.replay);
    for (let i = 0; i < 4; i++) await flush();
    assert.deepEqual(next.carry().kept.map((k) => [k.key, k.value]), [["standing", "Ruined"]]);
  });
}

test("a copy keeps at most the record's bound of kept values, so its write still fits the record's shape", async () => {
  const storage = new MemoryStorage();
  const device = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
  const epochs = new EpochKeeper({ store: device, post: () => undefined });
  await epochs.adopt(epochs.ticket(), "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", "11111111-1111-4111-8111-111111111111");
  const guard: Guard = { account: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", page: PAGE_ID, epoch: epochs.mine() ?? "", token: "t" };
  assert.equal((await device.claim(guard)).kind, "ok");
  const copy = realCopy(device, guard);
  copy.keep(Array.from({ length: MAX_KEPT + 8 }, (_, i) => ({ key: `field_${i}`, label: `Field ${i}`, value: "x" })));
  assert.equal(await copy.flush(), "ok");
  const kept = device.record(guard.account, PAGE_ID)?.edits;
  assert.equal(kept?.kept.length, MAX_KEPT);
  // Never silently: the page says some went (M3D-ASTRA-19).
  assert.deepEqual(kept?.lines, [EDITOR_WORDS.keptDropped]);
  assert.deepEqual(copy.lines(), [EDITOR_WORDS.keptDropped]);
});

test("a copy's properties refused by a refusal no edit fixes keep a field cleared, a name added and a name removed apart, each with the refusal's words (M3D-ASTRA-20, M3D-SEC-10, M3D-R4-OPUS-4)", async () => {
  const m = new Model();
  m.names = ["Ash", "Birch"];
  m.keep(true);
  await m.answer("ok");
  const copy = new FakeCopy();
  followProps(m.store, copy.hooks(), { props: { title: "Birch of the Long Road", base: OVER_CORIN, otherNames: ["Birch", "Elm"], fields: { class: null } }, drafts: null });
  await flush();
  m.pending.shift()?.reject(new ApiError(409, "page_space", null, { cap: "dm", max: 268435456 }));
  for (let i = 0; i < 4; i++) await flush();
  assert.equal(copy.props, null);
  assert.deepEqual(
    copy.kept.map((k) => [k.key, k.value, k.removed]),
    [
      ["title", "Birch of the Long Road", undefined],
      ["class", null, undefined],
      [`${OTHER_NAMES}+elm`, "Elm", undefined],
      [`${OTHER_NAMES}-ash`, null, "Ash"],
    ],
  );
  assert.ok(copy.kept.every((k) => /the most this server allows/.test(k.why ?? "")), "each says why");
  assert.deepEqual(namesOf(m.store.snapshot()), ["Ash", "Birch"], "the panel shows the server's names again");
  assert.equal(keptFieldWords("Other names", "character", "Why.", true, "Ash"), "Removing Ash from Other names wasn't saved. Why. It's kept on this device until you discard it.");
});

for (const what of ["a field", "Other names"] as const) {
  test(`${what} held for the connection and queued again behind a request out ${what === "a field" ? "never goes" : "never go"} once a sign-out lets the copy go, though the sign-in stands again under a new mark (M3D-ASTRA-22)`, async () => {
    const m = await opened();
    if (what === "a field") m.submit("class", "F2");
    else m.addName("Ash");
    await m.answer("network");
    assert.equal(m.store.snapshot().held.length, 1);
    // A body save goes and waits, and the connection comes back: the held write queues again behind it.
    void m.store.saveBody({ baseRev: m.rev, saveId: "save-a", doc: asBody("x"), newLinks: {} }).catch(() => undefined);
    await flush();
    m.store.resend();
    await flush();
    assert.equal(m.store.snapshot().queue.length, 1, "queued again");
    // A sign-out here retires the epoch, and the editor lets the copy go. The server refuses the sign-out, and the same
    // account comes back under a new mark, the sign-in generation as it was.
    m.keep(false);
    await m.answer("ok");
    for (let i = 0; i < 4; i++) await flush();
    assert.equal(m.pending.length, 0, "nothing more went");
    assert.equal(m.writes.length, 1, "only the write that met no answer went");
    assert.equal(m.cls, "F1");
    assert.deepEqual(m.names, []);
    // The screen shows the last answer again: what it wrote is the copy's now.
    assert.deepEqual(namesOf(m.store.snapshot()), []);
    assert.equal(unsentProperties(m.store.snapshot()), null);
  });
}

test("a property write made while the copy is kept asks the copy just before it goes, and none goes once the copy is no longer its hold's (M3D-ASTRA-22)", async () => {
  const m = await opened();
  m.copyCurrent = false;
  m.submit("class", "F2");
  m.addName("Ash");
  for (let i = 0; i < 4; i++) await flush();
  assert.equal(m.pending.length, 0, "nothing went");
  assert.equal(m.writes.length, 0);
  assert.equal(m.store.snapshot().drafts.class?.state, "submitted", "and nothing says it was refused");
  assert.equal(m.store.snapshot().namesError, null);
});

for (const [how, ended] of [
  ["let go as the write asks for it", false],
  ["found ended as the write asks for it, and let go after", true],
] as const) {
  test(`a field whose write never went, its copy ${how}, shows the page's value again (TYP-OPUS-10)`, async () => {
    const m = await opened();
    if (ended) m.copyCurrent = false;
    m.submit("class", "F2");
    if (ended) for (let i = 0; i < 4; i++) await flush();
    m.keep(false);
    for (let i = 0; i < 4; i++) await flush();
    assert.equal(m.writes.length, 0);
    assert.equal(m.store.snapshot().drafts.class, undefined);
  });
}

test("drafts a copy restored are not submitted once the tab let the copy go before its properties settled (M3D-R3-OPUS-2)", async () => {
  const m = await opened();
  const copy = new FakeCopy();
  followProps(m.store, copy.hooks(), { props: { fields: { class: "F2" } }, drafts: { fields: { title: "Birch" } } });
  await flush();
  // The tab lets the copy go, as another tab takes the page: the copy ends, and the store lets its writes go.
  copy.isEnded = true;
  m.keep(false);
  for (let i = 0; i < 4; i++) await flush();
  for (let i = 0; i < 3 && m.pending.length > 0; i++) await m.answer("ok");
  assert.equal(m.writes.some((w) => w.title === "Birch"), false, "the restored title was not submitted");
});

// Round 2 of hoard-m4-build7: kept Other names keyed by their whole key (ASTRA-04, OPUS-6), and every bound on kept
// values said with words (ASTRA-05).
const LONG_PAIRS = [
  ["Harbormaster of Saltmere", "Harbormaster of Salt Bay"],
  ["The Ancient Order of the Ash", "The Ancient Order of the Elm"],
] as const;

test("ASTRA-04, OPUS-6: two names that share a long start, kept apart together, stay two kept values through keptNames, Replay.keep and PageCopy.keep", async () => {
  for (const [one, two] of LONG_PAIRS) {
    const fields = keptNames([{ add: one }, { add: two }, { remove: one }, { remove: two }], PAGE_WORDS.namesChanged);
    assert.equal(new Set(fields.map((f) => f.key)).size, 4, `${one} and ${two} have four keys`);
    // Kept one at a time, as followProps() keeps the store's given-up names.
    const replay = new Replay(null);
    const copy = new FakeCopy();
    replay.attach(copy.hooks());
    for (const field of fields) replay.keep([field]);
    assert.deepEqual(copy.kept.map((k) => k.value ?? k.removed), [one, two, one, two]);
    // And in a real copy on the device, whose record reads back with keys this long.
    const storage = new MemoryStorage();
    const device = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
    const epochs = new EpochKeeper({ store: device, post: () => undefined });
    await epochs.adopt(epochs.ticket(), "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", "11111111-1111-4111-8111-111111111111");
    const guard: Guard = { account: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", page: PAGE_ID, epoch: epochs.mine() ?? "", token: "t" };
    assert.equal((await device.claim(guard)).kind, "ok");
    const real = realCopy(device, guard);
    for (const field of fields) real.keep([field]);
    await real.flush();
    assert.deepEqual(device.record(guard.account, PAGE_ID)?.edits?.kept.map((k) => k.value ?? k.removed), [one, two, one, two]);
  }
});

test("a kept name's key is its whole key, or the name as written after = for one with no letters or a key past the bound, and the record takes it", () => {
  const long = "Ⅻ".repeat(400);
  const [plain, symbols, expanded] = keptNames([{ add: "Ser Aldríc" }, { add: "!!" }, { add: long }], "Why.");
  assert.equal(plain?.key, `${OTHER_NAMES}+seraldric`);
  assert.equal(symbols?.key, `${OTHER_NAMES}+=!!`);
  assert.equal(expanded?.key, `${OTHER_NAMES}+=${long}`, "Ⅻ decomposes to three letters, past the bound");
  const longest = keptNames([{ remove: "x".repeat(1_024) }], "Why.")[0]!;
  const record = { v: 1, holder: "t", edits: { campaign: "33333333-3333-4333-8333-333333333333", title: "Corin", at: 1, ackRev: 0, pending: null, body: null, newLinks: {}, props: null, kept: [longest], lines: [], stuck: null } };
  assert.notEqual(parseRecord(JSON.stringify(record)), null);
  // A copy from before keeps its 32-character keys, which still read.
  assert.notEqual(parseRecord(JSON.stringify({ ...record, edits: { ...record.edits, kept: [{ key: `${OTHER_NAMES}_removed_1`, label: "Other names", value: null, removed: "Ash" }] } })), null);
});

test("ASTRA-05: keeping a value past the bound drops the oldest with the line that says so, once", () => {
  const full: KeptField[] = Array.from({ length: MAX_KEPT }, (_, i) => ({ key: `k${i}`, label: "K", value: `v${i}` }));
  const once = withKept(full, [], [{ key: "new", label: "N", value: "n" }]);
  assert.equal(once.kept.length, MAX_KEPT);
  assert.equal(once.kept[0]?.key, "k1");
  assert.deepEqual(once.lines, [EDITOR_WORDS.keptDropped]);
  assert.deepEqual(withKept(once.kept, once.lines, [{ key: "more", label: "M", value: "m" }]).lines, [EDITOR_WORDS.keptDropped], "said once");
  assert.deepEqual(withKept(full.slice(1), [], [{ key: "new", label: "N", value: "n" }]).lines, [], "within the bound, no line");
});

test("a copy's title draft taken up goes with what its own screen showed, never what this screen shows (M4C3-ASTRA-08)", async () => {
  for (const saw of [true, false]) {
    const m = await opened();
    const copy = new FakeCopy();
    followProps(m.store, copy.hooks(), { props: null, drafts: { fields: { title: "Birch" }, base: OVER_CORIN, ...(saw ? { sawAlias: true } : {}) } });
    for (let i = 0; i < 3; i++) await flush();
    assert.deepEqual(m.writes.at(-1), { title: "Birch", base: OVER_CORIN, ...(saw ? { sawAlias: true } : {}) });
  }
});

// Last in the file, since a sign-in taken over stays so for every later test of this run.
test("a name held as another sign-in takes this tab's over is kept for no later screen, whether the takeover comes after the screen closed or before (M5A1-ASTRA-23)", async () => {
  const real = globalThis.fetch;
  // The cookie names an account the screen never showed, so the session's ask is refused as session_changed.
  globalThis.fetch = ((input: RequestInfo | URL) =>
    String(input) === "/api/account"
      ? Promise.resolve(new Response(JSON.stringify({ account: { id: BREE_ID }, sessionId: "s1" }), { status: 200, headers: { "content-type": "application/json" } }))
      : Promise.reject(new TypeError("no answer here"))) as typeof fetch;
  try {
    const { m: closedFirst } = await heldAsh();
    const { m: closedAfter } = await heldAsh();
    const first = `0:${crypto.randomUUID()}:${PAGE_ID}`;
    closeStore(first, closedFirst.store);
    assert.equal(heldNameWaiting(first), "Ash");
    await screenSession()
      .bind()
      .catch(() => undefined);
    assert.equal(signInTakenOver(), true);
    assert.equal(heldNameWaiting(first), null, "cleared as the takeover came");
    assert.equal(heldNameOf(closedAfter.store.snapshot()), "Ash", "still on the open screen, which the takeover stops");
    const second = `0:${crypto.randomUUID()}:${PAGE_ID}`;
    closeStore(second, closedAfter.store);
    assert.equal(heldNameWaiting(second), null, "and a screen closed since holds none again");
  } finally {
    globalThis.fetch = real;
  }
});
