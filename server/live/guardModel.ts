import { Fragment, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { canJoin, Transform } from "@tiptap/pm/transform";
import { initProseMirrorDoc, prosemirrorToYXmlFragment, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import { editorSchema } from "#shared/editor/schema.ts";
import { type DeleteSet, secretAction, type SecretAction } from "#shared/live/secretAction.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { actionDocs, checkCopy, type DocMark, GuardRecords, markAfter, readMark, tookDocs } from "./guard.ts";
import { collect, makeScratch, ROOM_ORIGIN, sameAsRoom, type Scratch } from "./scratch.ts";
import { takeEdit } from "./take.ts";

/*
 * A model of real tabs editing one DM's page through a room, for the tests
 * of the merge-loss guard alone (docs/design/m5-coediting.md, section 5.5,
 * Appendices K and L, D-261225-33). Each tab writes its documents through
 * y-prosemirror's `updateYFragment` as the binding does, keeps its changes
 * with their stamps until an `accepted` takes them, undoes with Yjs's own
 * manager, and sends its changes again as a copy's edit after a waiting
 * `stale` or a lost socket. The room builds each edit's scratch, finds a
 * secret action with the server's own test, asks the guard, and applies
 * and relays what passes. Messages wait in queues the caller moves one at
 * a time, so any order of arrival can be played.
 *
 * Every word is one character no other word uses, so a word stays itself
 * however y-prosemirror rewrites a text. After each change the room takes,
 * no word in a secret may stand in the body unless a tab copied it.
 */

/** The room's own client, as each scratch writes. */
export const ROOM_CLIENT = 2 ** 30;
/** The client that wrote the page before any tab opened it. */
const SEED_CLIENT = 7;

const LOCAL = Symbol("local");
const ACTION = Symbol("action");
const REMOTE = Symbol("remote");

export type Answer = "pass" | "waiting" | "stale";

/** One document of an edit as the guard reads it, before its scratch is collected. */
export type GuardPart = {
  doc: string;
  update: Uint8Array;
  scratch: Scratch;
  /** The room's document, or null for a secret the edit adds. */
  room: Y.Doc | null;
  /** A copy's `base` and `own`, null for a live edit. */
  base: Y.Snapshot | null;
  own: DeleteSet | null;
  /** The clients a copy names as its own, which the wire carries in `own`'s state vector, null for a live edit. */
  mine: ReadonlySet<number> | null;
  /** The edit's own deletions: a live edit's delete set, or a copy's `own`. */
  deletions: DeleteSet;
  secretRev: number;
  mark: DocMark | null;
  /** Whether the edit adds structs to the document. */
  gains: boolean;
  /** Whether the edit carries `typed`. */
  typed: boolean;
};

/** What the room gives the guard for one edit. */
export type GuardInput = {
  copy: boolean;
  from: number;
  sub: number;
  seen: number;
  last: number;
  rev: number;
  parts: GuardPart[];
  action: SecretAction | null;
};

/** A guard as the model's room uses it, over whatever records it keeps. */
export type ModelGuard = {
  meet(sub: number, last: number): void;
  leave(sub: number): void;
  /** The answer, and how to keep the relay's record once the room has applied it, with whether the room wrote into its scratch. */
  check(input: GuardInput): { answer: Answer; commit(numbers: ReadonlyArray<readonly [number, number]>, roomWrote: boolean): void };
  /** What an applied edit does to its document's mark, or null for a guard that keeps none. */
  marks: ((part: GuardPart, from: number, seen: number, sub: number) => "set" | "move" | null) | null;
};

export type GuardFactory = (now: () => number) => ModelGuard;

/** The guard of D-261225-33: records by document for a live edit, `checkCopy()` by items for a copy's, and the mark. */
export const newGuard: GuardFactory = (now) => {
  const records = new GuardRecords(now);
  return {
    meet: (sub, last) => records.meet(sub, last),
    leave: (sub) => records.leave(sub),
    marks: (p, from, seen, sub) =>
      markAfter(readMark({ room: p.room!, deletions: p.deletions, sawMark: p.mark === null || records.saw(sub, from, seen, p.mark.relay.get(sub) ?? 0), update: p.update, base: p.base, mark: p.mark, typed: p.typed }, null)),
    check(input) {
      const took = tookDocs(input.action);
      const changed = input.parts.filter((p) => p.room !== null && !sameAsRoom(p.room, p.scratch)).map((p) => p.doc);
      const answer: Answer = input.copy
        ? checkCopy(
            input.parts.filter((p) => p.room !== null).map((p) => ({ doc: p.doc, room: p.room!, update: p.update, base: p.base!, own: p.own!, mine: p.mine!, secretRev: p.secretRev, mark: p.mark, gains: p.gains, typed: p.typed })),
            input.rev,
            input.action === null ? null : actionDocs(input.action),
            null,
          )
        : records.checkLive({ sub: input.sub, seen: input.seen, last: input.last, from: input.from, docs: input.parts.map((p) => p.doc), took });
      return { answer, commit: (numbers, roomWrote) => records.record({ from: roomWrote ? 0 : input.from, numbers, changed, took }) };
    },
  };
};

/** An update that changes nothing, a deleted secret's part. */
const NOTHING = new Uint8Array([0, 0]);

type Change = {
  id: number;
  /**
   * Each document's update, `pre` and `own`. A reload puts the device
   * copy's difference in place of the updates, keeping in `wrote` the IDs
   * each change wrote, so the tab still knows which ones the room holds.
   */
  docs: Map<string, { update: Uint8Array; pre: Y.Snapshot; own: DeleteSet; wrote?: Array<[number, number, number]> }>;
  stamp: number;
  rev: number;
  action: { added: Map<string, Uint8Array>; deleted: string[] } | null;
  sent: boolean;
  copy: boolean;
  /** Whether the change came from typing one word, deleting inside a block, or Enter that moves no words (ruling 32). */
  typed: boolean;
};

type EditMsg = {
  t: "edit";
  n: number;
  sub: number;
  copy: boolean;
  seen: number;
  rev: number;
  /** A copy's part names the clients its changes wrote, as the wire does in `own`'s state vector (EDIT-OPUS-32). */
  parts: Array<{ doc: string; update: Uint8Array; base: Y.Snapshot | null; own: DeleteSet | null; mine?: ReadonlySet<number> }>;
  added: Array<{ id: string; state: Uint8Array }>;
  deleted: string[];
  changes: number[];
  /** Present, as on the wire, only when every change in the edit is typed. */
  typed?: true;
};
type ToRoom = EditMsg | { t: "open"; fresh: boolean };
type ToTab =
  | { t: "relay"; no: number; parts: Array<{ doc: string; update: Uint8Array }>; added: Array<{ id: string; state: Uint8Array }>; deleted: string[]; rev: number | null; took: string[] }
  | { t: "accepted" | "waiting" | "stale"; n: number }
  | { t: "opened"; sub: number; last: number; rev: number; states: Map<string, Uint8Array>; deleted: string[] };

/**
 * What a tab cut or copied, with the revision it knew then: pasted after a secret action it learned of since, the
 * words are the person's copy. A cut keeps the tab that made it and its change, and whether a refusal dropped that
 * change.
 */
type Clipboard = { chars: string; cut: boolean; pasted: number; doc: string; rev: number; tab: Tab; change: number; refused: boolean };

/** A device, whose one clipboard every tab on it cuts to and pastes from, a reloaded tab too (EDIT-OPUS-11). */
type Device = { clipboard: Clipboard | null };

/** One entry of the kept text: a top-level block as it read, by its item's ID, `client:clock` (EDIT-OPUS-43). */
type KeptText = { block: string; text: string };

class Tab {
  /** Its place in the world, for the log. */
  readonly id: number;
  /** The key the room knows it by, which a reload draws anew, as a browser tab draws a new one. */
  key: number;
  readonly device: Device;
  serial = 0;
  readonly docs = new Map<string, Y.Doc>();
  readonly undo = new Map<string, Y.UndoManager>();
  sub = 0;
  last = 0;
  rev = 0;
  online = true;
  opening = false;
  fresh = false;
  waitingAction: number | null = null;
  nextEdit = 0;
  pending: Change[] = [];
  /** Each document's state vector at its last `opened` or adoption, which the device copy's difference is taken against, as against a `stored` one. */
  readonly storedSv = new Map<string, Uint8Array>();
  /**
   * Each document's device copy as it stood before the last relay or
   * `opened` that took a letter an unanswered change wrote, still standing
   * until then, kept until no change of the document waits (EDIT-OPUS-23,
   * EDIT-FABLE-34, LIVE-ASTRA-19, section 5.11). Beside it the kept text,
   * which a person reads: each block such bytes took letters of, as it
   * read right before them, with the block's item ID, added to and never
   * replaced (EDIT-FABLE-48, EDIT-OPUS-43).
   */
  readonly kept = new Map<string, { difference: Uint8Array; sv: Uint8Array; renewed: boolean; texts: KeptText[] }>();
  copies: EditMsg[] = [];
  /** Each edit sent: its changes and its kind. */
  readonly edits = new Map<number, { changes: number[]; copy: boolean; action: boolean }>();
  readonly outbox: ToRoom[] = [];
  readonly inbox: ToTab[] = [];

  constructor(id: number, device: Device) {
    this.id = id;
    this.key = id;
    this.device = device;
  }

  get clipboard(): Clipboard | null {
    return this.device.clipboard;
  }

  set clipboard(clip: Clipboard | null) {
    this.device.clipboard = clip;
  }

  /** Whether the tab takes no change now: a secret action it sent waits for its answer while connected. */
  get held(): boolean {
    return this.online && this.waitingAction !== null;
  }
}

/** A subscription, with the number of the last relay sent to it, its own count from its `opened` (D-261225-36). */
type Sub = { key: number; tab: Tab; open: boolean; no: number };

/** What the guard answered, by the kind of edit. */
export type Counts = Record<"live" | "liveAction" | "copy" | "copyAction", Record<Answer, number>>;

const emptyCounts = (): Counts => ({
  live: { pass: 0, waiting: 0, stale: 0 },
  liveAction: { pass: 0, waiting: 0, stale: 0 },
  copy: { pass: 0, waiting: 0, stale: 0 },
  copyAction: { pass: 0, waiting: 0, stale: 0 },
});

export type WorldOptions = {
  guard: GuardFactory;
  tabs: number;
  /** The body's paragraphs, each a string of characters no other paragraph uses. */
  body: string[];
  secrets?: Record<string, string[]>;
  /** The device each tab runs on, by index, whose clipboard its tabs share. Each tab has its own by default. */
  devices?: number[];
  /**
   * Counts a word a change made stand twice in its own tab's view as
   * moved, not copied. D-261225-33 left such words to their writer's
   * choice. The guard refuses those orders since EDIT-OPUS-12, so a strict
   * world catches a guard that leaves the words twice.
   */
  strict?: boolean;
  /**
   * A room that numbers and records each subscription's third relay but
   * never sends it, as a fault in the room would, so the tab sees a number
   * skipped and must catch it.
   */
  skip?: boolean;
};

export class World {
  /** The first fault the claim met, or empty. */
  readonly bad: string[] = [];
  /**
   * Words in a secret and in the body that the tab making the action saw
   * in both places when it acted, as when its own undo brought back words
   * another tab had moved: the DM chose with both in view, as with a copy.
   */
  readonly seenTwice: string[] = [];
  readonly log: string[] = [];
  readonly counts = emptyCounts();
  /** Relays whose number was not the tab's last one plus one, each of which the tab met as a lost connection. */
  skipped = 0;
  /** The body block the room rewrites in each tab's next edit it applies, by the tab's place. */
  readonly #corrections = new Map<number, number>();
  /** Whether a reload dropped a mark before the first fault, the limit the note names. */
  markLost = false;
  /** Tab reloads whose device copy held a difference a second relay or `opened` had renewed, which the properties count (EDIT-FABLE-34). */
  reloadsRenewed = 0;
  /**
   * What each refusal that met the conflict words showed its person, by the tab's place and in order: the text on the
   * screen and the kept text, never bytes (EDIT-FABLE-48). A word counts as told only where one of them holds it
   * (LIVE-ASTRA-19), not for every word of a tab refused once.
   */
  readonly told = new Map<number, string[]>();
  /** Bytes for which the answer asked before they went in, whether they take a letter of a waiting change, differed from the one read after (ruling 119). The properties hold it empty. */
  readonly keptMisjudged: string[] = [];
  readonly tabs: Tab[];
  readonly #factory: GuardFactory;
  readonly #skip: boolean;
  readonly #strict: boolean;
  #guard: ModelGuard;
  readonly #docs = new Map<string, Y.Doc>();
  readonly #deleted = new Set<string>();
  readonly #secretRev = new Map<string, number>();
  readonly #marks = new Map<string, DocMark>();
  readonly #subs = new Map<number, Sub>();
  readonly #copied = new Set<string>();
  /** Each change the room passed, by its ID, which tells a paste in another tab whether the cut it pastes took the words already. */
  readonly #passed = new Set<number>();
  /**
   * The words another tab pasted while the cut they came from still waited, by that cut's change: excused as a copy's
   * until the room passes the cut, which took them from where they stood (EDIT-OPUS-53). Those that stand in a secret
   * and in the body by then stay excused, as order S leaves them: the paste went beside the cut, so they stand twice by
   * the person's act (EDIT-FABLE-73). A refused cut never passes, so its words stay excused, as a copy's.
   */
  readonly #pastedWhileWaiting = new Map<number, Set<string>>();
  readonly #seen = new Set<string>();
  #rev = 0;
  #relayNo = 0;
  #subKeys = 0;
  #tabKeys: number;
  #changes = 0;
  #words = 0x4e00;
  #now = 0;

  constructor(opts: WorldOptions) {
    this.#factory = opts.guard;
    this.#skip = opts.skip ?? false;
    this.#strict = opts.strict ?? false;
    this.#guard = opts.guard(() => this.#now);
    this.#docs.set("body", seeded(opts.body));
    for (const [id, paragraphs] of Object.entries(opts.secrets ?? {})) this.#docs.set(id, seeded(paragraphs));
    const devices = new Map<number, Device>();
    const deviceOf = (i: number) => {
      const d = opts.devices?.[i] ?? -1 - i;
      if (!devices.has(d)) devices.set(d, { clipboard: null });
      return devices.get(d)!;
    };
    this.tabs = Array.from({ length: opts.tabs }, (_, i) => new Tab(i + 1, deviceOf(i)));
    this.#tabKeys = opts.tabs;
    for (const tab of this.tabs) {
      const sub = this.#openSub(tab);
      tab.sub = sub.key;
      for (const [id, doc] of this.#docs) this.#adopt(tab, id, Y.encodeStateAsUpdate(doc));
    }
  }

  /** The words of a room's document, in order. */
  text(doc: string): string {
    const d = this.#docs.get(doc);
    return d === undefined ? "" : textOf(d.getXmlFragment(BODY_FRAGMENT));
  }

  /** The words of each top-level block of a room's document, in order. */
  blockTexts(doc: string): string[] {
    const d = this.#docs.get(doc);
    return d === undefined ? [] : blocksOf(d.getXmlFragment(BODY_FRAGMENT));
  }

  /** The words of a tab's copy of a document, in order. */
  tabText(t: number, doc: string): string {
    const d = this.tabs[t]!.docs.get(doc);
    return d === undefined ? "" : textOf(d.getXmlFragment(BODY_FRAGMENT));
  }

  /** How many top-level blocks a tab's document holds. */
  blocks(t: number, doc: string): number {
    return pmOf(this.tabs[t]!, doc)?.node.childCount ?? 0;
  }

  /** The words of a tab's top-level block, or null past the last. */
  blockText(t: number, doc: string, block: number): string | null {
    const node = pmOf(this.tabs[t]!, doc)?.node;
    return node === undefined || block >= node.childCount ? null : node.child(block).textContent;
  }

  /** The room's documents. */
  get docs(): string[] {
    return [...this.#docs.keys()];
  }

  /** A tab's documents, the body first. */
  docsOf(t: number): string[] {
    return [...this.tabs[t]!.docs.keys()].sort((a, b) => (a === "body" ? -1 : b === "body" ? 1 : a < b ? -1 : 1));
  }

  // --- A tab's changes ---------------------------------------------------------------------------------------------

  /** A new word typed into block `block` of `doc` at character `at`. */
  type(t: number, doc: string, block: number, at: number, word?: string): boolean {
    const typed = word ?? this.#word();
    return this.#inBlock(t, doc, block, (b, start) => {
      const tr = new Transform(b.doc);
      tr.insert(start + (at % (b.node.content.size + 1)), editorSchema.text(typed));
      return tr.doc;
    }, `type ${typed}`, true);
  }

  /**
   * A text of the tab's own put straight into Yjs after the last text of
   * top-level block `block`, as the binding's own write, so nothing draws
   * until bytes from the room go in. It builds a block of two texts by hand,
   * so the drawing's test needs no writer that makes them (EDIT-FABLE-67).
   */
  addText(t: number, doc: string, block: number, chars: string): boolean {
    const tab = this.tabs[t]!;
    const ydoc = tab.docs.get(doc);
    if (tab.held || ydoc === undefined) return false;
    const fragment = ydoc.getXmlFragment(BODY_FRAGMENT);
    const element = block < fragment.length ? fragment.get(block) : null;
    if (!(element instanceof Y.XmlElement)) return false;
    const done = this.#capture(tab, [doc], () => ydoc.transact(() => element.insert(element.length, [new Y.XmlText(chars)]), LOCAL), null);
    if (done) this.log.push(`tab ${t} adds a text ${chars} to block ${block} of ${doc}: ${textOf(fragment)}`);
    return done;
  }

  del(t: number, doc: string, block: number, from: number, to: number): boolean {
    return this.#inBlock(t, doc, block, (b, start) => {
      const [x, y] = span(b.node.content.size, from, to);
      if (x === y) return null;
      return new Transform(b.doc).delete(start + x, start + y).doc;
    }, "delete", true);
  }

  /** Enter at character `at`. y-prosemirror writes the words after the cursor anew, which decides whether it is typed. */
  split(t: number, doc: string, block: number, at: number): boolean {
    return this.#inBlock(t, doc, block, (b, start) => new Transform(b.doc).split(start + (at % (b.node.content.size + 1))).doc, "split", true);
  }

  /** Backspace at the start of the block after `block`. */
  join(t: number, doc: string, block: number): boolean {
    return this.#write(t, doc, (node) => {
      if (node.childCount < 2) return null;
      const i = block % (node.childCount - 1);
      const pos = posOf(node, i + 1);
      return canJoin(node, pos) ? new Transform(node).join(pos).doc : null;
    }, "join", true);
  }

  /** A paragraph made a heading, or a heading made a paragraph. */
  heading(t: number, doc: string, block: number): boolean {
    return this.#write(t, doc, (node) => {
      if (node.childCount === 0) return null;
      const i = block % node.childCount;
      const b = node.child(i);
      const [type, attrs] = b.type.name === "paragraph" ? [editorSchema.nodes.heading!, { level: 2 }] : [editorSchema.nodes.paragraph!, null];
      return new Transform(node).setNodeMarkup(posOf(node, i), type, attrs).doc;
    }, "heading", true);
  }

  /** A block dragged to another place in its document. */
  drag(t: number, doc: string, from: number, to: number): boolean {
    return this.#write(t, doc, (node) => {
      if (node.childCount < 2) return null;
      const i = from % node.childCount;
      const j = to % node.childCount;
      if (i === j) return null;
      const moved = node.child(i);
      const tr = new Transform(node).delete(posOf(node, i), posOf(node, i) + moved.nodeSize);
      tr.insert(posOf(tr.doc, j), moved);
      return tr.doc;
    }, "drag");
  }

  /** A whole block deleted, as a selection across it and Backspace do. */
  removeBlock(t: number, doc: string, block: number, label = "remove block"): boolean {
    return this.#write(t, doc, (node) => {
      if (node.childCount < 2) return null;
      const i = block % node.childCount;
      return new Transform(node).delete(posOf(node, i), posOf(node, i) + node.child(i).nodeSize).doc;
    }, label, true);
  }

  /** A whole block cut: its words go to the clipboard and the block goes. */
  cutBlock(t: number, doc: string, block: number): boolean {
    const tab = this.tabs[t]!;
    const pm = pmOf(tab, doc);
    if (pm === null || pm.node.childCount < 2) return false;
    const chars = pm.node.child(block % pm.node.childCount).textContent;
    if (!this.removeBlock(t, doc, block, "cut block")) return false;
    tab.clipboard = { chars, cut: true, pasted: 0, doc, rev: tab.rev, tab, change: tab.pending.at(-1)!.id, refused: false };
    return true;
  }

  cut(t: number, doc: string, block: number, from: number, to: number): boolean {
    const tab = this.tabs[t]!;
    let chars = "";
    const done = this.#inBlock(t, doc, block, (b, start) => {
      const [x, y] = span(b.node.content.size, from, to);
      if (x === y) return null;
      chars = b.node.textBetween(x, y);
      return new Transform(b.doc).delete(start + x, start + y).doc;
    }, "cut", true);
    if (done) tab.clipboard = { chars, cut: true, pasted: 0, doc, rev: tab.rev, tab, change: tab.pending.at(-1)!.id, refused: false };
    return done;
  }

  copy(t: number, doc: string, block: number, from: number, to: number): boolean {
    const tab = this.tabs[t]!;
    const pm = pmOf(tab, doc);
    if (pm === null || pm.node.childCount === 0) return false;
    const b = pm.node.child(block % pm.node.childCount);
    const [x, y] = span(b.content.size, from, to);
    if (x === y) return false;
    tab.clipboard = { chars: b.textBetween(x, y), cut: false, pasted: 0, doc, rev: tab.rev, tab, change: 0, refused: false };
    this.log.push(`tab ${t} copy ${tab.clipboard.chars}`);
    return false;
  }

  /**
   * The clipboard pasted. Only the first paste of a cut in its own document moves words, by the tab that cut them or
   * by another tab of the device once the room passed that cut, and while no refusal dropped it: any other copies
   * them. The paste is the person's own act. In another tab it goes beside the cut, not after it, so while the cut
   * waits nothing may ever take the words away, and once a refusal dropped the cut nothing did, so they stand twice
   * by the person's choice, as with a copy (EDIT-FABLE-63). Once the room passed the cut, another tab's paste moves
   * words: counted as a copy, it would excuse the words the cut did take, and the second tab's half of EDIT-OPUS-11's
   * property would fail much later. A paste in another tab while the cut waits is excused until the room passes the
   * cut, and after it only for the words that stand in a secret and in the body by then, so a leak after that is still
   * found (EDIT-OPUS-53, EDIT-FABLE-73).
   */
  paste(t: number, doc: string, block: number, at: number): boolean {
    const tab = this.tabs[t]!;
    const clip = tab.clipboard;
    if (clip === null || clip.chars === "") return false;
    const done = this.#inBlock(t, doc, block, (b, start) => new Transform(b.doc).insert(start + (at % (b.node.content.size + 1)), editorSchema.text(clip.chars)).doc, `paste ${clip.chars}`);
    if (!done) return false;
    const first = clip.cut && !clip.refused && clip.pasted === 0 && clip.doc === doc && tab.rev <= clip.rev;
    if (first && clip.tab !== tab && !this.#passed.has(clip.change)) {
      const words = this.#pastedWhileWaiting.get(clip.change) ?? new Set<string>();
      for (const c of clip.chars) words.add(c);
      this.#pastedWhileWaiting.set(clip.change, words);
    } else if (!first) for (const c of clip.chars) this.#copied.add(c);
    clip.pasted++;
    return true;
  }

  undo(t: number, doc: string, redo = false): boolean {
    const tab = this.tabs[t]!;
    const manager = tab.undo.get(doc);
    if (tab.held || manager === undefined || !(redo ? manager.canRedo() : manager.canUndo())) return false;
    const done = this.#capture(tab, [doc], () => (redo ? manager.redo() : manager.undo()), null);
    if (!done) return false;
    this.log.push(`tab ${t} ${redo ? "redo" : "undo"} in ${doc}`);
    // The undo manager's transaction is not the binding's own, so the binding draws after it, as after a relay.
    this.#render(tab, false);
    // An undone cut brings its words back while the clipboard still holds them: a paste is then a copy.
    if (tab.clipboard !== null && tab.clipboard.doc === doc) tab.clipboard.cut = false;
    return true;
  }

  /** **Make secret** of `count` blocks from `from` of the body, into a secret the tab holds, or a new one for null. */
  makeSecret(t: number, from: number, count: number, into: string | null): boolean {
    const tab = this.tabs[t]!;
    const body = pmOf(tab, "body");
    if (tab.held || body === null || body.node.childCount === 0) return false;
    const i = from % body.node.childCount;
    const k = Math.min(1 + (count % 2), body.node.childCount - i);
    const nodes = Array.from({ length: k }, (_, x) => body.node.child(i + x));
    const target = into !== null && tab.docs.has(into) ? into : `n${tab.id}x${++tab.serial}`;
    const added = new Map<string, Uint8Array>();
    if (!tab.docs.has(target)) this.#adopt(tab, target, null);
    const isNew = into === null || target !== into;
    const done = this.#capture(
      tab,
      isNew ? ["body"] : ["body", target],
      () => {
        body.ydoc.transact(() => {
          body.fragment.delete(i, k);
          if (body.fragment.length === 0) body.fragment.insert(0, [new Y.XmlElement("paragraph")]);
        }, ACTION);
        gain(tab, target, Number.MAX_SAFE_INTEGER, nodes);
        if (isNew) added.set(target, Y.encodeStateAsUpdate(tab.docs.get(target)!));
      },
      { added, deleted: [] },
    );
    this.log.push(`tab ${t} make secret ${nodes.map((n) => n.textContent).join("|")} into ${target}`);
    if (done) this.#sawTwice(tab, nodes);
    if (done) this.#tookOwn(tab, ["body"]);
    return done;
  }

  /** Whole blocks dragged out of a secret into the body at top-level place `at`. */
  dragOut(t: number, secret: string, from: number, at: number): boolean {
    return this.#moveBlocks(t, secret, from, "body", at);
  }

  /** Whole blocks moved from one secret to the end of another. */
  moveBetween(t: number, from: string, block: number, to: string): boolean {
    return this.#moveBlocks(t, from, block, to, Number.MAX_SAFE_INTEGER);
  }

  deleteSecret(t: number, secret: string): boolean {
    const tab = this.tabs[t]!;
    if (tab.held || secret === "body" || !tab.docs.has(secret)) return false;
    const pre = Y.snapshot(tab.docs.get(secret)!);
    tab.undo.get(secret)?.destroy();
    tab.undo.delete(secret);
    tab.docs.get(secret)!.destroy();
    tab.docs.delete(secret);
    // The deleted secret goes as a part that changes nothing, so the guard reads what its tab had seen of it.
    const docs = new Map([[secret, { update: NOTHING, pre, own: Y.createDeleteSet() }]]);
    tab.pending.push({ id: ++this.#changes, docs, stamp: tab.last, rev: tab.rev, action: { added: new Map(), deleted: [secret] }, sent: false, copy: false, typed: false });
    if (tab.online) tab.waitingAction = -1;
    this.log.push(`tab ${t} delete secret ${secret}`);
    return true;
  }

  // --- Moving messages ---------------------------------------------------------------------------------------------

  /** The tab sends what it may: queued copies first, then its live changes, a secret action alone. */
  send(t: number): void {
    const tab = this.tabs[t]!;
    if (!tab.online || tab.opening) return;
    if (tab.copies.length > 0) {
      for (const edit of tab.copies.splice(0)) tab.outbox.push(edit);
      return;
    }
    if (tab.waitingAction !== null && tab.waitingAction > 0) return;
    const unsent = tab.pending.filter((c) => !c.sent && !c.copy);
    if (unsent.length === 0) return;
    if (unsent[0]!.action !== null) {
      const change = unsent[0]!;
      change.sent = true;
      const edit = this.#edit(tab, false, [...change.docs].map(([doc, d]) => ({ doc, update: d.update, base: null, own: null })), [...change.action!.added].map(([id, state]) => ({ id, state })), change.action!.deleted, [change.id], change.stamp, change.rev, true, change.typed);
      tab.waitingAction = edit.n;
      tab.outbox.push(edit);
      return;
    }
    const run: Change[] = [];
    for (const c of unsent) {
      if (c.action !== null) break;
      run.push(c);
    }
    const byDoc = new Map<string, Change[]>();
    for (const c of run) for (const doc of c.docs.keys()) byDoc.set(doc, [...(byDoc.get(doc) ?? []), c]);
    for (const doc of [...byDoc.keys()].sort((a, b) => (a === "body" ? -1 : b === "body" ? 1 : 0))) {
      const changes = byDoc.get(doc)!;
      for (const c of changes) c.sent = true;
      const update = Y.mergeUpdates(changes.map((c) => c.docs.get(doc)!.update));
      tab.outbox.push(this.#edit(tab, false, [{ doc, update, base: null, own: null }], [], [], changes.map((c) => c.id), Math.min(...changes.map((c) => c.stamp)), Math.min(...changes.map((c) => c.rev)), false, changes.every((c) => c.typed)));
    }
  }

  /** The room takes the next message the tab sent. */
  process(t: number): void {
    const tab = this.tabs[t]!;
    const msg = tab.outbox.shift();
    if (msg === undefined) return;
    if (msg.t === "open") this.#open(tab, msg.fresh);
    else this.#takeEdit(tab, msg);
  }

  /** The tab takes the next message the room sent it. */
  deliver(t: number): void {
    const tab = this.tabs[t]!;
    const msg = tab.inbox.shift();
    if (msg === undefined) return;
    switch (msg.t) {
      case "relay":
        // A number other than the last one plus one means a relay never came. The tab applies nothing of it and meets
        // it as a lost connection of the page: it opens again with what it holds, and sends its unanswered changes as
        // a copy's edit.
        if (msg.no !== tab.last + 1) {
          this.skipped++;
          this.log.push(`tab ${t} takes relay ${msg.no} after ${tab.last}: a relay never came`);
          this.offline(t);
          this.online(t);
          return;
        }
        for (const part of msg.parts) {
          const doc = tab.docs.get(part.doc);
          if (doc !== undefined) applyKept(tab, part.doc, doc, part.update, this.keptMisjudged);
        }
        for (const a of msg.added) if (!tab.docs.has(a.id)) this.#adopt(tab, a.id, a.state);
        for (const d of msg.deleted) this.#drop(tab, d);
        tab.last = msg.no;
        this.log.push(`tab ${t} takes relay ${msg.no}`);
        if (msg.rev !== null) {
          tab.rev = Math.max(tab.rev, msg.rev);
          for (const doc of msg.took) tab.undo.get(doc)?.clear();
        }
        this.#render(tab, true);
        return;
      case "accepted": {
        const sent = tab.edits.get(msg.n);
        if (sent === undefined) return;
        tab.pending = tab.pending.filter((c) => !sent.changes.includes(c.id));
        forgetKept(tab);
        if (tab.waitingAction === msg.n) tab.waitingAction = null;
        return;
      }
      case "waiting":
      case "stale": {
        const sent = tab.edits.get(msg.n);
        // A copy's edit that waits again meets the conflict words, as the guard's `stale` does (section 5.11).
        const fresh = msg.t === "stale" || sent?.copy === true;
        this.log.push(`tab ${t} answered ${msg.t}${sent?.action ? " (action)" : ""}${sent?.copy ? " (copy)" : ""}`);
        if (fresh) this.#tell(tab);
        tab.waitingAction = null;
        tab.opening = true;
        tab.fresh = fresh;
        tab.outbox.push({ t: "open", fresh });
        return;
      }
      case "opened":
        this.#opened(tab, msg);
        return;
    }
  }

  offline(t: number): void {
    const tab = this.tabs[t]!;
    if (!tab.online) return;
    tab.online = false;
    tab.inbox.length = 0;
    tab.outbox.length = 0;
    tab.copies.length = 0;
    tab.opening = false;
    tab.waitingAction = null;
    const sub = this.#subs.get(tab.sub);
    if (sub !== undefined) this.#closeSub(sub);
    this.log.push(`tab ${t} offline`);
  }

  online(t: number): void {
    const tab = this.tabs[t]!;
    if (tab.online) return;
    tab.online = true;
    tab.opening = true;
    tab.outbox.push({ t: "open", fresh: tab.fresh });
    this.log.push(`tab ${t} online`);
  }

  /**
   * F5: the tab's undo stacks go, and it comes back under a new key as the
   * room's newly met tab, its device copy and its device's clipboard kept.
   * The copy holds one difference a document, encoded through a collected
   * document, with each change's stamp, `base`, `own` and flag (section
   * 5.11): never the changes' own bytes. Where a relay or an `opened` took
   * letters an unanswered change wrote, the copy holds the difference as
   * it stood before the last that took such a letter still standing, so
   * the room still sees those words and the tab is told (EDIT-OPUS-23,
   * EDIT-FABLE-34, LIVE-ASTRA-19), with what the document took after it.
   */
  reloadTab(t: number): void {
    const tab = this.tabs[t]!;
    const online = tab.online;
    this.offline(t);
    for (const id of tab.docs.keys()) {
      const waiting = tab.pending.filter((c) => c.docs.has(id));
      if (waiting.length === 0) continue;
      const before = tab.kept.get(id);
      const difference = before === undefined ? deviceDifference(tab, id) : Y.mergeUpdates([before.difference, deviceDifference(tab, id, before.sv)]);
      // Each waiting change holds the whole difference, so it stays the document's while any of them waits, never
      // going with the first once the room holds that one (EDIT-OPUS-32).
      for (const c of waiting) {
        const part = c.docs.get(id)!;
        part.wrote ??= wroteBy(part.update);
        part.update = difference;
      }
    }
    if ([...tab.kept.values()].some((k) => k.renewed)) this.reloadsRenewed++;
    for (const manager of tab.undo.values()) manager.clear();
    // A reloaded tab builds its documents anew, and each draws a client ID of its own, so the drawing no longer moves a text written before.
    for (const doc of tab.docs.values()) doc.clientID = tab.id * 10_000 + ++tab.serial;
    tab.key = ++this.#tabKeys;
    this.log.push(`tab ${t} reloads as key ${tab.key}`);
    if (online) this.online(t);
  }

  /**
   * The room's next pass of tab `t`'s edit that changes the body writes
   * block `block`'s words anew under the room's client, as a correction
   * that drops a mention between two texts does (section 5.7).
   */
  correctNext(t: number, block: number): void {
    this.#corrections.set(t, block);
  }

  later(ms: number): void {
    this.#now += ms;
  }

  /** The room unloads and loads again from what it stored: its records and marks are gone, and every tab opens again. */
  reload(): void {
    if (this.#marks.size > 0) this.markLost = true;
    for (const t of this.tabs.keys()) this.offline(t);
    for (const [id, doc] of [...this.#docs]) {
      const again = new Y.Doc();
      Y.applyUpdate(again, Y.encodeStateAsUpdate(doc));
      doc.destroy();
      this.#docs.set(id, again);
    }
    this.#marks.clear();
    this.#subs.clear();
    this.#guard = this.#factory(() => this.#now);
    this.log.push("reload");
  }

  /** Every tab back online, and every message moved until nothing is left. False when it never settles. */
  drain(rounds = 400): boolean {
    for (const t of this.tabs.keys()) this.online(t);
    for (let r = 0; r < rounds; r++) {
      let moved = false;
      for (const [t, tab] of this.tabs.entries()) {
        this.send(t);
        while (tab.outbox.length > 0) {
          this.process(t);
          moved = true;
        }
      }
      for (const [t, tab] of this.tabs.entries()) {
        while (tab.inbox.length > 0) {
          this.deliver(t);
          moved = true;
        }
      }
      if (!moved && this.tabs.every((tab) => tab.pending.length === 0 && tab.copies.length === 0 && !tab.opening)) return true;
    }
    return false;
  }

  // --- The room ----------------------------------------------------------------------------------------------------

  #openSub(tab: Tab): Sub {
    const sub = { key: ++this.#subKeys, tab, open: true, no: 0 };
    this.#subs.set(sub.key, sub);
    this.#guard.meet(sub.key, 0);
    return sub;
  }

  #closeSub(sub: Sub): void {
    if (!sub.open) return;
    sub.open = false;
    this.#guard.leave(sub.key);
  }

  #open(tab: Tab, fresh: boolean): void {
    const old = this.#subs.get(tab.sub);
    if (old !== undefined) this.#closeSub(old);
    const sub = this.#openSub(tab);
    const states = new Map([...this.#docs].map(([id, doc]) => [id, Y.encodeStateAsUpdate(doc)]));
    tab.inbox.push({ t: "opened", sub: sub.key, last: 0, rev: this.#rev, states, deleted: [...this.#deleted] });
    tab.fresh = fresh;
  }

  #refuse(tab: Tab, msg: EditMsg, why: "waiting" | "stale"): void {
    const sub = this.#subs.get(msg.sub);
    if (sub !== undefined) this.#closeSub(sub);
    tab.inbox.push({ t: why, n: msg.n });
  }

  #takeEdit(tab: Tab, msg: EditMsg): void {
    const sub = this.#subs.get(msg.sub);
    if (sub === undefined || !sub.open) return;
    for (const p of msg.parts) {
      if (!this.#docs.has(p.doc)) return this.#refuse(tab, msg, "stale");
    }
    const scratches = new Map<string, Scratch>();
    const destroy = () => {
      for (const s of scratches.values()) s.ydoc.destroy();
    };
    for (const p of msg.parts) {
      const made = makeScratch(Y.encodeStateAsUpdate(this.#docs.get(p.doc)!), p.update, ROOM_CLIENT);
      if (!made.ok) {
        destroy();
        if (made.why === "stale") return this.#refuse(tab, msg, "waiting");
        throw new Error("an honest tab's update did not apply");
      }
      scratches.set(p.doc, made.scratch);
    }
    // Until commit 4 the room leaves out an `add` of a deleted or held ID and applies the rest of the edit, where commit 4
    // applies nothing of it (D-261222-15). The model has no **Add a secret**, so it plays none of those orders.
    const added = msg.added.filter((a) => !this.#docs.has(a.id) && !this.#deleted.has(a.id));
    for (const a of added) {
      const made = makeScratch(null, a.state, ROOM_CLIENT);
      if (!made.ok) throw new Error("an honest tab's new secret did not apply");
      scratches.set(a.id, made.scratch);
    }
    const deleted = msg.deleted.filter((d) => this.#docs.has(d));
    const nothing = added.length === 0 && deleted.length === 0 && msg.parts.every((p) => sameAsRoom(this.#docs.get(p.doc)!, scratches.get(p.doc)!));
    // A copy's edit that changes nothing is accepted at once, so an action resent after a lost answer is never
    // refused. A live one asks the guard first: a cut of words an unseen action took changes nothing, and its paste
    // alone would read as typing.
    const parts: GuardPart[] = msg.parts.map((p) => ({
      doc: p.doc,
      update: p.update,
      scratch: scratches.get(p.doc)!,
      room: this.#docs.get(p.doc)!,
      base: p.base,
      own: p.own,
      mine: p.mine ?? null,
      deletions: msg.copy ? p.own! : Y.decodeUpdate(p.update).ds,
      secretRev: this.#secretRev.get(p.doc) ?? 0,
      mark: this.#marks.get(p.doc) ?? null,
      gains: gains(this.#docs.get(p.doc)!, scratches.get(p.doc)!),
      typed: msg.typed === true,
    }));
    const marking = this.#guard.marks === null ? [] : parts.flatMap((p) => {
      const kind = this.#guard.marks!(p, tab.key, msg.seen, msg.sub);
      return kind === null ? [] : [{ p, kind }];
    });
    if (nothing && msg.copy) {
      this.#mark(marking, this.#numbersNow());
      destroy();
      for (const c of msg.changes) this.#pass(c);
      tab.inbox.push({ t: "accepted", n: msg.n });
      return;
    }
    const action = secretAction(
      [
        ...parts.map((p) => ({ doc: p.doc, fragment: p.scratch.fragment, deletions: p.deletions, gains: gains(p.room!, p.scratch) })),
        ...added.map((a) => ({ doc: a.id, fragment: scratches.get(a.id)!.fragment, deletions: Y.createDeleteSet(), gains: true })),
      ],
      added.map((a) => a.id),
      deleted,
    );
    const { answer, commit } = this.#guard.check({ copy: msg.copy, from: tab.key, sub: msg.sub, seen: msg.seen, last: this.#subs.get(msg.sub)?.no ?? 0, rev: msg.rev, parts, action });
    this.counts[`${msg.copy ? "copy" : "live"}${action === null ? "" : "Action"}` as keyof Counts][answer]++;
    this.log.push(`room ${answer} tab ${tab.id - 1}'s ${msg.copy ? "copy " : ""}edit ${msg.n}${action === null ? "" : " (action)"} of ${[...msg.parts.map((p) => p.doc), ...added.map((a) => `+${a.id}`), ...deleted.map((d) => `-${d}`)].join(",")}`);
    if (answer !== "pass") {
      destroy();
      return this.#refuse(tab, msg, answer);
    }
    if (nothing) {
      this.#mark(marking, this.#numbersNow());
      destroy();
      for (const c of msg.changes) this.#pass(c);
      tab.inbox.push({ t: "accepted", n: msg.n });
      return;
    }
    const fix = this.#corrections.get(tab.id - 1);
    const bodyScratch = scratches.get("body");
    let roomWrote = false;
    if (fix !== undefined && bodyScratch !== undefined) {
      this.#corrections.delete(tab.id - 1);
      roomWrote = rewriteBlock(bodyScratch, fix);
      if (roomWrote) this.log.push(`room rewrites block ${fix} of tab ${tab.id - 1}'s edit ${msg.n}`);
    }
    for (const p of parts) collect(p.scratch);
    // The relay sends what the take gave back, as the wiring does, never a read of the room's documents after it.
    const relayParts = takeEdit(parts.map((p) => ({ doc: p.doc, room: p.room!, scratch: p.scratch, update: p.update }))).map(({ doc, updates }) => ({ doc, update: Y.mergeUpdates(updates) }));
    const addedStates: Array<{ id: string; state: Uint8Array }> = [];
    for (const a of added) {
      const scratch = scratches.get(a.id)!;
      collect(scratch);
      const doc = new Y.Doc();
      const state = Y.encodeStateAsUpdate(scratch.ydoc);
      Y.applyUpdate(doc, state);
      this.#docs.set(a.id, doc);
      addedStates.push({ id: a.id, state });
    }
    for (const d of deleted) {
      this.#docs.get(d)!.destroy();
      this.#docs.delete(d);
      this.#deleted.add(d);
      this.#marks.delete(d);
    }
    destroy();
    if (action !== null) {
      this.#rev++;
      for (const doc of action.takes.keys()) this.#secretRev.set(doc, this.#rev);
    }
    this.#relayNo++;
    const open = [...this.#subs.values()].filter((s) => s.open);
    // Each subscription's own next number, which the relay carries and its record keeps (D-261225-36).
    const numbers = open.map((s) => [s.key, ++s.no] as const);
    this.#mark(marking, new Map(numbers));
    commit(numbers, roomWrote);
    for (const s of open) if (!(this.#skip && s.no === 3)) s.tab.inbox.push({ t: "relay", no: s.no, parts: relayParts, added: addedStates, deleted, rev: action === null ? null : this.#rev, took: action === null ? [] : [...action.takes.keys()] });
    for (const c of msg.changes) this.#pass(c);
    tab.inbox.push({ t: "accepted", n: msg.n });
    this.#claim(`after tab ${tab.id - 1}'s edit ${msg.n}`);
  }

  /** Each open subscription's last number, which a mark set by an edit that sent no relay takes. */
  #numbersNow(): Map<number, number> {
    return new Map([...this.#subs.values()].filter((s) => s.open).map((s) => [s.key, s.no]));
  }

  /** Sets or moves each document's mark to the room's state now, as of the relay numbered `no` on each subscription. */
  #mark(marking: ReadonlyArray<{ p: GuardPart }>, no: ReadonlyMap<number, number>): void {
    for (const { p } of marking) {
      if (!this.#docs.has(p.doc)) continue;
      this.#marks.set(p.doc, { sv: Y.decodeStateVector(Y.encodeStateVector(this.#docs.get(p.doc)!)), relay: no });
    }
  }

  /** The room passed a change, which ends the excuse of the words another tab pasted while it waited but where they stand twice already. */
  #pass(change: number): void {
    this.#passed.add(change);
    const waited = this.#pastedWhileWaiting.get(change);
    if (waited === undefined) return;
    this.#pastedWhileWaiting.delete(change);
    const body = new Set(this.text("body"));
    const secrets = new Set([...this.#docs.keys()].filter((id) => id !== "body").flatMap((id) => [...this.text(id)]));
    for (const c of waited) if (body.has(c) && secrets.has(c)) this.#copied.add(c);
  }

  /** No word in a secret stands in the body unless a tab copied it. */
  /** Notes the moved words the tab's own view still shows on the other side of a secret's edge. */
  #sawTwice(tab: Tab, moved: readonly ProseMirrorNode[]): void {
    const words = new Set(moved.map((n) => n.textContent).join(""));
    const body = new Set(textOf(tab.docs.get("body")!.getXmlFragment(BODY_FRAGMENT)));
    const secrets = new Set([...tab.docs].filter(([id]) => id !== "body").flatMap(([, d]) => [...textOf(d.getXmlFragment(BODY_FRAGMENT))]));
    for (const c of words) if (body.has(c) && secrets.has(c)) this.#seen.add(c);
  }

  #claim(when: string): void {
    if (this.bad.length > 0) return;
    const body = new Set(this.text("body"));
    const excused = new Set([...this.#copied, ...[...this.#pastedWhileWaiting.values()].flatMap((words) => [...words])]);
    for (const id of this.#docs.keys()) {
      if (id === "body") continue;
      for (const c of this.text(id)) {
        if (body.has(c) && this.#seen.has(c) && !excused.has(c)) {
          if (this.seenTwice.length === 0) this.seenTwice.push(`${when}: "${c}" stands in secret ${id} and in the body, both in view when its action was made`);
          continue;
        }
        if (body.has(c) && !excused.has(c)) {
          this.bad.push(`${when}: "${c}" stands in secret ${id} and in the body`);
          return;
        }
      }
    }
  }

  // --- The tab's side ----------------------------------------------------------------------------------------------

  #word(): string {
    return String.fromCharCode(this.#words++);
  }

  #adopt(tab: Tab, id: string, state: Uint8Array | null): void {
    const doc = new Y.Doc();
    doc.clientID = tab.id * 10_000 + ++tab.serial;
    const fragment = doc.getXmlFragment(BODY_FRAGMENT);
    if (state !== null) Y.applyUpdate(doc, state, REMOTE);
    tab.docs.set(id, doc);
    tab.storedSv.set(id, state === null ? NO_STATE : Y.encodeStateVectorFromUpdate(state));
    tab.undo.set(id, new Y.UndoManager(fragment, { trackedOrigins: new Set([LOCAL]), captureTimeout: 0 }));
  }

  #drop(tab: Tab, id: string): void {
    tab.undo.get(id)?.destroy();
    tab.undo.delete(id);
    tab.storedSv.delete(id);
    tab.kept.delete(id);
    tab.docs.get(id)?.destroy();
    tab.docs.delete(id);
  }

  /** A tab's own secret action clears the undo stacks of the documents it took from, as its relay will. */
  #tookOwn(tab: Tab, docs: string[]): void {
    for (const doc of docs) tab.undo.get(doc)?.clear();
    if (tab.online) tab.waitingAction = -1;
  }

  #moveBlocks(t: number, from: string, block: number, to: string, at: number): boolean {
    const tab = this.tabs[t]!;
    if (tab.held || from === to) return false;
    const source = pmOf(tab, from);
    const target = pmOf(tab, to);
    // A secret keeps at least one block: taking its last is **Delete secret**.
    if (source === null || target === null || source.node.childCount < 2) return false;
    const i = block % source.node.childCount;
    const moved = source.node.child(i);
    const done = this.#capture(
      tab,
      [from, to],
      () => {
        source.ydoc.transact(() => source.fragment.delete(i, 1), ACTION);
        gain(tab, to, Math.min(at, target.node.childCount), [moved]);
      },
      { added: new Map(), deleted: [] },
    );
    this.log.push(`tab ${t} move ${moved.textContent} from ${from} to ${to}`);
    if (done) this.#sawTwice(tab, [moved]);
    if (done) this.#tookOwn(tab, [from]);
    return done;
  }

  #inBlock(t: number, doc: string, block: number, make: (b: { doc: ProseMirrorNode; node: ProseMirrorNode }, start: number) => ProseMirrorNode | null, what: string, typed = false): boolean {
    return this.#write(t, doc, (node) => {
      if (node.childCount === 0) return null;
      const i = block % node.childCount;
      const b = node.child(i);
      if (!b.isTextblock) return null;
      return make({ doc: node, node: b }, posOf(node, i) + 1);
    }, what, typed);
  }

  #write(t: number, doc: string, make: (node: ProseMirrorNode) => ProseMirrorNode | null, what: string, typed = false): boolean {
    const tab = this.tabs[t]!;
    const pm = pmOf(tab, doc);
    if (tab.held || pm === null) return false;
    const next = make(pm.node);
    if (next === null || next.eq(pm.node)) return false;
    const done = this.#capture(tab, [doc], () => pm.ydoc.transact(() => updateYFragment(pm.ydoc, pm.fragment, next, pm.meta), LOCAL), null, typed);
    if (done) this.log.push(`tab ${t} ${what} in ${doc}: ${textOf(pm.fragment)}`);
    return done;
  }

  /**
   * Runs a tab's change and keeps it with its stamp, as the binding keeps
   * each local transaction's update (Appendix K). `typing` says the change
   * came from no paste, drop, undo or redo, and it is typed when it also put
   * at most one word into Yjs (D-261225-37).
   */
  #capture(tab: Tab, docs: string[], run: () => void, action: Change["action"], typing = false): boolean {
    const caps = new Map<string, { pre: Y.Snapshot; updates: Uint8Array[]; deletions: DeleteSet[] }>();
    const offs: Array<() => void> = [];
    for (const id of docs) {
      const doc = tab.docs.get(id);
      if (doc === undefined) continue;
      const cap = { pre: Y.snapshot(doc), updates: [] as Uint8Array[], deletions: [] as DeleteSet[] };
      caps.set(id, cap);
      const onUpdate = (u: Uint8Array, origin: unknown) => {
        if (origin !== REMOTE) cap.updates.push(u);
      };
      const onTransaction = (tr: Y.Transaction) => {
        if (tr.origin !== REMOTE) cap.deletions.push(tr.deleteSet);
      };
      doc.on("update", onUpdate);
      doc.on("afterTransaction", onTransaction);
      offs.push(() => {
        doc.off("update", onUpdate);
        doc.off("afterTransaction", onTransaction);
      });
    }
    const before = viewCounts(tab);
    run();
    for (const off of offs) off();
    if (!this.#strict) for (const [c, n] of viewCounts(tab)) if (n > 1 && n > (before.get(c) ?? 0)) this.#copied.add(c);
    const parts = new Map<string, { update: Uint8Array; pre: Y.Snapshot; own: DeleteSet }>();
    for (const [id, cap] of caps) if (cap.updates.length > 0) parts.set(id, { update: Y.mergeUpdates(cap.updates), pre: cap.pre, own: Y.mergeDeleteSets(cap.deletions) });
    if (parts.size === 0 && (action === null || (action.added.size === 0 && action.deleted.length === 0))) return false;
    const typed = typing && [...caps.values()].every((cap) => cap.updates.every(writesOneWord));
    tab.pending.push({ id: ++this.#changes, docs: parts, stamp: tab.last, rev: tab.rev, action, sent: false, copy: false, typed });
    return true;
  }

  #edit(tab: Tab, copy: boolean, parts: EditMsg["parts"], added: EditMsg["added"], deleted: string[], changes: number[], seen: number, rev: number, action: boolean, typed: boolean): EditMsg {
    const n = ++tab.nextEdit;
    tab.edits.set(n, { changes, copy, action });
    return { t: "edit", n, sub: tab.sub, copy, seen, rev, parts, added, deleted, changes, ...(typed ? { typed: true as const } : {}) };
  }

  /**
   * Records what a refusal shows its person: the text on the screen and the kept text, never words only bytes hold
   * (EDIT-FABLE-48), each block on a line of its own, so a property can tell a word by the block it stands in
   * (EDIT-OPUS-43).
   */
  #tell(tab: Tab): void {
    const shown = [...[...tab.docs.values()].flatMap((d) => blocksOf(d.getXmlFragment(BODY_FRAGMENT))), ...[...tab.kept.values()].flatMap((k) => k.texts.map((entry) => entry.text))];
    const t = this.tabs.indexOf(tab);
    this.told.set(t, [...(this.told.get(t) ?? []), shown.join("\n")]);
  }

  /** The room's `opened`: changes it holds leave, the rest go again as copies' edits taken against its state vectors before it applies (D-261222-164). */
  #opened(tab: Tab, msg: Extract<ToTab, { t: "opened" }>): void {
    tab.opening = false;
    tab.sub = msg.sub;
    if (tab.fresh) {
      // The person's copy is kept as text when the fresh state replaces it, with what they typed since the refusal.
      this.#tell(tab);
      const clip = tab.clipboard;
      if (clip !== null && clip.tab === tab && tab.pending.some((c) => c.id === clip.change)) clip.refused = true;
      for (const id of [...tab.docs.keys()]) this.#drop(tab, id);
      tab.pending = [];
      tab.kept.clear();
      tab.copies = [];
      tab.fresh = false;
      for (const [id, state] of msg.states) this.#adopt(tab, id, state);
    } else {
      const held = new Map([...msg.states].map(([id, state]) => [id, Y.decodeStateVector(Y.encodeStateVectorFromUpdate(state))]));
      tab.pending = tab.pending.filter((c) => !heldByRoom(c, held));
      forgetKept(tab);
      tab.copies = this.#copyEdits(tab, held);
      for (const c of tab.pending) {
        c.copy = true;
        c.sent = true;
      }
      for (const [id, state] of msg.states) {
        const doc = tab.docs.get(id);
        if (doc !== undefined) applyKept(tab, id, doc, state, this.keptMisjudged);
        else this.#adopt(tab, id, state);
        tab.storedSv.set(id, Y.encodeStateVectorFromUpdate(state));
      }
      for (const id of msg.deleted) this.#drop(tab, id);
    }
    if (msg.rev > tab.rev) for (const m of tab.undo.values()) m.clear();
    tab.rev = Math.max(tab.rev, msg.rev);
    tab.last = msg.last;
    tab.waitingAction = null;
    this.#render(tab, true);
  }

  /**
   * The binding's drawing of each document after every transaction that is not its own: bytes from the room, an
   * undo, a redo (EDIT-FABLE-60). y-prosemirror 1.3.7 writes in three places as it draws. Where a text the tab wrote
   * stands right after another text, as two tabs typing into one empty block leave them, it moves its words into the
   * text before it and deletes it (y-prosemirror's issue 160). The move's writes are the tab's own local transactions,
   * so they are kept as a change, as every local transaction is (Appendix K): left out, the moved letters stood under
   * IDs no waiting change named, and bytes that took them kept no copy, which the silent property found once its
   * sessions held an empty block (EDIT-OPUS-43). The change is typed by what it wrote, as every change is
   * (D-261225-37): untyped, a moved letter made an honest action elsewhere meet the conflict words, and the move
   * deletes what it copies in the same change, so the guard still sees that deletion meet another's (LIVE-ASTRA-26).
   * `typing` is false for a drawing right after an undo or a redo, since those changes are never typed. No paste draws:
   * a drawing that later moves a pasted word is typed by what it wrote, and the paste's own edit, untyped, moved the
   * mark already (EDIT-FABLE-72). The drawing also deletes an element the schema refuses, and a text it cannot make
   * nodes of, with everyone's words in them. The model's pages hold paragraphs alone, which the schema never refuses, so
   * those two never come here. They are no deletion of the person's, and come with commit 4's page with a list
   * (D-261225-49).
   */
  #render(tab: Tab, typing: boolean): void {
    const t = this.tabs.indexOf(tab);
    for (const id of [...tab.docs.keys()]) {
      if (this.#capture(tab, [id], () => void pmOf(tab, id, true), null, typing)) this.log.push(`tab ${t} binding moves its own text in ${id}: ${this.tabText(t, id)}`);
    }
  }

  /** A tab's waiting changes as copies' edits: the documents an action joined in one, every other document alone, the body first (section 5.5). */
  #copyEdits(tab: Tab, held: Map<string, Map<number, number>>): EditMsg[] {
    const group = new Map<string, number>();
    let groups = 0;
    const find = (doc: string) => group.get(doc) ?? (group.set(doc, ++groups), groups);
    for (const c of tab.pending) {
      const docs = [...c.docs.keys(), ...(c.action?.added.keys() ?? []), ...(c.action?.deleted ?? [])];
      if (docs.length === 0) continue;
      const into = find(docs[0]!);
      for (const doc of docs.slice(1)) {
        const was = find(doc);
        if (was !== into) for (const [d, g] of group) if (g === was) group.set(d, into);
      }
    }
    const out: EditMsg[] = [];
    const ids = [...new Set(group.values())].sort((a, b) => {
      const hasBody = (g: number) => group.get("body") === g;
      return hasBody(a) ? -1 : hasBody(b) ? 1 : a - b;
    });
    for (const g of ids) {
      const docs = [...group].filter(([, x]) => x === g).map(([d]) => d);
      const changes = tab.pending.filter((c) => [...c.docs.keys(), ...(c.action?.added.keys() ?? []), ...(c.action?.deleted ?? [])].some((d) => docs.includes(d)));
      const parts: EditMsg["parts"] = [];
      const added: EditMsg["added"] = [];
      const deleted: string[] = [];
      for (const doc of docs) {
        if (changes.some((c) => c.action?.deleted.includes(doc))) {
          deleted.push(doc);
          const touching = changes.filter((c) => c.docs.has(doc));
          // A secret the room deleted already is named only when the tab changed it before its own deletion, as a
          // move out of it does: the room refuses that part as `stale`, and a deletion alone changes nothing.
          if (held.has(doc) || touching.some((c) => c.docs.get(doc)!.update !== NOTHING)) {
            parts.push({ doc, update: NOTHING, base: touching[0]!.docs.get(doc)!.pre, own: Y.mergeDeleteSets(touching.map((c) => c.docs.get(doc)!.own)), mine: mineOf(touching, doc) });
          }
          continue;
        }
        const ydoc = tab.docs.get(doc);
        // A secret another tab deleted, which the room refuses as `stale`. One the tab still holds is one too when the
        // room's states lack it and no waiting change of the tab added it, since a real `opened` names no deleted
        // secret: sent as an added secret, the room would leave it out and take the rest as a plain gain (EDIT-FABLE-71).
        if (ydoc === undefined || (!held.has(doc) && !tab.pending.some((c) => c.action?.added.has(doc)))) {
          const touching = changes.filter((c) => c.docs.has(doc));
          if (touching.length > 0) parts.push({ doc, update: Y.mergeUpdates(touching.map((c) => c.docs.get(doc)!.update)), base: touching[0]!.docs.get(doc)!.pre, own: Y.mergeDeleteSets(touching.map((c) => c.docs.get(doc)!.own)), mine: mineOf(touching, doc) });
          continue;
        }
        if (!held.has(doc)) {
          added.push({ id: doc, state: Y.encodeStateAsUpdate(ydoc) });
          continue;
        }
        const touching = changes.filter((c) => c.docs.has(doc));
        if (touching.length === 0) continue;
        const updates = touching.map((c) => c.docs.get(doc)!.update);
        const own = Y.mergeDeleteSets(touching.map((c) => c.docs.get(doc)!.own));
        // The room's difference only while the document holds all the changes put in: a relay that took a block away
        // leaves their words collected, and the difference would carry nothing the guard can refuse (D-261225-39).
        // Either way cut to what the room lacks, so a reloaded copy's difference, which holds what relays brought
        // since its stored state, never passes another writer's structs off as the copy's own (EDIT-OPUS-32).
        const roomSv = Y.encodeStateVector(held.get(doc)!);
        const update = whole(ydoc, updates, own) ? Y.encodeStateAsUpdate(ydoc, roomSv) : Y.diffUpdate(Y.mergeUpdates(updates), roomSv);
        parts.push({ doc, update, base: touching[0]!.docs.get(doc)!.pre, own, mine: mineOf(touching, doc) });
      }
      if (parts.length === 0 && added.length === 0 && deleted.length === 0) continue;
      // A device copy keeps each change's flag beside `base` and `own`, and the edit is typed only if all of them are.
      out.push(this.#edit(tab, true, parts, added, deleted, changes.map((c) => c.id), 0, Math.min(...changes.map((c) => c.rev)), changes.some((c) => c.action !== null), changes.every((c) => c.typed)));
    }
    return out;
  }
}

// --- Helpers -----------------------------------------------------------------------------------------------------

function seeded(paragraphs: string[]): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = SEED_CLIENT;
  const node = editorSchema.topNodeType.create(
    null,
    paragraphs.map((p) => editorSchema.nodes.paragraph!.create(null, p === "" ? null : editorSchema.text(p))),
  );
  prosemirrorToYXmlFragment(node, doc.getXmlFragment(BODY_FRAGMENT));
  return doc;
}

/**
 * A tab's document as the editor shows it, drawn from Yjs as y-prosemirror
 * draws. Only `World.#render()` may draw where the drawing writes, since
 * the binding draws only after a transaction that is not its own and its
 * writes are kept as a change there. A drawing that writes anywhere else
 * throws, so every test fails on it (EDIT-FABLE-60).
 */
function pmOf(tab: Tab, id: string, rendering = false) {
  const ydoc = tab.docs.get(id);
  if (ydoc === undefined) return null;
  const fragment = ydoc.getXmlFragment(BODY_FRAGMENT);
  let wrote = false;
  const onUpdate = () => {
    wrote = true;
  };
  ydoc.on("update", onUpdate);
  const { doc: node, meta } = initProseMirrorDoc(fragment, editorSchema);
  ydoc.off("update", onUpdate);
  if (wrote && !rendering) throw new Error(`tab ${tab.id - 1}'s drawing of ${id} wrote outside a render, where no change keeps it (EDIT-FABLE-60)`);
  return { ydoc, fragment, node, meta };
}

/** Whole blocks written into a part at top-level place `at`, under the action's origin. */
function gain(tab: Tab, id: string, at: number, nodes: readonly ProseMirrorNode[]): void {
  const pm = pmOf(tab, id)!;
  const place = Math.min(at, pm.node.childCount);
  const content = pm.node.content.cut(0, posOf(pm.node, place)).append(Fragment.from(nodes)).append(pm.node.content.cut(posOf(pm.node, place)));
  const next = editorSchema.topNodeType.create(null, content);
  pm.ydoc.transact(() => updateYFragment(pm.ydoc, pm.fragment, next, pm.meta), ACTION);
}

function posOf(node: ProseMirrorNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += node.child(i).nodeSize;
  return pos;
}

function span(size: number, a: number, b: number): [number, number] {
  const [x, y] = [a % (size + 1), b % (size + 1)];
  return [Math.min(x, y), Math.max(x, y)];
}

/** How many times each word stands in the tab's own view, over all its documents. */
function viewCounts(tab: Tab): Map<string, number> {
  const counts = new Map<string, number>();
  for (const doc of tab.docs.values()) for (const c of textOf(doc.getXmlFragment(BODY_FRAGMENT))) counts.set(c, (counts.get(c) ?? 0) + 1);
  return counts;
}

/**
 * Whether a document still holds everything `updates` put in, but for what
 * `own`, the tab's own deletions since, took out (D-261225-39), as the
 * tab's `whole()` asks it. Words another relay took away are gone from it,
 * so the tab sends the changes' own bytes and the room sees them.
 */
function whole(doc: Y.Doc, updates: readonly Uint8Array[], own: DeleteSet): boolean {
  const gone = Y.createDeleteSetFromStructStore(doc.store);
  return updates.every((update) =>
    Y.decodeUpdate(update).structs.every((s) => {
      if (s instanceof Y.Skip) return true;
      for (let clock = s.id.clock; clock < s.id.clock + s.length; clock++) {
        const id = Y.createID(s.id.client, clock);
        if (Y.isDeleted(gone, id) && !Y.isDeleted(own, id)) return false;
      }
      return true;
    }),
  );
}

/** A word's letters at most, and in a script written without spaces, where a run is soon a phrase (D-261225-37). */
const WORD_MAX = 40;
const UNSPACED_MAX = 10;
/** The scripts written without spaces, as the editor's own test of `typed` names them. */
const UNSPACED = /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmr}\p{scx=Mymr}\p{scx=Tibt}\p{scx=Tale}\p{scx=Talu}\p{scx=Lana}\p{scx=Java}\p{scx=Bali}]/u;

/**
 * Whether one transaction's update put at most one word into Yjs, as
 * D-261225-37 has it: one run without white space, of at most 40 letters
 * and at most 10 in a script written without spaces, across every string
 * it inserted. The model's own words are Han letters from U+4E00, so both
 * limits come up (LIVE-ASTRA-15).
 */
function writesOneWord(update: Uint8Array): boolean {
  let runs = 0;
  for (const struct of Y.decodeUpdate(update).structs) {
    if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentString)) continue;
    for (const run of struct.content.str.split(/\p{White_Space}+/u)) {
      if (run === "") continue;
      if (++runs > 1 || [...run].length > (UNSPACED.test(run) ? UNSPACED_MAX : WORD_MAX)) return false;
    }
  }
  return true;
}

