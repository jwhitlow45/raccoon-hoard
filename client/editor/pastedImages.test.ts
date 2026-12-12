import assert from "node:assert/strict";
import { test } from "node:test";
import type { Editor } from "@tiptap/core";
import { Fragment, Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, NodeSelection, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { editorSchema } from "#shared/editor/schema.ts";
import { EDITOR_WORDS } from "../lib/editorWords.ts";
import { IMAGE_WORDS } from "../lib/imageWords.ts";
import { removeImages } from "./content.ts";
import { addingIds, imageAddingPlugin, withAdding } from "./imageAdding.ts";
import { PastedImages, takeMarkers } from "./pastedImages.ts";
import { addFiles, addPasted, addPictures, pasteFits, pastePlugin, type EditorImages, type ImageToAdd } from "./plugins.ts";

/*
 * Pictures pasted and dropped, at the level of the editor's state
 * (docs/design/m4b-images.md, section 5.6, and the review's M4B3-FABLE-06,
 * M4B3-OPUS-04, M4B3-OPUS-05 and M4B3-ASTRA-03): how a pasted `img` is
 * read, where each marker stood once taken out, files pasted at one
 * place, a paste of pictures alone leaving the line whole while a table
 * or a list of pictures keeps its shape (M4B3-ASTRA-06), the body's 100
 * images counting those on their way, and **Remove image**.
 */

const CAMPAIGN = "11111111-1111-4111-8111-111111111111";
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const p = (text = "") => ({ type: "paragraph", ...(text === "" ? {} : { content: [{ type: "text", text }] }) });
const img = (n: number) => ({ type: "image", attrs: { asset: ID(n), alt: "" } });
const element = (attrs: Record<string, string>) => ({ getAttribute: (name: string) => attrs[name] ?? null });

function viewOf(content: unknown[], cursor: number) {
  let state = EditorState.create({ schema: editorSchema, doc: editorSchema.nodeFromJSON({ type: "doc", content }), plugins: [imageAddingPlugin()] });
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, cursor)));
  const view = {
    dispatches: 0,
    get state() {
      return state;
    },
    dispatch(tr: Transaction) {
      view.dispatches++;
      state = state.apply(tr);
    },
  };
  return view;
}

type View = ReturnType<typeof viewOf>;

/** The editor's images with no queue: each add recorded, its adding states shown as the editor shows them. */
function imagesOf(opts: { online?: boolean; pending?: number; fetches?: boolean } = {}) {
  const pasted = new PastedImages({ campaign: CAMPAIGN, budget: () => "dms" });
  const added: ImageToAdd[][] = [];
  let next = 1;
  const images: EditorImages = {
    pasted,
    add: (view, tr, list) => {
      added.push([...list]);
      view.dispatch(withAdding(tr, list.map((item) => ({ place: item.place, adding: { id: next++, picture: null, cancel: () => undefined } }))));
    },
    pending: () => opts.pending ?? 0,
    online: () => opts.online ?? true,
    fetches: () => opts.fetches ?? true,
  };
  return { images, added, pasted };
}

const types = (view: View) => view.state.doc.content.content.map((n) => (n.type.name === "image" ? "image" : `${n.type.name}${n.textContent === "" ? "" : ` ${n.textContent}`}`));
const file = (name: string, type: string) => new File([new Uint8Array([1, 2, 3])], name, { type });
const node = (json: unknown) => editorSchema.nodeFromJSON(json);

/**
 * A paste of HTML through the paste plugin's own handler, and ProseMirror's paste of the slice when the handler leaves
 * it, as prosemirror-view's `doPaste()` makes it: a slice of one closed node put in with `replaceSelectionWith()`, any
 * other with `replaceSelection()`, marked as a paste.
 */
