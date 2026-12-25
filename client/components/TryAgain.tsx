import { useEffect, useRef } from "react";
import { onConnection } from "../lib/connection.ts";
import { passes, waitBefore } from "../lib/readsAgain.ts";
import { Button } from "./Button.tsx";
import { guardDoubleTap } from "./doubleTap.ts";

/**
 * **Try again**, under why something couldn't be read. Where that passes,
 * as a lost connection or a server that is starting does, it reads again by
 * itself too while the tab is seen: after 5, 15 and 45 seconds, then once a
 * minute, and once the browser is back online or the tab is shown again
 * (WORDS-OPUS-4). `again` hears whether it was by itself. The screen then
 * keeps its words until the answer, so nothing flickers and the button
 * keeps the focus.
 *
 * What a press brings takes the button's place, so for a moment after it a
 * second one there does nothing: a list's row may stand there, or a page's
 * title.
 */
export function TryAgain({ error = null, again, kind }: { error?: unknown; again: (byItself: boolean) => void; kind?: "main" }) {
  const latest = useRef(again);
  useEffect(() => {
    latest.current = again;
  });
  const tries = useRef(0);
  // Each failure is a new error, so each sets the next wait.
  useEffect(() => {
    if (!passes(error)) return;
    const read = () => {
      if (document.visibilityState === "visible") latest.current(true);
    };
    const timer = setTimeout(() => {
      tries.current++;
      read();
    }, waitBefore(tries.current, error));
    const back = () => {
      if (navigator.onLine) read();
    };
    const stop = onConnection(back);
    document.addEventListener("visibilitychange", back);
    return () => {
      clearTimeout(timer);
      stop();
      document.removeEventListener("visibilitychange", back);
    };
  }, [error]);
  return (
    <Button
      {...(kind === undefined ? { style: { alignSelf: "flex-start" } } : { kind })}
      onClick={() => {
        guardDoubleTap();
        again(false);
      }}
    >
      Try again
    </Button>
  );
}
