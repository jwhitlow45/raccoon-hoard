import { Extension, isMacOS } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, Selection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { SECRET_WORDS } from "../lib/secretWords.ts";
import { edgeBetween, isAcross, REFUSED_WORDS, refusal } from "./secrets.ts";
import { browserRange, readPage, shownSelected } from "./typeOver.ts";

/*
 * The keys at a secret's edge (docs/design/m4-audiences.md, D-261225-55).
 * The rule for secrets refuses each step that takes text away over an edge
 * (client/editor/secrets.ts). Here stands what that rule is not asked of,
 * or only once the browser has changed the page, so the page says why
 * nothing happened there too.
 */

/**
 * Which way a key takes the letter beside the cursor, -1 for back and 1
 * for forward, or 0 for any other key. **Control+H** and **Control+D** are
 * a Mac's own.
 */
function takes({ key, ctrlKey }: KeyboardEvent): -1 | 0 | 1 {
  const mac = ctrlKey && isMacOS();
  if (key === "Backspace" || (mac && key === "h")) return -1;
  return key === "Delete" || (mac && key === "d") ? 1 : 0;
}

/**
 * Whether the next text or picture back or forward from a cursor stands
 * past a secret's edge, with nothing else between. A cursor can stand in
 * no block too, before a secret, a divider or a picture at the page's very
 * start and after one at its end, where nothing comes next.
 */
function overEdge(doc: ProseMirrorNode, { $from: $at, empty }: Selection, way: -1 | 1): boolean {
  if (!empty || $at.depth === 0 || $at.parentOffset !== (way < 0 ? 0 : $at.parent.content.size)) return false;
  const next = Selection.findFrom(doc.resolve(way < 0 ? $at.before() : $at.after()), way);
  return next !== null && edgeBetween(doc, next.head, $at.pos);
}

/** The key an input of the browser's own stands for, by the kind of its `beforeinput`, or null for one that takes nothing selected away. A letter is the editor's already (client/editor/typeOver.ts). */
function keyOf(inputType: string): { key: string; shiftKey?: boolean } | null {
  if (/^delete\w+Forward$/.test(inputType)) return { key: "Delete" };
  if (inputType.startsWith("delete")) return { key: "Backspace" };
  return inputType === "insertParagraph" ? { key: "Enter" } : inputType === "insertLineBreak" ? { key: "Enter", shiftKey: true } : null;
}

/**
 * Hands the editor a key in place of what the browser is about to do by
 * itself at a secret's edge or over one, and answers whether it did. The
 * browser would join what is left of both sides, and go on with more or
 * less selected once the rule for secrets had put the page back, which the
 * next key would take. By the key it comes out as from any keyboard, and
 * that rule is asked. Where the browser shows other words selected than
 * the editor holds, as right after a move, the input is the browser's.
 */
function byKey(view: EditorView, event: Event, { key, shiftKey = false }: { key: string; shiftKey?: boolean }): boolean {
  if (!view.editable || view.composing || !event.cancelable) return false;
  readPage(view);
  const { doc, selection } = view.state;
  const beside = key !== "Enter" && overEdge(doc, selection, key === "Backspace" ? -1 : 1);
  if (!(beside || isAcross(doc, selection)) || !shownSelected(view, browserRange(view))) return false;
  const pressed = new KeyboardEvent("keydown", { key, code: key, shiftKey, bubbles: true, cancelable: true });
  view.someProp("handleKeyDown", (press) => press(view, pressed));
  event.preventDefault();
  return true;
}

export const SecretEdgeKeys = Extension.create<{ said: (words: string) => void }>({
  name: "secretEdgeKeys",
  // After every other rule for a key, as Backspace at a secret's first place may take a list or a quote off its line.
  priority: 1,
  addOptions: () => ({ said: () => undefined }),
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("hoardSecretEdgeKeys"),
        props: {
          // Where no other rule has a use for the key.
          handleKeyDown: (view, event) => {
            const way = takes(event);
            if (way === 0 || !view.editable || !overEdge(view.state.doc, view.state.selection, way)) return false;
            this.options.said(SECRET_WORDS.acrossEdge);
            return true;
          },
          handleDOMEvents: {
            // ProseMirror puts what is cut on the clipboard, in place of what the person has there, before it asks any rule.
            cut: (view, event) => {
              const why = view.editable ? refusal(view.state.tr.deleteSelection()) : null;
              if (why === null) return false;
              const words = REFUSED_WORDS[why];
              if (words !== null) this.options.said(words);
              event.preventDefault();
              return true;
            },
            // On Android ProseMirror lets Enter over several lines do nothing.
            keypress: (view, event) => event.key === "Enter" && byKey(view, event, event),
            // A phone's keyboard names no key, and neither does the browser's own menu.
            beforeinput: (view, event) => {
              const pressed = keyOf(event.inputType);
              return pressed !== null && byKey(view, event, pressed);
            },
          },
        },
      }),
    ];
  },
});
