import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import type { DeleteSet } from "#shared/live/secretAction.ts";
import { holds } from "#core/testing/property.ts";
import { BODY_FRAGMENT, buildDocument } from "../pages/secrets.ts";
import { convertPart } from "./bounds.ts";
import { cleanedUp, wordsGone } from "./gone.ts";
import { deletedSince, makeScratch } from "./scratch.ts";

/**
 * The words an edit's apply deleted and the cleanup of a text's marks, read from what the scratch deleted after the
 * room's state (`deletedSince()`), against the readings over every struct of the room and the scratch's whole delete
 * set they replaced, over random pages with a history, edits made from an older state than the room's, and the
 * conversion's own deletions (docs/design/m5-coediting.md, section 7, Pacing).
 */

/** The reading it replaced: every live word of the room that the scratch's whole delete set holds, less `did`. */
function wordsGoneByWalk(room: Y.Doc, after: Y.Doc, did: DeleteSet): DeleteSet | null {
  const clients = new Map<number, Array<{ clock: number; len: number }>>();
  const gone = Y.createDeleteSetFromStructStore(after.store);
  for (const [client, structs] of room.store.clients) {
    for (const s of structs) {
      if (!(s instanceof Y.Item) || s.deleted) continue;
      const word = s.content instanceof Y.ContentString || (s.content instanceof Y.ContentType && s.content.type instanceof Y.XmlElement && s.content.type.nodeName === "pageMention");
      for (let clock = s.id.clock; word && clock < s.id.clock + s.length; clock++) {
        const id = Y.createID(client, clock);
        if (!Y.isDeleted(gone, id) || Y.isDeleted(did, id)) continue;
        const ranges = clients.get(client) ?? [];
        clients.set(client, ranges);
        const last = ranges.at(-1);
        if (last !== undefined && last.clock + last.len === clock) last.len++;
        else ranges.push({ clock, len: 1 });
      }
    }
  }
  return clients.size === 0 ? null : Object.assign(Y.createDeleteSet(), { clients: clients as DeleteSet["clients"] });
}

/** The reading it replaced: a deletion of the scratch's whole delete set that neither the room's nor the update's holds. */
function cleanedUpByWalk(room: Y.Doc, scratch: Y.Doc, update: DeleteSet): boolean {
  const before = Y.createDeleteSetFromStructStore(room.store);
  for (const [client, ranges] of Y.createDeleteSetFromStructStore(scratch.store).clients) {
    for (const { clock, len } of ranges) {
      for (let c = clock; c < clock + len; c++) {
        const id = Y.createID(client, c);
        if (!Y.isDeleted(before, id) && !Y.isDeleted(update, id)) return true;
      }
    }
  }
  return false;
}

/** A delete set as bytes, which name the same IDs whatever the order its clients were made in. */
const bytesOf = (ds: DeleteSet | null) => (ds === null ? null : Buffer.from(Y.encodeSnapshot(Y.createSnapshot(ds, new Map()))).toString("base64"));

type Op = { kind: "type" | "cut" | "block" | "bold" | "mention" | "first"; at: number; size: number; words: string };
const op = fc.record({ kind: fc.constantFrom("type", "cut", "block", "bold", "mention", "first"), at: fc.nat(), size: fc.integer({ min: 1, max: 6 }), words: fc.stringMatching(/^[a-z]{1,4}$/) }) as fc.Arbitrary<Op>;

/**
 * One change of a tab's copy: letters typed, a range cut, a block deleted while another stands, a range made bold, a
 * mention deleted, or the first line of a list item, without which the schema refuses the item, so the conversion
 * deletes it with the lines nested in it, which its own edit never named.
 */
function change(ydoc: Y.Doc, o: Op): void {
  const fragment = ydoc.getXmlFragment(BODY_FRAGMENT);
  if (o.kind === "first" || o.kind === "mention") {
    const wanted = o.kind === "first" ? "listItem" : "paragraph";
    const found: Y.XmlElement[] = [];
    const visit = (type: Y.XmlFragment | Y.XmlElement) => {
      for (const child of type.toArray()) {
        if (!(child instanceof Y.XmlElement)) continue;
        if (child.nodeName === wanted) found.push(child);
        visit(child);
      }
    };
    visit(fragment);
    const at = found[o.at % Math.max(1, found.length)];
    if (at === undefined) return;
    const i = o.kind === "first" ? 0 : at.toArray().findIndex((c) => c instanceof Y.XmlElement);
    if (i >= 0 && at.length > i) at.delete(i, 1);
    return;
  }
  const blocks = fragment.toArray().filter((b): b is Y.XmlElement => b instanceof Y.XmlElement && b.nodeName === "paragraph");
  if (o.kind === "block") {
    if (fragment.length > 1) fragment.delete(o.at % fragment.length, 1);
    return;
  }
  const block = blocks[o.at % Math.max(1, blocks.length)];
  const text = block?.get(0);
  if (!(text instanceof Y.XmlText)) return;
  const at = o.at % (text.length + 1);
  if (o.kind === "type") text.insert(at, o.words);
  else if (o.kind === "cut") text.delete(Math.min(at, Math.max(0, text.length - 1)), Math.min(o.size, text.length - Math.min(at, Math.max(0, text.length - 1))));
  else text.format(Math.min(at, Math.max(0, text.length - 1)), o.size, { bold: {} });
}