function paste(view: View, images: EditorImages, content: ProseMirrorNode[], plugin = pastePlugin(() => undefined, editorSchema, images)): void {
  const slice = new Slice(Fragment.fromArray(content), 0, 0);
  const clipboardData = { files: [], getData: (type: string) => (type === "text/html" ? "<p>pasted</p>" : "") };
  const handled = plugin.props.handlePaste!.call(plugin, view as unknown as EditorView, { clipboardData } as unknown as ClipboardEvent, slice);
  if (handled === true) return;
  const single = content.length === 1 ? content[0]! : null;
  const tr = single ? view.state.tr.replaceSelectionWith(single, false) : view.state.tr.replaceSelection(slice);
  view.dispatch(tr.scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
}

/** The names of the nodes that hold document position `pos`, from the document down. */
function holders(view: View, pos: number): string[] {
  const $pos = view.state.doc.resolve(pos);
  return Array.from({ length: $pos.depth + 1 }, (_, d) => $pos.node(d).type.name);
}

/** How many images the first top-level node named `type` holds. */
function imagesInside(view: View, type: string): number {
  let n = 0;
  view.state.doc.content.content.find((block) => block.type.name === type)?.descendants((inner) => {
    if (inner.type.name === "image") n++;
  });
  return n;
}

test("a pasted img is Hoard's image by its ID in this campaign and budget, and a marker of its source anywhere else", () => {
  const pasted = new PastedImages({ campaign: CAMPAIGN.toUpperCase(), budget: () => "dms" });
  const own = pasted.read(element({ "data-hoard-image": ID(1).toUpperCase(), "data-hoard-campaign": CAMPAIGN, "data-hoard-owner": "dms", alt: "The\nharbor\u2028" }));
  assert.deepEqual(own, { asset: ID(1), alt: "The harbor" }, "its description cleaned");
  const marks: Array<[Record<string, string>, unknown]> = [
    [{ "data-hoard-image": ID(2), "data-hoard-campaign": CAMPAIGN, "data-hoard-owner": ID(7) }, { kind: "copy", campaign: CAMPAIGN, id: ID(2) }],
    [{ "data-hoard-image": ID(3), "data-hoard-campaign": ID(8), "data-hoard-owner": "dms" }, { kind: "copy", campaign: ID(8), id: ID(3) }],
    [{ src: "https://example.com/a.png" }, { kind: "address", address: "https://example.com/a.png" }],
    [{ src: "javascript:alert(1)" }, { kind: "none" }],
    [{ src: "data:image/svg+xml;base64,PHN2Zz4=" }, { kind: "none" }],
    [{ "data-hoard-image": "not-an-id", "data-hoard-campaign": CAMPAIGN, src: "" }, { kind: "none" }],
  ];
  for (const [attrs, source] of marks) {
    const read = pasted.read(element(attrs));
    assert.ok(PastedImages.isMarker(read.asset), JSON.stringify(attrs));
    assert.deepEqual(pasted.source(read.asset), source, JSON.stringify(attrs));
  }
  const data = pasted.read(element({ src: "data:image/png;base64,iVBORw0KGgo=", alt: "a\u0007b" }));
  assert.equal((pasted.source(data.asset) as { kind: string }).kind, "data");
  assert.equal(pasted.source(ID(1)), null, "an ID is no marker");
  pasted.begin();
  assert.equal(pasted.source(data.asset), null, "a new paste forgets the last one's markers");
});

test("takeMarkers takes each marker out where it stood, at the top, in a list item and in a table cell, in the document's order", () => {
  const pasted = new PastedImages({ campaign: CAMPAIGN, budget: () => "dms" });
  const marker = (src: string) => ({ type: "image", attrs: pasted.read(element({ src, alt: src })) });
  const cell = (content: unknown[]) => ({ type: "tableCell", attrs: { colspan: 1, rowspan: 1, colwidth: null }, content });
  const doc = editorSchema.nodeFromJSON({
    type: "doc",
    content: [p("One"), marker("https://a.example/1"), img(5), { type: "bulletList", content: [{ type: "listItem", content: [p("item"), marker("https://a.example/2")] }] }, { type: "table", content: [{ type: "tableRow", content: [cell([p("c"), marker("https://a.example/3")])] }] }],
  });
  const tr = EditorState.create({ schema: editorSchema, doc }).tr;
  const places = takeMarkers(tr, (asset) => pasted.source(asset));
  assert.deepEqual(
    places.map((place) => place.alt),
    ["https://a.example/1", "https://a.example/2", "https://a.example/3"],
  );
  let markers = 0;
  tr.doc.descendants((node) => {
    if (node.type.name === "image" && PastedImages.isMarker(node.attrs.asset)) markers++;
  });
  assert.equal(markers, 0);
  // Each place is where an image may stand once the markers are gone.
  for (const place of places) {
    const $pos = tr.doc.resolve(place.pos);
    assert.ok($pos.parent.canReplaceWith($pos.index(), $pos.index(), editorSchema.nodes.image!), `${place.alt} at ${place.pos}`);
  }
  assert.equal(tr.doc.resolve(places[0]!.pos).nodeAfter?.attrs.asset, ID(5), "the first stood before Hoard's own image");
});

test("files pasted go at one place, 10 at most, each checked, none offline, none past 100 images with those on their way", () => {
  const view = viewOf([p("One"), p("Two")], 2);
  const { images, added } = imagesOf();
  const notes: Array<string | null> = [];
  const files = Array.from({ length: 11 }, (_, i) => file(`p${i}.png`, "image/png"));
  addFiles(view, images, files, { pos: 5 }, (w) => notes.push(w));
  assert.equal(added[0]!.length, 10);
  assert.ok(added[0]!.every((a) => a.place.pos === 5 && !a.focus));
  assert.deepEqual(notes, [IMAGE_WORDS.firstTen]);
  assert.deepEqual(addingIds(view.state), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  const svg = imagesOf();
  const said: Array<string | null> = [];
  addFiles(view, svg.images, [file("x.svg", "image/svg+xml")], { pos: 5 }, (w) => said.push(w));
  assert.deepEqual([...said], [IMAGE_WORDS.svg]);
  assert.deepEqual(svg.added, [[]]);

  const offline = imagesOf({ online: false });
  addFiles(view, offline.images, [file("p.png", "image/png")], { pos: 5 }, (w) => said.push(w));
  assert.equal(said.at(-1), IMAGE_WORDS.offlinePaste);
  assert.deepEqual(offline.added, []);

  const nearly = viewOf([...Array.from({ length: 97 }, (_, i) => img(i)), p()], 98);
  const busy = imagesOf({ pending: 2 });
  addFiles(nearly, busy.images, [file("a.png", "image/png"), file("b.png", "image/png")], { pos: 97 }, (w) => said.push(w));
  assert.equal(said.at(-1), EDITOR_WORDS.tooMuch);
  assert.deepEqual(busy.added, []);
});

test("a paste with pictures among its text takes each marker out, adds what it can where it stood, and says what it dropped", () => {
  const view = viewOf([p("Hello")], 6);
  // While the server fetches no image by address, an outside picture is dropped with words.
  const { images, added, pasted } = imagesOf({ fetches: false });
  const data = pasted.read(element({ src: "data:image/png;base64,iVBORw0KGgo=", alt: "Data" }));
  const outside = pasted.read(element({ src: "https://example.com/a.png" }));
  const slice = new Slice(Fragment.fromArray([editorSchema.nodeFromJSON(p("text")), editorSchema.nodeFromJSON({ type: "image", attrs: data }), editorSchema.nodeFromJSON({ type: "image", attrs: outside })]), 0, 0);
  const notes: Array<string | null> = [];
  assert.equal(addPasted(view, images, view.state.tr.replaceSelection(slice), (w) => notes.push(w)), true);
  assert.deepEqual(notes, [IMAGE_WORDS.someDropped]);
  assert.equal(added[0]!.length, 1);
  assert.equal(added[0]![0]!.alt, "Data");
  let markers = 0;
  view.state.doc.descendants((node) => {
    if (node.type.name === "image") markers++;
  });
  assert.equal(markers, 0, "no marker reaches the document");
  assert.ok(types(view).includes("paragraph text"));

  const plain = viewOf([p("Hello")], 6);
  assert.equal(addPasted(plain, imagesOf().images, plain.state.tr.insertText(" world"), () => undefined), false, "no marker: the editor pastes as it always did");
});

test("an outside picture pasted among text is fetched in place by its address while the server fetches, with its own description, and nothing is requested before the paste lands (section 5.6)", () => {
  const view = viewOf([p("Hello")], 6);
  const { images, added, pasted } = imagesOf();
  const outside = pasted.read(element({ src: "https://pictures.example.com/harbor.png", alt: "The\nharbor" }));
  const other = pasted.read(element({ src: "http://pictures.example.com/plain.png" }));
  const slice = new Slice(Fragment.fromArray([node(p("text")), node({ type: "image", attrs: outside }), node(p("more")), node({ type: "image", attrs: other })]), 0, 0);
  const notes: Array<string | null> = [];
  const requested: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: unknown) => (requested.push(String(input)), Promise.reject(new Error("no request")))) as typeof fetch;
  try {
    assert.equal(addPasted(view, images, view.state.tr.replaceSelection(slice), (w) => notes.push(w)), true);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(requested, [], "the paste itself requests nothing");
  assert.deepEqual(notes, [IMAGE_WORDS.someDropped], "an address that is not https: is dropped with words");
  assert.equal(added[0]!.length, 1);
  assert.deepEqual(added[0]![0]!.source, { kind: "address", address: "https://pictures.example.com/harbor.png" });
  assert.equal(added[0]![0]!.alt, "The harbor", "its description cleaned");
  assert.equal(added[0]![0]!.focus, false, "a pasted picture asks without the focus");
  assert.ok(holders(view, added[0]![0]!.place.pos).length === 1, "between blocks, where it stood");
  assert.deepEqual(types(view).filter((t) => t !== "image"), ["paragraph Hello", "paragraph text", "paragraph more"]);
});

test("pictures pasted alone go after the line and leave it whole, and a paste of pictures that adds none changes nothing (M4B3-OPUS-05)", () => {
  const view = viewOf([p("Hello"), p("Next")], 4);
  const { images, added, pasted } = imagesOf({ fetches: false });
  const data = editorSchema.nodeFromJSON({ type: "image", attrs: pasted.read(element({ src: "data:image/png;base64,iVBORw0KGgo=" })) });
  const own = editorSchema.nodeFromJSON(img(3));
  addPictures(view, images, [data, own], () => undefined);
  assert.deepEqual(types(view), ["paragraph Hello", "image", "paragraph Next"], "Hoard's own copy goes in at once, after the line");
  assert.equal(added[0]![0]!.place.pos, 7, "the data: picture's place is before Hoard's copy, as it was pasted");

  const outside = editorSchema.nodeFromJSON({ type: "image", attrs: pasted.read(element({ src: "https://example.com/a.png" })) });
  const before = view.dispatches;
  const notes: Array<string | null> = [];
  assert.equal(addPictures(view, images, [outside], (w) => notes.push(w)), true);
  assert.equal(view.dispatches, before, "nothing dispatched");
  assert.deepEqual(notes, [IMAGE_WORDS.someDropped]);
});

test("a picture pasted alone through the paste's handler still goes after the line, with or without empty lines around it (M4B3-OPUS-05)", () => {
  for (const around of [false, true]) {
    const view = viewOf([p("Hello"), p("Next")], 4);
    const { images, added, pasted } = imagesOf();
    const data = node({ type: "image", attrs: pasted.read(element({ src: "data:image/png;base64,iVBORw0KGgo=" })) });
    paste(view, images, around ? [node(p()), data, node(p())] : [data]);
    assert.deepEqual(types(view), ["paragraph Hello", "paragraph Next"], "the line is whole");
    assert.equal(added[0]![0]!.place.pos, 7, "after the line");
  }
});

test("a table of pictures pasted keeps its cells, Hoard's copies in them and each other picture added in its cell, not taken out as images of their own (M4B3-ASTRA-06)", () => {
  const cell = (content: unknown[]) => ({ type: "tableCell", content });
  const table = (cells: unknown[]) => node({ type: "table", content: [{ type: "tableRow", content: cells }] });

  const own = viewOf([p("Hello"), p()], 8);
  paste(own, imagesOf().images, [table([cell([p(), img(1)]), cell([img(2)])])]);
  assert.ok(types(own).includes("table"), "the table stays");
  assert.ok(!types(own).includes("image"), "no image outside it");
  assert.equal(imagesInside(own, "table"), 2);

  const view = viewOf([p("Hello"), p()], 8);
  const { images, added, pasted } = imagesOf();
  const data = { type: "image", attrs: pasted.read(element({ src: "data:image/png;base64,iVBORw0KGgo=" })) };
  paste(view, images, [table([cell([p(), img(1)]), cell([data])])]);
  assert.ok(types(view).includes("table"), "the table stays");
  assert.ok(!types(view).includes("image"), "no image outside it");
  assert.equal(imagesInside(view, "table"), 1, "Hoard's copy in its cell");
  assert.equal(added[0]!.length, 1);
  assert.ok(holders(view, added[0]![0]!.place.pos).includes("tableCell"), "the data: picture is added in its cell");
  assert.deepEqual(addingIds(view.state), [1]);
});

test("a list of a picture pasted keeps its list, the picture added in its item, not taken out as an image of its own (M4B3-ASTRA-06)", () => {
  const view = viewOf([p("Hello"), p()], 8);
  const { images, added, pasted } = imagesOf();
  const data = { type: "image", attrs: pasted.read(element({ src: "data:image/png;base64,iVBORw0KGgo=" })) };
  paste(view, images, [node({ type: "bulletList", content: [{ type: "listItem", content: [p(), data] }] })]);
  assert.ok(types(view).includes("bulletList"), "the list stays");
  assert.ok(!types(view).includes("image"), "no image outside it");
  assert.equal(added[0]!.length, 1);
  assert.ok(holders(view, added[0]![0]!.place.pos).includes("listItem"), "the picture is added in its item");
});

/** A view whose state runs the paste plugin's own `appendTransaction`, as the editor's does, with the cursor at `cursor`. */
function pastingView(content: unknown[], cursor: number, plugin: ReturnType<typeof pastePlugin>): View {
  let state = EditorState.create({ schema: editorSchema, doc: node({ type: "doc", content }), plugins: [imageAddingPlugin(), plugin] });
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, cursor)));
  const view = {
    dispatches: 0,
    get state() {
      return state;
    },
    dispatch(tr: Transaction) {
      view.dispatches++;
      state = state.apply(tr);
    },
  };
  return view;
}

