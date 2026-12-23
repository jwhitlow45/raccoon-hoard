import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import type { BodyJson } from "#shared/editor/check.ts";
import type { Page, PropertiesInput } from "#shared/pages.ts";
import { OTHER_NAMES } from "#shared/pageTypes.ts";
import { ApiError } from "./api.ts";
import type { SaveRequest } from "./autosave.ts";
import { followProps, type PropsCopy } from "./copyProps.ts";
import type { CopyDrafts, CopyProps, KeptField } from "./deviceStore.ts";
import { holdsAsync } from "./deviceTesting.ts";
import { editable, namesOf, supersedeInput, TITLE, unsentDrafts, unsentProperties, withoutStored, wordsShow, type PageState, type Superseded } from "./pageState.ts";
import { carryHeldName, closeStore, drainingStore, PageStore } from "./pageStore.ts";

/*
 * What a person typed into a page's title, fields and Other names, over
 * everything that can happen to the page while its copy is on the device
 * (docs/design/m3-pages.md, section 5.6): saves out and held, answers lost,
 * refused, or landed on the server and heard here only later, the campaign
 * archived and reopened, the page in the trash and back, the page left and
 * opened again, another DM's new name for the page, the DM made a Player
 * and a DM again, and the page deleted for good, in any order, with the editor's lock and copy closed and taken
 * up as `PageEditor.tsx` does. Every value is typed once, so where it is
 * has one answer. Named invariants:
 *
 * - **Somewhere, always**: the last value typed for each key, and each name
 *   added or removed, is on the server, in the copy, or among the kept
 *   values with the words that say why, unless its refusal showed on an
 *   open page.
 * - **On screen with no copy**: a value typed while the page's copy is not
 *   this tab's, as while the editor loads, is on the server, in the copy
 *   once it is, or still in its field, as long as the page takes writes, and
 *   no older value of a copy taken up since goes over it.
 * - **Never in two**: no value is in the copy and kept apart at once, and
 *   one whose answer said stored is in the copy no more. Once every request
 *   is answered, each is in one place alone, but for one stored with its
 *   answer lost, then sent again in a write refused for good, which is kept
 *   apart too, as nothing here knows it was stored.
 * - **Never older over newer**: no write of a key lands after one made from
 *   a value typed later, nor a copy's title over a name another DM gave the
 *   page after it was typed (D-261223-47).
 * - **What must go goes**: once a read says the account is no DM here, or
 *   the page is gone, nothing typed before is in the copy, in the page's
 *   store or in any request made after, a DM again or not.
 */

const PAGE_ID = "0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b";
type Key = "title" | "class" | "factions";
const KEYS: readonly Key[] = ["title", "class", "factions"];

/** How a request is answered: as the server takes it, not at all, stored with its answer lost, a server error, refused for good, or its Class refused as the type no longer has it. */
type How = "ok" | "network" | "lost" | "server" | "space" | "no_class";

type Result = { ok: unknown } | { error: unknown };
type Request = { kind: "read" | "write" | "body"; body?: PropertiesInput; req?: SaveRequest; landed?: Result; resolve: (v: never) => void; reject: (e: unknown) => void };
type Kept = { props: CopyProps | null; drafts: CopyDrafts | null; titles: Record<string, string> | null; kept: KeptField[] };

/** Who the account is on the page now: a DM, a Player the page is shared with, a Player who cannot read it, or nobody, once it is deleted for good. */
type Standing = "dm" | "reader" | "player" | "gone";

