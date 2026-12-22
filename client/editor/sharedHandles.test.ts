import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { checkDocument, SHARED_SECRET_HANDLE } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import type { LinkMap } from "#shared/pages.ts";
import { joinBackward, splitBlock } from "@tiptap/pm/commands";
import { history, redo, redoDepth, undo, undoDepth } from "@tiptap/pm/history";
import { Fragment, Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import { Autosave, type SaveRequest } from "../lib/autosave.ts";
import { LinkView } from "./linkView.ts";
import { CHECKING, deleteSecret, linkHandles, makeSecret, restoreSecret, secretRulesPlugin, secretsIn } from "./secrets.ts";
import { prepareDocument } from "./session.ts";
import { renewedHandle, renewSharedHandles, renewSharedInJson, sha256, type Renewed } from "./sharedHandles.ts";

/*
 * No two secrets of a DM's document hold one handle (M4C4-ASTRA-09,
 * B4-FABLE-14): the ordinary steps that leave one handle in two secrets,
 * Enter inside a page link and **Link** over two blocks, each followed by
 * **Make secret** on each part, a part of a link moved from one secret to
 * another, a paste into a secret, and Undo and redo of each, leave a
 * document the check takes, the first secret keeping the handle and a
 * later one's copy taking one of its own, named with its target for the
 * next save. A save of a document that never met that step renews it the
 * same way, so every save and resend sends one handle.
 */

const H = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DEAD = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const PAGE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "33333333-3333-4333-8333-333333333333";
/** The check's handle: a version 4 UUID in lower case (Appendix C). */
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const text = (t: string, link?: string) => (link === undefined ? { type: "text", text: t } : { type: "text", text: t, marks: [{ type: "pageLink", attrs: { link } }] });
const p = (...content: unknown[]) => ({ type: "paragraph", content });
const mention = (link: string, label: string) => ({ type: "pageMention", attrs: { link, text: label } });
const secret = (id: string, ...content: unknown[]) => ({ type: "secret", attrs: { id }, content });
const doc = (...content: unknown[]) => editorSchema.nodeFromJSON({ type: "doc", content });

/** Every link handle each top-level node holds, in order: "body" for a public block, else the secret's ID. */
function holders(node: ProseMirrorNode): Array<[string, string[]]> {
  const out: Array<[string, string[]]> = [];
  node.forEach((child) => out.push([child.type.name === "secret" ? String(child.attrs.id) : "body", linkHandles(child.toJSON())]));
  return out;
}

/**
 * An editor's state under the rule for secrets and the history, wired to a
 * real link view as the page's editor wires it: a step that renews a
 * handle names its target in the view, for the next save's `newLinks`.
 */
function editor(node: ProseMirrorNode, map: LinkMap = { [H]: target(PAGE) }) {
  const view = new LinkView(map, (id) => id);
  const heard: Renewed[][] = [];
  let s = EditorState.create({
    doc: node,
    plugins: [
      history(),
      secretRulesPlugin({
        // A secret history brings back names its links' targets as the page's editor names them, from the map.
        known: (handle) => view.pageOf(handle) !== null,
        returned: (back) => {
          for (const [old, handle] of back.renewed) {
            const pageId = view.pageOf(old);
            if (pageId !== null) view.made(handle, pageId, view.resolve(old));
          }
        },
        targets: view,
        renewed: (renewed) => {
          heard.push(renewed);
          for (const { old, handle, pageId } of renewed) if (pageId !== null) view.made(handle, pageId, view.resolve(old));
        },
      }),
    ],
  });
  const apply = (tr: Transaction) => (s = s.apply(tr));
  const select = (from: number, to: number) => apply(s.tr.setSelection(TextSelection.create(s.doc, from, to)));
  return {
    map,
    view,
    heard,
    state: () => s,
    apply,
    select,
    run: (command: (state: EditorState, dispatch: (tr: Transaction) => void) => boolean) => command(s, apply),
    /** Make secret on the top-level block at `index`, as the bar's button runs it. */
    make: (index: number, id: string) => {
      const at = inside(s.doc, index);
      select(at, at + s.doc.child(index).content.size);
      apply(makeSecret(s, id)!);
    },
  };
}

function target(pageId: string) {
  return { pageId, title: "Saltmere", type: "place" as const, status: null, cover: null, part: "body" as const };
}

/** The position just inside the text of the top-level block at `index`. */
function inside(node: ProseMirrorNode, index: number, depth = 1): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += node.child(i).nodeSize;
  return pos + depth;
}

