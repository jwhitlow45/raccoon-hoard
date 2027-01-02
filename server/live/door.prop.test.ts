import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { runSettings } from "#core/testing/property.ts";
import { anchorsIn, BODY_FRAGMENT, buildDocument } from "../pages/secrets.ts";
import { EditDoor, type EditIn } from "./door.ts";
import { Executors } from "./executor.ts";
import { Rooms, type Loaded, type Room, type RoomSecret } from "./rooms.ts";

/**
 * No edit a tab can send makes the edit door throw (docs/design/m5-coediting.md, Appendix L): edits with their
 * fields left out, doubled and crossed, updates and snapshots of the wrong document or of no document, anchors and
 * states of bytes no tab makes, a copy's `base` and `own` for some parts and not others, each answered and never
 * thrown, through `check()`, `finish()` and `take()`, with no ticket left behind. Three in four are whole edits as a
 * tab sends one, some with one thing crossed, since an edit refused by its lists never reaches the steps behind them:
 * a count holds that most runs pass the check and that each kind of edit does (doorSession.prop.test.ts plays several
 * in one room).
 */

const { seed, runs } = runSettings(process.env);

const CAMPAIGN = "c1";
const PAGE = "p1";
const B = "00000000-0000-4000-8000-00000000000b";
const A = "00000000-0000-4000-8000-00000000000a";
const F = "00000000-0000-4000-8000-00000000000f";
const IDS = [B, A, F] as const;
const DOCS = ["body", ...IDS] as const;
const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const doc = (...texts: string[]): BodyJson => ({ type: "doc", content: texts.map(paragraph) }) as BodyJson;

async function opened() {
  const rooms = new Rooms({
    load: async (_c, _a, page): Promise<Loaded> => {
      const body = buildDocument(doc("Ferry", "Dock"), 2 ** 28 + 1);
      const secret = buildDocument(doc("Vault"), 2 ** 28 + 2);
      const b: RoomSecret = { ydoc: secret, history: "h-b", storedSv: Y.encodeStateVector(secret), anchor: anchorsIn(body, [{ id: B, at: 1 }]).get(B)!, place: 0 };
      const room: Room = { campaign: CAMPAIGN, page, loader: "a1", client: 2 ** 28 + 9, owner: null, body: { ydoc: body, history: "h-body", storedSv: Y.encodeStateVector(body) }, secrets: new Map([[B, b]]), handles: new Map(), deleted: new Set([A]) };
      return { room, changed: new Set(), rev: 1 };
    },
    executors: new Executors(),
    log: { warn: () => undefined, error: () => undefined },
    quietMs: 1,
    firstMs: 1,
  });
  const loaded = await rooms.open(CAMPAIGN, "a1", PAGE);
  assert.ok("room" in loaded);
  return { rooms, room: loaded.room, door: new EditDoor({ rooms, log: { error: () => undefined } }) };
}

/** The bytes a tab could send where a document's update, state or snapshot goes, picked by `pick`. */
type Bytes = { kind: "typed" | "cut" | "state" | "snapshot" | "empty" | "none" | "garbage"; of: (typeof DOCS)[number]; garbage: Uint8Array };

const bytesArb: fc.Arbitrary<Bytes> = fc.record({
  kind: fc.constantFrom("typed", "cut", "state", "snapshot", "empty", "none", "garbage"),
  of: fc.constantFrom(...DOCS),
  garbage: fc.uint8Array({ maxLength: 24 }),
});

/** The room's document `of`, or a fresh one with words in it for a document the room does not hold. */
function sourceOf(room: Room, of: string): Y.Doc {
  if (of === "body") return room.body.ydoc;
  return room.secrets.get(of)?.ydoc ?? buildDocument(doc("Lost words"), 4_000 + of.length);
}

function bytesOf(room: Room, b: Bytes, client: number): Uint8Array {
  const source = sourceOf(room, b.of);
  if (b.kind === "empty") return Uint8Array.of(0, 0);
  if (b.kind === "none") return new Uint8Array();
  if (b.kind === "garbage") return b.garbage;
  if (b.kind === "state") return Y.encodeStateAsUpdate(source);
  if (b.kind === "snapshot") return Y.encodeSnapshot(Y.snapshot(source));
  const tab = new Y.Doc({ gc: true });
  tab.clientID = client;
  Y.applyUpdate(tab, Y.encodeStateAsUpdate(source));
  const sv = Y.encodeStateVector(tab);
  const fragment = tab.getXmlFragment(BODY_FRAGMENT);
  const first = fragment.get(0);
  if (b.kind === "typed" && first instanceof Y.XmlElement && first.get(0) instanceof Y.XmlText) (first.get(0) as Y.XmlText).insert(0, "ab ");
  else if (fragment.length > 0) fragment.delete(0, 1);
  const update = Y.encodeStateAsUpdate(tab, sv);
  tab.destroy();
  return update;
}

