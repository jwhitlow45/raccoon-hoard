import { useCallback, useLayoutEffect, useRef } from "react";
import { guardDoubleTap } from "../components/doubleTap.ts";

/**
 * The guard behind a menu in the text, whose line does what it says as it is
 * pressed and takes the menu away. The text lies right behind it, where the
 * second tap of a double tap would put the cursor, or on a phone choose a
 * word that the next letter writes over. So for a moment a second tap there
 * does nothing (`guardDoubleTap()`). A press beside the menu, a key and
 * what is typed on close it as well, and hold back nothing, also after a
 * press on a line that left the menu standing, as where the page couldn't be
 * made (WORDS-OPUS-6). Returns what a press on a line calls, with its event
 * where the line acts before the click.
 */
export function useGuardBehindLine(open: boolean): (by?: MouseEvent) => void {
  const pressed = useRef<{ by: MouseEvent | undefined } | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    // Every press and key takes it back first, and one on a line says so again after.
    const another = () => void (pressed.current = null);
    another();
    for (const type of ["pointerdown", "keydown"]) window.addEventListener(type, another, true);
    return () => {
      for (const type of ["pointerdown", "keydown"]) window.removeEventListener(type, another, true);
      if (pressed.current) guardDoubleTap(pressed.current.by);
    };
  }, [open]);
  return useCallback((by) => void (pressed.current = { by }), []);
}