/** The document passes the check, and every handle its secrets hold is one the page's map knows or the next save names. */
function saves(e: ReturnType<typeof editor>, why: string): void {
  const json = e.state().doc.toJSON();
  const checked = checkDocument(json);
  assert.equal(checked.ok, true, `${why}: ${checked.ok ? "" : checked.problem}`);
  const next = e.view.newLinks(json);
  for (const [where, handles] of holders(e.state().doc)) {
    if (where === "body") continue;
    for (const handle of handles) assert.ok(Object.hasOwn(e.map, handle) || handle === DEAD || Object.hasOwn(next, handle), `${why}: ${handle} has its target in the page's map or in newLinks`);
  }
  const prepared = prepareDocument(json, { newLinks: (d) => e.view.newLinks(d), links: e.view });
  assert.ok(prepared.ok, why);
  assert.deepEqual(prepared.doc, checked.ok ? checked.doc : null, `${why}: the save sends the editor's document as it is`);
}

/** Undo and redo, pressed on: each press that moves leaves a document that saves. */
function pressesOn(e: ReturnType<typeof editor>, why: string): void {
  for (const command of [undo, undo, undo, redo, redo, redo, undo, redo]) {
    const depth = command === undo ? undoDepth : redoDepth;
    const was = depth(e.state());
    if (e.run(command)) assert.ok(depth(e.state()) < was, "a press moves past its step");
    saves(e, `${why}, after ${command === undo ? "undo" : "redo"}`);
  }
}

test("SHA-256 answers what node:crypto answers, at every padding edge, and a renewed handle is a version 4 UUID in lower case that depends on the old handle and the secret alone", () => {
  for (const length of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1_000]) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 131 + length) % 256);
    assert.equal(Buffer.from(sha256(bytes)).toString("hex"), createHash("sha256").update(bytes).digest("hex"), `${length} bytes`);
  }
  assert.equal(Buffer.from(sha256(new TextEncoder().encode("abc"))).toString("hex"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const handle = renewedHandle(H, S2);
  assert.match(handle, V4);
  assert.equal(renewedHandle(H, S2), handle, "the same every time");
  assert.notEqual(renewedHandle(H, S3), handle, "another secret's");
  assert.notEqual(renewedHandle(DEAD, S2), handle, "another handle's");
  assert.notEqual(handle, H);
});

test("Enter inside a typed page link, then Make secret on each part: the first secret keeps the handle, the second's copy takes its own, named with its target for the next save, and the document saves (M4C4-ASTRA-09)", () => {
  for (const order of [[0, 1], [1, 0]] as const) {
    const e = editor(doc(p(text("Ask at "), text("Saltmere Road", H), text(" at dawn."))));
    // Enter between "Saltmere" and " Road": both halves keep the link's handle.
    const at = inside(e.state().doc, 0) + "Ask at Saltmere".length;
    e.select(at, at);
    assert.equal(e.run(splitBlock), true);
    assert.deepEqual(holders(e.state().doc), [["body", [H]], ["body", [H]]]);
    // Make secret on each part, the first part first and then the other way round. Neither goes into the history.
    const ids = [S1, S2];
    for (const index of order) e.make(index, ids[index]!);
    assert.deepEqual(secretsIn(e.state().doc), [S1, S2]);
    const renewed = renewedHandle(H, S2);
    assert.deepEqual(holders(e.state().doc), [[S1, [H]], [S2, [renewed]]], "the first in the document keeps it, as the server gives it the row");
    assert.deepEqual(e.view.newLinks(e.state().doc.toJSON()), { [renewed]: PAGE });
    assert.equal(e.view.resolve(renewed)?.pageId, PAGE, "the copy shows its target at once");
    assert.deepEqual(e.heard, [[{ old: H, handle: renewed, pageId: PAGE }]], "once, by the step that made the second holder");
    assert.equal(e.state().doc.child(1).textContent, " Road at dawn.", "the words stay");
    saves(e, "split and made secret");
    assert.equal(undoDepth(e.state()), 1, "the split alone is in the history");
    pressesOn(e, "split and made secret");
  }
});

