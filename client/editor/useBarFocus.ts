import type { Editor } from "@tiptap/core";
import { useEffect, useState, type RefObject } from "react";

/** After the focus has gone, or a press on the bar has ended, how long until it is asked where the focus went. The press's own click comes in between, and may hand it back. */
const A_MOMENT_MS = 100;

/** Marks a control or a dialog over the page whose focus keeps a phone's bar as it is, and what was typed in it, never raising it. */
export const KEEPS_BAR = { "data-keeps-bar": "" } as const;

/**
 * Whether a phone's formatting bar stands: while the text or something in
 * the bar has the focus (docs/design/m3-pages.md, section 5.4). What has it
 * a moment after something lost it decides, and never the event itself: an
 * iPhone names nothing that takes the focus from the text, whether that is
 * the bar's link field or nothing at all.
 *
 * Three things keep the bar meanwhile. A press that began in it counts to
 * its end, or its click would land on the page under the bar. A window that
 * lost the focus itself, as to a code from another app, gives it back to
 * whatever had it, so what somebody typed in the bar waits there. And
 * what marks itself `KEEPS_BAR`, as **Reload** and its question, keeps the
 * bar too, through the press, its wait, the question and an answer that
 * Hoard can't be reached, whose focus comes back to **Reload**: a tap that
 * takes the focus would otherwise drop what was typed in the bar before
 * the question counts it. It only keeps: a bar that was down stays down
 * behind it.
 */
export function useBarFocus(editor: Editor, bar: RefObject<HTMLElement | null>): boolean {
  const [stands, setStands] = useState(false);
  useEffect(() => {
    let later: ReturnType<typeof setTimeout> | undefined;
    let pressing = false;
    // The text itself, since a box ticked in it or a button of a secret takes the focus without a cursor.
    const held = () => {
      const at = document.activeElement;
      return at !== null && !editor.isDestroyed && (at === editor.view.dom || bar.current?.contains(at) === true);
    };
    const kept = () => (document.activeElement?.closest("[data-keeps-bar]") ?? null) !== null;
    const look = () => {
      clearTimeout(later);
      if (held()) return setStands(true);
      if (kept()) return;
      later = setTimeout(() => {
        if (!pressing && document.hasFocus() && !held() && !kept()) setStands(false);
      }, A_MOMENT_MS);
    };
    const down = (e: PointerEvent) => {
      pressing = bar.current?.contains(e.target as Node) === true;
    };
    const up = () => {
      if (!pressing) return;
      pressing = false;
      look();
    };
    look();
    document.addEventListener("focusin", look);
    document.addEventListener("focusout", look);
    // The window has the focus again, but nothing in it may.
    window.addEventListener("focus", look);
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    return () => {
      clearTimeout(later);
      document.removeEventListener("focusin", look);
      document.removeEventListener("focusout", look);
      window.removeEventListener("focus", look);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
    };
  }, [editor, bar]);
  return stands;
}
