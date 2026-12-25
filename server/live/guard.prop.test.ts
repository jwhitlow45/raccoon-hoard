import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import * as Y from "yjs";
import { holds } from "#core/testing/property.ts";
import { secretAction } from "#shared/live/secretAction.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { actionBlocks, actionRecord, GuardRecords, namesOf, touchedBlocks } from "./guard.ts";
import { makeScratch } from "./scratch.ts";

/**
 * A secret action and another tab's edit made at once, in either order of
 * arrival: whenever the guard lets the second through, the merged body
 * holds none of the taken block's text and every word the other tab typed
 * (docs/design/m5-coediting.md, section 5.5, D-261222-139).
 */

const ROOM_CLIENT = 2 ** 30;
const SECRET = "33333333-3333-4333-8333-333333333333";
const BLOCKS = 6;
const [A, B] = [1, 2];

type Edit = { kind: "type" | "split" | "joinUp" | "joinDown" | "delete" | "insert"; block: number };
const edit: fc.Arbitrary<Edit> = fc.record({ kind: fc.constantFrom("type", "split", "joinUp", "joinDown", "delete", "insert"), block: fc.nat({ max: BLOCKS - 1 }) });

const para = (text: string) => {
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(text)]);
  return p;
};
const fragmentOf = (doc: Y.Doc) => doc.getXmlFragment(BODY_FRAGMENT);
const textOf = (doc: Y.Doc, i: number) => (fragmentOf(doc).get(i) as Y.XmlElement).get(0) as Y.XmlText;
const bodyText = (doc: Y.Doc) => fragmentOf(doc).toArray().map((b) => ((b as Y.XmlElement).get(0) as Y.XmlText | undefined)?.toString() ?? "").join("|");

function tabOf(room: Y.Doc, client: number): Y.Doc {
  const doc = new Y.Doc({ gc: false });
  doc.clientID = client;
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(room));
  return doc;
}

function change(doc: Y.Doc, fn: () => void): Uint8Array {
  let out: Uint8Array | null = null;
  const take = (u: Uint8Array) => (out = u);
  doc.on("update", take);
  doc.transact(fn);
  doc.off("update", take);
  return out ?? new Uint8Array([0, 0]);
}

/** Another tab's edit of the body, by its kind, at a block. Every word it types is "QQ". */
function apply(doc: Y.Doc, e: Edit): void {
  const f = fragmentOf(doc);
  const at = e.block;
  if (e.kind === "type") textOf(doc, at).insert(1, "QQ");
  else if (e.kind === "split") {
    const text = textOf(doc, at).toString();
    textOf(doc, at).delete(1, text.length - 1);
    f.insert(at + 1, [para(text.slice(1))]);
  } else if (e.kind === "joinUp" && at > 0) {
    const text = textOf(doc, at).toString();
    f.delete(at, 1);
    textOf(doc, at - 1).insert(textOf(doc, at - 1).length, text);
  } else if (e.kind === "joinDown" && at < f.length - 1) {
    const text = textOf(doc, at + 1).toString();
    f.delete(at + 1, 1);
    textOf(doc, at).insert(textOf(doc, at).length, text);
  } else if (e.kind === "delete") f.delete(at, 1);
  else if (e.kind === "insert") f.insert(at + 1, [para("QQ")]);
}

test("no word typed beside a secret action is lost or left public, in either order", () => {
  holds(
    fc.property(fc.nat({ max: BLOCKS - 1 }), edit, fc.boolean(), (taken, other, actionFirst) => {
      const room = { body: new Y.Doc(), secret: new Y.Doc() };
      room.body.clientID = 7;
      fragmentOf(room.body).insert(
        0,
        Array.from({ length: BLOCKS }, (_, i) => para(`b${i}x`)),
      );
      const a = { body: tabOf(room.body, 11), secret: tabOf(room.secret, 12) };
      const b = tabOf(room.body, 21);
      const records = new GuardRecords(() => 0);
      records.meet(A, 0);
      records.meet(B, 0);

      const takenText = textOf(a.body, taken).toString();
      const action = { body: change(a.body, () => fragmentOf(a.body).delete(taken, 1)), secret: change(a.secret, () => fragmentOf(a.secret).insert(0, [para(takenText)])) };
      const otherUpdate = change(b, () => apply(b, other));

      const runAction = (seen: number): boolean => {
        const body = makeScratch(Y.encodeStateAsUpdate(room.body), action.body, ROOM_CLIENT);
        const secret = makeScratch(Y.encodeStateAsUpdate(room.secret), action.secret, ROOM_CLIENT);
        assert.ok(body.ok && secret.ok);
        const found = secretAction(
          [
            { doc: "body", fragment: body.scratch.fragment, deletions: Y.decodeUpdate(action.body).ds, gains: false },
            { doc: SECRET, fragment: secret.scratch.fragment, deletions: Y.decodeUpdate(action.secret).ds, gains: true },
          ],
          [],
          [],
        );
        assert.ok(found !== null);
        if (records.checkLive({ sub: A, seen, last: 1, from: A, names: namesOf([{ doc: "body", update: action.body }]), action: actionBlocks(found) }) !== "pass") return false;
        records.record({ from: A, numbers: [[A, seen + 1], [B, seen + 1]], blocks: new Map([["body", touchedBlocks(body.scratch, action.body)]]), action: actionRecord(found) });
        Y.applyUpdate(room.body, action.body);
        Y.applyUpdate(room.secret, action.secret);
        return true;
      };
      const runOther = (seen: number): boolean => {
        if (records.checkLive({ sub: B, seen, last: 1, from: B, names: namesOf([{ doc: "body", update: otherUpdate }]), action: null }) !== "pass") return false;
        const body = makeScratch(Y.encodeStateAsUpdate(room.body), otherUpdate, ROOM_CLIENT);
        assert.ok(body.ok);
        records.record({ from: B, numbers: [[A, seen + 1], [B, seen + 1]], blocks: new Map([["body", touchedBlocks(body.scratch, otherUpdate)]]) });
        Y.applyUpdate(room.body, otherUpdate);
        return true;
      };

      const [first, second] = actionFirst ? [runAction, runOther] : [runOther, runAction];
      assert.ok(first(0));
      const both = second(0);
      const [actionApplied, otherApplied] = [actionFirst || both, !actionFirst || both];
      const text = bodyText(room.body);
      // Each block's own words end in its index and "x", which a split keeps together and a join moves whole.
      for (let i = 0; i < BLOCKS; i++) {
        const gone = (actionApplied && i === taken) || (otherApplied && other.kind === "delete" && other.block === i);
        assert.equal(text.includes(`${i}x`), !gone, `block ${i}'s words in ${text}`);
      }
      const typed = (t: string) => (t.match(/QQ/g) ?? []).length;
      if (otherApplied) assert.equal(typed(text), typed(bodyText(b)), `a typed word is lost: ${text}`);
    }),
    300,
  );
});
