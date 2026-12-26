import { Mark, type ResolvedPos } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { APART, linkAround, linkOver } from "./linkRange.ts";

/*
 * What the editor does itself where a link or a name stands at the text a
 * writer goes over (docs/design/m3-pages.md, section 5.7). Typing over a
 * selection is the browser's to do, and ProseMirror reads back what it
 * left. Some of it comes out wrong that way.
 */

/** Whether a name stands right beside a position, on either side. */
const atName = ({ nodeBefore, nodeAfter }: ResolvedPos): boolean => [nodeBefore, nodeAfter].some((node) => node?.type.name === "pageMention");

/** Whether a selection holds the end of a link's words and nothing before them, a page link's or an outside one's. */
function endsLink({ $from, $to }: TextSelection): boolean {
  const words = $to.textOffset === 0 ? $to.nodeBefore : null;
  return words !== null && words.marks.some((mark) => mark.type.name === "pageLink" || mark.type.name === "link") && $from.sameParent($to) && $from.pos >= $to.pos - words.nodeSize;
}

/**
 * The marks a word composed at a cursor is put in with. A text of its own
 * in an outside link, as where bold begins in it, would stand last in an
 * element of its own, and Chrome puts a word's second letter after such an
 * element and loses the first. So it is composed beside the link's
 * element, and joins the link as each of its letters goes into the text
 * (`typedInLink()`).
 */
function besideLink($at: ResolvedPos, marks: readonly Mark[]): readonly Mark[] {
  const link = marks.find((mark) => mark.type.name === "link");
  if (link === undefined || linkAround({ $from: $at, $to: $at })?.eq(link) !== true) return marks;
  return $at.textOffset === 0 || !Mark.sameSet(marks, $at.marks()) ? link.removeFromSet(marks) : marks;
}

/** Whether a selection in a line takes more than some letters of one text: all of it, as the words right before a bold link, some of the next one too, or a line break. */
function takesMore({ $from, $to }: TextSelection): boolean {
  const first = $from.parent.maybeChild($from.index());
  if ($from.pos === $to.pos || !$from.sameParent($to) || first === null) return false;
  const start = $from.pos - $from.textOffset;
  const end = start + first.nodeSize;
  return !first.isText || $to.pos > end || ($from.pos === start && $to.pos === end);
}

/** Corrects a word that stands whole in a link, and answers whether it did. */
function correct(view: EditorView, event: InputEvent): boolean {
  const text = event.data ?? event.dataTransfer?.getData("text/plain") ?? "";
  const [range] = event.getTargetRanges();
  if (text === "" || range === undefined || !view.dom.contains(range.startContainer) || !view.dom.contains(range.endContainer)) return false;
  const from = view.posAtDOM(range.startContainer, range.startOffset);
  const to = view.posAtDOM(range.endContainer, range.endOffset);
  const { doc, tr } = view.state;
  const link = from < to ? linkOver({ $from: doc.resolve(from), $to: doc.resolve(to) }) : null;
  if (link === null) return false;
  view.dispatch(tr.insertText(text, from, to).addMark(from, from + text.length, link).scrollIntoView());
  return true;
}

/** Types over a selection that takes more than some letters of one text, as ProseMirror types over one of several lines, and answers whether it did. */
function typeOverMore(view: EditorView, text: string): boolean {
  const { selection } = view.state;
  if (text === "" || /[\r\n]/.test(text) || !(selection instanceof TextSelection) || !takesMore(selection)) return false;
  const typed = () => view.state.tr.insertText(text).scrollIntoView();
  if (!view.someProp("handleTextInput", (handle) => handle(view, selection.from, selection.to, text, typed))) view.dispatch(typed());
  return true;
}

export function typeOver(): Plugin {
  return new Plugin({
    key: new PluginKey("hoardTypeOver"),
    props: {
      handleDOMEvents: {
        beforeinput(view, event) {
          if (!view.editable || view.composing) return false;
          const done =
            // A word the browser corrects, by itself or from its menu, stays in its link, the link's last word too, where new
            // words typed over that one start plain text.
            event.inputType === "insertReplacementText"
              ? correct(view, event)
              : // Chrome takes what is left of a bold link out of it as the text before it goes with its first words.
                event.inputType === "insertText" && typeOverMore(view, event.data ?? "");
          if (done) event.preventDefault();
          return done;
        },
        // Over a selection that starts or ends at a name Chrome composes nothing, and leaves letters of its first try behind.
        // Over the end of a link it puts the first letter in the link's element and the next ones after it, and drops only
        // those as the word goes on. Over words up to a bold link or into it, it takes the rest out of the link, as it does
        // for a typed letter, and over a line break it can leave the first letter before the word. So the selection goes first,
        // and the word is composed at a cursor, with the marks typing over it would take.
        compositionstart(view) {
          const { selection, storedMarks, tr } = view.state;
          if (!view.editable || view.composing || !(selection instanceof TextSelection)) return false;
          let marks = storedMarks ?? selection.$from.marks();
          if (!selection.empty) {
            if (!atName(selection.$from) && !atName(selection.$to) && !endsLink(selection) && !takesMore(selection)) return false;
            const across = selection.$from.marksAcross(selection.$to) ?? [];
            // In place of a name in a link it is one of the link's words (`typedInLink()`).
            const link = linkAround(selection);
            marks = link?.addToSet(across) ?? across;
            tr.deleteSelection();
            const around = linkAround(tr.selection);
            if (link === null && around !== null && !around.isInSet(marks)) tr.setMeta(APART, tr.selection.from);
          }
          const { $from: $at } = tr.selection;
          marks = besideLink($at, marks);
          tr.setStoredMarks(Mark.sameSet(marks, $at.marks()) ? null : marks);
          if (tr.docChanged || tr.storedMarks !== storedMarks) view.dispatch(tr);
          return false;
        },
      },
    },
  });
}