/** `ops` made by a tab of `client` on its copy of `from`, as the update it sends. */
function updateOf(from: Uint8Array, ops: readonly Op[], client: number): Uint8Array {
  const tab = new Y.Doc({ gc: true });
  tab.clientID = client;
  Y.applyUpdate(tab, from);
  const sv = Y.encodeStateVector(tab);
  for (const o of ops) change(tab, o);
  const update = Y.encodeStateAsUpdate(tab, sv);
  tab.destroy();
  return update;
}

type J = Record<string, unknown>;
const line = (...content: J[]): J => ({ type: "paragraph", content });
const words = (text: string): J => ({ type: "text", text });
const mention: J = { type: "pageMention", attrs: { link: "00000000-0000-4000-8000-0000000000c1", text: "Harbor" } };
const item = (...content: J[]): J => ({ type: "listItem", content });
const list = (...content: J[]): J => ({ type: "bulletList", content });
/** Lines with a mention and a list nested in a list's item, after the plain ones. */
const NESTED: J[] = [line(words("See "), mention), list(item(line(words("top")), list(item(line(words("under "), mention, words(" it"))))), item(line(words("last"))))];

/** Whether a delete set names a mention of the document. */
function namesMention(room: Y.Doc, ds: DeleteSet | null): boolean {
  if (ds === null) return false;
  for (const structs of room.store.clients.values()) for (const s of structs) if (s instanceof Y.Item && s.content instanceof Y.ContentType && s.content.type instanceof Y.XmlElement && s.content.type.nodeName === "pageMention" && Y.isDeleted(ds, s.id)) return true;
  return false;
}

test("reads the same words gone, and the same cleanup, from what the scratch deleted since the room's state as from every struct of both", () => {
  const page = fc.array(fc.stringMatching(/^[a-z ]{1,12}$/), { minLength: 2, maxLength: 6 });
  const met = { runs: 0, converted: 0, mentions: 0 };
  holds(
    fc.property(page, fc.array(op, { maxLength: 6 }), fc.array(op, { maxLength: 6 }), fc.array(op, { minLength: 1, maxLength: 6 }), fc.boolean(), (lines, history, unseen, edit, whole) => {
      const json = { type: "doc", content: [...lines.map((text) => line(words(text))), ...NESTED] } as BodyJson;
      const room = buildDocument(json, 2 ** 28 + 1);
      // The room's history, then the state the sending tab copied, then what others wrote after it.
      Y.applyUpdate(room, updateOf(Y.encodeStateAsUpdate(room), history, 101));
      const copied = Y.encodeStateAsUpdate(room);
      Y.applyUpdate(room, updateOf(copied, unseen, 102));
      const update = updateOf(copied, edit, 103);
      const made = makeScratch(Y.encodeStateAsUpdate(room), update, 2 ** 28 + 9);
      if (!made.ok) return;
      met.runs++;
      let wrote = false;
      made.scratch.ydoc.on("update", () => (wrote = true));
      convertPart(made.scratch, null);
      if (wrote) met.converted++;
      // A live edit's delete set, or a part of it as a narrower `own`.
      const ds = Y.decodeUpdate(update).ds;
      const did = whole ? ds : Object.assign(Y.createDeleteSet(), { clients: new Map([...ds.clients].slice(0, 1)) });
      const gone = wordsGone(room, deletedSince(made.scratch), did);
      if (namesMention(room, gone)) met.mentions++;
      assert.equal(bytesOf(gone), bytesOf(wordsGoneByWalk(room, made.scratch.ydoc, did)));
      assert.equal(cleanedUp(room, made.scratch.ydoc, deletedSince(made.scratch), ds), cleanedUpByWalk(room, made.scratch.ydoc, ds));
      made.scratch.ydoc.destroy();
      room.destroy();
    }),
    500,
  );
  assert.ok(met.converted * 10 > met.runs && met.mentions * 50 > met.runs, `the conversion deleted in ${met.converted} and a mention was among the words in ${met.mentions} of ${met.runs} runs`);
});
