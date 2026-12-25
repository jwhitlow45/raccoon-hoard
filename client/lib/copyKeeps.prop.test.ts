import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import type { BodyJson } from "#shared/editor/check.ts";
import type { Page, PropertiesInput } from "#shared/pages.ts";
import { OTHER_NAMES } from "#shared/pageTypes.ts";
import { ApiError } from "./api.ts";
import type { SaveRequest } from "./autosave.ts";
import { followProps } from "./copyProps.ts";
import { copyKey, DeviceStore, type CopyDrafts, type CopyProps, type Edits, type Guard, type KeptField } from "./deviceStore.ts";
import { holdsAsync, MemoryStorage, QueueLock, testMark, untyped } from "./deviceTesting.ts";
import { PageCopy } from "./pageCopy.ts";
import { editable, namesOf, textOf, TITLE, typedOf, unsentDrafts, unsentProperties, wordsShow, type Op, type PageState } from "./pageState.ts";
import { carryHeldName, closeStore, drainingStore, PageStore } from "./pageStore.ts";
import { later, withoutEdits, type Edit, type Typed } from "./typedEdits.ts";

/*
 * What a person typed into a page's title, fields and Other names, over
 * everything that can happen to the page while its copy is on the device
 * (docs/design/m3-pages.md, section 5.6): saves out and held, answers lost,
 * refused, or landed on the server and heard here only later, the campaign
 * archived and reopened, the page in the trash and back, the page left and
 * opened again, left before its editor took the copy up too, another DM's
 * new name for the page, the DM made a Player and a DM again, and the page
 * deleted for good, in any order. Two tabs of the device show the page and
 * write the same keys, now and then the same words, and take it over from
 * each other, or go without closing. Their stores, copies and the device's
 * storage are the app's own, and the editor's lock and copy are closed and
 * taken up as `PageEditor.tsx` does. The person is in one tab at a time, so
 * a field they leave for the other tab submits as its blur does. Named
 * invariants:
 *
 * - **Somewhere, always**: the last edit of each key, and each name added
 *   or removed, is on the server, in the copy, or among the kept values
 *   with the words that say why, unless its refusal showed on an open page.
 * - **On screen with no copy**: an edit made while the page's copy is not
 *   that tab's, as while the editor loads or another tab holds the page, is
 *   on the server, in the copy, or still in its field, as long as the page
 *   takes writes there.
 * - **Never in two**: no edit is in the copy and kept apart at once, and
 *   one whose answer said stored is in the copy no more. Once every request
 *   is answered, each is in one place alone, but for one stored with its
 *   answer lost, then sent again in a write refused for good, which is kept
 *   apart too, as nothing here knows it was stored.
 * - **Never older over newer**: no write of a key lands after one of a
 *   later edit, nor a copy's title over a name another DM gave the page
 *   after it was typed, a name this device was refused before included
 *   (D-261223-47, TWS-05). Two tabs' writes on their way at once land as
 *   they come.
 * - **What must go goes**: once a read says the account is no DM here, or
 *   the page is gone, nothing typed before is in the copy, or in that tab's
 *   store or any request it makes after, a DM again or not.
 */

const PAGE_ID = "0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b";
const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const SESSION = "22222222-2222-4222-8222-222222222222";
const CAMPAIGN = "33333333-3333-4333-8333-333333333333";
type Key = "title" | "class" | "factions";
const KEYS: readonly Key[] = ["title", "class", "factions"];

/** How a request is answered: as the server takes it, not at all, stored with its answer lost, a server error, refused for good, or its Class refused as the type no longer has it. */
type How = "ok" | "network" | "lost" | "server" | "space" | "no_class";

type Result = { ok: unknown } | { error: unknown };
type Request = { kind: "read" | "write" | "body"; body?: PropertiesInput; typed: Typed; req?: SaveRequest; landed?: Result; resolve: (v: never) => void; reject: (e: unknown) => void };
type Kept = { props: CopyProps | null; drafts: CopyDrafts | null; titles: Record<string, string> | null; kept: KeptField[] };
/** An edit the person made: its words, and which it is. */
type Made = { value: string; edit: Edit };

/** Who the account is on the page now: a DM, a Player the page is shared with, a Player who cannot read it, or nobody, once it is deleted for good. */
type Standing = "dm" | "reader" | "player" | "gone";

