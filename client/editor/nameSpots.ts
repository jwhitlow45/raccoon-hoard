import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { namePattern, type LookedFor } from "../lib/nameInText.ts";

/*
 * The places in the text that still say a real name an alias stands in for
 * (docs/design/m4-audiences.md, section 5.10, D-261225-20), and a ring
 * around the one that **Show** went to last. The ring is a decoration, so
 * no save, copy or other tab sees it, and the cursor stays where it was: a
 * word chosen for the writer would go with the next key pressed.
 */

export type NameSpot = { from: number; to: number; says: string };

/**
 * Every place of the document that says the name and that somebody besides
 * the DMs reads once the page is shared, in order. `shared` tells of a secret, by its ID, whether a
 * player reads it: one only the DMs read may hold the real name. A
 * mention holds no text of its own, and says the alias to whoever reads
 * that.
 */
export function nameSpots(doc: ProseMirrorNode, { name, alias }: LookedFor, shared: (secret: string) => boolean): NameSpot[] {
  const spots: NameSpot[] = [];
  const pattern = namePattern(name, alias);
  if (pattern === null) return spots;
  doc.descendants((node, pos) => {
    if (node.type.name === "secret") return shared(String(node.attrs.id ?? ""));
    if (!node.isTextblock) return true;
    // One character for each mention, image and line break, as long as each is in the document, so a place in the words is one there.
    const text = node.textBetween(0, node.content.size, undefined, "\ufffc");
    for (const { 0: match, index } of text.matchAll(pattern.found)) spots.push({ from: pos + 1 + index, to: pos + 1 + index + match.length, says: pattern.says(match) });
    return false;
  });
  return spots;
}

/** The place shown last, which every change of the text moves along. The ring goes with the first of them. */
type Shown = { from: number; to: number; ring: boolean } | null;

const KEY = new PluginKey<Shown>("hoardNameShown");

export function nameShownPlugin(): Plugin<Shown> {
  return new Plugin<Shown>({
    key: KEY,
    state: {
      init: () => null,
      apply(tr, old) {
        const now = tr.getMeta(KEY) as { shown: Shown } | undefined;
        if (now !== undefined) return now.shown;
        return old === null || !tr.docChanged ? old : { from: tr.mapping.map(old.from), to: tr.mapping.map(old.to), ring: false };
      },
    },
    props: {
      decorations(state) {
        const shown = KEY.getState(state) ?? null;
        return shown === null || !shown.ring ? DecorationSet.empty : DecorationSet.create(state.doc, [Decoration.inline(shown.from, shown.to, { class: "hoard-name-shown" })]);
      },
    },
  });
}

/** The ring as an extension of the editor's. */
export const NameShownMark = Extension.create({
  name: "hoardNameShown",
  addProseMirrorPlugins() {
    return [nameShownPlugin()];
  },
});

/** Which of the places comes after the one shown last, from the first again after the last, or null when there is none. */
export function nextSpot(state: EditorState, spots: readonly NameSpot[]): number | null {
  if (spots.length === 0) return null;
  const last = KEY.getState(state) ?? null;
  const after = last === null ? 0 : spots.findIndex((spot) => spot.from >= last.to);
  return after === -1 ? 0 : after;
}

/** A step that rings a place, or none. It changes no text, so nothing is saved and there is nothing to undo. */
export function ringSpot(state: EditorState, spot: NameSpot | null): Transaction {
  return state.tr.setMeta(KEY, { shown: spot === null ? null : { from: spot.from, to: spot.to, ring: true } }).setMeta("addToHistory", false);
}
