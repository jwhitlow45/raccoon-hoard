import { Mark, type Node as ProseMirrorNode, type ResolvedPos } from "@tiptap/pm/model";
import { AllSelection, type EditorState, Plugin, PluginKey, Selection, type SelectionBookmark, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { MAKES_PLACE } from "./composing.ts";
import { APART, linkAround, linkOver } from "./linkRange.ts";

/*
 * What the editor does itself where a link or a name stands at the text a
 * writer goes over (docs/design/m3-pages.md, section 5.7). Typing over a
 * selection is the browser's to do, and ProseMirror reads back what it
 * left. Some of it comes out wrong that way.
 */

/** Whether a name stands right beside a position, on either side. */
const atName = ({ nodeBefore, nodeAfter }: ResolvedPos): boolean => [nodeBefore, nodeAfter].some((node) => node?.type.name === "pageMention");

/** Whether a mark is a link, to a page or outside. */
const isLink = (mark: Mark): boolean => mark.type.name === "pageLink" || mark.type.name === "link";

/** Whether a selection holds the end of a link's words and nothing before them, a page link's or an outside one's. */
function endsLink({ $from, $to }: TextSelection | AllSelection): boolean {
  const words = $to.textOffset === 0 ? $to.nodeBefore : null;
  return words !== null && words.marks.some(isLink) && $from.sameParent($to) && $from.pos >= $to.pos - words.nodeSize;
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

/**
 * Whether a selection goes before a word is composed over it: one that
 * starts or ends at a name, holds the end of a link, takes more than some
 * letters of one text, or goes on over several lines or over all of the
 * text (`compositionstart`).
 */
function goesFirst(selection: TextSelection | AllSelection): boolean {
  return takesMore(selection) || atName(selection.$from) || atName(selection.$to) || endsLink(selection);
}

/** Whether a selection takes more than some letters of one text: all of it, as the words right before a bold link, some of the next one too, a line break, or some of several lines. */
function takesMore(selection: TextSelection | AllSelection): boolean {
  const { $from, $to } = selection;
  if (!(selection instanceof TextSelection) || !$from.sameParent($to)) return true;
  const first = $from.parent.maybeChild($from.index());
  if ($from.pos === $to.pos || first === null) return false;
  const start = $from.pos - $from.textOffset;
  const end = start + first.nodeSize;
  return !first.isText || $to.pos > end || ($from.pos === start && $to.pos === end);
}

/** Whether a text is bold or has another look of its own, a link or not. */
const hasLook = (node: ProseMirrorNode | null): boolean => node?.isText === true && node.marks.some((mark) => !isLink(mark));

/**
 * Whether a browser can take a link beside a cursor apart as it puts a
 * letter in: right before bold text, after no letter or a bold one, with
 * a link on either side. A browser gives the next letter the look of what
 * **Backspace** or **Delete** just took there. It takes the text beside
 * the cursor out of its bold for that, and a link's own element goes too.
 */
function besideBoldLink({ $from, empty }: Selection): boolean {
  const { nodeBefore, nodeAfter } = $from;
  if (!empty || $from.textOffset > 0 || !hasLook(nodeAfter) || (nodeBefore?.isText === true && !hasLook(nodeBefore))) return false;
  return [nodeBefore, nodeAfter].some((node) => node?.marks.some(isLink));
}

/** What reads the page for ProseMirror and what it knows of a word being composed, which its types leave out. */
type Inner = { readonly domObserver: { readonly flushingSoon: number; flush(): void; forceFlush(): void }; readonly input: { readonly compositionID: number } };
const inner = (view: EditorView): Inner => view as unknown as Inner;

/**
 * Has ProseMirror read the page now. The browser moves its selection at
 * once and tells of it in a later turn, so a key pressed right after an
 * arrow key, or while the page is busy, meets the selection from before.
 */
export function readPage(view: EditorView): void {
  const { domObserver } = inner(view);
  // `flush()` does nothing while a later one is planned.
  if (domObserver.flushingSoon > -1) domObserver.forceFlush();
  else domObserver.flush();
}

/** The places between which the browser itself shows a range, or null for one that is not in the text. */
function placesOf(view: EditorView, range: StaticRange | undefined): { from: number; to: number } | null {
  if (range === undefined || !view.dom.contains(range.startContainer) || !view.dom.contains(range.endContainer)) return null;
  const from = view.posAtDOM(range.startContainer, range.startOffset, range.collapsed ? 1 : -1);
  const to = view.posAtDOM(range.endContainer, range.endOffset, 1);
  return from < 0 || to < 0 ? null : { from, to };
}

/**
 * Whether the browser shows the very words as selected that the editor's
 * state does. The app takes away only what the writer sees selected: where
 * the two differ, as while ProseMirror holds a move of the selection back,
 * the key is the browser's to act on.
 */
export function shownSelected(view: EditorView, range: StaticRange | undefined): boolean {
  const places = placesOf(view, range);
  if (places === null) return false;
  const { doc, selection } = view.state;
  // A cursor shows nothing as selected, though in an empty line between two dividers its place in the text is all of the text's.
  if (range?.collapsed === true && !selection.empty) return false;
  // Two places with no letter between them, as a line's start and the page's own, are one.
  const inText = (from: number, to: number) => TextSelection.between(doc.resolve(from), doc.resolve(to));
  const [shown, held] = [inText(places.from, places.to), inText(selection.from, selection.to)];
  return shown.from === held.from && shown.to === held.to && (!(selection instanceof AllSelection) || showsAll(view));
}

/** What the browser shows as selected now. */
export function browserRange(view: EditorView): StaticRange | undefined {
  const selection = view.dom.ownerDocument.getSelection();
  return selection !== null && selection.rangeCount > 0 ? selection.getRangeAt(0) : undefined;
}

/**
 * Whether the browser shows the whole page as selected, the dividers at
 * its ends too, which hold no place in the text. After **Select all** its
 * selection goes around every line and divider. An input's own range is
 * not asked: a browser can draw that one in to the letters.
 */
function showsAll(view: EditorView): boolean {
  const places = placesOf(view, browserRange(view));
  const { doc } = view.state;
  return places !== null && places.from <= Selection.atStart(doc).from && places.to >= Selection.atEnd(doc).to;
}

/**
 * Puts the browser's cursor right at the letter **Backspace**, or
 * **Delete** with `back` false, is to take, where it would take something
 * no writer sees in its place and the key did nothing. An arrow key leaves
 * the cursor after a page link's Status mark, and in a bold link Chrome
 * then deletes the mark's icon, which ProseMirror draws again. And once a
 * selection is deleted Safari can go on with one that holds no letter,
 * from the line's edge to the one beside it.
 */
function atLetter(view: EditorView, back: boolean): void {
  const { selection } = view.state;
  const shown = view.dom.ownerDocument.getSelection();
  if (shown === null || !(selection instanceof TextSelection) || !selection.empty || !shownSelected(view, browserRange(view))) return;
  const { $from } = selection;
  const maybeAfterMark = back && $from.textOffset === 0 && $from.nodeBefore?.isText === true;
  if (shown.isCollapsed && !maybeAfterMark) return;
  const { node, offset } = view.domAtPos($from.pos, back ? -1 : 1);
  shown.collapse(node, offset);
}

/**
 * Ends a word for ProseMirror that the browser is done with. A change of
 * the text around it, as when somebody else writes there, or the rule that
 * keeps the word out, breaks a word off, and Chrome tells of no end then.
 * ProseMirror took all that came next for letters of that word.
 */
function endBrokenOff(view: EditorView, event: UIEvent & { readonly isComposing?: boolean; readonly inputType?: string }): void {
  // A word's own input says so by its kind, in a browser too that says nothing by `isComposing`.
  if (!view.composing || event.isComposing === true || event.inputType?.includes("Composition")) return;
  view.dom.dispatchEvent(new CompositionEvent("compositionend"));
}

/** Corrects a word that stands whole in a link, and answers whether it did. */
function correct(view: EditorView, event: InputEvent): boolean {
  const text = event.data ?? event.dataTransfer?.getData("text/plain") ?? "";
  const places = placesOf(view, event.getTargetRanges()[0]);
  if (text === "" || places === null) return false;
  const { from, to } = places;
  const { doc, tr } = view.state;
  const link = from < to ? linkOver({ $from: doc.resolve(from), $to: doc.resolve(to) }) : null;
  if (link === null) return false;
  view.dispatch(tr.insertText(text, from, to).addMark(from, from + text.length, link).scrollIntoView());
  return true;
}

/** Types over a selection that takes more than some letters of one text, as ProseMirror does by a letter's key over several lines, or where a browser would take a link beside the cursor apart, and answers whether it did. */
function typeItself(view: EditorView, event: InputEvent): boolean {
  const text = event.data ?? "";
  const { selection } = view.state;
  if (text === "" || /[\r\n]/.test(text) || !(selection instanceof TextSelection || selection instanceof AllSelection) || !(takesMore(selection) || besideBoldLink(selection))) return false;
  if (!shownSelected(view, event.getTargetRanges()[0])) return false;
  const typed = () => view.state.tr.insertText(text).scrollIntoView();
  if (!view.someProp("handleTextInput", (handle) => handle(view, selection.from, selection.to, text, typed))) view.dispatch(typed());
  return true;
}

/** A word composed over a selection the editor's rules keep, as one that holds a secret, by its number, and that selection. */
type Refused = { word: number; over: SelectionBookmark };

const REFUSED = new PluginKey<Refused | null>("hoardTypeOver");

/** Whether a step is a letter of a word that was refused as it began, when the page said why. */
export function ofRefusedWord(tr: Transaction, state: EditorState): boolean {
  const refused = REFUSED.getState(state) ?? null;
  return refused !== null && tr.getMeta("composition") === refused.word;
}

export function typeOver(): Plugin {
  // As a word begins over several lines, ProseMirror deletes what is selected by itself right after our own handler, and says
  // nothing of the word. Over a whole line of the page up to a secret that deletion alone could happen, and the word would
  // land in the secret. So once a word is refused nothing changes until the browser's event is over.
  let refusing = false;
  return new Plugin<Refused | null>({
    key: REFUSED,
    state: {
      init: () => null,
      apply(tr, refused) {
        const now = tr.getMeta(REFUSED) as Refused | null | undefined;
        if (now !== undefined) return now;
        return refused === null || !tr.docChanged ? refused : { ...refused, over: refused.over.map(tr.mapping) };
      },
    },
    // It changes nothing, as a letter typed there does not, and leaves the selection too. Chrome would go on with the word
    // over less of it. A cursor alone is where the writer went meanwhile with no key and no click, as by the space bar of a
    // phone's keyboard. What anybody else writes goes in.
    filterTransaction(tr, state) {
      if (refusing && tr.docChanged) return false;
      return !ofRefusedWord(tr, state) || (!tr.docChanged && tr.selection.empty);
    },
    props: {
      handleDOMEvents: {
        beforeinput(view, event) {
          endBrokenOff(view, event);
          // What can't be stopped the browser does itself, and ProseMirror reads it back.
          if (!view.editable || view.composing || !event.cancelable) return false;
          if (event.inputType === "insertReplacementText" || event.inputType === "insertText") readPage(view);
          const done =
            // A word the browser corrects, by itself or from its menu, stays in its link, the link's last word too, where new
            // words typed over that one start plain text.
            event.inputType === "insertReplacementText"
              ? correct(view, event)
              : // Chrome takes what is left of a bold link out of it as the text before it goes with its first words. A
                // letter where plain text went beside a bold link takes that link apart in any browser.
                event.inputType === "insertText" && typeItself(view, event);
          if (done) event.preventDefault();
          return done;
        },
        // ProseMirror's own keys act on what its state has as selected: **Backspace**, **Delete** and **Enter**, and a letter
        // over several lines. On a phone each key is 229 and tells of itself in `beforeinput` or as a word begins.
        keydown(view, event) {
          if (event.keyCode === 229) return false;
          endBrokenOff(view, event);
          if (!view.editable || view.composing) return false;
          readPage(view);
          if (event.key === "Backspace" || event.key === "Delete") atLetter(view, event.key === "Backspace");
          return false;
        },
        keypress(view) {
          if (!view.editable || view.composing) return false;
          readPage(view);
          const { selection } = view.state;
          // Answering yes leaves the letter to the browser.
          return (selection instanceof TextSelection || selection instanceof AllSelection) && !shownSelected(view, browserRange(view));
        },
        // Over a selection that starts or ends at a name Chrome composes nothing, and leaves letters of its first try behind.
        // Over the end of a link it puts the first letter in the link's element and the next ones after it, and drops only
        // those as the word goes on. Over words up to a bold link or into it, it takes the rest out of the link, as it does
        // for a typed letter. Over a line break and over several lines it can leave the first letter before the word, and over
        // all of the text a name that ends it. So the selection goes first, and the word is composed at a cursor, with the
        // marks typing over it would take.
        compositionstart(view, event) {
          endBrokenOff(view, event);
          if (!view.editable || view.composing) return false;
          if (REFUSED.getState(view.state)) view.dispatch(view.state.tr.setMeta(REFUSED, null));
          readPage(view);
          const { doc, selection, storedMarks, tr } = view.state;
          if (!(selection instanceof TextSelection || selection instanceof AllSelection) || !shownSelected(view, browserRange(view))) return false;
          let marks = storedMarks ?? selection.$from.marks();
          if (!selection.empty) {
            if (!goesFirst(selection)) return false;
            const across = selection.$from.marksAcross(selection.$to) ?? [];
            // In place of a name in a link it is one of the link's words (`typedInLink()`).
            const link = linkAround(selection);
            marks = link?.addToSet(across) ?? across;
            // One **Undo** brings the selection back with the word gone, however late its first letter comes, and after a word
            // given up too: Chrome takes a plain selection away for good as well.
            tr.deleteSelection().setMeta("composition", inner(view).input.compositionID).setMeta(MAKES_PLACE, true);
            const around = linkAround(tr.selection);
            if (link === null && around !== null && !around.isInSet(marks)) tr.setMeta(APART, tr.selection.from);
          }
          const { $from: $at } = tr.selection;
          marks = besideLink($at, marks);
          // Before a name with no letter in front of it, where the cursor came a moment ago, Chrome can put the word's second
          // letter after the name. Stored marks have ProseMirror hold a place for the word, as it does there on Windows. Beside a
          // bold link a word that stays out of it takes the link apart without such a place, and in a link's own element it
          // needs none.
          const beforeName = $at.nodeAfter?.type.name === "pageMention" && $at.nodeBefore?.isText !== true;
          const holdsPlace = beforeName || (besideBoldLink(tr.selection) && !marks.some(isLink));
          tr.setStoredMarks(Mark.sameSet(marks, $at.marks()) && !holdsPlace ? null : marks);
          if (tr.docChanged || tr.storedMarks !== storedMarks) view.dispatch(tr);
          if (tr.docChanged && view.state.doc === doc) {
            view.dispatch(view.state.tr.setMeta(REFUSED, { word: inner(view).input.compositionID, over: selection.getBookmark() }));
            refusing = true;
            queueMicrotask(() => (refusing = false));
          }
          return false;
        },
        // Chrome goes on with less of what was selected, which the next key would take.
        compositionend(view) {
          const refused = REFUSED.getState(view.state) ?? null;
          if (!view.composing || refused?.word !== inner(view).input.compositionID) return false;
          readPage(view);
          if (!view.state.selection.empty) view.dispatch(view.state.tr.setSelection(refused.over.resolve(view.state.doc)));
          view.focus();
          return false;
        },
      },
    },
  });
}
