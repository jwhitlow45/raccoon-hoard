import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode, NodeType } from "@tiptap/pm/model";
import { NodeSelection, Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { insertPoint } from "@tiptap/pm/transform";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { IMAGE_WORDS } from "../lib/imageWords.ts";

/*
 * The adding state of each image on its way (docs/design/m4b-images.md,
 * sections 5.6 and 8): until the server answers, the image is a widget
 * decoration at its place, not a node, so an autosave, a device copy or
 * another tab never sees an image without its ID. The widget shows the
 * picture the device has, dimmed, with "Uploading…" and **Cancel**, and
 * follows every edit made around it. The answer puts the image node at the
 * decoration's mapped place, as one step of the undo history, and a
 * refusal or a cancel takes the decoration away.
 */

/** An image on its way: its queue ID, the picture the device has, or null, and what **Cancel** does. */
export type Adding = { id: number; picture: string | null; cancel: () => void };

/** Where an image goes: a place between blocks, and whether it takes the place of the empty paragraph after it. */
export type AddingPlace = { pos: number; replaceEmpty: boolean };

type Spec = { id: number; replaceEmpty: boolean };

type Meta = { add?: Array<{ place: AddingPlace; adding: Adding }>; remove?: number[] };

const KEY = new PluginKey<DecorationSet>("hoardImageAdding");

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
  words.textContent = IMAGE_WORDS.uploading;
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "hoard-image-adding-cancel";
  cancel.textContent = IMAGE_WORDS.cancel;
  cancel.addEventListener("click", () => adding.cancel());
  box.append(words, cancel);
  return box;
}

/** The plugin that keeps the adding states as decorations, mapped through every change. */
export function imageAddingPlugin(): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    key: KEY,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, set) {
        let next = set.map(tr.mapping, tr.doc);
        const meta = tr.getMeta(KEY) as Meta | undefined;
        if (meta?.remove) {
          const gone = new Set(meta.remove);
          next = next.remove(next.find(undefined, undefined, (spec: Spec) => gone.has(spec.id)));
        }
        if (meta?.add && meta.add.length > 0) {
          // Each later image's side is larger, so images at one place keep their order and come after what goes in there.
          next = next.add(
            tr.doc,
            meta.add.map(({ place, adding }) => Decoration.widget(place.pos, () => widget(adding), { id: adding.id, replaceEmpty: place.replaceEmpty, side: adding.id, key: `adding-${adding.id}`, ignoreSelection: true, stopEvent: () => true } satisfies Spec & Record<string, unknown>)),
          );
        }
        return next;
      },
    },
    props: {
      decorations: (state) => KEY.getState(state) ?? DecorationSet.empty,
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
export function withAdding(tr: Transaction, items: ReadonlyArray<{ place: AddingPlace; adding: Adding }>): Transaction {
  return items.length === 0 ? tr : tr.setMeta(KEY, { add: [...items] } satisfies Meta);
}

/** The adding state of image `id`: where it is now, and whether it takes the place of an empty paragraph. */
function addingAt(state: EditorState, id: number): { pos: number; spec: Spec } | null {
  const found = KEY.getState(state)?.find(undefined, undefined, (spec: Spec) => spec.id === id)[0];
  return found ? { pos: found.from, spec: found.spec as Spec } : null;
}

/** How many images are on their way in this editor's document. */
export function addingCount(state: EditorState): number {
  return KEY.getState(state)?.find().length ?? 0;
}

/**
 * Where a new image block goes for the cursor (section 5.6): in place of
 * the empty paragraph the cursor is in, or after the block holding the
 * cursor. A place where no image may stand, as in place of the first
 * paragraph of a list item, moves after it.
 */
export function placeAtCursor(state: EditorState): AddingPlace {
  const { $from } = state.selection;
  const type = state.schema.nodes.image!;
  // A selected block, as an image a tap selected, is the block holding the cursor.
  if (state.selection instanceof NodeSelection) return placeAt(state.doc, state.selection.to, type);
  if ($from.depth === 0) return { pos: insertPoint(state.doc, $from.pos, type) ?? state.doc.content.size, replaceEmpty: false };
  const block = $from.node($from.depth);
  const start = $from.before($from.depth);
  const parent = $from.node($from.depth - 1);
  const index = $from.index($from.depth - 1);
  if (block.type.name === "paragraph" && block.content.size === 0 && parent.canReplaceWith(index, index + 1, type)) return { pos: start, replaceEmpty: true };
  return { pos: $from.after($from.depth), replaceEmpty: false };
}

/** Where an image dropped at document position `pos` goes: the nearest place between blocks where an image may stand. */
export function placeAt(doc: ProseMirrorNode, pos: number, type: NodeType): AddingPlace {
  return { pos: insertPoint(doc, Math.max(0, Math.min(pos, doc.content.size)), type) ?? doc.content.size, replaceEmpty: false };
}

/**
 * Puts image `id`'s node at its adding state's place, in place of the
 * empty paragraph there when it was asked to, and takes the adding state
 * away, in one transaction, which is one step of the undo history. A
 * place where no image may stand any more, as after an edit around it,
 * moves to the nearest one. Answers whether the image was placed: an
 * adding state that is gone, with its editor, places nothing.
 */
export function placeAdded(view: EditorView, id: number, image: { id: string; alt: string }): boolean {
  const at = addingAt(view.state, id);
  if (at === null) return false;
  const type = view.state.schema.nodes.image!;
  const node = type.create({ asset: image.id, alt: image.alt });
  const tr = view.state.tr.setMeta(KEY, { remove: [id] } satisfies Meta);
  const $pos = tr.doc.resolve(at.pos);
  const after = $pos.nodeAfter;
  const index = $pos.index();
  if (at.spec.replaceEmpty && after?.type.name === "paragraph" && after.content.size === 0 && $pos.parent.canReplaceWith(index, index + 1, type)) {
    tr.replaceWith(at.pos, at.pos + after.nodeSize, node);
  } else {
    const pos = $pos.parent.canReplaceWith(index, index, type) ? at.pos : (insertPoint(tr.doc, at.pos, type) ?? tr.doc.content.size);
    tr.insert(pos, node);
  }
  view.dispatch(tr);
  return true;
}

/** Takes image `id`'s adding state away, as a refusal, a cancel or a close does. Changes no content, so nothing is saved. */
export function dropAdding(view: EditorView, id: number): void {
  if (addingAt(view.state, id) === null) return;
  view.dispatch(view.state.tr.setMeta(KEY, { remove: [id] } satisfies Meta).setMeta("addToHistory", false));
}
