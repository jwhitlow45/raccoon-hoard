import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import * as Y from "yjs";
import { holds } from "#core/testing/property.ts";
import { checkDocument, type BodyJson, type CheckedSecret } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { HttpError } from "../auth/http.ts";
import { documentSentences } from "./links.ts";
import { anchorIndex, BODY_FRAGMENT, buildAnchors, buildDocument, checkState, documentHolds, documentSources, planSecrets, type StoredSecret } from "./secrets.ts";

/*
 * A save's secrets without a database (docs/design/m4-audiences.md,
 * section 5.9, section 12's Secrets row, Appendix A): the state a save
 * leaves, a secret left out kept at its index cut to the body's length
 * after the others there, the pairs whose order a save swapped, the bounds
 * on that state, the anchors, and milestone 5's anchor cases of Appendix A
 * on Hoard's full schema with the fragment `prosemirror` (OPUS-18).
 */

const p = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const doc = (...blocks: unknown[]): BodyJson => ({ type: "doc", content: blocks });
const ids = (n: number) => Array.from({ length: n }, (_, i) => `${i.toString(16).padStart(8, "0")}-abcd-4ef0-8abc-def012345678`);
const sent = (id: string, at: number, place: number, text = id): CheckedSecret => ({ id, at, place, body: doc(p(text)), bytes: JSON.stringify(doc(p(text))).length });
const stored = (id: string, at: number, place: number, body: BodyJson | null = doc(p(id))): StoredSecret => ({ id, at, place, storedBytes: 10, body });

test("a stored secret the document leaves out is kept at its old index cut to the body's length, after the document's own there and in its old order, and deleted takes it", () => {
  const [a, b, c, d, e] = ids(5);
  const plan = planSecrets(doc(p("one"), p("two")), [sent(e!, 2, 0)], [stored(a!, 5, 0), stored(b!, 1, 0), stored(c!, 5, 1), stored(d!, 0, 0)], new Set([d!]));
  assert.deepEqual(
    plan.secrets.map((s) => [s.id, s.at, s.place, s.sent]),
    [
      [b, 1, 0, false],
      [e, 2, 0, true],
      [a, 2, 1, false],
      [c, 2, 2, false],
    ],
  );
  assert.deepEqual(plan.added, [e]);
  assert.deepEqual(plan.kept.sort(), [a, b, c].sort());
  assert.equal(plan.keptBytes, 30);
  assert.deepEqual(plan.removed, [d]);
});

test("a pair of secrets swapped at one index is stamped, one that moved apart or is new is not, and every pair at one index may keep its row (M4-SEC-12)", () => {
  const [a, b, c, d] = ids(4);
  const before = [stored(a!, 1, 0, null), stored(b!, 1, 1, null), stored(c!, 1, 2, null), stored(d!, 2, 0, null)];
  // a and b swap at 1, c moves to 2 beside d, and a new one comes at 1.
  const plan = planSecrets(doc(p("x"), p("y")), [sent(b!, 1, 0), sent(a!, 1, 1), sent(ids(5)[4]!, 1, 2), sent(c!, 2, 0), sent(d!, 2, 1)], before, new Set());
  assert.deepEqual(plan.swapped, [[a, b]]);
  const pairs = plan.sharing.map((x) => x.join(" ")).sort();
  assert.deepEqual(pairs, [`${a} ${b}`, `${a} ${ids(5)[4]}`, `${b} ${ids(5)[4]}`, `${c} ${d}`].sort());
  // The same pair's order kept moves nothing.
  assert.deepEqual(planSecrets(doc(p("x")), [sent(a!, 1, 0), sent(b!, 1, 1)], before.slice(0, 2), new Set()).swapped, []);
  // A pair that shared an index before and shares another after, in the other order, is a swap too.
  assert.deepEqual(planSecrets(doc(p("x"), p("y")), [sent(b!, 0, 0), sent(a!, 0, 1)], before.slice(0, 2), new Set()).swapped, [[a, b]]);
});