function noRecord(): Kept {
  return { props: null, drafts: null, titles: null, kept: [] };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** `props`'s value for `key` as text, or undefined for none. */
function valueOf(props: CopyProps | null, key: Key): string | undefined {
  if (key === "title") return props?.title;
  const value = props?.fields?.[key];
  if (key === "class") return value === undefined ? undefined : String(value);
  const entry = Array.isArray(value) ? value[0] : undefined;
  return entry !== undefined && "pageId" in entry ? entry.pageId : undefined;
}

let worlds = 0;

/** One tab of the device: its page's store, its editor's hold of the page, and its requests. */
class Tab {
  readonly key: string;
  store: PageStore | null = null;
  readonly ended: PageStore[] = [];
  readonly requests: Request[] = [];
  session: { copy: PageCopy<string>; stop: () => void } | null = null;
  /** The editor's last saves, and the hold of the page that waits on them. */
  closing: Promise<void> | null = null;
  /** The editor found the page held by the other tab, or lost it to that one, and offers **Edit here**. */
  elsewhere = false;
  /** The editor still loads, so it takes nothing up. */
  loading = false;
  readonly bodies = new Set<Promise<unknown>>();
  timers: Array<() => void> = [];
  toldNames: string | null = null;
  /** What the person typed last here with no copy to keep it, on a page this tab still shows. */
  readonly loose = new Map<Key, Made>();
  /** What was typed before a read told this tab the person may no longer read it. */
  readonly mustGo = new Set<string>();

  constructor(key: string) {
    this.key = key;
  }
}

class World {
  // The server.
  readonly stored: Record<Key, string> = { title: "Value 0", class: "", factions: "" };
  /** The edit each key's value on the server was typed as, none for another DM's. */
  readonly storedAs: Partial<Record<Key, Edit>> = {};
  names: string[] = [];
  rev = 0;
  archived = false;
  trashed = false;
  standing: Standing = "dm";
  // The device: its storage, and which hold has the page's lock.
  readonly #storage = new MemoryStorage();
  readonly device: DeviceStore;
  readonly #epoch: string;
  #holder: { tab: Tab } | null = null;
  #lastHolder: Tab | null = null;
  readonly tabs: readonly [Tab, Tab];
  /** The tab the person is in. */
  tab: Tab;
  #typed = 0;
  #edits = 0;
  #saves = 0;
  // The person's last edit of each key, while the tab kept the copy, and the edits an answer said were stored.
  readonly last = new Map<Key, Made>();
  readonly named = new Map<string, "added" | "removed">();
  readonly #acknowledged = new Set<string>();
  /** Edits of the other tab's already on their way as a later one was made, which land as they come. */
  readonly #racing = new Set<string>();
  readonly #racingNames = new Set<string>();
  /** Every edit the server stored, whatever went over it since. */
  readonly #landed = new Set<string>();
  /** The words and names stored by a write whose answer was lost, and those of any write that met none. */
  readonly #unheard = new Set<string>();
  readonly #unanswered = new Set<string>();
  /** The last title refused for good. */
  #refusedTitle: string | null = null;
  /** The list of names an answer said is stored, until the person edits it or a later write of it fails. */
  #namesStored: string | null = null;
  readonly #words = new Set<string>();
  /** The titles stored here that another DM's name for the page went over, and the names removed since they were stored. */
  readonly #onceStored = new Set<string>();
  /** Every write asked for, in order. */
  readonly writes: PropertiesInput[] = [];

  constructor() {
    const { lock } = new QueueLock();
    this.device = new DeviceStore({ storage: () => this.#storage, lock, mark: testMark });
    void this.device.adopt({ stored: null, count: 0 }, ACCOUNT, SESSION, () => true);
    this.#epoch = this.device.epochRaw() ?? "";
    this.tabs = [new Tab(`copy-keeps-${++worlds}`), new Tab(`copy-keeps-${++worlds}`)];
    this.tab = this.tabs[0];
  }

  get store(): PageStore | null {
    return this.tab.store;
  }

  get session(): Tab["session"] {
    return this.tab.session;
  }

  get requests(): Request[] {
    return this.tab.requests;
  }

  /** The page's copy as the device stores it now. */
  get record(): Kept {
    const edits = this.device.record(ACCOUNT, PAGE_ID)?.edits;
    return edits == null ? noRecord() : { props: edits.props, drafts: edits.drafts ?? null, titles: edits.titles ?? null, kept: edits.kept };
  }

  /** An earlier opening's copy, which no tab holds. */
  leaveCopy(kept: Partial<Kept>): void {
    const { titles, ...held } = { ...noRecord(), ...kept };
    const edits: Edits = { campaign: CAMPAIGN, title: "", at: 0, ackRev: 0, pending: null, body: null, newLinks: {}, lines: [], stuck: null, ...held, ...(titles === null ? {} : { titles }) };
    this.#storage.items.set(copyKey(ACCOUNT, PAGE_ID), JSON.stringify({ v: 1, holder: "earlier", edits }));
  }

  /** The device's clock, which each edit takes its time from. */
  #edit(): Edit {
    const at = ++this.#edits;
    return { id: `edit ${at}`, at };
  }

  #ask(tab: Tab, request: Omit<Request, "resolve" | "reject" | "typed">, op?: Op, signal?: AbortSignal): Promise<never> {
    this.#gone(tab.mustGo, request.body ?? null, "was sent");
    if (request.body !== undefined) this.writes.push(request.body);
    return new Promise((resolve, reject) => {
      const asked: Request = { ...request, typed: op === undefined ? {} : typedOf(op), resolve, reject };
      tab.requests.push(asked);
      // One given up on its way landed already, or never does.
      signal?.addEventListener("abort", () => {
        if (!tab.requests.includes(asked)) return;
        this.#unheardOf(asked);
        tab.requests.splice(tab.requests.indexOf(asked), 1);
        reject(new ApiError(0, "network", null));
      });
    });
  }

  /** Nothing of `mustGo` is in `where`, but for what the server stores or stored, which a list of names, its base or a title's sends again. */
  #gone(mustGo: ReadonlySet<string>, where: unknown, how: string): void {
    if (mustGo.size === 0) return;
    const text = JSON.stringify(where);
    const stored = [...Object.values(this.stored), ...this.#onceStored, ...this.names];
    for (const word of mustGo) assert.ok(stored.includes(word) || !text.includes(`"${word}"`), `what must go goes: ${word} ${how}`);
  }

  #page(): Page {
    const fields = { ...(this.stored.class === "" ? {} : { class: this.stored.class }), ...(this.names.length === 0 ? {} : { [OTHER_NAMES]: [...this.names] }) };
    return { id: PAGE_ID, type: "character", title: this.stored.title, audience: this.standing === "dm" ? { kind: "dms", readers: [] } : { kind: "party" }, fields, body: { type: "doc", content: [] }, bodyRev: this.rev, links: {}, updatedAt: "", canEdit: !this.archived && this.standing === "dm", trashed: this.trashed, trash: null, images: [], cover: null, secrets: [] } as unknown as Page;
  }

  /** The server takes `request` now, whenever its answer is heard. */
  #take(request: Request, refuse = false): Result {
    if (this.standing === "player" || this.standing === "gone") return { error: new ApiError(404, "not_found", null) };
    if (request.kind === "read") return { ok: this.#page() };
    if (this.standing === "reader") return { error: new ApiError(403, "read_only", null) };
    if (this.trashed) return { error: new ApiError(409, "page_in_trash", null) };
    if (this.archived) return { error: new ApiError(403, "campaign_archived", null) };
    if (request.kind === "body") {
      if (refuse) return { error: new ApiError(409, "page_space", null) };
      this.rev += 1;
      return { ok: { bodyRev: this.rev, links: {} } };
    }
    const body = request.body ?? {};
    const same = (list: readonly string[] | undefined) => JSON.stringify(list) === JSON.stringify(this.names);
    if (body.otherNames !== undefined && !same(body.otherNamesBase) && !same(body.otherNames)) return { error: new ApiError(409, "names_changed", null, { names: [...this.names] }) };
    const sent = KEYS.flatMap((key) => (valueOf(body as CopyProps, key) === undefined ? [] : [[key, valueOf(body as CopyProps, key)!] as const]));
    const known = body.base?.title;
    if (body.title !== undefined && known !== undefined && body.title !== this.stored.title && !known.includes(this.stored.title)) return { error: new ApiError(409, "title_changed", null) };
    // A write that changes nothing takes no room, so it is stored as it stands.
    if (refuse && (sent.some(([key, value]) => this.stored[key] !== value) || (body.otherNames !== undefined && !same(body.otherNames)))) return { error: new ApiError(409, "page_space", null) };
    for (const [key, value] of sent) {
      const edit = request.typed[key];
      // On an open page the last one wins, over another DM's name for it too.
      const wins = (key === "title" && known === undefined && this.#theirs) || (edit !== undefined && this.#racing.has(edit.id));
      if (edit !== undefined) this.#landed.add(edit.id);
      // The same words change nothing, whichever edit they are.
      if (value === this.stored[key]) {
        if (later(edit, this.storedAs[key])) this.storedAs[key] = edit;
        continue;
      }
      assert.ok(wins || (edit?.at ?? 0) >= (this.storedAs[key]?.at ?? 0), `never older over newer: ${key} ${value} landed over ${this.stored[key]}`);
      this.storedAs[key] = edit;
      this.stored[key] = value;
      if (key === "title") this.#theirs = false;
    }
    if (body.otherNames !== undefined) {
      for (const name of this.names) if (!body.otherNames.includes(name)) this.#onceStored.add(name);
      this.names = [...body.otherNames];
    }
    const { id, type, title, fields } = this.#page();
    return { ok: { properties: { id, type, title, fields, updatedAt: "" }, links: {} } };
  }

  /** The request out reaches the server, which answers it, but the answer is not here yet. */
  async land(tab = this.tab): Promise<void> {
    await flush();
    const request = tab.requests[0];
    if (request !== undefined) request.landed ??= this.#take(request);
  }

  async answer(how: How, tab = this.tab): Promise<void> {
    await flush();
    const request = tab.requests.shift();
    if (request === undefined) return;
    if (request.body?.otherNames !== undefined) this.#namesStored = null;
    if (how === "server" && request.landed === undefined) this.#unheardOf(request);
    if (how === "network" || how === "lost") {
      if (how === "lost") request.landed ??= this.#take(request);
      this.#unheardOf(request);
      request.reject(new ApiError(0, "network", null));
    } else if (how === "server" && request.landed === undefined) {
      request.reject(new ApiError(500, undefined, null));
    } else if (how === "no_class" && request.landed === undefined && request.body?.fields?.class !== undefined) {
      request.reject(new ApiError(400, "invalid_body", null, { field: "fields.class" }));
    } else {
      const result = request.landed ?? this.#take(request, how === "space");
      if ("error" in result) {
        const refused = result.error instanceof ApiError ? result.error.code : undefined;
        // A names write refused where its words show goes with them, as a pages field's pick does.
        const state = tab.store?.snapshot();
        if (request.body?.otherNames !== undefined && refused === "page_space" && state !== undefined && wordsShow(state)) this.named.clear();
        if (request.body?.title !== undefined && refused === "page_space") this.#refusedTitle = request.body.title;
        // The request that met the `404` takes the page's copy with it (`forgetCopies()`).
        if (refused === "not_found") await this.#forget();
        request.reject(result.error);
      } else {
        for (const edit of Object.values(request.typed)) this.#acknowledged.add(edit.id);
        // A tab that took the copy over meanwhile sends the list once more, and hears that it is stored.
        if (request.body?.otherNames !== undefined && this.#holder?.tab === tab) this.#namesStored = JSON.stringify(request.body.otherNames);
        // An answer made for a reader who is no DM takes the copies of the DMs' pages with it (`forgetDmCopies()`).
        if (request.kind === "read" && (result.ok as Page).audience.readers === undefined) await this.#forget();
        request.resolve(result.ok as never);
      }
    }
    await flush();
    if (request.kind === "read" && this.#told(tab)) for (const word of this.#words) tab.mustGo.add(word);
  }

  /** Nobody hears the answer to `request`, which may have landed. */
  #unheardOf(request: Request): void {
    const said = JSON.stringify(request.body ?? null);
    for (const word of this.#words) {
      if (!said.includes(`"${word}"`)) continue;
      this.#unanswered.add(word);
      if (request.landed !== undefined && "ok" in request.landed) this.#unheard.add(word);
    }
  }

  /** Whether the page has the name another DM gave it. */
  #theirs = false;

  /** Another DM gives the page a new name, or with `refused` the one this device was last refused, which no try of it left in doubt. */
  rename(refused = false): void {
    const again = refused && this.#refusedTitle !== null && !this.#unanswered.has(this.#refusedTitle) ? this.#refusedTitle : null;
    this.#onceStored.add(this.stored.title);
    this.stored.title = again ?? `Theirs ${++this.#typed}`;
    this.storedAs.title = { id: "theirs", at: this.#edits };
    this.#theirs = true;
  }

  #isStored(key: Key, { value, edit }: Made): boolean {
    return this.stored[key] === value || this.#landed.has(edit.id);
  }

  /** The device drops the page's record, and a copy an editor holds of it writes nothing more. */
  async #forget(): Promise<void> {
    await this.device.forget(ACCOUNT, this.#epoch, { page: PAGE_ID });
    this.last.clear();
    for (const tab of this.tabs) tab.loose.clear();
    this.named.clear();
    this.#namesStored = null;
  }

  /** Whether `tab`'s last read, one it takes, said the account is no DM here or the page is gone. */
  #told(tab: Tab): boolean {
    const state = tab.store?.snapshot();
    return state !== undefined && (state.view === "gone" || (state.view === "ready" && state.server?.audience.readers === undefined));
  }

  open(tab = this.tab): void {
    if (tab.store !== null) return;
    const store: PageStore = new PageStore(
      { role: "dm", archived: this.archived },
      {
        transport: {
          read: () => this.#ask(tab, { kind: "read" }),
          write: (body, signal) => this.#ask(tab, { kind: "write", body }, store.snapshot().sent.at(-1), signal),
          retype: () => Promise.reject(new ApiError(400, "invalid_body", null)),
          saveBody: (req) => this.#ask(tab, { kind: "body", req }),
        },
        generation: () => 0,
        schedule: (run) => {
          tab.timers.push(run);
          return () => {
            tab.timers = tab.timers.filter((t) => t !== run);
          };
        },
        signedOut: () => undefined,
        retry: () => undefined,
        edit: () => this.#edit(),
        superseded: (by) => void this.device.strip(ACCOUNT, this.#epoch, PAGE_ID, by),
        stored: (stored) => void this.device.amend(ACCOUNT, this.#epoch, PAGE_ID, (edits) => withoutEdits(edits, stored)),
        after: drainingStore(tab.key),
      },
    );
    tab.store = store;
    tab.elsewhere = false;
    tab.toldNames = null;
    this.#tellNames(tab);
    carryHeldName(tab.key, store);
  }

  leave(tab = this.tab): void {
    if (tab.store === null) return;
    const store = tab.store;
    closeStore(tab.key, store);
    tab.ended.push(store);
    this.#endSession(tab, store);
    tab.store = null;
  }

  /** The tab goes with no close, as one the system ends: its requests out may still land, but nobody hears them. */
  kill(tab = this.tab): void {
    for (const store of [...tab.ended, ...(tab.store === null ? [] : [tab.store])]) store.end();
    tab.session?.copy.end();
    tab.session?.stop();
    if (this.#holder?.tab === tab) this.#holder = null;
    Object.assign(tab, { store: null, session: null, closing: null, timers: [] });
    for (const request of tab.requests) this.#unheardOf(request);
    tab.requests.length = 0;
    tab.loose.clear();
  }

  /** The person goes to the other tab, and the fields they leave submit as their blur does. */
  switchTab(): void {
    const { store } = this.tab;
    for (const [key, draft] of Object.entries(store?.snapshot().drafts ?? {})) if (draft.state === "typing") store?.dispatch({ type: "submit", key });
    this.tab = this.tab === this.tabs[0] ? this.tabs[1] : this.tabs[0];
  }

  #endSession(tab: Tab, store: PageStore): void {
    const { session } = tab;
    if (session === null) {
      // An editor whose copy went with the record, as after a `404`, still held the page's lock.
      if (tab.closing === null && this.#holder?.tab === tab) this.#holder = null;
      return;
    }
    const hold = this.#holder;
    tab.session = null;
    const last = [...tab.bodies];
    const closing: Promise<void> = (async () => {
      await Promise.allSettled(last);
      await store.propertiesAnswered();
      store.holdUnsent();
      await session.copy.close();
      // Killed meanwhile, or taken over: the lock is no longer this hold's to let go of.
      if (!store.snapshot().ended || tab.closing !== null) store.keepCopies(null);
      session.stop();
      if (this.#holder === hold) this.#holder = null;
    })().then(() => {
      if (tab.closing === closing) tab.closing = null;
    });
    tab.closing = closing;
  }

  /** `tab`'s editor lost the page's copy to another tab, or with the record. */
  #letCopyGo(tab: Tab, store: PageStore): void {
    const { session } = tab;
    session?.copy.end();
    store.keepCopies(null);
    session?.stop();
    tab.session = null;
    tab.elsewhere = true;
  }

  async #takeUp(tab: Tab, store: PageStore): Promise<void> {
    this.#holder = { tab };
    this.#lastHolder = tab;
    const hold = this.#holder;
    const guard: Guard = { account: ACCOUNT, page: PAGE_ID, epoch: this.#epoch, token: testMark() };
    const claimed = await this.device.claim(guard, () => this.#holder === hold);
    if (claimed.kind !== "ok") return;
    const { edits } = claimed;
    const copy: PageCopy<string> = new PageCopy<string>(
      {
        store: this.device,
        guard,
        campaign: CAMPAIGN,
        title: () => "",
        same: (a, b) => a === b,
        json: () => ({ type: "doc", content: [] }) as unknown as BodyJson,
        schedule: (run) => {
          let on = true;
          queueMicrotask(() => on && run());
          return () => {
            on = false;
          };
        },
        now: () => 0,
        stopped: () => {
          if (tab.session?.copy === copy) this.#letCopyGo(tab, store);
        },
        changed: () => undefined,
      },
      { ackRev: 0, ackDoc: "", pending: null, pendingDoc: null, latest: null, edits },
    );
    store.keepCopies({ sending: async () => !copy.ended(), current: () => copy.current() });
    const { stop } = followProps(store, copy, { props: edits?.props ?? null, drafts: edits?.drafts ?? null, titles: edits?.titles ?? null });
    tab.session = { copy, stop };
  }

  /** **Edit here**: this tab's editor takes the page over from the other one, which writes its copy a last time first. */
  async editHere(tab = this.tab): Promise<void> {
    const { store } = tab;
    if (store === null || !tab.elsewhere || tab.loading || !editable(store.snapshot())) return;
    const other = tab === this.tabs[0] ? this.tabs[1] : this.tabs[0];
    this.#races(other);
    if (other.session !== null && other.store !== null) {
      await other.session.copy.flush();
      this.#letCopyGo(other, other.store);
    }
    tab.elsewhere = false;
    await this.#takeUp(tab, store);
  }

  /** The names the device's copy holds, as the page's screen tells its store after each change of the record. */
  #tellNames(tab: Tab): void {
    const list = this.record.props?.otherNames ?? null;
    const now = JSON.stringify(list);
    if (tab.store === null || tab.toldNames === now) return;
    tab.toldNames = now;
    tab.store.dispatch({ type: "deviceNames", list });
  }

  /** What React does after a change: the editor goes once the page takes no writes, and comes once it does and the lock is free. */
  async render(): Promise<void> {
    for (let i = 0; i < 4; i++) {
      for (const tab of this.tabs) {
        await flush();
        this.#tellNames(tab);
        const { store } = tab;
        if (store === null) continue;
        const writable = editable(store.snapshot());
        if (!writable) tab.elsewhere = false;
        if (!writable) this.#endSession(tab, store);
        else if (tab.session === null && writable && tab.closing === null && !tab.loading && !tab.elsewhere) {
          if (this.#holder === null) await this.#takeUp(tab, store);
          else tab.elsewhere = true;
        }
      }
    }
  }

  /** The campaign's list told the device's tabs whether it is archived. */
  heardArchive(): void {
    for (const { store } of this.tabs) store?.dispatch({ type: "membership", role: this.standing === "dm" ? "dm" : "player", archived: this.archived });
  }

  #state(tab = this.tab): PageState | null {
    const state = tab.store?.snapshot();
    return state !== undefined && editable(state) ? state : null;
  }

  /** Whether this tab's editor keeps the page's copy now: not before it took the page up, nor once a `404` took the copy. */
  #keeping(state: PageState): boolean {
    return state.keeps && this.#holder?.tab === this.tab && this.device.record(ACCOUNT, PAGE_ID) !== null && !(this.tab.session?.copy.ended() ?? false);
  }

  /** The next value or name typed, or the ID of the next page picked, each a new one. */
  #word(kind: "Value" | "Name" | "Page"): string {
    const n = ++this.#typed;
    const word = kind === "Page" ? `0f8e6b8a-3c1d-4e5f-9a7b-${String(n).padStart(12, "0")}` : `${kind} ${n}`;
    this.#words.add(word);
    return word;
  }

  /** Remembers the edit just made of `key` as the last, `before` being the page as it was, unless a `404` took the page's copy and the screen has yet to hear. */
  #typedNow(key: Key, value: string, before: PageState): void {
    const edit = this.store!.snapshot().typed[key]!;
    this.last.delete(key);
    for (const tab of this.tabs) {
      tab.loose.delete(key);
      if (tab !== this.tab) this.#races(tab);
    }
    if (this.tab.session?.copy.ended() || ((this.tab.session !== null || this.tab.closing !== null) && this.device.record(ACCOUNT, PAGE_ID) === null)) return;
    (this.#keeping(before) ? this.last : this.tab.loose).set(key, { value, edit });
  }

  /** What `tab` has out may land after what the other tab sends from now on, and with no copy to ask first, so may all it has waiting. */
  #races(tab: Tab): void {
    for (const store of [...tab.ended, ...(tab.store === null ? [] : [tab.store])]) {
      const { sent, queue, held } = store.snapshot();
      for (const op of [...sent, ...[...queue, ...held].filter((o) => !("kept" in o && o.kept === true))]) for (const edit of Object.values(typedOf(op))) this.#racing.add(edit.id);
      for (const name of store.snapshot().namesOut ?? []) {
        this.#racingNames.add(name);
        if (this.named.get(name) === "removed") this.named.delete(name);
      }
    }
  }

  /** Types into a field, new words or, with `same`, those last typed there, unless some are kept apart or had to go, which nothing would tell from these. */
  type(key: "title" | "class", submit: boolean, same = false): string | null {
    const state = this.#state();
    if (state === null) return null;
    const before = same ? this.#lastWords.get(key) : undefined;
    const again = before !== undefined && !this.record.kept.some((k) => k.value === before) && !this.tabs.some((tab) => tab.mustGo.has(before));
    if (again) this.#repeated.add(before);
    const value = again ? before : this.#word("Value");
    this.#lastWords.set(key, value);
    this.store!.dispatch({ type: "type", key, value });
    this.#typedNow(key, value, state);
    if (submit) this.store!.dispatch({ type: "submit", key });
    return value;
  }

  readonly #lastWords = new Map<Key, string>();
  /** The words typed more than once, of which nothing kept apart says which edit it was. */
  readonly #repeated = new Set<string>();

  /** A page picked for a pages field, which goes as the field's own control sends it. */
  pick(): string | null {
    const state = this.#state();
    if (state === null) return null;
    const { tab } = this;
    const value = this.#word("Page");
    tab.store!.nameTarget(value, value);
    const store = tab.store!;
    const sent = store.sendProperties({ fields: { factions: [{ pageId: value }] } });
    this.#typedNow("factions", value, state);
    sent.catch(() => {
      // The field says why under itself, on a page that still shows it.
      if (tab.loose.get("factions")?.value === value) tab.loose.delete("factions");
      if (wordsShow(store.snapshot()) && this.last.get("factions")?.value === value && valueOf(this.record.props, "factions") !== value) this.last.delete("factions");
    });
    return value;
  }

  addName(): void {
    const state = this.#state();
    if (state === null || state.nameDraft !== null || this.named.size >= 6) return;
    const name = this.#word("Name");
    for (const event of [{ type: "openName" }, { type: "typeName", value: name }, { type: "submitName" }] as const) this.store!.dispatch(event);
    this.#namesStored = null;
    if (this.#keeping(state) && this.store!.snapshot().names?.includes(name)) this.named.set(name, "added");
  }

  removeName(): void {
    const state = this.#state();
    const name = state === null ? undefined : namesOf(state)[0];
    // Removed by hand again after a refusal kept its removal apart, it would be two edits of one name, and the kept
    // one's line stays until it is discarded, as any does.
    if (state === null || name === undefined || this.record.kept.some((k) => k.removed === name)) return;
    this.store!.dispatch({ type: "removeName", name });
    this.#namesStored = null;
    if (namesOf(this.store!.snapshot()).includes(name)) return;
    if (this.#keeping(state) && !this.#racingNames.has(name)) this.named.set(name, "removed");
    else this.named.delete(name);
  }

  saveBody(): void {
    const { tab } = this;
    if (this.#state() === null || tab.session === null) return;
    const doc = { type: "doc", content: [] } as unknown as BodyJson;
    const save = tab.store!.saveBody({ baseRev: this.rev, saveId: `save-${++this.#saves}`, doc, newLinks: {} }).catch(() => undefined);
    tab.bodies.add(save);
    void save.then(() => tab.bodies.delete(save));
  }

  /** An earlier opening of the page left these in its copy, submitted and not saved, or with `typed` the title and Class as text its fields still held. */
  leftBehind(what: readonly (Key | "name")[], typed = false): void {
    const kept = noRecord();
    const held = { props: { fields: {}, typed: {} } as Required<Pick<CopyProps, "fields" | "typed">> & CopyProps, drafts: { fields: {}, typed: {} } as Required<Pick<CopyDrafts, "fields" | "typed">> & CopyDrafts };
    for (const key of what) {
      if (key === "name") {
        const name = this.#word("Name");
        held.props.otherNames = [name];
        held.props.otherNamesBase = [];
        this.named.set(name, "added");
        continue;
      }
      const value = this.#word(key === "factions" ? "Page" : "Value");
      const edit = this.#edit();
      const draft = typed && key !== "factions";
      const into = draft ? held.drafts : held.props;
      into.typed = { ...into.typed, [key]: edit };
      if (key === "title") into.base = { title: [this.stored.title] };
      if (draft) held.drafts.fields[key] = value;
      else if (key === "title") held.props.title = value;
      else held.props.fields[key] = key === "class" ? value : [{ pageId: value }];
      if (key === "factions") kept.titles = { factions: value };
      this.last.set(key, { value, edit });
    }
    const some = <T extends { fields?: object; typed?: object }>(part: T): T | null => {
      const { fields, typed: edits, ...rest } = part;
      const left = { ...rest, ...(Object.keys(fields ?? {}).length === 0 ? {} : { fields }), ...(Object.keys(edits ?? {}).length === 0 ? {} : { typed: edits }) };
      return Object.keys(left).length === 0 ? null : (left as T);
    };
    if (what.length > 0) this.leaveCopy({ ...kept, props: some(held.props), drafts: some(held.drafts) });
  }

  /** The title's pause and the held writes' next try. */
  timers(tab = this.tab): void {
    const due = tab.timers;
    tab.timers = [];
    for (const run of due) run();
  }

  /** Where the last edit of `key` is now. */
  places(key: Key): string[] {
    const made = this.last.get(key);
    return made === undefined ? [] : this.#where(key, made);
  }

  #where(key: Key, made: Made): string[] {
    const { value, edit } = made;
    const { props, drafts, kept } = this.record;
    const copied = [props?.typed?.[key], drafts?.typed?.[key]].some((e) => e?.id === edit.id);
    return [...(this.#isStored(key, made) ? ["server"] : []), ...(copied ? ["copy"] : []), ...(kept.some((k) => k.key === key && k.value === value) ? ["kept"] : [])];
  }

  namePlaces(name: string): string[] {
    const added = this.named.get(name) === "added";
    const { props, kept } = this.record;
    const copied = props?.otherNames !== undefined && props.otherNames.includes(name) === added;
    return [...(this.names.includes(name) === added ? ["server"] : []), ...(copied ? ["copy"] : []), ...(kept.some((k) => (added ? k.value === name : k.removed === name)) ? ["kept"] : [])];
  }

  check(): void {
    const { record } = this;
    for (const tab of this.tabs) {
      const state = tab.store?.snapshot();
      // A tab that has not heard keeps what was typed in it, and its copy, a DM again or not.
      this.#gone(tab.mustGo, [tab === this.#lastHolder ? record : null, state === undefined ? null : [unsentProperties(state), unsentDrafts(state)]], "is still kept");
      if (this.#state(tab) === null) tab.loose.clear();
      for (const [key, made] of tab.loose) {
        const shown = JSON.stringify([state!.drafts[key]?.value, state!.sent, state!.queue, state!.held]);
        assert.ok(this.#where(key, made).length > 0 || shown.includes(`"${made.value}"`), `on screen with no copy: ${key} ${made.value} is nowhere`);
      }
    }
    const names = record.props?.otherNames;
    assert.ok(names === undefined || JSON.stringify(names) !== this.#namesStored, "never in two: the names were answered as stored and are still in the copy");
    for (const key of KEYS) {
      const made = this.last.get(key);
      if (made === undefined) continue;
      const places = this.places(key);
      assert.ok(places.length > 0, `somewhere, always: ${key} ${made.value} is nowhere`);
      assert.ok(this.#repeated.has(made.value) || !(places.includes("copy") && places.includes("kept")), `never in two: ${key} ${made.value} is in the copy and kept apart`);
    }
    for (const [name, what] of this.named) assert.ok(this.namePlaces(name).length > 0, `somewhere, always: ${name}, ${what}, is nowhere`);
    for (const held of [record.props, record.drafts]) for (const [key, edit] of Object.entries(held?.typed ?? {})) assert.ok(!this.#acknowledged.has(edit.id), `never in two: ${key} ${edit.id} was answered as stored and is still in the copy`);
  }

  /** Everything is answered on a page that takes writes, and the page is opened once more, so a refused value goes again. */
  async settle(): Promise<void> {
    if (this.standing === "gone") return;
    this.standing = "dm";
    this.archived = false;
    this.trashed = false;
    this.heardArchive();
    // The other tab closes first, its last writes answered.
    const main = this.tab;
    const other = main === this.tabs[0] ? this.tabs[1] : this.tabs[0];
    main.loading = false;
    this.leave(other);
    for (let i = 0; i < 30 && (other.requests.length > 0 || other.closing !== null); i++) {
      await this.answer("ok", other);
      await this.answer("ok", main);
      await this.render();
      this.check();
    }
    for (let opening = 0; opening < 2; opening++) {
      this.open();
      this.heardArchive();
      this.store!.dispatch({ type: "read" });
      for (let i = 0; i < 60; i++) {
        this.timers();
        await this.answer("ok");
        await this.render();
        await this.editHere();
        await this.render();
        this.check();
        if (this.requests.length === 0 && this.session !== null && main.closing === null && this.store!.snapshot().held.length === 0) break;
      }
      assert.equal(this.requests.length, 0, "a request stayed out");
      assert.ok(this.session !== null, "the page was never taken up again");
      if (opening === 0) this.leave();
      await this.render();
    }
    for (const [key, { value, edit }] of this.last) {
      const places = this.places(key);
      // The tab that took the copy over sent it too, and was refused before the first one landed.
      if (!this.#racing.has(edit.id) || places.join() !== "server,kept") this.#onePlace(value, places);
    }
    for (const name of this.named.keys()) this.#onePlace(name, this.namePlaces(name));
  }

  #onePlace(word: string, places: readonly string[]): void {
    // Another DM gave the page the very name kept apart here, too.
    if ((this.#unheard.has(word) || this.#repeated.has(word) || (this.#theirs && this.stored.title === word)) && places.join() === "server,kept") return;
    assert.equal(places.length, 1, `never in two: ${word} is in ${places.join(" and ")}`);
  }

  /** The tabs go, so nothing of the test waits. */
  end(): void {
    for (const tab of this.tabs) this.kill(tab);
  }
}

type Ev =
  | { e: "type"; key: "title" | "class"; submit: boolean; same: boolean }
  | { e: "pick" | "addName" | "removeName" | "body" | "land" | "timers" | "leave" | "open" | "read" | "switch" | "editHere" | "kill" }
  | { e: "rename"; refused: boolean }
  | { e: "loading"; on: boolean }
  | { e: "archive" | "trash"; on: boolean; heard: boolean }
  | { e: "standing"; as: Standing; heard: boolean }
  | { e: "answer"; how: How };

const EV: fc.Arbitrary<Ev> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ e: fc.constant("type" as const), key: fc.constantFrom<"title" | "class">("title", "class"), submit: fc.boolean(), same: fc.integer({ min: 0, max: 3 }).map((n) => n === 0) }) },
  { weight: 5, arbitrary: fc.constantFrom<Ev>({ e: "pick" }, { e: "addName" }, { e: "addName" }, { e: "removeName" }, { e: "body" }) },
  { weight: 3, arbitrary: fc.constantFrom<Ev>({ e: "land" }, { e: "timers" }, { e: "read" }, { e: "rename", refused: false }, { e: "rename", refused: true }) },
  { weight: 3, arbitrary: fc.constantFrom<Ev>({ e: "leave" }, { e: "open" }, { e: "open" }) },
  { weight: 4, arbitrary: fc.constantFrom<Ev>({ e: "switch" }, { e: "switch" }, { e: "switch" }, { e: "editHere" }, { e: "editHere" }, { e: "loading", on: true }, { e: "loading", on: false }, { e: "kill" }) },
  { weight: 4, arbitrary: fc.record({ e: fc.constantFrom<"archive" | "trash">("archive", "trash"), on: fc.boolean(), heard: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("standing" as const), as: fc.constantFrom<Standing>("dm", "dm", "reader", "player", "gone"), heard: fc.boolean() }) },
  { weight: 10, arbitrary: fc.record({ e: fc.constant("answer" as const), how: fc.constantFrom<How>("ok", "ok", "ok", "ok", "network", "lost", "server", "space", "no_class") }) },
);

async function step(w: World, ev: Ev): Promise<void> {
  switch (ev.e) {
    case "type":
      w.type(ev.key, ev.submit, ev.same);
      break;
    case "pick":
      w.pick();
      break;
    case "addName":
      w.addName();
      break;
    case "removeName":
      w.removeName();
      break;
    case "body":
      w.saveBody();
      break;
    case "land":
      await w.land();
      break;
    case "timers":
      w.timers();
      break;
    case "leave":
      w.leave();
      break;
    case "open":
      w.open();
      break;
    case "read":
      w.store?.dispatch({ type: "read" });
      break;
    case "rename":
      w.rename(ev.refused);
      break;
    case "switch":
      w.switchTab();
      w.open();
      // A tab shown again reads its page and sends what it held (`usePageStore()`).
      w.store?.resend();
      w.store?.dispatch({ type: "read" });
      break;
    case "editHere":
      await w.editHere();
      break;
    case "loading":
      w.tab.loading = ev.on;
      break;
    case "kill":
      w.kill();
      break;
    case "archive":
      w.archived = ev.on;
      if (ev.heard) w.heardArchive();
      break;
    case "trash":
      w.trashed = ev.on;
      if (ev.heard) for (const { store } of w.tabs) store?.dispatch({ type: "read" });
      break;
    case "standing":
      // A page deleted for good never comes back.
      if (w.standing !== "gone") w.standing = ev.as;
      if (ev.heard) w.heardArchive();
      if (ev.heard) for (const { store } of w.tabs) store?.dispatch({ type: "read" });
      break;
    case "answer":
      await w.answer(ev.how);
      break;
  }
  await w.render();
  w.check();
}

/** A page open and taken up, on a device that kept `left` of an earlier opening of it: a title, a field, a pages field's pick, a name. */
async function opened(left: readonly (Key | "name")[] = [], typed = false): Promise<World> {
  const w = new World();
  w.leftBehind(left, typed);
  w.open();
  await w.answer("ok");
  await w.render();
  assert.ok(w.session !== null);
  return w;
}

test("what a person typed stays on the server, in the copy or kept apart with its reason, in one of them, whatever the page turns into and whenever an answer comes", async () => {
  await holdsAsync(
    fc.asyncProperty(fc.subarray(["title", "class", "factions", "name"] as const), fc.boolean(), fc.array(EV, { minLength: 5, maxLength: 50 }), async (left, typed, events) => {
      const w = await opened(left, typed);
      try {
        for (const ev of events) await step(w, ev);
        await w.settle();
      } finally {
        w.end();
      }
    }),
    1_000,
  );
});

for (const [how, where, words] of [
  ["ok", ["server"], "stored leaves the copy"],
  ["space", ["copy"], "refused for good stays in the copy alone, for the next opening to send and to say why"],
  ["network", ["copy"], "that meets no answer stays in the copy"],
] as const) {
  test(`a copy's own title and name sent again as the page is left: a write ${words} (TYP-OPUS-1)`, async () => {
    const w = await opened(["title", "name"]);
    try {
      assert.equal(w.requests[0]?.body?.title, "Value 1");
      w.leave();
      await w.answer(how);
      await w.render();
      assert.deepEqual(w.places("title"), where);
      assert.deepEqual(w.namePlaces("Name 2"), where);
      assert.deepEqual(w.record.kept, []);
      await w.settle();
      assert.deepEqual([w.places("title"), w.namePlaces("Name 2")], [["server"], ["server"]]);
    } finally {
      w.end();
    }
  });
}

test("a copy's field the page's type no longer has, refused as the page is left, stays in the copy alone, and the next opening keeps it apart", async () => {
  const w = await opened(["class"]);
  try {
    w.leave();
    await w.answer("no_class");
    await w.render();
    assert.deepEqual([w.places("class"), w.record.kept], [["copy"], []]);
    w.open();
    await w.answer("ok");
    await w.render();
    await w.answer("no_class");
    await w.render();
    assert.deepEqual(w.places("class"), ["kept"]);
  } finally {
    w.end();
  }
});

test("a title, a field, a pages field's pick and a name waiting behind a save, over an archive and a reopening before that save's answer, stay in the copy and go once (TYP-OPUS-2)", async () => {
  const w = await opened();
  try {
    w.saveBody();
    w.type("title", true);
    w.type("class", false);
    const page = w.pick();
    w.addName();
    await w.render();
    for (const archived of [true, false]) {
      w.archived = archived;
      w.heardArchive();
      await w.render();
      for (const key of KEYS) assert.deepEqual(w.places(key), ["copy"], `${key} with the campaign ${archived ? "archived" : "open again"}`);
      assert.deepEqual(w.namePlaces("Name 4"), ["copy"]);
    }
    await w.settle();
    assert.deepEqual(w.stored, { title: "Value 1", class: "Value 2", factions: page });
    assert.deepEqual(w.names, ["Name 4"]);
    assert.equal(w.writes.filter((body) => body.title === "Value 1").length, 1);
  } finally {
    w.end();
  }
});

test("a title stored before the archive, its answer heard only after, leaves the copy and never goes again (TWS-02)", async () => {
  const w = await opened();
  try {
    w.type("title", true);
    await w.land();
    w.archived = true;
    w.heardArchive();
    await w.render();
    assert.deepEqual(w.places("title"), ["server", "copy"]);
    await w.answer("ok");
    await w.render();
    assert.deepEqual(w.places("title"), ["server"]);
    await w.settle();
    assert.equal(w.writes.length, 1);
  } finally {
    w.end();
  }
});

for (const [name, older] of [
  ["waiting behind a save as the page turned read only", "behind"],
  ["stored meanwhile", "ok"],
  ["met with no answer meanwhile", "network"],
  ["stored with its answer lost meanwhile", "lost"],
  ["refused for the archive meanwhile", "refused"],
  ["typed and never submitted", "draft"],
] as const) {
  test(`a title typed once the page takes writes again replaces the one before, ${name}, and the older never goes after it`, async () => {
    const w = await opened();
    try {
      const store = w.store!;
      if (older === "behind") w.saveBody();
      w.type("title", older !== "draft");
      await flush();
      // No `render()`: the editor's copy still closes, so this very screen holds what it owes as the newer is typed.
      w.archived = true;
      w.heardArchive();
      if (older === "refused") await w.land();
      w.archived = false;
      w.heardArchive();
      await w.answer(older === "network" || older === "lost" ? older : "ok");
      assert.equal(store.snapshot().owed?.title, older === "behind" || older === "refused" ? "Value 1" : undefined);
      const { snapshot } = store;
      assert.equal(older === "draft" ? unsentDrafts(snapshot())?.fields?.title : unsentProperties(snapshot())?.title, older === "ok" ? undefined : "Value 1");
      await w.answer("ok");
      assert.equal(w.type("title", true), "Value 2");
      assert.deepEqual([snapshot().owed, snapshot().owedDrafts, unsentDrafts(snapshot())], [null, null, null]);
      assert.equal(unsentProperties(snapshot())?.title, "Value 2");
      for (let i = 0; i < 6; i++) {
        w.timers();
        await w.answer("ok");
      }
      // One held for the connection goes again with the read's answer, before the newer one was typed.
      const before = older === "behind" || older === "draft" ? 0 : older === "network" || older === "lost" ? 2 : 1;
      assert.deepEqual(w.writes.map((body) => body.title), [...Array.from({ length: before }, () => "Value 1"), "Value 2"]);
      assert.equal(w.stored.title, "Value 2");
      assert.equal(w.record.props, null);
    } finally {
      w.end();
    }
  });
}

for (const [as, words] of [
  ["reader", "a DM made a Player on a page shared with them"],
  ["player", "a DM made a Player, or removed, on a page they can't read"],
  ["gone", "a page deleted for good"],
] as const) {
  test(`${words}: what the screen still owes goes with the copy, and none of it is sent again`, async () => {
    const w = await opened(["title", "class", "factions", "name"]);
    try {
      await w.answer("network");
      w.type("title", false);
      w.archived = true;
      w.heardArchive();
      const store = w.store!;
      assert.notEqual(store.snapshot().owed, null);
      assert.notEqual(store.snapshot().owedDrafts, null);
      // Before the editor's copy is closed, which lets everything owed go too.
      w.archived = false;
      w.standing = as;
      w.heardArchive();
      for (let i = 0; i < 3; i++) await w.answer("ok");
      assert.deepEqual([store.snapshot().owed, store.snapshot().owedDrafts, unsentProperties(store.snapshot()), store.snapshot().namesWait], [null, null, null, null]);
      assert.deepEqual(w.record, noRecord());
      await w.render();
      w.check();
      const sent = w.writes.length;
      await w.settle();
      assert.equal(w.writes.length, sent);
    } finally {
      w.end();
    }
  });
}

test("a copy's names refused for good while a newer name's write waits are that write's to be stored, and are not kept apart as unsaved too", async () => {
  const w = await opened(["factions", "name"]);
  try {
    w.addName();
    await w.answer("space");
    assert.ok(!w.record.kept.some((k) => k.key.startsWith(OTHER_NAMES)));
    await w.settle();
    assert.deepEqual(w.names, ["Name 2", "Name 3"]);
  } finally {
    w.end();
  }
});

for (const key of ["title", "class"] as const) {
  test(`a ${key} typed while the editor loads is not replaced by the text an earlier opening left in it`, async () => {
    const w = new World();
    try {
      w.record.drafts = { fields: { [key]: "Value 0 as left" }, ...(key === "title" ? { base: { title: ["Value 0"] } } : {}) };
      w.open();
      await w.answer("ok");
      const typed = w.type(key, false);
      await w.render();
      assert.equal(w.store!.snapshot().drafts[key]?.value, typed);
      w.leave();
      await w.settle();
      assert.equal(w.stored[key], typed);
      assert.equal(w.writes.length, 1, "the text left behind went nowhere");
    } finally {
      w.end();
    }
  });
}

for (const how of ["submitted, waiting behind a save", "typed and never submitted", "refused", "refused, and still in its field"] as const) {
  for (const renamed of [false, true]) {
    test(`a title ${how}, as the page turns read only goes once it takes writes again, ${renamed ? "but not over the name another DM gave the page meanwhile: it is kept apart with its reason" : "checked against the page's title"} (D-261223-47)`, async () => {
      const w = await opened();
      try {
        if (how.startsWith("submitted")) w.saveBody();
        w.type("title", !how.startsWith("typed"));
        if (how.startsWith("refused")) await w.answer("space");
        // A role that changes and comes back closes the editor, but the screen keeps its fields as they were.
        if (how.endsWith("field")) w.store!.dispatch({ type: "membership", role: "player", archived: false });
        else w.archived = true;
        if (w.archived) w.heardArchive();
        await w.render();
        assert.deepEqual(w.places("title"), ["copy"]);
        assert.equal(w.store!.snapshot().drafts.title !== undefined, how.endsWith("field"));
        if (renamed) w.rename();
        await w.settle();
        assert.deepEqual(w.places("title"), [renamed ? "kept" : "server"]);
        assert.equal(w.stored.title, renamed ? "Theirs 2" : "Value 1");
        assert.equal(w.store!.snapshot().drafts.title, undefined);
        assert.deepEqual(w.writes.at(-1), { title: "Value 1", base: { title: ["Value 0"] } });
      } finally {
        w.end();
      }
    });
  }
}

test("a title the pause sends once its editor let the copy go leaves the copy when it is stored, so it never goes again over a newer one", async () => {
  const w = await opened();
  try {
    w.type("title", false);
    // A role that changed and came back closed the editor, whose copy keeps the title as typed.
    w.store!.dispatch({ type: "membership", role: "player", archived: false });
    await w.render();
    w.heardArchive();
    assert.deepEqual(w.places("title"), ["copy"]);
    w.timers();
    w.leave();
    for (let i = 0; i < 4; i++) await w.answer("ok");
    assert.deepEqual(w.places("title"), ["server"]);
    await w.settle();
    assert.equal(w.writes.length, 1);
  } finally {
    w.end();
  }
});

test("a title the pause submits once its editor let the copy go, given up as the campaign is archived, goes from the copy once it is open again", async () => {
  const w = await opened();
  try {
    w.type("title", false);
    w.store!.dispatch({ type: "membership", role: "player", archived: false });
    await w.render();
    // Submitted with no copy kept, so the store counts it as newer than what the copy holds, which is this very title.
    w.timers();
    w.archived = true;
    w.heardArchive();
    await w.render();
    assert.deepEqual(w.places("title"), ["copy"]);
    await w.settle();
    assert.equal(w.stored.title, "Value 1");
  } finally {
    w.end();
  }
});

for (const as of ["reader", "player"] as const) {
  test(`a title sent before a DM was made a Player ${as === "reader" ? "on a page shared with them" : "who cannot read the page"} is not among the titles a later one goes over, a DM again (D-261223-47)`, async () => {
    const w = await opened();
    try {
      w.type("title", true);
      w.standing = as;
      w.store!.dispatch({ type: "read" });
      for (let i = 0; i < 3; i++) await w.answer("ok");
      await w.render();
      w.standing = "dm";
      w.heardArchive();
      w.store!.dispatch({ type: "read" });
      for (let i = 0; i < 3; i++) await w.answer("ok");
      await w.render();
      w.type("title", false);
      await w.render();
      assert.deepEqual(untyped(w.record.drafts), { fields: { title: "Value 2" }, base: { title: ["Value 0"] } });
    } finally {
      w.end();
    }
  });
}

test("an answer to one tab's title takes that edit alone out of the copy: another tab's draft with the same words, of the real name under an alias, stays (TWS-04)", async () => {
  const w = await opened();
  try {
    const [first] = w.tabs;
    const words = w.type("title", true)!;
    w.switchTab();
    w.open();
    await w.answer("ok");
    await w.render();
    await w.editHere();
    await w.render();
    w.store!.dispatch({ type: "type", key: "title", value: words, seen: { sawAlias: true } });
    await flush();
    await w.answer("ok", first);
    assert.equal(w.stored.title, words);
    // The tab goes at once, so what the device holds is all there is.
    w.kill();
    assert.deepEqual([w.record.drafts?.fields, w.record.drafts?.sawAlias], [{ title: words }, true]);
  } finally {
    w.end();
  }
});

test("a title refused for good is none a later one may go over: another DM's page of that very name keeps it, and the later title is kept apart with its reason (TWS-05)", async () => {
  const w = await opened();
  try {
    w.type("title", true);
    w.type("title", false);
    await w.answer("space");
    await w.render();
    assert.deepEqual(w.record.drafts?.base, { title: ["Value 0"] });
    w.kill();
    w.rename(true);
    assert.equal(w.stored.title, "Value 1");
    await w.settle();
    assert.equal(w.stored.title, "Value 1");
    assert.deepEqual(w.places("title"), ["kept"]);
  } finally {
    w.end();
  }
});

for (const [what, submitted] of [["typed", false], ["submitted", true]] as const) {
  test(`a title refused for good only after the campaign was archived is none that a later one ${what} before goes over: another DM's page of that very name keeps it (TWS-05)`, async () => {
    const w = await opened();
    try {
      w.type("title", true);
      w.type("title", submitted);
      // The server refused it before the archive, and that answer comes after it.
      w.store!.dispatch({ type: "membership", role: "dm", archived: true });
      await w.answer("space");
      await w.render();
      w.kill();
      w.rename(true);
      assert.equal(w.stored.title, "Value 1");
      await w.settle();
      assert.equal(w.stored.title, "Value 1");
      assert.deepEqual(w.places("title"), ["kept"]);
    } finally {
      w.end();
    }
  });

  test(`a title whose first try met no answer, refused for good only once the campaign was archived and open again, stays among those a later one ${what} before goes over, since it may have been stored (TWS-05)`, async () => {
    const w = await opened();
    try {
      w.type("title", true);
      await w.answer("network");
      w.timers();
      await w.render();
      assert.equal(w.requests.length, 1);
      w.type("title", submitted);
      // Open again as the refusal comes, so the refused title is not owed itself, and only the later one's list says it.
      for (const archived of [true, false]) w.store!.dispatch({ type: "membership", role: "dm", archived });
      await w.answer("space");
      await w.render();
      assert.deepEqual((submitted ? w.record.props : w.record.drafts)?.base, { title: ["Value 0", "Value 1"] });
      w.kill();
      await w.settle();
      assert.equal(w.stored.title, "Value 2");
    } finally {
      w.end();
    }
  });
}

for (const key of ["title", "class"] as const) {
  for (const how of ["submitted and held for the connection", "typed and never submitted"] as const) {
    test(`a ${key} ${how} in the tab that holds the copy goes over the one a second tab stored before, as that tab takes the page over (TYP-OPUS-7)`, async () => {
      const w = await opened();
      try {
        w.switchTab();
        w.open();
        await w.answer("ok");
        await w.render();
        w.type(key, true);
        await w.answer("ok");
        await w.render();
        w.switchTab();
        const later = w.type(key, how.startsWith("submitted"));
        if (how.startsWith("submitted")) await w.answer("network");
        else {
          await flush();
          w.kill();
        }
        w.switchTab();
        await w.editHere();
        await w.render();
        assert.deepEqual(w.places(key), ["copy"]);
        await w.settle();
        assert.equal(w.stored[key], later);
      } finally {
        w.end();
      }
    });
  }

  test(`a ${key} stored on a page left before its editor took the copy up takes the older text an earlier tab left typed there out of it (TYP-OPUS-8)`, async () => {
    const w = new World();
    try {
      w.leftBehind([key], true);
      w.tab.loading = true;
      w.open();
      await w.answer("ok");
      const later = w.type(key, true);
      await w.answer("ok");
      assert.equal(w.stored[key], later);
      w.leave();
      w.tab.loading = false;
      await w.settle();
      assert.equal(w.stored[key], later);
      assert.deepEqual([w.writes.length, w.record.kept], [1, []]);
    } finally {
      w.end();
    }
  });
}

test("a title stored without the copy leaves it though it was typed with spaces the server does not keep (TYP-OPUS-8)", async () => {
  const w = await opened();
  try {
    w.store!.dispatch({ type: "type", key: "title", value: "Salt  mere " });
    // A role that changed and came back closed the editor, whose copy keeps the title as typed.
    w.store!.dispatch({ type: "membership", role: "player", archived: false });
    await w.render();
    w.heardArchive();
    w.timers();
    w.leave();
    for (let i = 0; i < 4; i++) await w.answer("ok");
    assert.equal(w.stored.title, "Salt mere");
    assert.deepEqual(w.record, noRecord());
  } finally {
    w.end();
  }
});

for (const key of ["title", "class"] as const) {
  test(`a ${key} held for the connection in the tab with the copy never goes over a later one stored from a second tab`, async () => {
    const w = await opened();
    try {
      w.type(key, true);
      await w.answer("network");
      w.switchTab();
      w.open();
      await w.answer("ok");
      await w.render();
      const later = w.type(key, true);
      await w.answer("ok");
      w.switchTab();
      for (let i = 0; i < 4; i++) {
        w.timers();
        await w.answer("ok");
        await w.render();
      }
      assert.equal(w.stored[key], later);
      assert.equal(w.writes.length, 2);
      assert.deepEqual([w.record.props, w.record.drafts], [null, null]);
      assert.equal(textOf(w.store!.snapshot(), key), later);
    } finally {
      w.end();
    }
  });

  test(`a ${key} stored by the tab that let the copy go leaves the copy of the tab that took it over`, async () => {
    const w = await opened();
    try {
      const [first] = w.tabs;
      const typed = w.type(key, true);
      w.switchTab();
      w.open();
      await w.answer("ok");
      await w.render();
      await w.editHere();
      await w.render();
      // The first tab's answer comes before the second one's write is heard.
      await w.answer("ok", first);
      await w.answer("ok");
      await w.render();
      assert.equal(w.stored[key], typed);
      assert.deepEqual([w.record.props, w.record.drafts], [null, null]);
    } finally {
      w.end();
    }
  });

  for (const submitted of [false, true]) {
    test(`a ${key} ${submitted ? "submitted" : "typed"} as a role changes and comes back stays in its field until it is stored, never the page's older one`, async () => {
      const w = await opened();
      try {
        const typed = w.type(key, submitted)!;
        if (submitted) await w.answer("network");
        w.store!.dispatch({ type: "membership", role: "player", archived: false });
        await w.render();
        // What the screen draws once each step of the store is done: one submitted goes with the copy until its editor
        // takes that up again, a moment later.
        const { store } = w;
        const shown = new Set<string>();
        store!.subscribe(() =>
          queueMicrotask(() => {
            const state = store!.snapshot();
            if (state.view === "ready" && (state.keeps || !submitted)) shown.add(textOf(state, key));
          }),
        );
        w.heardArchive();
        for (let i = 0; i < 4; i++) {
          await w.answer("ok");
          await w.render();
        }
        assert.deepEqual([...shown], [typed]);
        assert.equal(w.stored[key], typed);
      } finally {
        w.end();
      }
    });
  }
}

for (const by of ["that very value", "a later one"] as const) {
  test(`a field the server refused here leaves this screen as it takes the page back, once a second tab stored ${by}: it never goes again over what came since`, async () => {
    const w = await opened();
    try {
      w.type("class", true);
      await w.answer("no_class");
      await w.answer("ok");
      await w.render();
      w.switchTab();
      w.open();
      await w.answer("ok");
      await w.render();
      await w.editHere();
      await w.render();
      if (by === "a later one") w.type("class", true);
      else w.store!.dispatch({ type: "submit", key: "class" });
      for (let i = 0; i < 3; i++) await w.answer("ok");
      const [stored, sent] = [w.stored.class, w.writes.length];
      assert.notEqual(stored, "");
      w.switchTab();
      await w.editHere();
      await w.render();
      assert.equal(w.store!.snapshot().drafts.class, undefined);
      assert.deepEqual([w.record.props, w.record.drafts], [null, null]);
      w.leave();
      await w.settle();
      assert.equal(w.stored.class, stored);
      assert.equal(w.writes.length, sent);
    } finally {
      w.end();
    }
  });
}

for (const key of ["title", "class"] as const) {
  test(`a ${key} of the copy whose write was given up on its way, as a second tab took the page, leaves this tab's field, which follows the page again (TYP-OPUS-10)`, async () => {
    const w = await opened([key]);
    try {
      const [first] = w.tabs;
      const old = textOf(w.store!.snapshot(), key);
      assert.equal(w.store!.snapshot().drafts[key]?.state, "submitted");
      assert.equal(w.requests.filter((r) => r.kind === "write").length, 1);
      w.switchTab();
      w.open();
      await w.answer("ok");
      await w.render();
      await w.editHere();
      await w.render();
      for (let i = 0; i < 2; i++) await w.answer("ok");
      assert.equal(w.stored[key], old);
      const later = w.type(key, true);
      for (let i = 0; i < 2; i++) await w.answer("ok");
      assert.equal(w.stored[key], later);
      w.switchTab();
      w.store!.dispatch({ type: "read" });
      for (let i = 0; i < 2; i++) await w.answer("ok", first);
      assert.equal(w.store!.snapshot().drafts[key], undefined);
      assert.equal(textOf(w.store!.snapshot(), key), later);
    } finally {
      w.end();
    }
  });
}

test("a field waiting behind a save, gone over by a second tab before the next value is typed here, never goes: only that next one does", async () => {
  const w = await opened();
  try {
    const [first] = w.tabs;
    w.addName();
    const older = w.type("class", true);
    w.switchTab();
    w.open();
    await w.answer("ok");
    await w.render();
    w.type("class", true);
    w.switchTab();
    const newest = w.type("class", true);
    await w.render();
    for (let i = 0; i < 4; i++) await w.answer("ok", first);
    assert.equal(w.stored.class, newest);
    assert.ok(!w.writes.some((body) => body.fields?.class === older));
  } finally {
    w.end();
  }
});

test("a field still on its way from this tab, stored by a second tab meanwhile, does not come into the copy again as this tab takes the page back", async () => {
  const w = await opened();
  try {
    w.type("class", true);
    w.switchTab();
    w.open();
    await w.answer("ok");
    await w.render();
    await w.editHere();
    await w.render();
    for (let i = 0; i < 2; i++) await w.answer("ok");
    assert.equal(w.stored.class, "Value 1");
    w.switchTab();
    await w.editHere();
    await w.render();
    assert.equal(w.requests.length, 1);
    assert.deepEqual([w.record.props, w.record.drafts], [null, null]);
  } finally {
    w.end();
  }
});

test("a field waiting in a tab without the copy goes no more once that tab takes the page over from one that typed a later value", async () => {
  const w = await opened();
  try {
    const [holder] = w.tabs;
    w.switchTab();
    w.open();
    await w.answer("ok");
    await w.render();
    // A name's write is out, so the field waits behind it.
    w.addName();
    const older = w.type("class", true);
    w.switchTab();
    const later = w.type("class", true);
    await w.answer("network", holder);
    w.switchTab();
    await w.editHere();
    await w.render();
    for (let i = 0; i < 4; i++) await w.answer("ok");
    assert.equal(w.stored.class, later);
    assert.ok(!w.writes.some((body) => body.fields?.class === older));
  } finally {
    w.end();
  }
});

test("every value of a field waiting in the tab that holds the copy goes no more once a second tab submitted a later one, those before the copy's own included", async () => {
  const w = await opened();
  try {
    const [first] = w.tabs;
    w.addName();
    const before = [w.type("class", true), w.type("class", true)];
    w.switchTab();
    w.open();
    await w.answer("ok");
    await w.render();
    const later = w.type("class", true);
    await w.answer("ok");
    assert.equal(w.stored.class, later);
    w.switchTab();
    for (let i = 0; i < 5; i++) await w.answer("ok", first);
    assert.equal(w.stored.class, later);
    assert.ok(!w.writes.some((body) => before.includes((body.fields?.class ?? null) as string | null)));
  } finally {
    w.end();
  }
});

for (const [key, how] of [["title", "space"], ["class", "no_class"], ["class", "space"]] as const) {
  test(`a ${key} of the copy kept apart with its reason (${how}) leaves its field, which shows the page's own again`, async () => {
    const w = await opened([key]);
    try {
      const typed = w.last.get(key)!.value;
      assert.equal(textOf(w.store!.snapshot(), key), typed);
      const page = w.stored[key];
      await w.answer(how);
      for (let i = 0; i < 2; i++) await w.answer("ok");
      await w.render();
      assert.deepEqual(w.places(key), ["kept"]);
      assert.equal(textOf(w.store!.snapshot(), key), page);
      assert.equal(w.store!.snapshot().drafts[key], undefined);
    } finally {
      w.end();
    }
  });
}
