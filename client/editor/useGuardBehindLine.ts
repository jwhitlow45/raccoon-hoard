import { useCallback, useLayoutEffect, useRef } from "react";
import { guardDoubleTap } from "../components/doubleTap.ts";

/**
 * The guard behind a menu in the text, whose line does what it says as it is
 * pressed and takes the menu away. The text lies right behind it, where the
 * second tap of a double tap would put the cursor, or on a phone choose a
 * word that the next letter writes over. So for a moment a second tap there
 * does nothing (`guardDoubleTap()`). A press beside the menu, a key and
 * what is typed on close it as well, and hold back nothing. Returns what a
 * press on a line calls.
 */
export function useGuardBehindLine(open: boolean): () => void {
  const pressed = useRef(false);
  useLayoutEffect(() => {
    if (!open) return;
    pressed.current = false;
    return () => {
      if (pressed.current) guardDoubleTap();
    };
  }, [open]);
  return useCallback(() => void (pressed.current = true), []);
}