test("the state's bounds: 100 secrets, each part's size and the whole document's, 500 handles and 100 images across it, a size naming its part", () => {
  const refusal = (f: () => void) => {
    try {
      f();
    } catch (err) {
      assert.ok(err instanceof HttpError);
      return [err.status, err.code, (err.extra as { part?: string } | undefined)?.part ?? null];
    }
    return null;
  };
  const body = doc(p("a"));
  const many = (n: number) => ids(n).map((id) => ({ ...sent(id, 1, 0), sent: true }));
  assert.equal(refusal(() => checkState({ body, secrets: many(100) })), null);
  assert.deepEqual(refusal(() => checkState({ body, secrets: many(101) })), [400, "invalid_body", null]);
  const big = (kib: number) => doc(p("x".repeat(kib * 1024)));
  const secret = (id: string, b: BodyJson) => ({ id, at: 1, place: 0, body: b, bytes: 0, sent: false });
  assert.deepEqual(refusal(() => checkState({ body, secrets: [secret(ids(1)[0]!, big(65))] })), [400, "page_too_big", "secret"]);
  assert.deepEqual(refusal(() => checkState({ body: big(257), secrets: [] })), [400, "page_too_big", null]);
  assert.deepEqual(refusal(() => checkState({ body: big(200), secrets: ids(6).map((id) => secret(id, big(60))) })), [400, "page_too_big", "document"]);
  const mentions = (from: number, n: number) => doc({ type: "paragraph", content: Array.from({ length: n }, (_, i) => ({ type: "pageMention", attrs: { link: `${(from + i).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`, text: "M" } })) });
  assert.equal(refusal(() => checkState({ body: mentions(0, 250), secrets: [secret(ids(1)[0]!, mentions(250, 250))] })), null);
  assert.deepEqual(refusal(() => checkState({ body: mentions(0, 250), secrets: [secret(ids(1)[0]!, mentions(250, 251))] })), [400, "invalid_body", null]);
  const images = (n: number) => doc(...Array.from({ length: n }, () => ({ type: "image", attrs: { asset: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", alt: "" } })));
  assert.equal(refusal(() => checkState({ body: images(50), secrets: [secret(ids(1)[0]!, images(50))] })), null);
  assert.deepEqual(refusal(() => checkState({ body: images(50), secrets: [secret(ids(1)[0]!, images(51))] })), [400, "invalid_body", null]);
});

test("a state whose two secrets hold one handle is refused, a kept secret's as a sent one's, while the public body may share one with a secret and one secret may hold it twice (M4C4-ASTRA-10)", () => {
  const refused = (f: () => void) => {
    try {
      f();
      return null;
    } catch (err) {
      assert.ok(err instanceof HttpError);
      return [err.status, err.code];
    }
  };
  const [a, b] = ids(2);
  const h = "a1111111-1111-4111-8111-111111111111";
  const said = { type: "paragraph", content: [{ type: "text", text: "See " }, { type: "pageMention", attrs: { link: h, text: "Mira" } }] };
  const linked = { type: "paragraph", content: [{ type: "text", text: "here", marks: [{ type: "pageLink", attrs: { link: h } }] }] };
  const secret = (id: string, body: BodyJson, isSent: boolean) => ({ id, at: 1, place: id === a ? 0 : 1, body, bytes: 0, sent: isSent });
  assert.deepEqual(refused(() => checkState({ body: doc(p("x")), secrets: [secret(a!, doc(said), true), secret(b!, doc(said), false)] })), [400, "invalid_body"], "a sent and a kept secret");
  assert.deepEqual(refused(() => checkState({ body: doc(p("x")), secrets: [secret(a!, doc(p("y")), false), secret(b!, doc(linked), false), secret(ids(3)[2]!, doc(linked), false)] })), [400, "invalid_body"], "two kept secrets' page links");
  assert.equal(refused(() => checkState({ body: doc(said), secrets: [secret(a!, doc(said, said), false)] })), null, "the public body and one secret holding it twice");
});

test("the sources walk the document in its order: the public blocks before each secret, the secret, and the rest", () => {
  const [a, b] = ids(2);
  const body = doc(p("0"), p("1"), p("2"));
  const sources = documentSources(body, [
    { id: a!, at: 0, body: doc(p("a")) },
    { id: b!, at: 2, body: doc(p("b")) },
  ]);
  assert.deepEqual(
    sources.map((s) => [s.secret, (s.doc as BodyJson).content?.length]),
    [
      [a, 1],
      [null, 2],
      [b, 1],
      [null, 1],
    ],
  );
  assert.deepEqual(documentSources(body, []), [{ secret: null, doc: body }]);
});

test("a handle the public body holds is the public body's however early a secret holding it stands, and between secrets the first holds it, with the public body's links first in the order their sentences are charged", () => {
  const [a, b] = ids(2);
  const [h1, h2, h3] = ["a1111111-1111-4111-8111-111111111111", "b2222222-2222-4222-8222-222222222222", "c3333333-3333-4333-8333-333333333333"];
  const said = (text: string, link: string) => ({ type: "paragraph", content: [{ type: "text", text: `${text} ` }, { type: "pageMention", attrs: { link, text: "Mira" } }] });
  // h1 in a secret at index 0 and again in the public body, h2 in two secrets, h3 in a later secret alone.
  const body = doc(p("0"), said("Public", h1));
  const links = documentSentences(
    documentSources(body, [
      { id: a!, at: 0, body: doc(said("First", h1), said("First", h2)) },
      { id: b!, at: 2, body: doc(said("Second", h2), said("Second", h3)) },
    ]),
  );
  assert.deepEqual(
    links.map((l) => [l.handle, l.secret, l.full.sentence]),
    [
      [h1, null, "Public Mira"],
      [h2, a, "First Mira"],
      [h3, b, "Second Mira"],
    ],
  );
});

test("each anchor resolves in the body's Yjs state to its at, for any body and any index, and the state decodes to the body", () => {
  holds(
    fc.property(fc.array(fc.string({ minLength: 1, maxLength: 6 }).filter((t) => t.trim() !== "" && checkDocument(doc(p(t))).ok), { minLength: 1, maxLength: 8 }), fc.nat(), (texts, pick) => {
      const body = doc(...texts.map(p));
      const ats = Array.from({ length: texts.length + 1 }, (_, i) => i);
      const secrets = ats.map((at, i) => ({ id: `s${i}`, at }));
      const built = buildAnchors(body, secrets);
      for (const s of secrets) assert.equal(anchorIndex(built.state, built.anchors.get(s.id)!), s.at);
      const ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, built.state);
      assert.deepEqual(yXmlFragmentToProseMirrorRootNode(ydoc.getXmlFragment(BODY_FRAGMENT), editorSchema).toJSON(), editorSchema.nodeFromJSON(body).toJSON());
      assert.ok(pick >= 0);
    }),
    100,
  );
});

/**
 * Milestone 5's anchor cases (Appendix A, OPUS-18): an anchor after the
 * second of four blocks, then the body changed through `y-prosemirror` as
 * a co-editor's edit reaches the Yjs document, and where the anchor
 * resolves. A deleted block's anchor resolves to that block's place, the
 * nearest position left. Commit 2 writes every anchor afresh at each save,
 * so only milestone 5 relies on these, and these pin what it inherits.
 */
test("Appendix A's anchor cases on Hoard's full schema, with the fragment prosemirror, through y-prosemirror", () => {
  const h = (text: string) => ({ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text }] });
  const base = [p("p0"), p("p1"), p("p2"), p("p3")];
  const after = (at: number, blocks: unknown[]) => {
    const { state, anchors } = buildAnchors(doc(...base), [{ id: "s", at }]);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, state);
    const fragment = ydoc.getXmlFragment(BODY_FRAGMENT);
    ydoc.transact(() => updateYFragment(ydoc, fragment, editorSchema.nodeFromJSON(doc(...blocks)), { mapping: new Map(), isOMark: new Map() }));
    return anchorIndex(Y.encodeStateAsUpdate(ydoc), anchors.get("s")!);
  };
  assert.equal(after(2, [p("new"), ...base]), 3, "an insert before it, the block before it intact: n + 1");
  assert.equal(after(2, [p("p0"), p("p1"), p("new"), p("p2"), p("p3")]), 2, "an insert at its own index lands after the secret");
  assert.equal(after(2, [p("p0"), p("p2"), p("p3")]), 1, "the block before it deleted: that block's place");
  assert.equal(after(2, [p("p2"), p("p3")]), 0, "a run of deleted blocks: the run's place");
  assert.equal(after(2, [p("p0"), p("p3")]), 1, "the blocks around it deleted");
  assert.equal(after(0, [p("new"), ...base]), 0, "an anchor at the start stays there");
  assert.equal(after(2, [p("p0"), p("p"), p("1"), p("p2"), p("p3")]), 2, "the block before it split");
  assert.equal(after(2, [p("p0"), h("p1"), p("p2"), p("p3")]), 2, "the block before it changed type, its element replaced");
  assert.equal(after(2, [p("p0"), p("p1, more"), p("p2"), p("p3")]), 2, "text typed in the block before it");
});

test("the same public body builds the same Yjs state and anchors, byte for byte, so a page's counted bytes never depend on chance", () => {
  const body = doc(p("one"), p("two"), { type: "image", attrs: { asset: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", alt: "" } });
  const [x, y] = [buildAnchors(body, [{ id: "s", at: 2 }]), buildAnchors(body, [{ id: "s", at: 2 }])];
  assert.deepEqual(Buffer.from(x.state), Buffer.from(y.state));
  assert.deepEqual(Buffer.from(x.anchors.get("s")!), Buffer.from(y.anchors.get("s")!));
});

test("a document holds its JSON only when it converts equal with as many blocks and nothing waiting: attributes and marks taken by key, a refused block the conversion would drop, a changed letter and a missing struct each refused (STORED-DOCS-OPUS-9)", () => {
  const rich = doc(
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Saltmere" }] },
    { type: "paragraph", content: [{ type: "text", text: "Met " }, { type: "pageMention", attrs: { link: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", text: "Mira" } }, { type: "text", marks: [{ type: "bold" }], text: " at dusk" }] },
    { type: "image", attrs: { asset: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", alt: "" } },
  );
  const built = buildDocument(rich, 41);
  assert.equal(documentHolds(built, rich), true, "a build of the JSON holds it");
  built.destroy();

  // A mention and a line break made bold, as selecting a line and pressing bold leaves them: the shared document keeps
  // marks on text alone, so its own build holds no mark there and must still hold the JSON (ROOMS-OPUS-1).
  const bold = doc({ type: "paragraph", content: [{ type: "pageMention", attrs: { link: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", text: "Mira" }, marks: [{ type: "bold" }] }, { type: "hardBreak", marks: [{ type: "bold" }, { type: "italic" }] }, { type: "text", marks: [{ type: "bold" }], text: "at dusk" }] });
  const boldBuilt = buildDocument(bold, 41);
  assert.equal(documentHolds(boldBuilt, bold), true, "a build of a page with a bold mention holds its JSON");
  boldBuilt.destroy();
  // The text's own mark still counts.
  const plain = doc({ type: "paragraph", content: [{ type: "pageMention", attrs: { link: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", text: "Mira" } }, { type: "hardBreak" }, { type: "text", text: "at dusk" }] });
  const plainBuilt = buildDocument(plain, 41);
  assert.equal(documentHolds(plainBuilt, bold), false, "text that lost its bold is refused");
  plainBuilt.destroy();

  // An empty list between two paragraphs, which the schema refuses and the conversion deletes from the document.
  const two = doc(p("one"), p("two"));
  const listed = () => {
    const d = buildDocument(two, 42);
    d.getXmlFragment(BODY_FRAGMENT).insert(1, [new Y.XmlElement("bulletList")]);
    return d;
  };
  const counted = listed();
  assert.equal(documentHolds(counted, two), false, "one block more than the JSON is refused");
  assert.equal(counted.getXmlFragment(BODY_FRAGMENT).length, 3, "before any conversion");
  counted.destroy();
  const converted = listed();
  assert.equal(yXmlFragmentToProseMirrorRootNode(converted.getXmlFragment(BODY_FRAGMENT), editorSchema).eq(editorSchema.nodeFromJSON(two)), true, "where the conversion alone reads it as the JSON");
  assert.equal(converted.getXmlFragment(BODY_FRAGMENT).length, 2, "having deleted the list");
  converted.destroy();
  // A paragraph holding a list, refused inside a block the count passes, which the conversion repairs too.
  const nested = buildDocument(two, 46);
  (nested.getXmlFragment(BODY_FRAGMENT).get(1) as Y.XmlElement).insert(0, [new Y.XmlElement("bulletList")]);
  assert.equal(documentHolds(nested, two), false, "a document the conversion changed is refused");
  nested.destroy();

  const typed = buildDocument(two, 43);
  ((typed.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "x");
  assert.equal(documentHolds(typed, two), false, "a letter more is refused");
  typed.destroy();

  // A third client's edit that builds on a second's, applied over the first's state without the second's, waits.
  const first = buildDocument(two, 44);
  const typing = (clientID: number, ...updates: Uint8Array[]) => {
    const d = new Y.Doc();
    d.clientID = clientID;
    for (const u of updates) Y.applyUpdate(d, u);
    return d;
  };
  const second = typing(45, Y.encodeStateAsUpdate(first));
  ((second.getXmlFragment(BODY_FRAGMENT).get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "y");
  const third = typing(46, Y.encodeStateAsUpdate(second));
  ((third.getXmlFragment(BODY_FRAGMENT).get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(1, "x");
  const waiting = typing(47, Y.encodeStateAsUpdate(first), Y.encodeStateAsUpdate(third, Y.encodeStateVector(second)));
  assert.notEqual(waiting.store.pendingStructs, null);
  assert.equal(documentHolds(waiting, two), false, "a state with structs waiting is refused, though what it applied holds the JSON");
  for (const d of [first, second, third, waiting]) d.destroy();
});