function noRecord(): Kept {
  return { props: null, drafts: null, titles: null, kept: [] };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** The number a value was typed as, which rises with each. */
function turn(value: string): number {
  return Number(/\d+$/.exec(value)?.[0] ?? 0);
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

class World {
  // The server.
  readonly stored: Record<Key, string> = { title: "Value 0", class: "", factions: "" };
  names: string[] = [];
  rev = 0;
  archived = false;
  trashed = false;
  standing: Standing = "dm";
  readonly requests: Request[] = [];
  // The device: the page's record, and whether an editor holds the page's lock, its last saves included.
  record: Kept = noRecord();
  closing: Promise<void> | null = null;
  /** Whether a `404` took the record from the copy a closing editor still holds, whose writes then go nowhere. */
  #closingGone = false;
  // The tab.
  store: PageStore | null = null;
  readonly #ended: PageStore[] = [];
  readonly #key = `copy-keeps-${++worlds}`;
  session: { copy: PropsCopy; end: () => void; stop: () => void } | null = null;
  readonly bodies = new Set<Promise<unknown>>();
  #timers: Array<() => void> = [];
  #toldNames: string | null = null;
  #typed = 0;
  #saves = 0;
  // What the person typed last, while this tab kept the copy, and which values an answer said were stored.
  readonly last = new Map<Key, string>();
  readonly named = new Map<string, "added" | "removed">();
  /** What the person typed last with no copy to keep it, on a page this tab still shows. */
  readonly loose = new Map<Key, string>();
  readonly acknowledged = new Set<string>();
  /** The values and names stored by a write whose answer was lost. */
  readonly #unheard = new Set<string>();
  /** The list of names an answer said is stored, until the person edits it or a later write of it fails. */
  #namesStored: string | null = null;
  /** Every value and name typed, and those typed before a read said the person may no longer read them. */
  readonly #words = new Set<string>();
  readonly #mustGo = new Set<string>();
  /** The titles stored here that another DM's name for the page went over, and the names removed since they were stored. */
  readonly #onceStored = new Set<string>();
  /** Every write asked for, in order. */
  readonly writes: PropertiesInput[] = [];

  #ask(request: Omit<Request, "resolve" | "reject">): Promise<never> {
    this.#gone(request.body ?? null, "was sent");
    if (request.body !== undefined) this.writes.push(request.body);
    return new Promise((resolve, reject) => this.requests.push({ ...request, resolve, reject }));
  }

  /** Nothing that had to go is in `where`, but for what the server stores or stored, which a list of names, its base or a title's sends again. */
  #gone(where: unknown, how: string): void {
    const text = JSON.stringify(where);
    const stored = [...Object.values(this.stored), ...this.#onceStored, ...this.names];
    for (const word of this.#mustGo) assert.ok(stored.includes(word) || !text.includes(`"${word}"`), `what must go goes: ${word} ${how}`);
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
      // On an open page the last one wins, over another DM's name for it too.
      const wins = key === "title" && known === undefined && this.stored.title.startsWith("Theirs");
      assert.ok(wins || turn(value) >= turn(this.stored[key]), `never older over newer: ${key} ${value} landed over ${this.stored[key]}`);
      this.stored[key] = value;
    }
    if (body.otherNames !== undefined) {
      for (const name of this.names) if (!body.otherNames.includes(name)) this.#onceStored.add(name);
      this.names = [...body.otherNames];
    }
    const { id, type, title, fields } = this.#page();
    return { ok: { properties: { id, type, title, fields, updatedAt: "" }, links: {} } };
  }

  /** The request out reaches the server, which answers it, but the answer is not here yet. */
  async land(): Promise<void> {
    await flush();
    const request = this.requests[0];
    if (request !== undefined) request.landed ??= this.#take(request);
  }

  async answer(how: How): Promise<void> {
    await flush();
    const request = this.requests.shift();
    if (request === undefined) return;
    if (request.body?.otherNames !== undefined) this.#namesStored = null;
    if (how === "network" || how === "lost") {
      if (how === "lost") request.landed ??= this.#take(request);
      if (request.landed !== undefined && "ok" in request.landed) for (const word of this.#words) if (JSON.stringify(request.body ?? null).includes(`"${word}"`)) this.#unheard.add(word);
      request.reject(new ApiError(0, "network", null));
    } else if (how === "server" && request.landed === undefined) {
      request.reject(new ApiError(500, undefined, null));
    } else if (how === "no_class" && request.landed === undefined && request.body?.fields?.class !== undefined) {
      request.reject(new ApiError(400, "invalid_body", null, { field: "fields.class" }));
    } else {
      const result = request.landed ?? this.#take(request, how === "space");
      if ("error" in result) {
        // A names write refused where its words show goes with them, as a pages field's pick does.
        const state = this.store?.snapshot();
        if (request.body?.otherNames !== undefined && result.error instanceof ApiError && result.error.code === "page_space" && state !== undefined && wordsShow(state)) this.named.clear();
        // The request that met the `404` takes the page's copy with it (`forgetCopies()`).
        if (result.error instanceof ApiError && result.error.code === "not_found") this.#forget();
        request.reject(result.error);
      } else {
        for (const key of KEYS) {
          const value = valueOf((request.body ?? null) as CopyProps | null, key);
          if (value !== undefined) this.acknowledged.add(value);
        }
        if (request.body?.otherNames !== undefined) this.#namesStored = JSON.stringify(request.body.otherNames);
        // An answer made for a reader who is no DM takes the copies of the DMs' pages with it (`forgetDmCopies()`).
        if (request.kind === "read" && (result.ok as Page).audience.readers === undefined) this.#forget();
        request.resolve(result.ok as never);
      }
    }
    await flush();
    if (request.kind === "read" && this.#told()) for (const word of this.#words) this.#mustGo.add(word);
  }

  /** Another DM gives the page a new name. */
  rename(): void {
    this.#onceStored.add(this.stored.title);
    this.stored.title = `Theirs ${++this.#typed}`;
  }

  #isStored(key: Key, value: string): boolean {
    return this.stored[key] === value || (key === "title" && this.#onceStored.has(value));
  }

  /** The device drops the page's record, and the copy an editor holds of it writes nothing more. */
  #forget(): void {
    this.record = noRecord();
    this.session?.end();
    this.#closingGone = true;
    this.last.clear();
    this.loose.clear();
    this.named.clear();
    this.acknowledged.clear();
    this.#namesStored = null;
  }

  /** Whether the screen's last read, one it takes, said the account is no DM here or the page is gone. */
  #told(): boolean {
    const state = this.store?.snapshot();
    return state !== undefined && (state.view === "gone" || (state.view === "ready" && state.server?.audience.readers === undefined));
  }

  open(): void {
    if (this.store !== null) return;
    const store = new PageStore(
      { role: "dm", archived: this.archived },
      {
        transport: {
          read: () => this.#ask({ kind: "read" }),
          write: (body) => this.#ask({ kind: "write", body }),
          retype: () => Promise.reject(new ApiError(400, "invalid_body", null)),
          saveBody: (req) => this.#ask({ kind: "body", req }),
        },
        generation: () => 0,
        schedule: (run) => {
          this.#timers.push(run);
          return () => {
            this.#timers = this.#timers.filter((t) => t !== run);
          };
        },
        signedOut: () => undefined,
        retry: () => undefined,
        superseded: (by) => this.#strip(by),
        stored: (stored) => void Object.assign(this.record, withoutStored(this.record, stored)),
        after: drainingStore(this.#key),
      },
    );
    this.store = store;
    this.#toldNames = null;
    this.#tellNames();
    carryHeldName(this.#key, store);
  }

  leave(): void {
    if (this.store === null) return;
    const store = this.store;
    closeStore(this.#key, store);
    this.#ended.push(store);
    this.#endSession(store);
    this.store = null;
  }

  /** What the person writes while no copy is kept takes the older value out of the record, as the device store strips it. */
  #strip(by: Superseded): void {
    if (this.record.props !== null) this.record.props = supersedeInput(this.record.props, by);
  }

  #endSession(store: PageStore): void {
    const session = this.session;
    if (session === null) return;
    this.session = null;
    this.#closingGone = session.copy.ended();
    const last = [...this.bodies];
    this.closing = (async () => {
      await Promise.allSettled(last);
      await store.propertiesAnswered();
      store.holdUnsent();
      // The copy's last write waits for the storage's lock, and what comes meanwhile goes with it.
      await flush();
      session.end();
      store.keepCopies(null);
      session.stop();
      this.closing = null;
    })();
  }

  #takeUp(store: PageStore): void {
    let ended = false;
    const record = this.record;
    const copy: PropsCopy = {
      props: (props) => void (ended || (record.props = props)),
      drafts: (drafts) => void (ended || (record.drafts = drafts)),
      titles: (titles) => void (ended || (record.titles = titles)),
      keep: (fields) => void (ended || (record.kept = [...record.kept.filter((k) => !fields.some((f) => f.key === k.key)), ...fields])),
      ended: () => ended,
    };
    store.keepCopies({ sending: async () => !ended, current: async () => !ended });
    const { stop } = followProps(store, copy, { props: record.props, drafts: record.drafts, titles: record.titles });
    this.session = { copy, stop, end: () => void (ended = true) };
  }

  /** The names the device's copy holds, as the page's screen tells its store after each change of the record. */
  #tellNames(): void {
    const list = this.record.props?.otherNames ?? null;
    const now = JSON.stringify(list);
    if (this.store === null || this.#toldNames === now) return;
    this.#toldNames = now;
    this.store.dispatch({ type: "deviceNames", list });
  }

  /** What React does after a change: the editor goes once the page takes no writes, and comes once it does and the lock is free. */
  async render(): Promise<void> {
    for (let i = 0; i < 4; i++) {
      await flush();
      this.#tellNames();
      const store = this.store;
      if (store === null) continue;
      const writable = editable(store.snapshot());
      if (this.session !== null && !writable) this.#endSession(store);
      else if (this.session === null && writable && this.closing === null) this.#takeUp(store);
    }
  }

  /** The campaign's list told this tab whether it is archived. */
  heardArchive(): void {
    this.store?.dispatch({ type: "membership", role: this.standing === "dm" ? "dm" : "player", archived: this.archived });
  }

  #state(): PageState | null {
    const state = this.store?.snapshot();
    return state !== undefined && editable(state) ? state : null;
  }

  /** Whether this tab's editor keeps the page's copy now: not before it took the page up, nor once a `404` took the copy. */
  #keeping(state: PageState): boolean {
    return state.keeps && (this.closing !== null || (this.session !== null && !this.session.copy.ended()));
  }

  /** The next value or name typed, each a new one. */
  #word(kind: "Value" | "Name"): string {
    const word = `${kind} ${++this.#typed}`;
    this.#words.add(word);
    return word;
  }

  /** Remembers `value` as the last typed for `key`, unless a `404` took the page's copy and the screen has yet to hear, or its closing editor still holds it. */
  #typedNow(key: Key, value: string, state: PageState): void {
    this.last.delete(key);
    this.loose.delete(key);
    if (this.session?.copy.ended() || (this.closing !== null && this.#closingGone)) return;
    (this.#keeping(state) ? this.last : this.loose).set(key, value);
  }

  type(key: "title" | "class", submit: boolean): string | null {
    const state = this.#state();
    if (state === null) return null;
    const value = this.#word("Value");
    this.store!.dispatch({ type: "type", key, value });
    if (submit) this.store!.dispatch({ type: "submit", key });
    this.#typedNow(key, value, state);
    return value;
  }

  /** A page picked for a pages field, which goes as the field's own control sends it. */
  pick(): void {
    const state = this.#state();
    if (state === null) return;
    const value = this.#word("Value");
    this.store!.nameTarget(value, value);
    this.#typedNow("factions", value, state);
    const store = this.store!;
    store.sendProperties({ fields: { factions: [{ pageId: value }] } }).catch(() => {
      // The field says why under itself, on a page that still shows it.
      this.loose.delete("factions");
      if (wordsShow(store.snapshot()) && this.last.get("factions") === value && valueOf(this.record.props, "factions") !== value) this.last.delete("factions");
    });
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
    if (this.#keeping(state)) this.named.set(name, "removed");
    else this.named.delete(name);
  }

  saveBody(): void {
    if (this.#state() === null || this.session === null) return;
    const doc = { type: "doc", content: [] } as unknown as BodyJson;
    const save = this.store!.saveBody({ baseRev: this.rev, saveId: `save-${++this.#saves}`, doc, newLinks: {} }).catch(() => undefined);
    this.bodies.add(save);
    void save.then(() => this.bodies.delete(save));
  }

  /** An earlier opening of the page left these typed and unsaved in its copy. */
  leftBehind(what: readonly (Key | "name")[]): void {
    const props: CopyProps = {};
    const fields: NonNullable<CopyProps["fields"]> = {};
    for (const key of what) {
      if (key === "name") {
        const name = this.#word("Name");
        props.otherNames = [name];
        props.otherNamesBase = [];
        this.named.set(name, "added");
        continue;
      }
      const value = this.#word("Value");
      if (key === "title") Object.assign(props, { title: value, base: { title: [this.stored.title] } });
      else fields[key] = key === "class" ? value : [{ pageId: value }];
      this.last.set(key, value);
      if (key === "factions") this.record.titles = { factions: value };
    }
    if (Object.keys(fields).length > 0) props.fields = fields;
    if (Object.keys(props).length > 0) this.record.props = props;
  }

  /** The title's pause and the held writes' next try. */
  timers(): void {
    const due = this.#timers;
    this.#timers = [];
    for (const run of due) run();
  }

  /** Where the last value of `key` is now. */
  places(key: Key): string[] {
    const value = this.last.get(key);
    if (value === undefined) return [];
    const copied = valueOf(this.record.props, key) === value || this.record.drafts?.fields?.[key === "title" ? TITLE : key] === value;
    return [...(this.#isStored(key, value) ? ["server"] : []), ...(copied ? ["copy"] : []), ...(this.record.kept.some((k) => k.key === key && k.value === value) ? ["kept"] : [])];
  }

  namePlaces(name: string): string[] {
    const added = this.named.get(name) === "added";
    const { props, kept } = this.record;
    const copied = props?.otherNames !== undefined && props.otherNames.includes(name) === added;
    return [...(this.names.includes(name) === added ? ["server"] : []), ...(copied ? ["copy"] : []), ...(kept.some((k) => (added ? k.value === name : k.removed === name)) ? ["kept"] : [])];
  }

  check(): void {
    const state = this.store?.snapshot();
    this.#gone([this.record, state === undefined ? null : [unsentProperties(state), unsentDrafts(state)]], "is still kept");
    if (this.#state() === null) this.loose.clear();
    for (const [key, value] of this.loose) {
      const shown = JSON.stringify([state!.drafts[key]?.value, state!.sent, state!.queue, state!.held, this.record]);
      assert.ok(this.#isStored(key, value) || shown.includes(`"${value}"`), `on screen with no copy: ${key} ${value} is nowhere`);
    }
    const names = this.record.props?.otherNames;
    assert.ok(names === undefined || JSON.stringify(names) !== this.#namesStored, "never in two: the names were answered as stored and are still in the copy");
    for (const key of KEYS) {
      const value = this.last.get(key);
      if (value === undefined) continue;
      const places = this.places(key);
      assert.ok(places.length > 0, `somewhere, always: ${key} ${value} is nowhere`);
      assert.ok(!(places.includes("copy") && places.includes("kept")), `never in two: ${key} ${value} is in the copy and kept apart`);
    }
    for (const [name, what] of this.named) assert.ok(this.namePlaces(name).length > 0, `somewhere, always: ${name}, ${what}, is nowhere`);
    for (const key of KEYS) {
      const copied = valueOf(this.record.props, key);
      assert.ok(copied === undefined || !this.acknowledged.has(copied), `never in two: ${key} ${copied} was answered as stored and is still in the copy`);
    }
  }

  /** Everything is answered on a page that takes writes, and the page is opened once more, so a refused value goes again. */
  async settle(): Promise<void> {
    if (this.standing === "gone") return;
    this.standing = "dm";
    this.archived = false;
    this.trashed = false;
    for (let opening = 0; opening < 2; opening++) {
      this.open();
      this.heardArchive();
      this.store!.dispatch({ type: "read" });
      for (let i = 0; i < 60; i++) {
        this.timers();
        await this.answer("ok");
        await this.render();
        this.check();
        if (this.requests.length === 0 && this.session !== null && this.closing === null && this.store!.snapshot().held.length === 0) break;
      }
      assert.equal(this.requests.length, 0, "a request stayed out");
      assert.ok(this.session !== null, "the page was never taken up again");
      if (opening === 0) this.leave();
      await this.render();
    }
    for (const [key, value] of this.last) this.#onePlace(value, this.places(key));
    for (const name of this.named.keys()) this.#onePlace(name, this.namePlaces(name));
  }

  #onePlace(word: string, places: readonly string[]): void {
    if (this.#unheard.has(word) && places.join() === "server,kept") return;
    assert.equal(places.length, 1, `never in two: ${word} is in ${places.join(" and ")}`);
  }

  /** The tab goes, so nothing of the test waits. */
  end(): void {
    this.store?.end();
    for (const store of this.#ended) store.end();
  }
}

type Ev =
  | { e: "type"; key: "title" | "class"; submit: boolean }
  | { e: "pick" | "addName" | "removeName" | "body" | "land" | "timers" | "leave" | "open" | "read" | "rename" }
  | { e: "archive" | "trash"; on: boolean; heard: boolean }
  | { e: "standing"; as: Standing; heard: boolean }
  | { e: "answer"; how: How };

const EV: fc.Arbitrary<Ev> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ e: fc.constant("type" as const), key: fc.constantFrom<"title" | "class">("title", "class"), submit: fc.boolean() }) },
  { weight: 5, arbitrary: fc.constantFrom<Ev>({ e: "pick" }, { e: "addName" }, { e: "addName" }, { e: "removeName" }, { e: "body" }) },
  { weight: 3, arbitrary: fc.constantFrom<Ev>({ e: "land" }, { e: "timers" }, { e: "read" }, { e: "rename" }) },
  { weight: 3, arbitrary: fc.constantFrom<Ev>({ e: "leave" }, { e: "open" }, { e: "open" }) },
  { weight: 4, arbitrary: fc.record({ e: fc.constantFrom<"archive" | "trash">("archive", "trash"), on: fc.boolean(), heard: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("standing" as const), as: fc.constantFrom<Standing>("dm", "dm", "reader", "player", "gone"), heard: fc.boolean() }) },
  { weight: 10, arbitrary: fc.record({ e: fc.constant("answer" as const), how: fc.constantFrom<How>("ok", "ok", "ok", "ok", "network", "lost", "server", "space", "no_class") }) },
);

async function step(w: World, ev: Ev): Promise<void> {
  switch (ev.e) {
    case "type":
      w.type(ev.key, ev.submit);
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
      w.rename();
      break;
    case "archive":
      w.archived = ev.on;
      if (ev.heard) w.heardArchive();
      break;
    case "trash":
      w.trashed = ev.on;
      if (ev.heard) w.store?.dispatch({ type: "read" });
      break;
    case "standing":
      // A page deleted for good never comes back.
      if (w.standing !== "gone") w.standing = ev.as;
      if (ev.heard) w.heardArchive();
      if (ev.heard) w.store?.dispatch({ type: "read" });
      break;
    case "answer":
      await w.answer(ev.how);
      break;
  }
  await w.render();
  w.check();
}

/** A page open and taken up, on a device that kept `left` of an earlier opening of it: a title, a field, a pages field's pick, a name. */
async function opened(left: readonly (Key | "name")[] = []): Promise<World> {
  const w = new World();
  w.leftBehind(left);
  w.open();
  await w.answer("ok");
  await w.render();
  assert.ok(w.session !== null);
  return w;
}

test("what a person typed stays on the server, in the copy or kept apart with its reason, in one of them, whatever the page turns into and whenever an answer comes", async () => {
  await holdsAsync(
    fc.asyncProperty(fc.subarray(["title", "class", "factions", "name"] as const), fc.array(EV, { minLength: 5, maxLength: 50 }), async (left, events) => {
      const w = await opened(left);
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
    w.pick();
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
    assert.deepEqual(w.stored, { title: "Value 1", class: "Value 2", factions: "Value 3" });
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
        assert.deepEqual(w.writes.at(-1), { title: "Value 1", base: { title: how.startsWith("refused") ? ["Value 0", "Value 1"] : ["Value 0"] } });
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
      assert.deepEqual(w.record.drafts, { fields: { title: "Value 2" }, base: { title: ["Value 0"] } });
    } finally {
      w.end();
    }
  });
}
