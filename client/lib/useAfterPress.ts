import { useCallback, useEffect, useRef } from "react";

/** The start of a press that will come up again as a click. The other buttons and Ctrl with the main one, a right click on a Mac, open the system's menu, and what they left has nothing to wait for. */
const begins = (e: Event) => e.type === "mousedown" && (e as MouseEvent).button === 0 && !(e as MouseEvent).ctrlKey;

/** What ends a press: the button coming up, the end of a drag, and all that takes the press away without either: the system's menu, a key, a cancelled press and a window that loses the focus. */
const ENDS = ["mouseup", "dragend", "contextmenu", "pointercancel", "keydown", "blur"] as const;

/** An object and not a bare `true`, with which Node 24's own `EventTarget`, which the tests press on, takes no listener off. Browsers take both. */
const FIRST = { capture: true };

/** Calls back at each start and end of a press in the window, before anything there hears of it. Returns what stops that. */
export function hearPresses(window: EventTarget, heard: (down: boolean) => void): () => void {
  const hear = (e: Event) => {
    // A field that is left says "blur" too, and that is what waits.
    if (e.type === "blur" && e.target !== window) return;
    heard(begins(e));
  };
  for (const type of ["mousedown", ...ENDS]) window.addEventListener(type, hear, FIRST);
  return () => {
    for (const type of ["mousedown", ...ENDS]) window.removeEventListener(type, hear, FIRST);
  };
}

/**
 * Runs what leaving a field does once the press that left it is over, or at
 * once where no press did. A press leaves the field as it goes down. A name
 * that went on its list then would move what stands under the field, so the
 * press would come up beside the button it went down on, and do nothing. A
 * finger's tap sends a mouse's events too, after it has come up.
 */
export function useAfterPress(): (run: () => void) => void {
  const down = useRef(false);
  useEffect(() => hearPresses(window, (now) => void (down.current = now)), []);
  return useCallback((run) => {
    if (!down.current) return run();
    const stop = hearPresses(window, () => {
      stop();
      // The click comes with the release, before anything else runs.
      setTimeout(run);
    });
  }, []);
}
