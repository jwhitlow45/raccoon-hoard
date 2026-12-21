import assert from "node:assert/strict";
import { test } from "node:test";
import { getSchema } from "@tiptap/core";
import { history, redo, undo } from "@tiptap/pm/history";
import { Fragment, Slice } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import { editorExtensions } from "#shared/editor/extensions.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import type { LinkMap } from "#shared/pages.ts";
import { LinkView } from "./linkView.ts";
import { labelStep, linkExtensions, MentionMenuStore } from "./pageLinks.ts";
import { renewDropped } from "./plugins.ts";
import { deadMentionsAsText, deleteSecret, makeSecret, restoreSecret, secretRulesPlugin, secretsIn } from "./secrets.ts";

/*
 * Every step of the editor that turns a mention into words gives its
 * stored text, a name every reader of the page may read, never the link
 * map's title, which is a real name for a DM where an alias stands
 * (docs/design/m4-audiences.md, section 5.11, M4C3-OPUS-1, M4C3-OPUS-8):
 * the HTML and the plain text the editor copies, a drag copy, **Undo** of
 * **Delete secret** and a secret history brings back. The stored labels a
 * writer's reads and saves carry set each mention's text outside the
 * history, so an editor opened before another DM hid a name holds it no
 * more.
 */

const H1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const H2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PAGE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const S1 = "11111111-1111-4111-8111-111111111111";
const REAL = "Mira Vell";
const ALIAS = "The Harbormaster";

/** The link map a DM reads: Mira Vell's real name for the handle H1. */
const map: LinkMap = { [H1]: { pageId: PAGE, title: REAL, type: "person", status: "Dead", part: "body", cover: null } };

const mention = (link: string, text: string) => ({ type: "pageMention", attrs: { link, text } });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });

/** The editor's schema with the client's mention and page link, as the page editor builds it. */
function clientSchema(view: LinkView) {
  return getSchema([
    ...editorExtensions.filter((e) => e.name !== "pageMention" && e.name !== "pageLink"),
    ...linkExtensions({
      store: new MentionMenuStore(),
      view,
      calls: { campaignId: "c", match: async () => ({ pages: [], exact: false }), create: async () => Promise.reject(new Error("no")), preview: async () => Promise.reject(new Error("no")), linkedFrom: async () => Promise.reject(new Error("no")) } as never,
      canCreate: false,
      audience: "dms",
      actions: { open: () => undefined, previews: null },
    }),
  ]);
}

test("a mention's HTML copy and plain text hold its stored text while its view draws the map's real name, and a stored label the editor knows wins over the text it holds", () => {
  const view = new LinkView(map, (id) => id);
  const schema = clientSchema(view);
  const node = schema.nodes.pageMention!.create({ link: H1, text: ALIAS });
  const dom = schema.nodes.pageMention!.spec.toDOM!(node) as unknown as [string, Record<string, string>, string];
  assert.equal(dom[1]["data-hoard-page"], PAGE, "a copy names its target, so a paste in Hoard links it again");
  assert.equal(dom[2], ALIAS, "the copy's words are the stored text, never the map's real name");
  const toText = (schema.nodes.pageMention!.spec as { toText?: (props: { node: typeof node }) => string }).toText!;
  assert.equal(toText({ node }), ALIAS, "Copy my text and the plain clipboard give the stored text");
  // An editor opened before a hide holds the real name as the text, and the labels that came since give the alias.
  const stale = schema.nodes.pageMention!.create({ link: H1, text: REAL });
  view.setLabels({ [H1]: ALIAS });
  assert.equal((schema.nodes.pageMention!.spec.toDOM!(stale) as unknown as [string, unknown, string])[2], ALIAS);
  assert.equal(toText({ node: stale }), ALIAS);
  assert.equal(view.storedText(H2, "Saltmere"), "Saltmere", "a handle with no stored label keeps its own text");
});