test("Link over a selection that spans two blocks, then Make secret on each, renews the second's copy (B4-FABLE-14), and Link across two secrets at once renews in the same step, which one Ctrl+Z takes back whole", () => {
  const e = editor(doc(p(text("North gate")), p(text("South gate"))));
  // The bar's Link over both blocks sets one mark with one handle on each, as TipTap's setMark does over a range.
  const from = inside(e.state().doc, 0);
  const to = inside(e.state().doc, 1) + "South gate".length;
  e.apply(e.state().tr.addMark(from, to, editorSchema.marks.pageLink!.create({ link: H })));
  assert.deepEqual(holders(e.state().doc), [["body", [H]], ["body", [H]]]);
  e.make(0, S1);
  e.make(1, S2);
  assert.deepEqual(holders(e.state().doc), [[S1, [H]], [S2, [renewedHandle(H, S2)]]]);
  saves(e, "linked over two blocks and made secret");
  pressesOn(e, "linked over two blocks and made secret");

  const both = editor(doc(secret(S1, p(text("North gate"))), secret(S2, p(text("South gate")))));
  const start = inside(both.state().doc, 0, 2);
  const end = inside(both.state().doc, 1, 2) + "South gate".length;
  both.apply(both.state().tr.addMark(start, end, editorSchema.marks.pageLink!.create({ link: H })).setTime(1_000));
  assert.deepEqual(holders(both.state().doc), [[S1, [H]], [S2, [renewedHandle(H, S2)]]]);
  saves(both, "linked across two secrets");
  assert.equal(both.run(undo), true);
  assert.deepEqual(holders(both.state().doc), [[S1, []], [S2, []]], "Ctrl+Z takes the link back from both, the renewed copy too");
  assert.equal(both.run(redo), true);
  assert.deepEqual(holders(both.state().doc), [[S1, [H]], [S2, [renewedHandle(H, S2)]]], "and redo brings the same handles back");
  pressesOn(both, "linked across two secrets");
});

test("a part of a link moved from one secret into another takes a handle of its own there, and its undo and redo save too (M4C4-ASTRA-09)", () => {
  const e = editor(doc(secret(S1, p(text("Saltmere Road", H))), secret(S2, p(text("Meet at ")))));
  // A drag that moves "Road" to the end of the second secret's line: a delete and an insert in one step.
  const roadFrom = inside(e.state().doc, 0, 2) + "Saltmere ".length;
  const roadTo = roadFrom + "Road".length;
  const slice = e.state().doc.slice(roadFrom, roadTo);
  const tr = e.state().tr.delete(roadFrom, roadTo);
  const into = tr.mapping.map(inside(e.state().doc, 1, 2) + "Meet at ".length);
  tr.replace(into, into, slice);
  e.apply(tr.setTime(1_000));
  assert.deepEqual(holders(e.state().doc), [[S1, [H]], [S2, [renewedHandle(H, S2)]]]);
  assert.equal(e.state().doc.child(1).textContent, "Meet at Road");
  saves(e, "a part moved");
  assert.equal(e.run(undo), true);
  assert.deepEqual(holders(e.state().doc), [[S1, [H]], [S2, []]], "the move and its renewal undo together");
  assert.equal(e.state().doc.child(0).textContent, "Saltmere Road");
  pressesOn(e, "a part moved");
});

