import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setImmediate as settled, setTimeout as sleep } from "node:timers/promises";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { DecorationSet } from "@tiptap/pm/view";
import type { ImageFacts as Facts } from "#shared/images.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { ApiError } from "../lib/api.ts";
import { ImageAdds } from "../lib/imageAdds.ts";
import { IMAGE_WORDS } from "../lib/imageWords.ts";
import type { WriteResult } from "../lib/deviceStore.ts";
import type { PageCopy } from "../lib/pageCopy.ts";
import { addingIds, imageAddingPlugin } from "./imageAdding.ts";
import { ImageFacts } from "./imageFacts.ts";
import { editsNow, imageKit, leaveWords, takeWords, useImageQueue, useStopWhenNotEditing, type SurfaceImages } from "./imageKit.ts";
import { PageSession } from "./session.ts";

/*
 * One editor's images over its life (docs/design/m4b-images.md, sections
 * 5.6 and 5.8, D-261211-23, and the review's M4B3-FABLE-05,
 * M4B3-ASTRA-04 and M4B3-OPUS-03): the queue kept open while the editor is
 * mounted, StrictMode's second mount in development included, every
 * image on its way ended once this tab stops editing the page, and an
 * answer that lands after that placing nothing.
 */

const ID = "00000000-0000-4000-8000-000000000001";
const facts: Facts = { id: ID, width: 10, height: 10, phone: false, still: false };

/** React's development build, as `pnpm dev` runs it, mounted on a container that stands in for the DOM, which these components never touch. */
function reactRoot() {
  const require = createRequire(import.meta.url);
  const listeners = { addEventListener: () => undefined, removeEventListener: () => undefined };
  const doc: Record<string, unknown> = { ...listeners, nodeType: 9, createElement: () => ({ ...listeners, style: {}, setAttribute: () => undefined, appendChild: () => undefined }), documentElement: { style: {} }, activeElement: null, body: null, getSelection: () => null };
  const g = globalThis as Record<string, unknown>;
  g.window ??= globalThis;
  g.document ??= doc;
  doc.defaultView = globalThis;
  g.HTMLIFrameElement ??= class {};
  const container = { ...listeners, nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: doc, namespaceURI: "http://www.w3.org/1999/xhtml", firstChild: null, lastChild: null, childNodes: [], appendChild: () => undefined, removeChild: () => undefined, insertBefore: () => undefined };
  const React = require("react") as typeof import("react");
  const { createRoot } = require("react-dom/client") as typeof import("react-dom/client");
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(container as unknown as Element);
  // Each returns once the effects have run, however busy the machine is.
  return { React, render: (el: Parameters<typeof root.render>[0]) => React.act(() => root.render(el)), unmount: () => React.act(() => root.unmount()) };
}

/** A queue whose requests never answer, and the endings it tells. */
function queue() {
  const ended: Array<{ id: number; kind: string; words?: string }> = [];
  const adds = new ImageAdds({
    send: () => new Promise<Facts>(() => undefined),
    ended: (id, end) => ended.push({ id, kind: end.kind, ...(end.kind === "refused" ? { words: end.words } : {}) }),
    words: () => "",
    schedule: () => () => undefined,
    now: () => 0,
  });
  return { adds, ended };
}

test("under StrictMode, whose second mount runs the effect's cleanup first, the queue is open once the editor shows, and closed as it goes (M4B3-FABLE-05)", async () => {
  const { React, render, unmount } = reactRoot();
  const { adds, ended } = queue();
  function Surface() {
    useImageQueue(adds);
    return null;
  }
  render(React.createElement(React.StrictMode, null, React.createElement(Surface)));
  let shown = false;
  adds.add([{ kind: "file", file: new Blob(["x"]) }], () => (shown = true));
  assert.equal(shown, true, "the adding state shows, so the paste's transaction is dispatched");
  assert.equal(adds.pending(), 1);
  unmount();
  assert.deepEqual(ended, [{ id: 1, kind: "closed" }]);
});

test("once this tab stops editing the page, every image on its way ends with the interrupted words, and the queue takes new ones when it edits again (D-261211-23)", async () => {
  const { React, render, unmount } = reactRoot();
  const { adds, ended } = queue();
  function Surface({ editing }: { editing: boolean }) {
    useImageQueue(adds);
    useStopWhenNotEditing(adds, editing);
    return null;
  }
  render(React.createElement(Surface, { editing: true }));
  adds.add([{ kind: "file", file: new Blob(["x"]) }, { kind: "file", file: new Blob(["y"]) }]);
  render(React.createElement(Surface, { editing: false }));
  assert.deepEqual(ended, [
    { id: 1, kind: "refused", words: IMAGE_WORDS.interrupted },
    { id: 2, kind: "refused", words: IMAGE_WORDS.interrupted },
  ]);
  render(React.createElement(Surface, { editing: true }));
  adds.add([{ kind: "file", file: new Blob(["z"]) }]);
  assert.equal(adds.pending(), 1);
  unmount();
});

