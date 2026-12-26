import { Extension } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { Fragment, Slice, type Node as ProseMirrorNode, type NodeType } from "@tiptap/pm/model";
import { NodeSelection, Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { dropPoint, insertPoint } from "@tiptap/pm/transform";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { BODY_MAX_IMAGES } from "#shared/editor/check.ts";
import { drawElement } from "../lib/drawnElement.ts";
import { IMAGE_WORDS } from "../lib/imageWords.ts";
import { drawn, kinds } from "../lib/kinds.ts";

/*
 * The adding state of each image on its way (docs/design/m4b-images.md,
 * sections 5.6 and 8): until the server answers, the image is a widget
 * decoration at its place, not a node, so an autosave, a device copy or
 * another tab never sees an image without its ID. The widget shows the
 * picture the device has, dimmed, with "Uploading…" and **Cancel**. The
 * answer puts the image node at the adding state's place, as a step of
 * the undo history of its own, and a refusal or a cancel takes the adding
 * state away.
 *
 * The plugin keeps each adding state's place in its own state, mapped
 * through every change so it stays after what goes in at it, and draws
 * the widgets from it. A decoration alone would be dropped by an edit
 * across its place, as when the block before it is deleted or a paste is
 * undone, and its image would then land nowhere (M4B3-FABLE-02,
 * M4B3-OPUS-01). No edit drops an adding state: only its answer, its
 * **Cancel** or its refusal does, and a place an edit left inside a line
 * moves to the nearest place an image may stand when the image lands.
 */

/**
 * An image on its way: its queue ID, the picture the device has, or null,
 * what **Cancel** does, and whether the server fetches it from its
 * address, which the device never loads, so it shows no picture and says
 * "Fetching the image…" (Appendix C).
 */
export type Adding = { id: number; picture: string | null; cancel: () => void; fetching?: boolean };

/** Where an image goes: a place between blocks. */
export type AddingPlace = { pos: number };

/** An adding state as the plugin keeps it: its place, and whether its description takes the focus when it lands. */
type Entry = { adding: Adding; pos: number; focus: boolean };

type State = { entries: readonly Entry[]; decorations: DecorationSet };

type Meta = { add?: Array<{ place: AddingPlace; adding: Adding; focus: boolean }>; remove?: number[]; placed?: boolean };

const KEY = new PluginKey<State>("hoardImageAdding");

/** The widget for an image on its way, its words in a live region so a screen reader hears them. */
function widget(adding: Adding): HTMLElement {
  const box = document.createElement("div");
  box.className = "hoard-image-adding";
  box.setAttribute("contenteditable", "false");
  box.setAttribute("data-hoard-adding", String(adding.id));
  if (adding.picture !== null) {
    const img = document.createElement("img");
    img.className = "hoard-image-adding-picture";
    img.alt = "";
    img.src = adding.picture;
    box.append(img);
  }
  const words = document.createElement("p");
  words.className = "hoard-image-adding-words";
  words.setAttribute("role", "status");
  words.textContent = adding.fetching === true ? IMAGE_WORDS.fetching : IMAGE_WORDS.uploading;
  const cancel = document.createElement("button");
  cancel.type = "button";
  drawElement(cancel, drawn(kinds.leave));
  const label = document.createElement("span");
  label.setAttribute("data-words", "");
  label.textContent = IMAGE_WORDS.cancel;
  cancel.append(label);
  cancel.addEventListener("click", () => adding.cancel());
  box.append(words, cancel);
  return box;
}

function decorationsOf(doc: ProseMirrorNode, entries: readonly Entry[]): DecorationSet {
  // Each later image's side is larger, so images at one place keep their order and come after what goes in there.
  return DecorationSet.create(
    doc,
    entries.map(({ adding, pos }) => Decoration.widget(pos, () => widget(adding), { id: adding.id, side: adding.id, key: `adding-${adding.id}`, ignoreSelection: true, stopEvent: () => true })),
  );
}

/** The plugin that keeps the adding states and draws them as widgets. */
export function imageAddingPlugin(): Plugin<State> {
  return new Plugin<State>({
    key: KEY,
    state: {
      init: () => ({ entries: [], decorations: DecorationSet.empty }),
      apply(tr, old) {
        const meta = tr.getMeta(KEY) as Meta | undefined;
        if (meta === undefined && !tr.docChanged && !tr.selectionSet) return old;
        // A writer who edits or moves the cursor after a pick has moved on, so the picked image asks with its field open and
        // without the focus, as a pasted one does.
        const movedOn = (tr.docChanged || tr.selectionSet) && meta?.placed !== true;
        const gone = new Set(meta?.remove ?? []);
        let entries: Entry[] = old.entries.filter((e) => !gone.has(e.adding.id)).map((e) => ({ adding: e.adding, pos: tr.mapping.map(e.pos, 1), focus: e.focus && !movedOn }));
        if (meta?.add) entries = [...entries, ...meta.add.map(({ place, adding, focus }) => ({ adding, pos: place.pos, focus }))];
        return { entries, decorations: tr.docChanged || meta !== undefined ? decorationsOf(tr.doc, entries) : old.decorations };
      },
    },
    props: {
      decorations: (state) => KEY.getState(state)?.decorations ?? DecorationSet.empty,
    },
  });
}

/** The adding states as an extension of the editor's. */
export const ImageAdding = Extension.create({
  name: "hoardImageAdding",
  addProseMirrorPlugins() {
    return [imageAddingPlugin()];
  },
});

/** A transaction that adds the adding states of `items` at their places, in `tr`'s document. */
export function withAdding(tr: Transaction, items: ReadonlyArray<{ place: AddingPlace; adding: Adding; focus?: boolean }>): Transaction {
  return items.length === 0 ? tr : tr.setMeta(KEY, { add: items.map(({ place, adding, focus }) => ({ place, adding, focus: focus ?? false })) } satisfies Meta);
}

/** Whether `tr` places an image that was on its way, which is no edit of the writer's, so the status line keeps its words. */
export function isPlacement(tr: Transaction): boolean {
  return (tr.getMeta(KEY) as Meta | undefined)?.placed === true;
}

/** Image `id`'s adding state: where it is now, and whether its description takes the focus. */
function addingAt(state: EditorState, id: number): Entry | null {
  return KEY.getState(state)?.entries.find((e) => e.adding.id === id) ?? null;
}

/** The IDs of the images on their way, in the order they came. */
export function addingIds(state: EditorState): number[] {
  return (KEY.getState(state)?.entries ?? []).map((e) => e.adding.id);
}

/**
 * Where a new image block goes for the cursor (section 5.6, D-261211-25):
 * before the empty line the cursor is in, which stays below it with the
 * cursor, after the block holding the cursor otherwise, and after a
 * selected block, as an image a tap selected. A place where no image may
 * stand, as before the first paragraph of a list item, moves to the
 * nearest one.
 */
export function placeAtCursor(state: EditorState): AddingPlace {
  const { selection } = state;
  const type = state.schema.nodes.image!;
  if (selection instanceof NodeSelection && selection.node.isBlock) return placeAt(state.doc, selection.to, type);
  const { $from } = selection;
  if ($from.depth === 0) return placeAt(state.doc, $from.pos, type);
  const block = $from.node($from.depth);
  const parent = $from.node($from.depth - 1);
  const index = $from.index($from.depth - 1);
  if (block.isTextblock && block.content.size === 0 && parent.canReplaceWith(index, index, type)) return { pos: $from.before($from.depth) };
  return placeAt(state.doc, $from.after($from.depth), type);
}

/** Where an image goes for document position `pos`, as a drop there: the nearest place an image may stand, else the document's end. */
export function placeAt(doc: ProseMirrorNode, pos: number, type: NodeType): AddingPlace {
  const at = Math.max(0, Math.min(pos, doc.content.size));
  // dropPoint() reads only the slice's shape, so any version 4 ID will do.
  const slice = new Slice(Fragment.from(type.create({ asset: "00000000-0000-4000-8000-000000000000" })), 0, 0);
  return { pos: dropPoint(doc, at, slice) ?? insertPoint(doc, at, type) ?? doc.content.size };
}

/** How an answer landed: placed, with whether its description takes the focus, its adding state gone with its editor, or the body full. */
export type Placed = { kind: "placed"; focus: boolean } | { kind: "gone" } | { kind: "full" };

/**
 * Puts image `id`'s node at its adding state's place and takes the adding
 * state away, in one transaction, closed off as a step of the undo
 * history of its own (M4B3-ASTRA-05). A place where no image may stand
 * any more, as one an edit left inside a line, moves to the nearest one.
 * Its description takes the focus only when it was picked to and the
 * writer has not moved on (D-261211-22), and `ask` hears which just
 * before the image goes in, as its view reads it when it is made. An
 * image that would take the body past its 100, as after an undo brought
 * images back meanwhile, is not placed, and its adding state goes.
 */
export function placeAdded(view: Pick<EditorView, "state" | "dispatch" | "hasFocus">, id: number, image: { id: string; alt: string }, ask: (focus: boolean) => void = () => undefined): Placed {
  const at = addingAt(view.state, id);
  if (at === null) return { kind: "gone" };
  const tr = view.state.tr.setMeta(KEY, { remove: [id], placed: true } satisfies Meta);
  if (imagesIn(view.state.doc) + 1 > BODY_MAX_IMAGES) {
    view.dispatch(tr.setMeta("addToHistory", false));
    return { kind: "full" };
  }
  const type = view.state.schema.nodes.image!;
  const $pos = tr.doc.resolve(at.pos);
  const pos = $pos.parent.canReplaceWith($pos.index(), $pos.index(), type) ? at.pos : placeAt(tr.doc, at.pos, type).pos;
  const focus = at.focus && view.hasFocus();
  ask(focus);
  view.dispatch(closeHistory(tr.insert(pos, type.create({ asset: image.id, alt: image.alt }))));
  return { kind: "placed", focus };
}

/** Takes image `id`'s adding state away, as a refusal, a cancel or a close does. Changes no content, so nothing is saved. */
export function dropAdding(view: Pick<EditorView, "state" | "dispatch">, id: number): void {
  if (addingAt(view.state, id) === null) return;
  view.dispatch(view.state.tr.setMeta(KEY, { remove: [id] } satisfies Meta).setMeta("addToHistory", false));
}

/** How many image nodes a document holds. */
export function imagesIn(doc: ProseMirrorNode): number {
  let n = 0;
  doc.descendants((node) => {
    if (node.type.name === "image") n++;
    return !node.isTextblock;
  });
  return n;
}