type Part = { doc: string; history: string; update: Bytes };

/** A part most often as a tab sends one, its document's own history and a change to it, else anything at all. */
const HISTORIES = { body: "h-body", [B]: "h-b" } as Record<string, string>;
const rightPart: fc.Arbitrary<Part> = fc.constantFrom("body", B).chain((d) => fc.record({ doc: fc.constant(d), history: fc.constant(HISTORIES[d]!), update: fc.record({ kind: fc.constantFrom("typed" as const, "cut" as const), of: fc.constant(d), garbage: fc.constant(new Uint8Array()) }) }));
const anyPart: fc.Arbitrary<Part> = fc.record({ doc: fc.constantFrom(...DOCS), history: fc.constantFrom("h-body", "h-b", "h-a", "h-x"), update: bytesArb });
/** A copy's `base` or `own` entry, most often a snapshot of a document the page holds. */
const snapshotOf = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom("body", B).map((d): [string, Bytes] => [d, { kind: "snapshot", of: d, garbage: new Uint8Array() }]) },
  { weight: 1, arbitrary: fc.tuple(fc.constantFrom(...DOCS), bytesArb) },
);
/** Most often nothing, as most edits carry, else what `arb` makes. */
const mostlyNone = <T>(arb: fc.Arbitrary<T[]>) => fc.oneof({ weight: 4, arbitrary: fc.constant<T[]>([]) }, { weight: 1, arbitrary: arb });
const idArb = fc.constantFrom(...IDS, "body");
const orderArb = fc.array(idArb, { maxLength: 4 });
const edits = fc.record({
  parts: fc.array(fc.oneof({ weight: 4, arbitrary: rightPart }, { weight: 1, arbitrary: anyPart }), { maxLength: 2 }),
  copy: fc.option(fc.record({ rev: fc.nat(3), base: fc.array(snapshotOf, { maxLength: 3 }), own: fc.array(snapshotOf, { maxLength: 3 }) }), { nil: null }),
  own: mostlyNone(fc.array(fc.tuple(fc.constantFrom(...DOCS), bytesArb), { maxLength: 2 })),
  add: mostlyNone(fc.array(fc.record({ id: idArb, anchor: bytesArb, at: fc.nat(3), state: bytesArb }), { maxLength: 2 })),
  delete: mostlyNone(fc.array(idArb, { maxLength: 3 })),
  move: mostlyNone(fc.array(fc.record({ id: idArb, anchor: bytesArb, at: fc.nat(3) }), { maxLength: 2 })),
  order: orderArb,
  reads: fc.oneof(fc.constant([B]), fc.subarray([...IDS])),
  typed: fc.boolean(),
  seen: fc.nat(3),
  last: fc.nat(3),
});

type Edit = typeof edits extends fc.Arbitrary<infer T> ? T : never;

/** A snapshot of document `d`, as a copy's `base` or `own` names one. */
const snapshotIn = (d: (typeof DOCS)[number]): [string, Bytes] => [d, { kind: "snapshot", of: d, garbage: new Uint8Array() }];