/** An editor's state with the adding states' plugin, a view that applies what it is sent, and a kit whose uploads answer when told. */
function kitOf(editing: () => boolean) {
  let state = EditorState.create({ schema: editorSchema, doc: editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "One" }] }] }), plugins: [imageAddingPlugin()] });
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 2)));
  const view = {
    get state() {
      return state;
    },
    dispatch(tr: Transaction) {
      state = state.apply(tr);
    },
    hasFocus: () => true,
    composing: false,
    isDestroyed: false,
    dom: new EventTarget() as HTMLElement,
  };
  const answers: Array<(f: Facts) => void> = [];
  const notes: Array<string | null> = [];
  const images = { facts: new ImageFacts(), calls: { upload: () => Promise.reject(new Error("unused")), fetch: null }, campaignId: "11111111-1111-4111-8111-111111111111", budget: "dms" };
  const kit = imageKit(images, () => images, { view: () => view, editing }, (w) => notes.push(w), () => new Promise<Facts>((resolve) => answers.push(resolve)));
  kit.adds.open();
  kit.editorImages.add(view, view.state.tr, [{ place: { pos: 5 }, source: { kind: "file", file: new Blob(["x"], { type: "image/png" }) }, alt: "", focus: true }]);
  const placed = () => view.state.doc.content.content.filter((n) => n.type.name === "image").length;
  return { view, answers, notes, kit, placed };
}

test("an answer that lands while this tab no longer edits the page places nothing and says the upload was interrupted", async () => {
  let editing = true;
  const run = kitOf(() => editing);
  assert.deepEqual(addingIds(run.view.state), [1]);
  editing = false;
  run.answers[0]!(facts);
  await settled();
  assert.equal(run.placed(), 0);
  assert.deepEqual(addingIds(run.view.state), []);
  assert.deepEqual(run.notes, [IMAGE_WORDS.interrupted]);
});

test("an answer that lands while the tab edits places the image, and a picked one asks for its description with the focus", async () => {
  const run = kitOf(() => true);
  run.answers[0]!(facts);
  await settled();
  assert.equal(run.placed(), 1);
  assert.deepEqual(run.kit.deps.asks.get(ID), { focus: true });
  assert.deepEqual(run.notes, []);
});

test("an image that lands while a word is put together waits for the word's end, counts as on its way until then, and asks then whether the tab still edits", async () => {
  for (const ends of ["editing", "not editing", "closed", "canceled"] as const) {
    let editing = true;
    const run = kitOf(() => editing);
    run.view.composing = true;
    run.answers[0]!(facts);
    await settled();
    assert.equal(run.placed(), 0, "the word goes on");
    assert.deepEqual([addingIds(run.view.state), run.kit.adds.pending()], [[1], 1]);
    if (ends === "not editing") editing = false;
    if (ends === "closed") run.kit.adds.close();
    if (ends === "canceled") run.kit.adds.cancel(1);
    run.view.composing = false;
    run.view.dom.dispatchEvent(new Event("compositionend"));
    // The 20 ms ProseMirror takes to put a word away, and then some.
    await sleep(60);
    assert.equal(run.placed(), ends === "editing" ? 1 : 0, ends);
    assert.equal(run.kit.adds.pending(), 0, ends);
    assert.deepEqual(run.notes, ends === "not editing" ? [IMAGE_WORDS.interrupted] : [], ends);
  }
});

/**
 * A page's save session with a copy on the device whose write during a
 * handoff waits until the test answers it. The browser's connection and
 * visibility are stood in for, since the session listens to both.
 */
function handingSession() {
  const quiet = () => undefined;
  const g = globalThis as Record<string, unknown>;
  g.addEventListener ??= quiet;
  g.removeEventListener ??= quiet;
  g.document ??= { visibilityState: "visible", addEventListener: quiet, removeEventListener: quiet };
  const writes: Array<(result: WriteResult) => void> = [];
  const copy = {
    state: () => "none",
    ended: () => false,
    edited: quiet,
    carries: quiet,
    knows: () => false,
    answered: quiet,
    keptMine: quiet,
    end: quiet,
    flush: () => new Promise<WriteResult>((resolve) => writes.push(resolve)),
  } as unknown as PageCopy<ProseMirrorNode>;
  const doc = editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "One" }] }] });
  const session = new PageSession({ rev: 1, doc, signedIn: () => true, signedOut: quiet, send: () => new Promise(() => undefined), copy });
  return { session, writes };
}