test("the stored labels set every mention's text in one step outside the history, which Undo never takes back, and a document holding them already takes no step", () => {
  const doc = editorSchema.nodeFromJSON({ type: "doc", content: [paragraph({ type: "text", text: "Ask " }, mention(H1, REAL)), paragraph(mention(H2, "Saltmere"))] });
  let state = EditorState.create({ doc, plugins: [history()] });
  // An edit of the DM's own, which Undo takes back alone.
  state = state.apply(state.tr.insertText("Then ", 1));
  const tr = labelStep(state, { [H1]: ALIAS, [H2]: "Saltmere" });
  assert.ok(tr !== null);
  state = state.apply(tr);
  const texts = () => {
    const out: string[] = [];
    state.doc.descendants((n) => {
      if (n.type.name === "pageMention") out.push(String(n.attrs.text));
    });
    return out;
  };
  assert.deepEqual(texts(), [ALIAS, "Saltmere"]);
  assert.equal(labelStep(state, { [H1]: ALIAS }), null, "nothing left to set");
  undo(state, (t) => (state = state.apply(t)));
  assert.deepEqual(texts(), [ALIAS, "Saltmere"], "Undo takes back the DM's edit and never the label");
  assert.ok(!state.doc.textContent.startsWith("Then"));
});

test("a mention a drag copy, Undo of Delete secret or a secret history brings back cannot name turns into its stored label, never the real name an editor opened before the hide held", () => {
  const view = new LinkView({}, (id) => id);
  view.setLabels({ [H1]: ALIAS });
  // The target left the map, as a page moved to the trash does, so the copy's new handle could name nothing.
  const json = [paragraph({ type: "text", text: "Ask " }, mention(H1, REAL))];
  const renewed = new Map([[H1, H2]]);
  const text = JSON.stringify(deadMentionsAsText(json.map((p) => ({ ...p, content: [p.content[0], mention(H2, REAL)] })), renewed, () => false, (old, held) => view.storedText(old, held)));
  assert.ok(text.includes(ALIAS) && !text.includes(REAL), text);
  // A drag copy within the page.
  const doc = editorSchema.nodeFromJSON({ type: "doc", content: [paragraph({ type: "text", text: "Ask " }, mention(H1, REAL)), paragraph({ type: "text", text: "end" })] });
  const dropped = renewDropped(doc.slice(0, doc.child(0).nodeSize) as Slice, view, editorSchema);
  assert.ok(JSON.stringify(dropped.toJSON()).includes(ALIAS) && !JSON.stringify(dropped.toJSON()).includes(REAL), "the drag copy holds the stored label");
  // Undo of Delete secret.
  const state = EditorState.create({ doc: editorSchema.nodeFromJSON({ type: "doc", content: [paragraph({ type: "text", text: "a" })] }) });
  const back = restoreSecret(state, { index: 1, content: [paragraph(mention(H1, REAL))] }, S1, undefined, () => false, (old, held) => view.storedText(old, held));
  assert.ok(back !== null);
  const restored = JSON.stringify(state.apply(back.tr).doc.toJSON());
  assert.ok(restored.includes(ALIAS) && !restored.includes(REAL), restored);
});

test("a secret a redo brings back after Delete secret took it turns a mention it cannot name into the stored label too", () => {
  const view = new LinkView({}, (id) => id);
  view.setLabels({ [H1]: ALIAS });
  let n = 0;
  let s = EditorState.create({
    doc: editorSchema.nodeFromJSON({ type: "doc", content: [paragraph({ type: "text", text: "start" })] }),
    plugins: [history(), secretRulesPlugin({ fresh: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, known: () => false, stored: (old, held) => view.storedText(old, held) })],
  });
  const apply = (tr: Transaction) => (s = s.apply(tr));
  const end = s.doc.content.size;
  const pasted = [paragraph({ type: "text", text: "A" }), paragraph({ type: "text", text: "B " }, mention(H1, REAL)), paragraph({ type: "text", text: "C" })].map((b) => editorSchema.nodeFromJSON(b));
  apply(s.tr.replace(end, end, new Slice(Fragment.from(pasted), 0, 0)).setTime(5_000));
  const b = s.doc.child(0).nodeSize + s.doc.child(1).nodeSize + 1;
  apply(s.tr.setSelection(TextSelection.create(s.doc, b, b + 1)));
  apply(makeSecret(s, S1)!);
  undo(s, apply);
  apply(deleteSecret(s, S1)!.tr);
  assert.equal(redo(s, apply), true);
  assert.equal(secretsIn(s.doc).length, 1);
  const json = JSON.stringify(s.doc.toJSON());
  assert.ok(json.includes(`B ${ALIAS}`) && !json.includes(REAL), json);
});
