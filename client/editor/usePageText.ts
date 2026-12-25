import type { Editor } from "@tiptap/core";
import { useContext, useEffect } from "react";
import { PageTextContext } from "../components/NameInText.tsx";
import { clearSpots, goesOn, nameSpots, nextSpot, ringSpots, shownSpot } from "./nameSpots.ts";
import type { LookedFor } from "../lib/nameInText.ts";
import type { SecretFacts } from "./secretFacts.ts";

/** How much of the text around a place a screen reader hears, on each side of it. */
const AROUND = 40;

/** How long the typing rests before the text is looked through again, which can hold a page of nothing but the name (WORDS-05). */
const PAUSE_MS = 300;

/** Hands the editor's text to the parts of the screen around it that look for a name in it (client/lib/nameInText.ts), as its writer pauses, and as its secrets are shared and hidden. */
export function usePageText(editor: Editor, facts: SecretFacts): void {
  const text = useContext(PageTextContext);
  useEffect(() => {
    if (text === null) return;
    const shared = (secret: string) => {
      const audience = facts.get(secret)?.audience;
      return audience === "party" || audience === "chosen";
    };
    const spots = (what: LookedFor) => (editor.isDestroyed ? [] : nameSpots(editor.state.doc, what, shared));
    // What the rings stand around, while there are any.
    let ringed: LookedFor | null = null;
    let pause: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      clearTimeout(pause);
      pause = undefined;
      if (editor.isDestroyed) return;
      // Another decoration at the cursor would end what an input method is still putting together.
      if (editor.view.composing) return void (pause = setTimeout(look, PAUSE_MS));
      // A place written since gets a ring, and one whose word ran on, as Marenka, loses it.
      if (ringed !== null) editor.view.dispatch(ringSpots(editor.state, spots(ringed)));
      text.changed();
    };
    const written = () => {
      clearTimeout(pause);
      pause = setTimeout(look, PAUSE_MS);
    };
    const takeOut = text.shows({
      said: (what) => {
        const found = spots(what);
        const says = new Set(found.map((spot) => spot.says));
        const at = editor.isDestroyed ? null : shownSpot(editor.state, found);
        return { places: found.length, says: says.size === 1 ? [...says][0]! : null, goesOn: !editor.isDestroyed && goesOn(editor.state), at: at === null ? null : at + 1 };
      },
      next: (what) => {
        if (pause !== undefined) look();
        const found = spots(what);
        const at = nextSpot(editor.state, found);
        if (at === null) return null;
        const spot = found[at]!;
        ringed = what;
        editor.view.dispatch(ringSpots(editor.state, found, spot));
        editor.view.dom.querySelector(".hoard-name-here")?.scrollIntoView({ block: "center" });
        const line = editor.state.doc.resolve(spot.from);
        return { place: at + 1, places: found.length, around: editor.state.doc.textBetween(Math.max(line.start(), spot.from - AROUND), Math.min(line.end(), spot.to + AROUND), undefined, " ").trim() };
      },
      clear: () => {
        ringed = null;
        if (!editor.isDestroyed) editor.view.dispatch(clearSpots(editor.state));
      },
    });
    const unheard = facts.subscribe(look);
    editor.on("update", written);
    return () => {
      clearTimeout(pause);
      editor.off("update", written);
      unheard();
      takeOut();
    };
  }, [text, editor, facts]);
}