test("a paste into a secret of a link an earlier secret holds renews the pasted copy, a join of two secrets does not happen, and Delete secret's Undo and a redo bring a secret back under handles of its own (M4C4-ASTRA-09)", () => {
  const e = editor(doc(secret(S1, p(text("Saltmere Road", H))), secret(S2, p(text("Meet at ")))));
  // A slice that keeps the link's handle, as ProseMirror's own copy within the editor would carry it.
  const linked = new Slice(Fragment.from(editorSchema.text("Saltmere", [editorSchema.marks.pageLink!.create({ link: H })])), 0, 0);
  const at = inside(e.state().doc, 1, 2) + "Meet at ".length;
  e.select(at, at);
  e.apply(e.state().tr.replaceSelection(linked).setMeta("paste", true).setTime(1_000));
  assert.deepEqual(holders(e.state().doc), [[S1, [H]], [S2, [renewedHandle(H, S2)]]]);
  saves(e, "pasted into a secret");

  // Backspace at the start of the second secret would join it to the first, taking its ID away: the rule refuses it.
  const join = editor(doc(secret(S1, p(text("North", H))), secret(S2, p(text("South", renewedHandle(H, S2))))), { [H]: target(PAGE), [renewedHandle(H, S2)]: target(PAGE) });
  const start = inside(join.state().doc, 1, 2);
  join.select(start, start);
  const before = join.state().doc;
  join.run(joinBackward);
  assert.ok(join.state().doc.eq(before), "nothing joins");
  saves(join, "a join tried");

  // Delete secret on the second, then its Undo: the secret comes back under a new ID with new handles, never the first's.
  const restored = editor(doc(secret(S1, p(text("North", H))), p(text("South", H))));
  restored.make(1, S2);
  const removed = deleteSecret(restored.state(), S2)!;
  restored.apply(removed.tr);
  let n = 0;
  const back = restoreSecret(restored.state(), removed.removed, S3, () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`)!;
  restored.apply(back.tr);
  const [first, second] = holders(restored.state().doc);
  assert.deepEqual(first, [S1, [H]]);
  assert.equal(second?.[0], S3);
  assert.ok(!second?.[1].includes(H), "the secret brought back holds none of the first's handles");
  assert.equal(checkDocument(restored.state().doc.toJSON()).ok, true);

  // A redo that brings back a secret Delete secret took brings it under new handles too, never the first secret's.
  const redone = editor(doc(secret(S1, p(text("North", H))), p(text("start"))));
  const end = redone.state().doc.content.size;
  const pasted = [p(text("A")), p(text("South", H)), p(text("C"))].map((b) => editorSchema.nodeFromJSON(b));
  redone.apply(redone.state().tr.replace(end, end, new Slice(Fragment.from(pasted), 0, 0)).setTime(5_000));
  redone.make(3, S2);
  assert.deepEqual(holders(redone.state().doc)[3], [S2, [renewedHandle(H, S2)]]);
  assert.equal(redone.run(undo), true, "the paste goes, its secret stays");
  redone.apply(deleteSecret(redone.state(), S2)!.tr);
  assert.equal(redone.run(redo), true);
  const returned = holders(redone.state().doc).filter(([where]) => where !== "body");
  assert.equal(returned.length, 2);
  assert.deepEqual(returned[0], [S1, [H]]);
  assert.ok(returned[1]![0] !== S2 && !returned[1]![1].includes(H), "a new secret, holding none of the first's handles");
  pressesOn(redone, "a secret a redo brought back");
});

test("a copy in a later secret whose target the editor cannot name turns into its stored text, a mention's label and a page link's words, never the live name, and the public body's handle is never renewed (M4C4-ASTRA-09)", () => {
  // A document a save before the rule stored: the public body, the first secret and the second hold a mention and a
  // page link each, under one handle, whose targets the page's map no longer names.
  const M = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const stale = () => doc(p(mention(M, "Live Name"), text(" by "), text("the road", DEAD)), secret(S1, p(mention(M, "Live Name"), text(" by "), text("the road", DEAD))), secret(S2, p(mention(M, "Live Name"), text(" by "), text("the road", DEAD))));
  assert.equal(checkDocument(stale().toJSON()).ok, false);
  const e = editor(stale(), {});
  e.view.setLabels({ [M]: "The Harbormaster" });
  // Any step meets it: a letter typed in the first secret.
  e.apply(e.state().tr.insertText("!", inside(e.state().doc, 1, 2)));
  assert.deepEqual(holders(e.state().doc), [["body", [M, DEAD]], [S1, [M, DEAD]], [S2, []]], "the public body and the first secret keep theirs");
  assert.equal(e.state().doc.child(2).textContent, "The Harbormaster by the road", "the stored label, and the typed words without their mark");
  assert.deepEqual(e.heard, [], "nothing to name in newLinks");
  assert.equal(checkDocument(e.state().doc.toJSON()).ok, true);
  // A save of the stale document, which met no step, sends the same.
  const prepared = prepareDocument(stale().toJSON(), { links: e.view });
  assert.ok(prepared.ok);
  assert.deepEqual(prepared.newLinks, {});
  assert.equal(JSON.stringify(prepared.doc.content?.[2]), JSON.stringify(e.state().doc.child(2).toJSON()));
});

test("a step only checked, as a paste's check, renews what the step would but tells the editor nothing (M4C4-ASTRA-09)", () => {
  const e = editor(doc(secret(S1, p(text("North", H))), p(text("South", H))));
  const at = inside(e.state().doc, 1);
  e.select(at, at + "South".length);
  const checked = e.state().applyTransaction(makeSecret(e.state(), S2)!.setMeta(CHECKING, true));
  assert.deepEqual(holders(checked.state.doc), [[S1, [H]], [S2, [renewedHandle(H, S2)]]]);
  assert.deepEqual(e.heard, []);
  assert.deepEqual(e.view.newLinks(checked.state.doc.toJSON()), {}, "nothing named until the step is dispatched");
});

test("a save of a document whose two secrets share a handle, as one no step met, renews the later copy to the handle the editor's step gives it, with its target in newLinks, the same at every save and resend, and the public body's never (M4C4-ASTRA-09, B4-FABLE-19)", () => {
  const view = new LinkView({ [H]: target(PAGE) }, (id) => id);
  const json = (tail: string) => ({ type: "doc", content: [p(text("Saltmere", H)), secret(S1, p(text("Saltmere", H))), secret(S2, p(text("Saltmere", H), text(tail)))] });
  const refused = checkDocument(json(" at dawn."));
  assert.ok(!refused.ok && refused.problem === "invalid", "the check refuses it as it is");
  const renewed = renewedHandle(H, S2);
  const first = prepareDocument(json(" at dawn."), { newLinks: (d) => view.newLinks(d), links: view });
  assert.ok(first.ok);
  assert.deepEqual(first.newLinks, { [renewed]: PAGE }, "the renewed handle's target goes with the save");
  assert.deepEqual(holders(editorSchema.nodeFromJSON(first.doc)), [["body", [H]], [S1, [H]], [S2, [renewed]]]);
  assert.deepEqual(prepareDocument(json(" at dawn."), { newLinks: (d) => view.newLinks(d), links: view }), first, "the same again");
  // The editor's own step gives the same document.
  const e = editor(editorSchema.nodeFromJSON(json(" at dawn.")));
  e.apply(e.state().tr.insertText("x", 1).delete(1, 2));
  assert.deepEqual(e.state().doc.toJSON(), first.doc);
  // Through autosave: a save, a resend after no answer, and the next save after an edit all send the one handle.
  const save = new Autosave<unknown>({ rev: 1, doc: json(" at noon."), same: (a, b) => JSON.stringify(a) === JSON.stringify(b), prepare: (d) => prepareDocument(d, { newLinks: (x) => view.newLinks(x), links: view }), newId: () => `save-${Math.random()}`, live: () => true });
  save.edited(json(" at dawn."), 0);
  const sent = save.take(1_000) as SaveRequest;
  save.answered({ kind: "temporary", why: "network", retryAfter: null }, 1_000);
  assert.deepEqual(save.take(3_000), sent, "a resend is the first try");
  save.answered({ kind: "saved", bodyRev: 2 }, 3_000);
  // The server's map now names the renewed handle, and the next save sends it again with no new row.
  view.acknowledged(sent.newLinks, { [H]: target(PAGE), [renewed]: target(PAGE) });
  save.edited(json(" at dusk."), 4_000);
  const next = save.take(5_000) as SaveRequest;
  assert.deepEqual(holders(editorSchema.nodeFromJSON(next.doc)), [["body", [H]], [S1, [H]], [S2, [renewed]]]);
  assert.deepEqual(renewSharedInJson(json(" at noon."), view).newLinks, { [renewed]: PAGE });
  assert.deepEqual(renewSharedInJson({ type: "doc", content: [secret(S1, p(text("a", H))), p(text("b", H))] }), { doc: { type: "doc", content: [secret(S1, p(text("a", H))), p(text("b", H))] }, newLinks: {} }, "a public body and one secret sharing a handle stay as they are");
});

test("a handle renewed is renewed again when an earlier secret already holds the new one, a later secret holding what a copy became gives it up, and three secrets sharing one each take their own (M4C4-ASTRA-09)", () => {
  const first = renewedHandle(H, S3);
  // The first secret holds what the third's copy of H would become, and the second shares H with the third.
  const node = doc(secret(S1, p(text("a", first))), secret(S2, p(text("b", H))), secret(S3, p(text("c", H), text(" d", first))));
  const tr = EditorState.create({ doc: node }).tr;
  const renewed = renewSharedHandles(tr);
  const again = renewedHandle(first, S3);
  assert.deepEqual(holders(tr.doc), [[S1, [first]], [S2, [H]], [S3, [again]]], "both of the third's copies become one new handle, which no earlier secret holds");
  assert.deepEqual(renewed, [{ old: H, handle: again, pageId: null }, { old: first, handle: again, pageId: null }]);
  assert.equal(checkDocument(tr.doc.toJSON()).ok, true);
  // A later secret that holds what an earlier one's copy just became gives it up too.
  const taken = renewedHandle(H, S2);
  const later = EditorState.create({ doc: doc(secret(S1, p(text("a", H))), secret(S2, p(text("b", H))), secret(S3, p(text("c", taken)))) }).tr;
  renewSharedHandles(later);
  assert.deepEqual(holders(later.doc), [[S1, [H]], [S2, [taken]], [S3, [renewedHandle(taken, S3)]]]);
  assert.equal(checkDocument(later.doc.toJSON()).ok, true);
  const three = EditorState.create({ doc: doc(secret(S1, p(text("a", H))), secret(S2, p(text("b", H))), secret(S3, p(text("c", H)))) }).tr;
  renewSharedHandles(three);
  assert.deepEqual(holders(three.doc), [[S1, [H]], [S2, [renewedHandle(H, S2)]], [S3, [renewedHandle(H, S3)]]]);
  assert.equal(checkDocument(three.doc.toJSON()).ok, true);
  assert.equal(SHARED_SECRET_HANDLE, "two secrets hold one handle");
});
