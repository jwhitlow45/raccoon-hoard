import { useCallback, useEffect, useRef } from "react";

const PRESS = ["mousedown", "mouseup", "dragend"] as const;

/**
 * Runs what leaving a field does once the press that left it is over, or at
 * once where no press did. A press leaves the field as it goes down. A name
 * that went on its list then would move what stands under the field, so the
 * press would come up beside the button it went down on, and do nothing. A
 * finger's tap sends a mouse's events too, after it has come up.
 */
export function useAfterPress(): (run: () => void) => void {
  const down = useRef(false);
  useEffect(() => {
    const heard = (e: MouseEvent) => {
      down.current = e.type === "mousedown";
    };
    for (const type of PRESS) window.addEventListener(type, heard, true);
    return () => {
      for (const type of PRESS) window.removeEventListener(type, heard, true);
    };
  }, []);
  return useCallback((run) => {
    if (!down.current) return run();
    const over = () => {
      for (const type of PRESS) window.removeEventListener(type, over, true);
      // The click comes with the release, before anything else runs.
      setTimeout(run);
    };
    for (const type of PRESS) window.addEventListener(type, over, true);
  }, []);
}
