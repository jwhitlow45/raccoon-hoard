import type { Editor } from "@tiptap/core";
import { useContext, useEffect } from "react";
import { PageTextContext } from "../components/NameInText.tsx";
import { nameSpots, nextSpot, ringSpot } from "./nameSpots.ts";
import type { LookedFor } from "../lib/nameInText.ts";
import type { SecretFacts } from "./secretFacts.ts";

/** How much of the text around a place a screen reader hears, on each side of it. */
const AROUND = 40;

/** Hands the editor's text to the parts of the screen around it that look for a name in it (client/lib/nameInText.ts), as it is written, and as its secrets are shared and hidden. */
export function usePageText(editor: Editor, facts: SecretFacts): void {
  const text = useContext(PageTextContext);
  useEffect(() => {
    if (text === null) return;
    const shared = (secret: string) => {
      const audience = facts.get(secret)?.audience;
      return audience === "party" || audience === "chosen";
    };
    const spots = (what: LookedFor) => (editor.isDestroyed ? [] : nameSpots(editor.state.doc, what, shared));
    const takeOut = text.shows({
      said: (what) => {
        const found = spots(what);
        const says = new Set(found.map((spot) => spot.says));
        return { places: found.length, says: says.size === 1 ? [...says][0]! : null };
      },
      next: (what) => {
        const found = spots(what);
        const at = nextSpot(editor.state, found);
        if (at === null) return null;
        const spot = found[at]!;
        editor.view.dispatch(ringSpot(editor.state, spot));
        editor.view.dom.querySelector(".hoard-name-shown")?.scrollIntoView({ block: "center" });
        const line = editor.state.doc.resolve(spot.from);
        return { place: at + 1, places: found.length, around: editor.state.doc.textBetween(Math.max(line.start(), spot.from - AROUND), Math.min(line.end(), spot.to + AROUND), undefined, " ").trim() };
      },
      clear: () => {
        if (!editor.isDestroyed) editor.view.dispatch(ringSpot(editor.state, null));
      },
    });
    const changed = () => text.changed();
    const unheard = facts.subscribe(changed);
    editor.on("update", changed);
    return () => {
      editor.off("update", changed);
      unheard();
      takeOut();
    };
  }, [text, editor, facts]);
}
