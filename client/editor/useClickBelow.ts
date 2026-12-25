import type { Editor } from "@tiptap/core";
import { useEffect } from "react";
import { endsInText } from "./content.ts";

/**
 * A click on the empty part of the page under the text puts the cursor at
 * the text's end, where somebody who clicks there means to write on. A
 * finger's tap doesn't: on a phone it is how the keyboard is put away, and
 * the last lines end close above **Add text**. It is judged by where the
 * press went down as well, so text chosen by a drag that ends there stays
 * chosen. Where the text ends in a secret, a table or a picture, nothing
 * happens, since the next letter would go into that.
 */
export function useClickBelow(editor: Editor, editable: boolean): void {
  useEffect(() => {
    if (!editable) return;
    let began = false;
    const below = (e: MouseEvent) => {
      const text = editor.view.dom;
      if (e.button !== 0 || e.shiftKey || !(e.target instanceof Element) || e.target === text || !e.target.contains(text)) return false;
      const box = text.getBoundingClientRect();
      return e.clientY > box.bottom && e.clientX >= box.left && e.clientX <= box.right;
    };
    const down = (e: PointerEvent) => {
      began = e.pointerType === "mouse" && below(e);
    };
    const click = (e: MouseEvent) => {
      if (began && !e.defaultPrevented && below(e) && endsInText(editor.state.doc)) editor.commands.focus("end");
      began = false;
    };
    document.addEventListener("pointerdown", down);
    document.addEventListener("click", click);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("click", click);
    };
  }, [editor, editable]);
}
