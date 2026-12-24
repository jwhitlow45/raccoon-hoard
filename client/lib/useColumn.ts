import { useLayoutEffect, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { layoutBox } from "./scale.ts";
import { layout } from "./theme.ts";
import { watchSize } from "./watchSize.ts";

/**
 * Whether what `at` names stands in a narrow column (theme.ts
 * layout.narrowColumn), whatever the window's width: a phone's page, a
 * laptop's side panel and a card for one short form all are. `guess` holds
 * until it is measured, which is before anything shows, but for a sheet's:
 * that has no width until it opens, so it shows by the guess for a frame,
 * which has to be right (components/Foot.tsx).
 */
export function useColumn(at: RefObject<HTMLElement | null>, guess: boolean): boolean {
  const [narrow, setNarrow] = useState(guess);
  useLayoutEffect(() => {
    const el = at.current;
    if (el === null) return;
    const measure = () => {
      const { width } = layoutBox(el.getBoundingClientRect());
      // One that isn't shown has no width, and keeps what it had.
      if (width > 0) setNarrow(width <= layout.narrowColumn);
    };
    measure();
    return watchSize(el, () => flushSync(measure));
  }, []);
  return narrow;
}