function blocksOf(fragment: Y.XmlFragment): string[] {
  return fragment.toArray().map((child) => (child instanceof Y.XmlElement ? textOf(child) : child instanceof Y.XmlText ? child.toString() : ""));
}

function itemId(item: Y.Item): string {
  return `${item.id.client}:${item.id.clock}`;
}

function textOf(fragment: Y.XmlFragment | Y.XmlElement): string {
  let out = "";
  for (const child of fragment.toArray()) {
    if (child instanceof Y.XmlText) out += child.toString();
    else if (child instanceof Y.XmlElement) out += textOf(child);
  }
  return out;
}

/** Whether a scratch holds a struct its room does not. */
/** A block's words deleted and written again in the scratch under the room's client. Whether it wrote anything. */
function rewriteBlock(scratch: Scratch, block: number): boolean {
  if (scratch.fragment.length === 0) return false;
  const el = scratch.fragment.get(block % scratch.fragment.length);
  const text = el instanceof Y.XmlElement ? el.get(0) : null;
  if (!(text instanceof Y.XmlText) || text.length === 0) return false;
  const words = text.toString();
  scratch.ydoc.transact(() => {
    text.delete(0, text.length);
    text.insert(0, words);
  }, ROOM_ORIGIN);
  return true;
}

function gains(room: Y.Doc, scratch: Scratch): boolean {
  const held = Y.decodeStateVector(Y.encodeStateVector(room));
  for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(scratch.ydoc))) if (clock > (held.get(client) ?? 0)) return true;
  return false;
}

