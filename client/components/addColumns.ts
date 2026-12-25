import { useLayoutEffect, useRef, type CSSProperties, type RefObject } from "react";
import { layoutBox } from "../lib/scale.ts";
import { watchSize } from "../lib/watchSize.ts";
import { TO_WORDS } from "./Add.tsx";

const COLUMN = "--hoard-second-add";

/** The room of the first Add in a line that `indents`, as wide as the widest of the panel's, so the second one starts where every other line's does. */
export const firstAdd: CSSProperties = { flex: "0 0 auto", boxSizing: "border-box", display: "flex", marginLeft: -TO_WORDS, minWidth: `var(${COLUMN}, 0px)`, maxWidth: `calc(100% + ${TO_WORDS}px)` };

/**
 * Gives the lines in `fields` that hold two Adds one place where the second
 * starts. Each line's own words would put it at another, and a column of
 * locks that jump from line to line is slow to read (WORDS-FABLE-8). A name
 * too long to stand beside the second one doesn't count: that line's goes
 * under it. The place stays when a line goes, since a finger may be on its
 * way to another's, until the panel has another width or `type` another
 * list. The lines are found by `data-two-adds`.
 */
export function useAddColumns(type: string): RefObject<HTMLDivElement | null> {
  const fields = useRef<HTMLDivElement>(null);
  const kept = useRef({ of: "", column: 0 });
  const lay = () => {
    const el = fields.current;
    if (el === null) return;
    // Each line as it is by itself.
    el.style.setProperty(COLUMN, "0px");
    const ends = [...el.querySelectorAll("[data-two-adds]")].flatMap((line) => {
      const [first, second] = [line.children[0]!, line.children[1]];
      const add = first.firstElementChild!;
      if (second === undefined || layoutBox(second.getBoundingClientRect()).top > layoutBox(add.getBoundingClientRect()).top) return [];
      return [layoutBox(add.getBoundingClientRect()).right - layoutBox(first.getBoundingClientRect()).left];
    });
    const of = `${type} ${el.clientWidth}`;
    if (kept.current.of !== of) kept.current = { of, column: 0 };
    kept.current.column = Math.max(kept.current.column, ...ends);
    el.style.setProperty(COLUMN, `${kept.current.column}px`);
  };
  // Every line of two Adds comes in with the panel drawn anew, whose own size may stay.
  useLayoutEffect(lay);
  useLayoutEffect(() => (fields.current === null ? undefined : watchSize(fields.current, lay)), [type]);
  return fields;
}