test("text that ends in an image or a divider, pasted on the last line, leaves an empty line after it with the cursor there, so the next key types rather than replacing it (M4B3-FABLE-16)", () => {
  for (const end of [node(img(1)), node({ type: "horizontalRule" })]) {
    const { images } = imagesOf();
    const plugin = pastePlugin(() => undefined, editorSchema, images);
    const view = pastingView([p("One"), p()], 6, plugin);
    paste(view, images, [node(p("Two")), end], plugin);
    const name = end.type.name;
    assert.deepEqual(types(view), ["paragraph One", "paragraph Two", name, "paragraph"], `a line after the ${name}`);
    assert.ok(view.state.selection instanceof TextSelection, `a text cursor, not the ${name} selected`);
    assert.equal(view.state.selection.$from.parent, view.state.doc.lastChild, "in the line after it");
    view.dispatch(view.state.tr.insertText("x"));
    assert.deepEqual(types(view), ["paragraph One", "paragraph Two", name, "paragraph x"], `typing keeps the ${name}`);
  }
  // With a line after it, the cursor goes to that line as ProseMirror puts it, and no line is added.
  const { images } = imagesOf();
  const plugin = pastePlugin(() => undefined, editorSchema, images);
  const view = pastingView([p("One"), p(), p("Three")], 6, plugin);
  paste(view, images, [node(p("Two")), node(img(1))], plugin);
  assert.deepEqual(types(view), ["paragraph One", "paragraph Two", "image", "paragraph Three"]);
  assert.ok(view.state.selection instanceof TextSelection);
  // A paste just above an image or a divider already on the page, or two, leaves the cursor in the next line of text,
  // with no line added, so the next key keeps them (D-261212-5, M4B4-FABLE-2).
  for (const below of [[img(7)], [{ type: "horizontalRule" }], [img(7), img(8)]]) {
    const { images: more } = imagesOf();
    const plugged = pastePlugin(() => undefined, editorSchema, more);
    const above = pastingView([p("One"), p(), ...below, p("Three")], 6, plugged);
    paste(above, more, [node(p("Two")), node(img(1))], plugged);
    const kept = below.map((b) => (b.type === "image" ? "image" : "horizontalRule"));
    assert.deepEqual(types(above), ["paragraph One", "paragraph Two", "image", ...kept, "paragraph Three"], `nothing added above ${kept.join(", ")}`);
    assert.ok(above.state.selection instanceof TextSelection, `a text cursor, not the ${kept[0]} selected`);
    assert.equal(above.state.selection.$from.parent.textContent, "Three", "in the next line of text");
    above.dispatch(above.state.tr.insertText("x"));
    assert.deepEqual(types(above), ["paragraph One", "paragraph Two", "image", ...kept, "paragraph xThree"], `typing keeps ${kept.join(", ")}`);
  }
  // An image the writer selected stays selected through a picture pasted alone after it, with no line put between.
  const selected = pastingView([p("One"), img(1)], 1, plugin);
  selected.dispatch(selected.state.tr.setSelection(NodeSelection.create(selected.state.doc, 5)));
  paste(selected, images, [node(img(2))], plugin);
  assert.deepEqual(types(selected), ["paragraph One", "image", "image"]);
});