/** Whether the room holds a struct of a change, so the edit that carried it was applied whole. */
function heldByRoom(change: Change, held: Map<string, Map<number, number>>): boolean {
  for (const id of change.action?.added.keys() ?? []) if (held.has(id)) return true;
  for (const [doc, part] of change.docs) {
    const sv = held.get(doc);
    if (sv === undefined) continue;
    for (const [client, clock] of part.wrote ?? wroteBy(part.update)) if (clock < (sv.get(client) ?? 0)) return true;
  }
  return false;
}

/** The clients a copy names as its own for one document: those of the IDs its waiting changes wrote, kept through a reload. */
function mineOf(changes: readonly Change[], doc: string): Set<number> {
  return new Set(changes.flatMap((c) => c.docs.get(doc)!.wrote ?? wroteBy(c.docs.get(doc)!.update)).map(([client]) => client));
}

/** The IDs each struct of an update writes, as its client, first clock and length. */
function wroteBy(update: Uint8Array): Array<[number, number, number]> {
  return Y.decodeUpdate(update)
    .structs.filter((s) => !(s instanceof Y.Skip))
    .map((s) => [s.id.client, s.id.clock, s.length]);
}

/** The state vector of no state. */
const NO_STATE = Y.encodeStateVector(new Y.Doc());

