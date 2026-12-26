import { useEffect, useLayoutEffect, useRef, type Ref, type RefObject } from "react";
import { passes, readsAgain } from "../lib/readsAgain.ts";
import { Button } from "./Button.tsx";
import { guardDoubleTap } from "./doubleTap.ts";
import { guardPage } from "./rowsInPlace.ts";

/**
 * **Try again**, under why something couldn't be read. Where that passes,
 * as a lost connection or a server that is starting does, it reads again by
 * itself too while the tab is seen: after 5, 15 and 45 seconds, then once a
 * minute, and once the browser is back online or the tab is shown again
 * (WORDS-OPUS-4), but never before the time the server named (WORDS-07).
 * `again` hears whether it was by itself. The screen then
 * keeps its words until the answer, so nothing flickers and the button
 * keeps the focus. A screen that puts the focus somewhere after a press
 * takes the button's `ref`, to put it there too when an answer that came by
 * itself takes the button away from under it (`hasFocus()`).
 *
 * What a press brings takes the button's place, so for a moment after it a
 * second one there does nothing: a list's row may stand there, or a page's
 * title. What a read by itself brings comes under a finger that may be on
 * its way to any place, so for that moment no press counts
 * (WORDS-OPUS-9). Where a press or a key took the button away while such a
 * read was out, as one that closes its step or picks another order, nothing
 * came by itself, and the next press counts (WORDS-OPUS-12).
 */
export function TryAgain({ error = null, again, kind, ref }: { error?: unknown; again: (byItself: boolean) => void; kind?: "main"; ref?: Ref<HTMLButtonElement> }) {
  const latest = useRef(again);
  useEffect(() => {
    latest.current = again;
  });
  const tries = useRef(0);
  // The screen that a read by itself is out on. A press that opens another takes the button away too, and brought that change itself.
  const readsOn = useRef<string | null>(null);
  const acted = useActed();
  // Each failure is a new error, so each sets the next wait.
  useEffect(() => {
    readsOn.current = null;
    if (!passes(error)) return;
    return readsAgain(error, tries, () => {
      readsOn.current = location.pathname;
      latest.current(true);
    });
  }, [error]);
  useLayoutEffect(
    () => () => {
      if (readsOn.current === location.pathname && !acted.current) guardPage();
    },
    [],
  );
  return (
    <Button
      ref={ref}
      {...(kind === undefined ? { style: { alignSelf: "flex-start" } } : { kind })}
      onClick={() => {
        readsOn.current = null;
        guardDoubleTap();
        again(false);
      }}
    >
      Try again
    </Button>
  );
}

/** Whether the person has just pressed or typed something, until the screen is drawn with what it did. */
function useActed(): RefObject<boolean> {
  const acted = useRef(false);
  useEffect(() => {
    const act = () => {
      acted.current = true;
      // A step closes in the click itself. A list asks anew in an effect after it, whose screen comes a task later.
      requestAnimationFrame(() => setTimeout(() => (acted.current = false)));
    };
    for (const type of ["click", "keydown"]) window.addEventListener(type, act, true);
    return () => {
      for (const type of ["click", "keydown"]) window.removeEventListener(type, act, true);
    };
  }, []);
  return acted;
}
