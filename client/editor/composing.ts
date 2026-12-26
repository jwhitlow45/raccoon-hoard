import { Plugin } from "@tiptap/pm/state";

/*
 * An input method puts a word together from several keys, as Japanese and
 * Chinese need and as a phone's keyboard does with every word. Until the
 * word is done it stands in the page and only half in the document, and a
 * change the app makes to the text around it can end it early or take its
 * letters away.
 */

/** The meta of a step that takes a selection away for a word to come in its place (`typeOver()`), before the word's first letter. */
export const MAKES_PLACE = "hoardMakesPlace";

/** The parts of the editor's view this reads. */
export type Composing = { readonly composing: boolean; readonly isDestroyed: boolean; readonly dom: Pick<EventTarget, "addEventListener" | "removeEventListener"> };

/**
 * How long after a word's end ProseMirror still reads its last letters and
 * draws anew what it left alone around them (`scheduleComposeEnd()`). It
 * hears of the end before this does, so a timer as long comes after its own.
 */
const PUT_AWAY_MS = 20;

/** The editors whose last word has just ended and which ProseMirror has not put away yet, each with that end. */
const ENDING = new WeakMap<object, object>();

/** Notes that a word ended in an editor, until ProseMirror has put it away. */
export function wordEnded({ dom }: Pick<Composing, "dom">): void {
  const end = {};
  ENDING.set(dom, end);
  // In a turn of its own, which comes after ProseMirror's hearing of the end, so this timer comes after its own too.
  queueMicrotask(() =>
    setTimeout(() => {
      if (ENDING.get(dom) === end) ENDING.delete(dom);
    }, PUT_AWAY_MS),
  );
}

/** Notes each word's end, for a change asked for right after it (`onceComposed()`). */
export const wordEnds = (): Plugin =>
  new Plugin({
    props: {
      handleDOMEvents: {
        compositionend(view) {
          wordEnded(view);
          return false;
        },
      },
    },
  });

/** Whether a word is being put together, or was a moment ago and ProseMirror still reads its last letters. */
const wordGoesOn = (view: Composing): boolean => view.composing || ENDING.has(view.dom);

/** How long a change waits at most to ask again whether a word is done, for one that ends with no event, as ProseMirror ends a word on Android that rests for 5 seconds. */
export const WORD_MS = 300;

/**
 * Makes a change of the app's own to the text: at once, or as soon as the
 * word being put together is done, and never in an editor that is gone. A
 * phone's keyboard starts the next word a moment later, so the word's own
 * end counts and not a clock, which could miss every gap between two words.
 * Answers what gives a waiting change up.
 */
export function onceComposed(view: Composing, change: () => void): () => void {
  if (!wordGoesOn(view)) {
    if (!view.isDestroyed) change();
    return () => {};
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lookIn = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(look, ms);
  };
  const ended = () => lookIn(PUT_AWAY_MS);
  const stop = () => {
    clearTimeout(timer);
    view.dom.removeEventListener("compositionend", ended);
  };
  const look = () => {
    // One asked for in the very turn a word ended looks a moment before that word is put away.
    if (wordGoesOn(view) && !view.isDestroyed) return lookIn(view.composing ? WORD_MS : 0);
    stop();
    if (!view.isDestroyed) change();
  };
  view.dom.addEventListener("compositionend", ended);
  lookIn(view.composing ? WORD_MS : PUT_AWAY_MS);
  return stop;
}

/** `onceComposed()` from a turn of its own, for one who can be in the middle of the editor's reading of the page or of a step. Answers what gives the change up. */
export function inOwnTurn(view: Composing, change: () => void): () => void {
  let given = false;
  let giveUp = () => {};
  queueMicrotask(() => {
    if (!given) giveUp = onceComposed(view, change);
  });
  return () => {
    given = true;
    giveUp();
  };
}
