import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { namePattern, type LookedFor } from "../lib/nameInText.ts";

/*
 * The places in the text that say a real name an alias stands in for
 * (docs/design/m4-audiences.md, section 5.10, D-261225-20), and a ring
 * around each once **Show** is pressed, the thicker one around that it went
 * to last. The rings are decorations, so no save, copy or other tab sees
 * them, and the cursor stays where it was: a word chosen for the writer
 * would go with the next key pressed.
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

/** The places **Show** ringed, and the one it went to last. */
type Shown = { spots: readonly NameSpot[]; at: { from: number; to: number } } | null;

const KEY = new PluginKey<Shown>("hoardNameShown");

/** A change of the text moves the places along. One whose own words changed loses its ring at once, and the rest keep theirs. */
function movedAlong(shown: NonNullable<Shown>, tr: Transaction): Shown {
  const along = ({ from, to }: { from: number; to: number }) => ({ from: tr.mapping.map(from), to: tr.mapping.map(to) });
  const spots = shown.spots.flatMap((spot) => {
    const now = { ...spot, ...along(spot) };
    return now.to > now.from && tr.doc.textBetween(now.from, now.to) === tr.before.textBetween(spot.from, spot.to) ? [now] : [];
  });
  return { spots, at: along(shown.at) };
}

export function nameShownPlugin(): Plugin<Shown> {
  return new Plugin<Shown>({
    key: KEY,
    state: {
      init: () => null,
      apply(tr, old) {
        const now = tr.getMeta(KEY) as { shown: Shown } | undefined;
        if (now !== undefined) return now.shown;
        return old === null || !tr.docChanged ? old : movedAlong(old, tr);
      },
    },
    props: {
      decorations(state) {
        const shown = KEY.getState(state) ?? null;
        if (shown === null) return DecorationSet.empty;
        return DecorationSet.create(
          state.doc,
          shown.spots.map(({ from, to }) => Decoration.inline(from, to, { class: from === shown.at.from ? "hoard-name-shown hoard-name-here" : "hoard-name-shown" })),
        );
      },
    },
  });
}

/** The rings as an extension of the editor's. */
export const NameShownMark = Extension.create({
  name: "hoardNameShown",
  addProseMirrorPlugins() {
    return [nameShownPlugin()];
  },
});

/** Whether a place was shown, which the next one comes after. */
export const goesOn = (state: EditorState): boolean => (KEY.getState(state) ?? null) !== null;

/** Which of the places has the thicker ring, or null when it stands around none of them. */
export function shownSpot(state: EditorState, spots: readonly NameSpot[]): number | null {
  const at = spots.findIndex((spot) => spot.from === KEY.getState(state)?.at.from);
  return at === -1 ? null : at;
}

/** Which of the places comes after the one shown last, from the first again after the last, or null when there is none. */
export function nextSpot(state: EditorState, spots: readonly NameSpot[]): number | null {
  if (spots.length === 0) return null;
  const last = KEY.getState(state) ?? null;
  const after = last === null ? 0 : spots.findIndex((spot) => spot.from >= last.at.to);
  return after === -1 ? 0 : after;
}

/** A step that rings these places, with one of them as the one gone to, or that place as it was where none is given. It changes no text, so nothing is saved and there is nothing to undo. */
export function ringSpots(state: EditorState, spots: readonly NameSpot[], at?: NameSpot): Transaction {
  const here = at ?? KEY.getState(state)?.at;
  return state.tr.setMeta(KEY, { shown: here === undefined ? null : { spots, at: { from: here.from, to: here.to } } }).setMeta("addToHistory", false);
}

/** A step that takes every ring off. */
export function clearSpots(state: EditorState): Transaction {
  return state.tr.setMeta(KEY, { shown: null }).setMeta("addToHistory", false);
}