test("the body's 100 count the images on their way for a paste of copies kept by their IDs (M4B3-ASTRA-03, M4B3-OPUS-04)", () => {
  const view = viewOf([...Array.from({ length: 99 }, (_, i) => img(i)), p()], 100);
  const one = new Slice(Fragment.from(editorSchema.nodeFromJSON(img(200))), 0, 0);
  assert.equal(pasteFits(view, one, 0), true, "99 and one more");
  assert.equal(pasteFits(view, one, 1), false, "99, one on its way and one more");
  const notes: Array<string | null> = [];
  addPictures(view, imagesOf({ pending: 1 }).images, [editorSchema.nodeFromJSON(img(200))], (w) => notes.push(w));
  assert.deepEqual(notes, [EDITOR_WORDS.tooMuch]);
});

test("Remove image takes every image of the refused IDs out of the body in one change", () => {
  const doc = [p("One"), img(1), { type: "bulletList", content: [{ type: "listItem", content: [p("i"), img(1)] }] }, img(2)];
  const view = viewOf(doc, 2);
  const editor = { get state() {
    return view.state;
  }, view } as unknown as Editor;
  assert.equal(removeImages(editor, new Set([ID(1)])), true);
  const left: string[] = [];
  view.state.doc.descendants((node: ProseMirrorNode) => {
    if (node.type.name === "image") left.push(node.attrs.asset);
  });
  assert.deepEqual(left, [ID(2)]);
  assert.equal(removeImages(editor, new Set([ID(9)])), false);
});
