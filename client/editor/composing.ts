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
  if (!view.composing) {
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
    if (view.composing && !view.isDestroyed) return lookIn(WORD_MS);
    stop();
    if (!view.isDestroyed) change();
  };
  view.dom.addEventListener("compositionend", ended);
  lookIn(WORD_MS);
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