/** A document of the tab as its device copy keeps it: its difference from `against`, encoded through a fresh collected document with no undo manager (section 5.11, M5D-ASTRA-20). */
function deviceDifference(tab: Tab, id: string, against: Uint8Array = tab.storedSv.get(id) ?? NO_STATE): Uint8Array {
  const fresh = new Y.Doc();
  Y.applyUpdate(fresh, Y.encodeStateAsUpdate(tab.docs.get(id)!));
  const difference = Y.encodeStateAsUpdate(fresh, against);
  fresh.destroy();
  return difference;
}

/** Whether a document still holds every struct its waiting changes wrote, but for their own deletions. */
function holdsAll(doc: Y.Doc, waiting: readonly Change[], id: string): boolean {
  const parts = waiting.map((c) => c.docs.get(id)!);
  return whole(doc, parts.map((p) => p.update), Y.mergeDeleteSets(parts.map((p) => p.own)));
}

/**
 * Applies a relay's or an `opened`'s bytes to a tab's document. When they
 * delete a struct the tab itself wrote in a change still waiting, which
 * stood in its document until then and which the tab did not delete
 * itself, the device copy is renewed as it stood just before them: the
 * copy kept before, joined with the document's difference since, or the
 * whole difference when none was kept (EDIT-OPUS-23, EDIT-OPUS-32,
 * EDIT-FABLE-34). The test asks of letters, never of whole changes: after
 * a reload each waiting change holds the document's one difference, so
 * once bytes had taken one word, every change read as lost already, and
 * bytes that then took a word typed after kept no copy, which left it
 * standing nowhere with nobody told (LIVE-ASTRA-19, ruling 94). The bytes
 * take a letter when their delete set names it or a block it sits in,
 * asked before they go in, since bytes that delete a block name its own
 * structs alone, never the letters another tab typed into it that their
 * writer had not seen. What the document has deleted once they apply
 * checks that answer (ruling 119).
 */
