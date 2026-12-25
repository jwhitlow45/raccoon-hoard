import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { blockStart, topLevelAt } from "./secrets.ts";

/*
 * The place of the secret that **Delete secret** took last, where the line
 * with its **Undo** stands (docs/design/m4-audiences.md, section 5.9), so
 * the answer to a tap shows where the tap was and the secret comes back
 * there. The line is a widget and no node, so no save, copy or other tab
 * sees it. The editor draws an element of the page's own at the place,
 * which PageEditor.tsx fills.
 */

/** The place, which follows every change of the text, and the element that stands there. */
type Place = { pos: number; host: HTMLElement } | null;

const KEY = new PluginKey<Place>("hoardDeletedSecret");

export function deletedSecretPlugin(): Plugin<Place> {
  return new Plugin<Place>({
    key: KEY,
    state: {
      init: () => null,
      apply(tr, old) {
        const now = tr.getMeta(KEY) as { place: Place } | undefined;
        if (now !== undefined) return now.place;
        return old === null || !tr.docChanged ? old : { ...old, pos: tr.mapping.map(old.pos, -1) };
      },
    },
    props: {
      decorations(state) {
        const place = KEY.getState(state) ?? null;
        if (place === null) return DecorationSet.empty;
        return DecorationSet.create(state.doc, [Decoration.widget(standsAt(state.doc, place.pos), place.host, { side: -1, key: "deleted-secret", ignoreSelection: true, stopEvent: () => true })]);
      },
    },
  });
}

/** The place as an extension of the editor's. */
export const DeletedSecret = Extension.create({
  name: "hoardDeletedSecret",
  addProseMirrorPlugins() {
    return [deletedSecretPlugin()];
  },
});

/** An edit can leave the place inside a block, as a cut across it does. A secret, and so its line, stands between two. */
const standsAt = (doc: ProseMirrorNode, pos: number) => topLevelAt(doc, Math.min(pos, doc.content.size));

/** `tr`, which deletes the secret that was block `index`, with `host` where that stood. */
export function markDeleted(tr: Transaction, index: number, host: HTMLElement): Transaction {
  return tr.setMeta(KEY, { place: { pos: blockStart(tr.doc, index), host } });
}

/** The block the deleted secret would be if it came back now, or null when no place is kept. */
export function deletedIndex(state: EditorState): number | null {
  const place = KEY.getState(state) ?? null;
  return place === null ? null : state.doc.resolve(standsAt(state.doc, place.pos)).index(0);
}

/** A step that takes the place away, or null when there is none. It changes no text, so nothing is saved. */
export function forgetDeleted(state: EditorState): Transaction | null {
  return (KEY.getState(state) ?? null) === null ? null : state.tr.setMeta(KEY, { place: null }).setMeta("addToHistory", false);
}