/** An edit as a tab sends it: its parts apart, a copy's `base` and `own` for each, a secret added, moved or deleted now and then, each where its sender reads it. */
const whole: fc.Arbitrary<Edit> = fc
  .record({
    docs: fc.subarray(["body", B] as const, { minLength: 1 }),
    kind: fc.constantFrom("typed" as const, "typed" as const, "cut" as const),
    copy: fc.boolean(),
    rows: fc.constantFrom("none", "none", "none", "add", "move", "delete"),
    at: fc.nat(2),
    typed: fc.boolean(),
  })
  .map(({ docs, kind, copy, rows, at, typed }): Edit => {
    const anchor: Bytes = { kind: "snapshot", of: "body", garbage: new Uint8Array() };
    const parts = docs.map((d): Part => ({ doc: d, history: HISTORIES[d]!, update: { kind, of: d, garbage: new Uint8Array() } }));
    return {
      parts: rows === "delete" && !docs.includes(B) ? [...parts, { doc: B, history: HISTORIES[B]!, update: { kind: "empty", of: B, garbage: new Uint8Array() } }] : parts,
      copy: copy ? { rev: 1, base: [snapshotIn("body"), snapshotIn(B)], own: [snapshotIn("body"), snapshotIn(B)] } : null,
      own: [],
      add: rows === "add" ? [{ id: F, anchor, at, state: { kind: "state", of: F, garbage: new Uint8Array() } }] : [],
      delete: rows === "delete" ? [B] : [],
      move: rows === "move" ? [{ id: B, anchor, at }] : [],
      order: rows === "add" ? [B, F] : rows === "move" ? [B] : [],
      reads: [B],
      typed,
      seen: 0,
      last: 0,
    };
  });

/** A whole edit with one of its fields as anything at all. */
const crossed = fc.tuple(whole, edits, fc.constantFrom("parts", "copy", "own", "add", "delete", "move", "order", "reads", "seen")).map(([e, any, field]): Edit => ({ ...e, [field]: any[field as keyof Edit] }));

/** An anchor from `b`: a real one into the body at `at` where it asks for a snapshot, else its bytes. */
function anchorOf(room: Room, id: string, b: Bytes, at: number): Uint8Array {
  if (b.kind === "snapshot") return anchorsIn(room.body.ydoc, [{ id, at }]).get(id)!;
  return bytesOf(room, b, 91);
}

test("no edit a tab can send makes the door throw, whatever is left out, doubled or crossed", async () => {
  const met = { runs: 0, checked: 0, finished: 0, taken: 0, copies: 0, rows: 0 };
  await fc.assert(
    fc.asyncProperty(fc.oneof({ weight: 4, arbitrary: whole }, { weight: 2, arbitrary: crossed }, { weight: 2, arbitrary: edits }), async (e) => {
      const t = await opened();
      try {
        const room = t.room;
        const sent: EditIn = {
          sub: 1,
          from: 1,
          by:
            e.copy === null
              ? { live: { seen: e.seen, last: e.last, own: new Map(e.own.map(([d, b]) => [d, bytesOf(room, b, 83)])) } }
              : { copy: { rev: e.copy.rev, base: new Map(e.copy.base.map(([d, b]) => [d, bytesOf(room, b, 81)])), own: new Map(e.copy.own.map(([d, b]) => [d, bytesOf(room, b, 82)])) } },
          typed: e.typed,
          parts: e.parts.map((p, i) => ({ doc: p.doc, history: p.history, update: bytesOf(room, p.update, 70 + i) })),
          add: e.add.map((a, i) => ({ id: a.id, anchor: anchorOf(room, a.id, a.anchor, a.at), state: bytesOf(room, a.state, 60 + i) })),
          delete: e.delete,
          move: e.move.map((m) => ({ id: m.id, anchor: anchorOf(room, m.id, m.anchor, m.at) })),
          order: e.order,
          reads: new Set(e.reads),
        };
        t.door.meet(CAMPAIGN, PAGE, 1, 0);
        const checked = await t.door.check(CAMPAIGN, PAGE, sent);
        met.runs++;
        if (checked.ok) {
          met.checked++;
          const finished = await t.door.finish(checked.ticket, { plans: new Map(), readers: new Map() });
          if (finished.ok) {
            met.finished++;
            if (e.copy !== null) met.copies++;
            if (e.add.length + e.move.length + e.delete.length > 0) met.rows++;
          }
          if (finished.ok && !finished.first) {
            assert.ok((await t.door.take(checked.ticket, [[1, 1]], [[1, 1]])).ok);
            met.taken++;
          } else t.door.drop(checked.ticket);
        }
        assert.equal(t.door.held, 0, "no ticket left");
      } finally {
        await t.rooms.stop();
      }
    }),
    { seed, numRuns: runs ?? 300 },
  );
  assert.ok(met.checked * 2 > met.runs, `most pass the check: ${JSON.stringify(met)}`);
  if (runs === undefined) assert.ok(met.finished > 100 && met.taken > 50 && met.copies > 30 && met.rows > 30, JSON.stringify(met));
});
