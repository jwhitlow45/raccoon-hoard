import { Extension, isMacOS } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, Selection } from "@tiptap/pm/state";
import { SECRET_WORDS } from "../lib/secretWords.ts";
import { secretAt } from "./secrets.ts";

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
  return next !== null && secretAt(doc, next.head) !== secretAt(doc, $at.pos);
}

/** Whether what is selected starts on one side of a secret's edge and ends on the other. */
const isAcross = (doc: ProseMirrorNode, { from, to }: Selection): boolean => secretAt(doc, from) !== secretAt(doc, to);

/** What a browser does with what is selected, by the kind of its `beforeinput`. */
const TAKES_SELECTED = /^(delete|insert(Text|Paragraph|LineBreak)$)/;

export const SecretEdgeKeys = Extension.create<{ said: (words: string) => void }>({
  name: "secretEdgeKeys",
  // After every other rule for a key, as Backspace at a secret's first place may take a list or a quote off its line.
  priority: 1,
  addOptions: () => ({ said: () => undefined }),
  addProseMirrorPlugins() {
    const refuse = (event: Event): true => {
      event.preventDefault();
      this.options.said(SECRET_WORDS.acrossEdge);
      return true;
    };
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
            cut: (view, event) => view.editable && isAcross(view.state.doc, view.state.selection) && refuse(event),
            // On Android ProseMirror lets Enter over several lines do nothing and asks no rule.
            keypress: (view, event) => event.key === "Enter" && view.editable && isAcross(view.state.doc, view.state.selection) && refuse(event),
            // A phone's keyboard names no key, and the browser does what it asks, as it does for its own menu.
            beforeinput: (view, event) => {
              const { doc, selection } = view.state;
              if (!view.editable || view.composing || !event.cancelable) return false;
              // The rule for secrets would refuse the step, but the secrets are drawn anew then, and a browser goes on with more or
              // less of them selected, which the next key would take.
              if (isAcross(doc, selection) && TAKES_SELECTED.test(event.inputType)) return refuse(event);
              // At a secret's first place Chrome puts the line on the end of the page's line before the secret. So the editor is
              // told of the key instead.
              const key = /^delete\w+Backward$/.test(event.inputType) ? "Backspace" : /^delete\w+Forward$/.test(event.inputType) ? "Delete" : null;
              if (key === null || !overEdge(doc, selection, key === "Backspace" ? -1 : 1)) return false;
              const pressed = new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true });
              view.someProp("handleKeyDown", (press) => press(view, pressed));
              event.preventDefault();
              return true;
            },
          },
        },
      }),
    ];
  },
});