function applyKept(tab: Tab, id: string, doc: Y.Doc, update: Uint8Array, misjudged: string[]): void {
  const waiting = tab.pending.filter((c) => c.docs.has(id));
  const deletes = Y.decodeUpdate(update).ds;
  // Only a deletion takes words, so bytes that delete nothing need no copy encoded before them.
  if (waiting.length === 0 || deletes.clients.size === 0) {
    Y.applyUpdate(doc, update, REMOTE);
    return;
  }
  const blocks = blocksTaken(doc, waiting, id, deletes);
  const takes = blocks.size > 0;
  const gone = Y.createDeleteSetFromStructStore(doc.store);
  const kept = tab.kept.get(id);
  let before: { difference: Uint8Array; sv: Uint8Array; renewed: boolean; texts: KeptText[] } | null = null;
  if (takes) {
    const texts = [...(kept?.texts ?? [])];
    for (const block of blocks) {
      const text = textOf(block);
      const id = itemId(block._item!);
      // Only an entry of the same block holds this text: a short word that stands in another block's text as well was
      // shown nowhere once that entry was taken for it (EDIT-OPUS-43).
      if (!texts.some((entry) => entry.block === id && entry.text.includes(text))) texts.push({ block: id, text });
    }
    before = { difference: kept === undefined ? deviceDifference(tab, id) : Y.mergeUpdates([kept.difference, deviceDifference(tab, id, kept.sv)]), sv: Y.encodeStateVector(doc), renewed: kept !== undefined, texts };
  }
  Y.applyUpdate(doc, update, REMOTE);
  // The answer read after the bytes went in, from the document's deletions before and after, checks the one asked before.
  const took = tookWritten(waiting, id, gone, Y.createDeleteSetFromStructStore(doc.store));
  if (took !== takes) misjudged.push(`${id}: asked before the bytes, ${takes ? "taken" : "not taken"}, read after, ${took ? "taken" : "not taken"}`);
  if (before !== null) tab.kept.set(id, before);
}

