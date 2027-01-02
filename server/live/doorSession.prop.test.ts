import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { initProseMirrorDoc, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import { runSettings } from "#core/testing/property.ts";
import type { BodyJson } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { liveDoc } from "#shared/live/liveDoc.ts";
import { anchorsIn, BODY_FRAGMENT, buildDocument, indexIn } from "../pages/secrets.ts";
import { checkPart, convertPart } from "./bounds.ts";
import { compactedAnchors } from "./compact.ts";
import type { CorrectionPlan } from "./corrections.ts";
import { EditDoor, type EditIn, type MoveIn } from "./door.ts";
import { Executors } from "./executor.ts";
import { docOf, Rooms, type Loaded, type Room, type RoomSecret } from "./rooms.ts";

/**
 * Whole sessions through the edit door (docs/design/m5-coediting.md, Appendix L): three tabs, one of which reads a
 * secret the others do not, edit one room by turns, live and as copies sent after a while offline, each tab behind on
 * its relays at random. They write through y-prosemirror and, as a changed client can, as raw Yjs types it never
 * writes, move secrets at one gap and between two, delete one with and without its part, and meet compactions. One edit
 * alone meets a fresh room, where nothing an earlier edit left behind can trip it: an empty text planted in a quote,
 * which broke the next person's edit, passed every test of one.
 *
 * After each edit, whatever it answered, every type of every document of the room stands where its JSON says, the JSON
 * the door keeps is the one a fresh conversion gives, a copy of each document that took each relay and nothing else is
 * the room's, every anchor is the server's own encoding, and no call threw.
 */

const { seed, runs } = runSettings(process.env);

const CAMPAIGN = "c1";
const PAGE = "p1";
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const [A, B, D, U] = [id(0xa), id(0xb), id(0xd), id(0xaa)];
/** Each document's own two handles, since no two parts of a page share one without a renewal. */
const HANDLES = new Map(["body", A, B, D, U].map((doc, i) => [doc, [id(0xc0 + 2 * i), id(0xc1 + 2 * i)]] as const));
/** What each tab reads: the first two nothing of U. */
const READS = [[A, B, D], [A, B, D], [A, B, D, U]];

type J = { type: string; attrs?: Record<string, unknown>; marks?: J[]; text?: string; content?: J[] };
const text = (words: string): J => ({ type: "text", text: words });
const bold = (words: string): J => ({ ...text(words), marks: [{ type: "bold" }] });
const p = (...content: J[]): J => (content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" });
const mention = (doc: string, i: number): J => ({ type: "pageMention", attrs: { link: HANDLES.get(doc)![i]!, text: "Harbor" } });
const node = (type: string, ...content: J[]): J => ({ type, content });
const nested = (doc: string) => node("bulletList", node("listItem", p(text("one"))), node("listItem", p(text("two")), node("bulletList", node("listItem", p(text("deep"), mention(doc, 1))))));
const NESTED: J[] = [
  node("blockquote", p(bold("ab"), text("quoted"), mention("body", 0)), p(bold("cd"), text("again"))),
  nested("body"),
  { type: "taskList", content: [{ type: "taskItem", attrs: { checked: false }, content: [p(text("task"))] }] },
  node("table", node("tableRow", node("tableHeader", p(text("head"))), node("tableCell", p(text("cell")), p(text("more"))))),
];
const BODY = { type: "doc", content: [p(text("Ferry")), ...NESTED, p(text("Dock"))] } as BodyJson;
const secretOf = (doc: string) => ({ type: "doc", content: [p(text("Vault of "), mention(doc, 0)), nested(doc), p(text("Key"))] }) as BodyJson;

/** mulberry32, a step's own, so a step reads the same whatever the steps before it drew. */
function drawer(from: number): (n: number) => number {
  let state = from >>> 0;
  return (n) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return Math.floor((((x ^ (x >>> 14)) >>> 0) / 2 ** 32) * n);
  };
}
type Draw = ReturnType<typeof drawer>;
const pick = <T>(draw: Draw, from: readonly T[]): T => from[draw(from.length)]!;

/** The origin of a relay as a tab applies it, which tells Yjs's own writes after it apart. */
const RELAY = Symbol("relay");

const fragmentOf = (ydoc: Y.Doc) => ydoc.getXmlFragment(BODY_FRAGMENT);
const historyOf = (room: Room, doc: string) => docOf(room, doc)!.history;

/** A JSON with one change a person makes in it: letters, a cut, a mark, a line put in, taken out or joined, a mention, an item. The top level of the body stays. */
function changed(draw: Draw, doc: string, json: J, depth = 0): J {
  const content = json.content ?? [];
  const inline = json.type === "paragraph" || json.type === "heading";
  if (inline) {
    const i = draw(content.length);
    const at = content[i];
    const kind = draw(6);
    if (at === undefined || kind === 0) return { ...json, content: [...content.slice(0, i), pick(draw, [text("new"), mention(doc, draw(2)), { type: "hardBreak" }]), ...content.slice(i)] };
    if (at.type !== "text" || kind === 1) return content.length > 1 ? { ...json, content: content.filter((_, j) => j !== i) } : json;
    const words = at.text!;
    const cut = draw(words.length + 1);
    const next: J = kind === 2 ? { ...at, marks: (at.marks ?? []).length > 0 ? [] : [{ type: pick(draw, ["bold", "italic"]) }] } : kind === 3 && words.length > 1 ? { ...at, text: words.slice(0, cut) + words.slice(cut + 1) } : { ...at, text: words.slice(0, cut) + pick(draw, ["a", "bc "]) + words.slice(cut) };
    return next.text === "" ? json : { ...json, content: content.map((c, j) => (j === i ? next : c)) };
  }
  if (content.length === 0) return json;
  const i = draw(content.length);
  const free = depth > 0 && ["blockquote", "listItem", "taskItem", "tableCell", "tableHeader"].includes(json.type);
  const kind = draw(8);
  if (free && kind === 0) return { ...json, content: [...content.slice(0, i + 1), p(text("line")), ...content.slice(i + 1)] };
  if (depth > 0 && kind === 1 && content.length > 1 && json.type !== "tableRow") return { ...json, content: content.filter((_, j) => j !== i || (json.type.endsWith("Item") && j === 0)) };
  const [one, two] = [content[i]!, content[i + 1]];
  if (free && kind === 2 && one.type === "paragraph" && two?.type === "paragraph") return { ...json, content: [...content.slice(0, i), p(...(one.content ?? []), ...(two.content ?? [])), ...content.slice(i + 2)] };
  if (json.type.endsWith("List") && kind === 3) return { ...json, content: [...content, structuredClone(one)] };
  return { ...json, content: content.map((c, j) => (j === i ? changed(draw, doc, c, depth + 1) : c)) };
}

/** Every element and text under a fragment, the fragment first, or only what stands under its top level for the body, whose top-level blocks the room stores first. */
function typesOf(fragment: Y.XmlFragment, top: boolean): Array<Y.XmlFragment | Y.XmlElement | Y.XmlText> {
  const out: Array<Y.XmlFragment | Y.XmlElement | Y.XmlText> = top ? [fragment] : [];
  const visit = (type: Y.XmlFragment | Y.XmlElement) => {
    for (const child of type.toArray() as Array<Y.XmlElement | Y.XmlText>) {
      out.push(child);
      if (child instanceof Y.XmlElement) visit(child);
    }
  };
  visit(fragment);
  return out;
}

const NAMES = Object.keys(editorSchema.nodes).filter((name) => !["doc", "text", "secret"].includes(name));

/** One change y-prosemirror never writes: any element anywhere, texts beside each other, empty ones, letters, marks and deletions. */
function raw(draw: Draw, fragment: Y.XmlFragment, top: boolean): void {
  const at = pick(draw, typesOf(fragment, top));
  const words = () => pick(draw, ["", "q", "zz"]);
  if (at instanceof Y.XmlText) {
    const from = draw(at.length + 1);
    if (draw(3) > 0 || at.length === 0) at.insert(from, pick(draw, ["x", "yz"]));
    else if (draw(2) === 0) at.delete(Math.min(from, at.length - 1), 1);
    else at.format(0, at.length, { [pick(draw, ["bold", "italic"])]: pick(draw, [{}, null]) });
    return;
  }
  const inline = at instanceof Y.XmlElement && editorSchema.nodes[at.nodeName]!.inlineContent;
  const spot = draw(at.length + 1);
  const line = () => {
    const el = new Y.XmlElement("paragraph");
    el.insert(0, [new Y.XmlText(words()), new Y.XmlText(words())]);
    return el;
  };
  const kind = draw(10);
  if (kind === 0) at.insert(spot, [new Y.XmlElement(pick(draw, NAMES))]);
  // A text outside inline content, as the walk refuses it, now and then.
  else if (kind === 1 || (inline && kind < 7)) at.insert(spot, [new Y.XmlText(words())]);
  else if (kind === 2 && at.length > 1) at.delete(Math.min(spot, at.length - 1), 1);
  else if (!inline) at.insert(spot, [line()]);
}

/** Where a room's types do not stand as its JSON says, by name and order, each line by its letters and elements in order, or null. */
function unlike(type: Y.XmlFragment | Y.XmlElement, json: J, path: string): string | null {
  const children = type.toArray() as Array<Y.XmlElement | Y.XmlText>;
  const content = json.content ?? [];
  if (editorSchema.nodes[json.type]!.inlineContent) {
    const held = children.map((c) => (c instanceof Y.XmlText ? c.toDelta().map((d: { insert: string }) => d.insert).join("") : `<${c.nodeName}>`)).join("");
    const said = content.map((c) => (c.type === "text" ? c.text! : `<${c.type}>`)).join("");
    return held === said ? null : `${path}: ${held} in Yjs and ${said} in the JSON`;
  }
  const names = children.map((c) => (c instanceof Y.XmlElement ? c.nodeName : "text"));
  if (names.join() !== content.map((c) => c.type).join()) return `${path}: ${names.join()} in Yjs and ${content.map((c) => c.type).join()} in the JSON`;
  for (const [i, c] of children.entries()) {
    const found = unlike(c as Y.XmlElement, content[i]!, `${path}/${i}`);
    if (found !== null) return found;
  }
  return null;
}

/** What a tab is told: a relay's updates, a document built again, or a secret gone. */
type Heard = { doc: string; history: string; updates: Uint8Array[]; whole: boolean } | { gone: string };
/**
 * A document as a tab holds it, with what it changed that no edit carried yet and the snapshot from before it. `offline`
 * changes go as a copy's edit. Without it they are what Yjs wrote as a relay went in, the marks its cleanup took out
 * beside the tab's own, which a tab keeps as a change like any other and sends with its next.
 */
type Held = { ydoc: Y.Doc; history: string; unsent: { base: Uint8Array; updates: Uint8Array[]; offline: boolean } | null };
type Tab = { from: number; sub: number; last: number; seen: number; reads: Set<string>; docs: Map<string, Held>; queue: Array<{ no: number; heard: Heard[] }> };

/** What the sessions met, so a change that refuses most edits, or no longer makes one kind, fails here and not in silence. */
const tally = { sent: 0, live: 0, copies: 0, moves: 0, deleted: 0, compacted: 0, raw: 0, refused: {} as Record<string, number> };

class Session {
  readonly rooms: Rooms;
  readonly room: Room;
  readonly door: EditDoor;
  readonly tabs: Tab[] = [];
  /** A copy of each document that took the relays and nothing else. */
  readonly mirrors = new Map<string, Y.Doc>();
  readonly errors: string[] = [];
  #clients = 1_000;
  #subs = 0;
  #histories = 0;

  private constructor(rooms: Rooms, room: Room) {
    this.rooms = rooms;
    this.room = room;
    this.door = new EditDoor({ rooms, log: { error: (_f, msg) => this.errors.push(msg) } });
    for (const doc of ["body", ...room.secrets.keys()]) this.mirrors.set(doc, this.#copy(doc));
    for (const [i, reads] of READS.entries()) {
      this.tabs.push({ from: i + 1, sub: 0, last: 0, seen: 0, reads: new Set(reads), docs: new Map(), queue: [] });
      this.reopen(this.tabs[i]!);
    }
  }

  static async open(): Promise<Session> {
    const rooms = new Rooms({
      load: async (campaign, _a, page): Promise<Loaded> => {
        const ydoc = buildDocument(BODY, 2 ** 28 + 1);
        const stand: Array<[string, number, number]> = [[A, 1, 0], [U, 1, 1], [B, 1, 2], [D, 2, 0]];
        const secrets = new Map(stand.map(([id, at, place], i): [string, RoomSecret] => {
          const secret = buildDocument(secretOf(id), 2 ** 28 + 2 + i);
          return [id, { ydoc: secret, history: `h-${id}`, storedSv: Y.encodeStateVector(secret), anchor: anchorsIn(ydoc, [{ id, at }]).get(id)!, place }];
        }));
        return { room: { campaign, page, loader: "a1", client: 2 ** 28 + 900, owner: null, body: { ydoc, history: "h-body", storedSv: Y.encodeStateVector(ydoc) }, secrets, handles: new Map(), deleted: new Set() }, changed: new Set(), rev: 1 };
      },
      executors: new Executors(),
      log: { warn: () => undefined, error: () => undefined },
    });
    const loaded = await rooms.open(CAMPAIGN, "a1", PAGE);
    assert.ok("room" in loaded);
    return new Session(rooms, loaded.room);
  }

  #copy(doc: string, client?: number): Y.Doc {
    const ydoc = liveDoc({ gc: true });
    if (client !== undefined) ydoc.clientID = client;
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(docOf(this.room, doc)!.ydoc));
    return ydoc;
  }

  /** The tab opens the page again under a subscription of its own and takes the room's documents whole, its unsent changes gone. */
  reopen(tab: Tab): void {
    this.#subscribe(tab);
    tab.docs = new Map(["body", ...tab.reads].filter((doc) => docOf(this.room, doc) !== undefined).map((doc) => [doc, { ydoc: this.#copy(doc, ++this.#clients), history: historyOf(this.room, doc), unsent: null }]));
  }

  #subscribe(tab: Tab): void {
    if (tab.sub > 0) this.door.leave(CAMPAIGN, PAGE, tab.sub);
    Object.assign(tab, { sub: ++this.#subs, last: 0, seen: 0, queue: [], reads: new Set([...tab.reads].filter((id) => this.room.secrets.has(id))) });
    this.door.meet(CAMPAIGN, PAGE, tab.sub, 0);
  }

  /** The tab takes the next of its relays, its unsent changes lost where their document was built again. */
  hear(tab: Tab): void {
    const next = tab.queue.shift();
    if (next === undefined) return;
    tab.seen = Math.max(tab.seen, next.no);
    for (const heard of next.heard) {
      if ("gone" in heard) {
        tab.reads.delete(heard.gone);
        tab.docs.delete(heard.gone);
        continue;
      }
      if (heard.whole) {
        const ydoc = liveDoc({ gc: true });
        ydoc.clientID = ++this.#clients;
        tab.docs.set(heard.doc, { ydoc, history: heard.history, unsent: null });
      }
      const held = tab.docs.get(heard.doc)!;
      for (const update of heard.updates) {
        const before = Y.encodeSnapshot(Y.snapshot(held.ydoc));
        const own = (written: Uint8Array, origin: unknown) => {
          if (origin !== RELAY) (held.unsent ??= { base: before, updates: [], offline: false }).updates.push(written);
        };
        held.ydoc.on("update", own);
        Y.applyUpdate(held.ydoc, update, RELAY);
        held.ydoc.off("update", own);
      }
    }
  }

  /** Each subscription's number for a relay of `docs`, its last for an edit that changes nothing. */
  #numbers(docs: readonly string[], nothing: boolean): Array<[number, number]> {
    return this.tabs.filter((t) => docs.some((doc) => doc === "body" || t.reads.has(doc))).map((t) => [t.sub, nothing ? t.last : ++t.last]);
  }

  #tell(heard: readonly Heard[]): void {
    for (const t of this.tabs) {
      const mine = heard.filter((h) => "gone" in h || h.doc === "body" || t.reads.has(h.doc));
      if (mine.length > 0) t.queue.push({ no: t.last, heard: mine });
    }
    for (const h of heard) {
      if ("gone" in h) this.mirrors.delete(h.gone);
      else if (h.whole) this.mirrors.set(h.doc, this.#copy(h.doc));
      else for (const update of h.updates) Y.applyUpdate(this.mirrors.get(h.doc)!, update);
    }
  }

  /** One edit through the door, with the labels the server has of some of the page's handles, answering how it ended. */
  async send(draw: Draw, tab: Tab, sent: Partial<EditIn> & Pick<EditIn, "by">): Promise<{ how: string; moved?: string[] }> {
    const e: EditIn = { sub: tab.sub, from: tab.from, typed: draw(2) === 0, parts: [], add: [], delete: [], move: [], order: [], reads: tab.reads, ...sent };
    tally.sent++;
    const checked = await this.door.check(CAMPAIGN, PAGE, e);
    if (!checked.ok) return { how: "refused" in checked ? `${checked.refused.why}${"waiting" in checked.refused ? " waiting" : ""}` : "rebuild" in checked ? "rebuild" : "gone" };
    // A secret the edit leaves can take a correction too, as a renewal's does, through a scratch of its own.
    const beside = draw(4) === 0 ? checked.order.filter((doc) => checked.unchanged.has(doc) && doc !== "body").slice(0, 1) : [];
    const plans = new Map([...checked.changed.map((c) => c.doc), ...beside].map((doc): [string, CorrectionPlan] => [doc, { labels: new Map(HANDLES.get(doc)!.filter(() => draw(8) > 0).map((handle) => [handle, pick(draw, ["Harbor", "Long Keep"])])) }]));
    const finished = await this.door.finish(checked.ticket, { plans, readers: new Map() });
    if (!finished.ok) return { how: "refused" in finished ? `${finished.refused.why}${"waiting" in finished.refused ? " waiting" : ""}` : "gone" };
    for (const handle of finished.removed.handles) assert.ok(checked.changed.some((c) => HANDLES.get(c.doc)!.includes(handle)), "only what went from the edit's own parts");
    if (finished.first) {
      // The store before the take comes with a later topic: a delete is played by what its store leaves, and any other
      // edit of this kind, as one whose merge took a top-level block of the body, goes no further.
      this.door.drop(checked.ticket);
      if (finished.action?.deletes.length !== 1 || e.parts.some((part) => part.doc !== e.delete[0])) return { how: "stored first" };
      const gone = e.delete[0]!;
      this.room.secrets.get(gone)!.ydoc.destroy();
      this.room.secrets.delete(gone);
      this.room.deleted.add(gone);
      this.#numbers([gone], false);
      this.#tell([{ gone }]);
      tally.deleted++;
      return { how: "deleted" };
    }
    const docs = [...new Set([...plans.keys(), ...(e.move.length > 0 ? ["body"] : [])])];
    const numbers = this.#numbers(docs, finished.nothing);
    const taken = await this.door.take(checked.ticket, numbers, numbers);
    if (!taken.ok) return { how: "refused" in taken ? taken.refused.why : "gone" };
    if (!finished.nothing) this.#tell(taken.emitted.map(({ doc, updates }) => ({ doc, history: historyOf(this.room, doc), updates, whole: false })));
    return { how: "taken", moved: taken.moved.map((m) => m.id) };
  }

  /** A compaction's swap, by hand, of the body with every anchor or of a secret, told to each holder. */
  compact(doc: string): void {
    const held = docOf(this.room, doc);
    if (held === undefined) return;
    const old = held.ydoc;
    const built = buildDocument(this.jsonOf(doc) as BodyJson, 2 ** 28 + 1_000 + ++this.#histories);
    if (doc === "body") for (const [id, anchor] of compactedAnchors(old, built, new Map([...this.room.secrets].map(([id, s]) => [id, s.anchor])))) this.room.secrets.get(id)!.anchor = anchor;
    Object.assign(held, { ydoc: built, history: `h-${doc}-${this.#histories}`, built: true });
    delete held.count;
    old.destroy();
    this.#numbers([doc], true);
    this.#tell([{ doc, history: held.history, updates: [Y.encodeStateAsUpdate(built)], whole: true }]);
    tally.compacted++;
  }

  jsonOf(doc: string): J {
    const { ydoc } = docOf(this.room, doc)!;
    const converted = convertPart({ ydoc, fragment: fragmentOf(ydoc) }, null);
    assert.ok(converted !== null);
    const checked = checkPart(converted.json, doc === "body", { bytes: Number.MAX_SAFE_INTEGER, reach: Number.MAX_SAFE_INTEGER }, null);
    assert.ok(checked.ok, JSON.stringify(checked));
    return checked.json as J;
  }

  /** The secrets a tab reads in the order the room gives its viewer, each with its gap. */
  view(reads: ReadonlySet<string>): Array<{ id: string; at: number }> {
    return [...this.room.secrets]
      .filter(([id]) => reads.has(id))
      .map(([id, s]) => ({ id, at: indexIn(this.room.body.ydoc, s.anchor)!, place: s.place }))
      .sort((a, b) => a.at - b.at || a.place - b.place || (a.id < b.id ? -1 : 1))
      .map(({ id, at }) => ({ id, at }));
  }

  /** What holds after every edit, whatever it answered. */
  holds(): void {
    for (const doc of ["body", ...this.room.secrets.keys()]) {
      const { ydoc } = docOf(this.room, doc)!;
      const before = Y.snapshot(ydoc);
      const json = this.jsonOf(doc);
      assert.ok(Y.equalSnapshots(before, Y.snapshot(ydoc)), "the conversion of a room's document writes nothing");
      assert.equal(unlike(fragmentOf(ydoc), json, doc), null);
      const kept = this.door.measuredOf(CAMPAIGN, PAGE, doc);
      if (kept !== null) assert.deepEqual(kept, json, "the JSON the door keeps");
      const mirror = this.mirrors.get(doc)!;
      assert.ok(Y.equalSnapshots(Y.snapshot(mirror), before), "a copy that took every relay holds what the room holds");
      assert.equal(fragmentOf(mirror).toString(), fragmentOf(ydoc).toString());
    }
    for (const s of this.room.secrets.values()) assert.deepEqual(Y.encodeRelativePosition(Y.decodeRelativePosition(s.anchor)), s.anchor, "the server's own encoding");
    assert.equal(this.door.held, 0, "no ticket left");
    assert.deepEqual(this.errors, []);
  }
}

/** What a tab changes in one document, as the updates its own changes emitted. */
function writes(draw: Draw, held: Held, doc: string): Uint8Array[] {
  const updates: Uint8Array[] = [];
  const emitted = (update: Uint8Array) => void updates.push(update);
  const fragment = fragmentOf(held.ydoc);
  held.ydoc.on("update", emitted);
  try {
    if (draw(4) === 0) {
      for (let i = draw(2); i >= 0; i--) raw(draw, fragment, doc !== "body");
      tally.raw++;
    } else {
      // As the editor draws the page before a person changes it, which deletes what the schema refuses.
      const { doc: page, meta } = initProseMirrorDoc(fragment, editorSchema);
      const next = editorSchema.nodeFromJSON(changed(draw, doc, page.toJSON() as J));
      updateYFragment(held.ydoc, fragment, next, meta);
    }
  } finally {
    held.ydoc.off("update", emitted);
  }
  return updates;
}

const merged = (updates: readonly Uint8Array[]) => (updates.length === 0 ? Uint8Array.of(0, 0) : Y.mergeUpdates([...updates]));

/** What a copy's edit says of a document: its base, and what its own changes deleted under the clients that wrote them. */
function saysOf(held: Held): { base: Uint8Array; own: Uint8Array; update: Uint8Array } {
  const updates = held.unsent?.updates ?? [];
  const deleted = Y.mergeDeleteSets(updates.map((u) => Y.decodeUpdate(u).ds));
  return { base: held.unsent?.base ?? Y.encodeSnapshot(Y.snapshot(held.ydoc)), own: Y.encodeSnapshot(Y.createSnapshot(deleted, new Map([[held.ydoc.clientID, 0]]))), update: merged(updates) };
}

type Step = { kind: "live" | "offline" | "copy" | "move" | "hear" | "compact" | "delete"; tab: number; salt: number };
const stepArb: fc.Arbitrary<Step> = fc.record({
  kind: fc.oneof(
    { weight: 8, arbitrary: fc.constant("live" as const) },
    { weight: 5, arbitrary: fc.constant("offline" as const) },
    { weight: 4, arbitrary: fc.constant("copy" as const) },
    { weight: 4, arbitrary: fc.constant("move" as const) },
    { weight: 3, arbitrary: fc.constant("hear" as const) },
    { weight: 1, arbitrary: fc.constant("compact" as const) },
    { weight: 1, arbitrary: fc.constant("delete" as const) },
  ),
  tab: fc.nat(2),
  salt: fc.nat(),
});

async function play(s: Session, step: Step): Promise<void> {
  const draw = drawer(step.salt);
  const tab = s.tabs[step.tab]!;
  const live = (): EditIn["by"] => ({ live: { seen: tab.seen, last: tab.last, own: new Map() } });
  const ended = (how: string) => {
    if (how === "taken" || how === "deleted") return;
    tally.refused[how] = (tally.refused[how] ?? 0) + 1;
    // Every other answer leaves the tab with words the room does not hold, so it opens the page again.
    s.reopen(tab);
  };
  if (step.kind === "hear") {
    for (let i = draw(4); i >= 0; i--) s.hear(tab);
  } else if (step.kind === "compact") {
    s.compact(pick(draw, ["body", ...s.room.secrets.keys()]));
  } else if (step.kind === "live" || step.kind === "offline") {
    const doc = draw(3) === 0 ? pick(draw, [...tab.docs.keys()]) : "body";
    const held = tab.docs.get(doc)!;
    if (step.kind === "offline") {
      held.unsent ??= { base: Y.encodeSnapshot(Y.snapshot(held.ydoc)), updates: [], offline: true };
      held.unsent.offline = true;
      held.unsent.updates.push(...writes(draw, held, doc));
      return;
    }
    // What a tab changed offline goes first, as a copy's edit.
    if (held.unsent?.offline === true) return;
    const update = merged([...(held.unsent?.updates ?? []), ...writes(draw, held, doc)]);
    held.unsent = null;
    const { how } = await s.send(draw, tab, { by: live(), parts: [{ doc, history: held.history, update }] });
    if (how === "taken") tally.live++;
    ended(how);
  } else if (step.kind === "copy") {
    const docs = [...tab.docs].filter(([, held]) => held.unsent !== null);
    if (docs.length === 0) return;
    const says = new Map(docs.map(([doc, held]) => [doc, saysOf(held)]));
    const { how } = await s.send(draw, tab, {
      by: { copy: { rev: 1, base: new Map([...says].map(([doc, x]) => [doc, x.base])), own: new Map([...says].map(([doc, x]) => [doc, x.own])) } },
      parts: docs.map(([doc, held]) => ({ doc, history: held.history, update: says.get(doc)!.update })),
    });
    for (const [, held] of docs) held.unsent = null;
    if (how === "taken") tally.copies++;
    ended(how);
  } else if (step.kind === "move") {
    await move(s, tab, draw, live(), ended);
  } else if (step.kind === "delete") {
    const doc = pick(draw, [...tab.reads]);
    const held = tab.docs.get(doc);
    if (held === undefined) return;
    const says = saysOf(held);
    const withPart = draw(3) > 0;
    const copy = draw(2) === 0 || held.unsent !== null;
    const by: EditIn["by"] = copy ? { copy: { rev: 1, base: new Map([[doc, says.base]]), own: new Map([[doc, says.own]]) } } : live();
    const stood = s.room.secrets.has(doc);
    const { how } = await s.send(draw, tab, { by, delete: [doc], parts: withPart ? [{ doc, history: held.history, update: Uint8Array.of(0, 0) }] : [] });
    if (!stood) assert.equal(how, "taken", "a delete of a secret deleted already changes nothing");
    else if (copy && !withPart) assert.equal(how, "invalid", "a copy's delete with no part");
    ended(how);
  }
}

/** The tab drags one of the secrets it reads, or several, to other places, and the room shows it what it asked for, with U where it stood. */
async function move(s: Session, tab: Tab, draw: Draw, by: EditIn["by"], ended: (how: string) => void): Promise<void> {
  const view = s.view(tab.reads);
  if (view.length === 0) return;
  const wanted = view.map((v) => ({ ...v }));
  for (let i = draw(3); i >= 0; i--) {
    const [one] = wanted.splice(draw(wanted.length), 1);
    wanted.splice(draw(wanted.length + 1), 0, { id: one!.id, at: 1 + draw(2) });
  }
  wanted.sort((a, b) => a.at - b.at);
  const gaps = new Map(wanted.map((w) => [w.id, w.at]));
  const stand = view.map((v) => ({ id: v.id, at: gaps.get(v.id)! })).sort((a, b) => a.at - b.at);
  const named = wanted.filter((w, i) => view.find((v) => v.id === w.id)!.at !== w.at || stand[i]!.id !== w.id);
  const anchors = anchorsIn(s.room.body.ydoc, wanted.map((w) => ({ id: w.id, at: w.at })));
  const unread = s.view(new Set([U])).filter(() => !tab.reads.has(U));
  const moves: MoveIn[] = named.map(({ id }) => ({ id, anchor: Uint8Array.from([...anchors.get(id)!, ...(draw(2) === 0 ? [7, 7, 7] : [])]) }));
  const order = [...(draw(2) === 0 && !tab.reads.has(U) ? [U] : []), ...wanted.map((w) => w.id)];
  const { how, moved } = await s.send(draw, tab, { by, move: moves, order });
  if (how === "taken") {
    if (!tab.reads.has(U)) assert.deepEqual(s.view(tab.reads), wanted, "the page the tab arranged");
    assert.equal(moved!.length > 0, named.length > 0);
    if (unread.length > 0) assert.deepEqual(s.view(new Set([U])), unread, "a secret the tab does not read stays at its gap");
    tally.moves++;
  }
  ended(how);
}

test("sessions of live edits, copies, moves, deletes and compactions leave each of the room's documents as its JSON says, as the door keeps it and as each tab that took its relays holds it", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(stepArb, { minLength: 10, maxLength: 40, size: "max" }), async (steps) => {
      const s = await Session.open();
      try {
        for (const step of steps) {
          const before = tally.sent;
          await play(s, step);
          if (tally.sent > before || step.kind === "compact") s.holds();
        }
        // Each tab takes the rest of its relays, and one with nothing unsent then holds what the room holds.
        for (const tab of s.tabs) {
          while (tab.queue.length > 0) s.hear(tab);
          for (const [doc, held] of tab.docs) if (held.unsent === null) assert.equal(fragmentOf(held.ydoc).toString(), fragmentOf(docOf(s.room, doc)!.ydoc).toString(), `tab ${tab.from}'s ${doc}`);
        }
      } finally {
        await s.rooms.stop();
      }
    }),
    { seed, numRuns: runs ?? 100 },
  );
  const took = tally.live + tally.copies + tally.moves + tally.deleted;
  assert.ok(took * 4 > tally.sent * 3, `most edits pass the door: ${JSON.stringify(tally)}`);
  if (runs === undefined) for (const kind of ["live", "copies", "moves", "deleted", "compacted", "raw"] as const) assert.ok(tally[kind] > 0, `${kind}: ${JSON.stringify(tally)}`);
});