test("an answer that lands while a handoff writes the device's copy places nothing and says the upload was interrupted, and one after the device refused the handoff places its image (M4B3-OPUS-10)", async () => {
  const { session, writes } = handingSession();
  const run = kitOf(() => editsNow(true, session));
  assert.equal(session.live(), true);
  const handing = session.handOff();
  assert.equal(session.live(), false, "from the handoff's start, before the render that makes the editor read only");
  run.answers[0]!(facts);
  await settled();
  assert.equal(run.placed(), 0, "nothing lands in a document no save carries");
  assert.deepEqual(addingIds(run.view.state), []);
  assert.deepEqual(run.notes, [IMAGE_WORDS.interrupted]);
  // The device refused the copy's write, so this tab keeps the page and goes on.
  writes[0]!("refused");
  assert.equal(await handing, false);
  assert.equal(session.live(), true);
  run.kit.editorImages.add(run.view, run.view.state.tr, [{ place: { pos: 5 }, source: { kind: "file", file: new Blob(["y"], { type: "image/png" }) }, alt: "", focus: false }]);
  run.answers[1]!(facts);
  await settled();
  assert.equal(run.placed(), 1);
  // A handoff the device took ends the session, and nothing places after it.
  const again = session.handOff();
  writes[1]!("ok");
  assert.equal(await again, true);
  assert.equal(session.live(), false);
  assert.equal(editsNow(true, null), false);
  assert.equal(editsNow(false, session), false);
});

test("an image added from its address shows no picture while the server fetches it, says Fetching the image…, and a refusal says a fetch's words (docs/design/m4b-images.md, section 5.5)", async () => {
  let state = EditorState.create({ schema: editorSchema, doc: editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "One" }] }] }), plugins: [imageAddingPlugin()] });
  const view = {
    get state() {
      return state;
    },
    dispatch(tr: Transaction) {
      state = state.apply(tr);
    },
    hasFocus: () => true,
    composing: false,
    isDestroyed: false,
    dom: new EventTarget() as HTMLElement,
  };
  const sent: unknown[] = [];
  const refusals: Array<(err: unknown) => void> = [];
  const notes: Array<string | null> = [];
  const fetchCalls = { upload: () => Promise.reject(new Error("unused")), fetch: () => Promise.reject(new Error("unused")) };
  const images = { facts: new ImageFacts(), calls: fetchCalls as SurfaceImages["calls"], campaignId: "11111111-1111-4111-8111-111111111111", budget: "dms" };
  const kit = imageKit(images, () => images, { view: () => view, editing: () => true }, (w) => notes.push(w), (source) => (sent.push(source), new Promise<Facts>((_resolve, reject) => refusals.push(reject))));
  assert.equal(kit.editorImages.fetches(), true);
  const made: string[] = [];
  const realCreate = URL.createObjectURL;
  URL.createObjectURL = (blob: Blob) => (made.push(String(blob.size)), "blob:made");
  try {
    kit.adds.open();
    const source = { kind: "address" as const, address: "https://pictures.example.com/harbor.png" };
    kit.editorImages.add(view, view.state.tr, [{ place: { pos: 5 }, source, alt: "", focus: true }]);
    assert.deepEqual(sent, [source]);
    assert.deepEqual(made, [], "nothing of the address is loaded on the device");
    // The widget the editor draws, built with a stand-in for the DOM.
    const elements: Array<{ tag: string; textContent: string; className: string }> = [];
    const realDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => {
        const el = { tag, textContent: "", className: "", src: "", alt: "", type: "", style: { setProperty: () => undefined }, setAttribute: () => undefined, append: () => undefined, addEventListener: () => undefined };
        elements.push(el);
        return el;
      },
    };
    try {
      const set = imageAddingPlugin().props.decorations!.call(imageAddingPlugin(), state) as DecorationSet;
      const [deco] = set.find() as unknown as Array<{ type: { toDOM: () => unknown } }>;
      deco!.type.toDOM();
    } finally {
      (globalThis as { document?: unknown }).document = realDocument;
    }
    assert.ok(!elements.some((e) => e.tag === "img"), "no picture");
    assert.ok(elements.some((e) => e.textContent === IMAGE_WORDS.fetching));
    refusals[0]!(new ApiError(422, "unsupported_avif", null));
    await settled();
    assert.deepEqual(notes, ["That address gives an AVIF or HEIC image, which the server can't read. Download it, then upload it from your device."]);
  } finally {
    URL.createObjectURL = realCreate;
  }
  const off = imageKit({ ...images, calls: { upload: fetchCalls.upload, fetch: null } }, () => ({ ...images, calls: { upload: fetchCalls.upload, fetch: null } }), { view: () => view, editing: () => true }, () => undefined);
  assert.equal(off.editorImages.fetches(), false, "a paste drops outside pictures while the server fetches none");
});

test("words an editor leaves as it goes reach the next editor of the same page once, and only a moment after (D-261211-23)", () => {
  const page = "22222222-2222-4222-8222-222222222222";
  leaveWords(page, IMAGE_WORDS.interrupted);
  assert.equal(takeWords("33333333-3333-4333-8333-333333333333"), null, "another page's editor");
  assert.equal(takeWords(page), IMAGE_WORDS.interrupted);
  assert.equal(takeWords(page), null, "taken once");
  const real = Date.now;
  leaveWords(page, IMAGE_WORDS.interrupted);
  Date.now = () => real() + 6_000;
  try {
    assert.equal(takeWords(page), null, "an editor made long after, as when the writer comes back to the page");
  } finally {
    Date.now = real;
  }
});