/**
 * The top-level blocks holding a letter the waiting changes wrote that
 * bytes with the delete set `deletes` take, asked before they go in, so
 * the copy is encoded only when there is one (ruling 119). A letter that
 * stands, and that the tab did not delete itself, goes exactly when the
 * bytes name it or a block it sits in, since deleting a block deletes
 * everything in it.
 */
function blocksTaken(doc: Y.Doc, waiting: readonly Change[], id: string, deletes: DeleteSet): Set<Y.XmlElement> {
  const own = Y.mergeDeleteSets(waiting.map((c) => c.docs.get(id)!.own));
  const blocks = new Set<Y.XmlElement>();
  for (const c of waiting) {
    const part = c.docs.get(id)!;
    for (const [client, clock, length] of part.wrote ?? wroteBy(part.update)) {
      for (let k = Math.max(clock, 0); k < Math.min(clock + length, Y.getState(doc.store, client)); k++) {
        const at = Y.createID(client, k);
        if (Y.isDeleted(own, at)) continue;
        const struct = Y.getItem(doc.store, at);
        if (!(struct instanceof Y.Item) || struct.deleted) continue;
        let taken = Y.isDeleted(deletes, at);
        let top: Y.Item = struct;
        for (let block = (struct.parent as Y.AbstractType<unknown>)._item; block !== null; block = (block.parent as Y.AbstractType<unknown>)._item) {
          taken ||= Y.isDeleted(deletes, block.id);
          top = block;
        }
        if (taken && top.content instanceof Y.ContentType && top.content.type instanceof Y.XmlElement) blocks.add(top.content.type);
      }
    }
  }
  return blocks;
}

/**
 * Whether an ID the waiting changes wrote went between `gone` and `now`,
 * read in ID ranges: written by them, kept through a reload in `wrote`,
 * less what the document had deleted before and what the tab deleted
 * itself, cut with what it has deleted now.
 */
function tookWritten(waiting: readonly Change[], id: string, gone: DeleteSet, now: DeleteSet): boolean {
  const own = Y.mergeDeleteSets(waiting.map((c) => c.docs.get(id)!.own));
  return waiting.some((c) => {
    const part = c.docs.get(id)!;
    return (part.wrote ?? wroteBy(part.update)).some(([client, clock, length]) => {
      for (let k = clock; k < clock + length; k++) {
        const at = Y.createID(client, k);
        if (Y.isDeleted(now, at) && !Y.isDeleted(gone, at) && !Y.isDeleted(own, at)) return true;
      }
      return false;
    });
  });
}

/** Forgets each kept copy of a document no change waits on any more. */
function forgetKept(tab: Tab): void {
  for (const id of [...tab.kept.keys()]) if (!tab.pending.some((c) => c.docs.has(id))) tab.kept.delete(id);
}
