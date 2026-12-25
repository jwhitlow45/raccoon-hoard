import { useEffect, useLayoutEffect, useReducer, useRef, useState, type ComponentProps, type CSSProperties } from "react";
import { menuPlace, type MenuLine } from "../lib/menuPlace.ts";
import { layoutBox, layoutEdges, layoutSeen, onSeen } from "../lib/scale.ts";
import { color, fade, radius, space } from "../lib/theme.ts";

/** The frame's own room around its lines. */
const ROOM = space(1);

/** What lies over an end that more lines go on past. It takes no room of its own, so the menu is as tall with it as without. */
const fades: CSSProperties = { position: "sticky", height: fade, pointerEvents: "none" };

/**
 * The frame of a menu in the text, `/`'s and `@`'s, at the line where its
 * character stands (docs/design/m3-pages.md, section 5.4). It reads where
 * `line` is each time the part of the window in view changes, as a phone's
 * keyboard comes, so it stands beside the character and over the keyboard
 * (WORDS-04). One with more lines than it has room for ends in the middle
 * of a line, since an end between two looks like the end of the list, and
 * fades out there while more follow, and at its top once it is scrolled
 * (WORDS-FABLE-16). It scrolls to the line that the arrows reach.
 */
export function CursorMenu({ line, width, tallest, children, ...rest }: { line: () => MenuLine | null; width: number; tallest: number } & Pick<ComponentProps<"div">, "role" | "aria-label" | "children">) {
  const frame = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ above: false, under: false });
  const [, placeAgain] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onSeen(placeAgain), []);
  // A line that is not drawn for a moment leaves the menu where it was.
  const stood = useRef<MenuLine>({ left: 0, top: 0, bottom: 0 });
  stood.current = line() ?? stood.current;
  const place = menuPlace(layoutEdges(stood.current), layoutSeen(), { width, tallest, gap: space(1), margin: space(4) });
  const look = () => {
    const el = frame.current!;
    const now = { above: el.scrollTop > 1, under: el.scrollTop + el.clientHeight < el.scrollHeight - 1 };
    setMore((was) => (was.above === now.above && was.under === now.under ? was : now));
  };
  // The lines come and go without this frame drawn anew, as the pages that match do, so it watches them itself.
  useLayoutEffect(() => {
    const el = frame.current!;
    let at: Element | null = null;
    const lay = () => {
      el.style.maxHeight = `${place.maxHeight}px`;
      const lines = [...el.querySelectorAll('[role="option"]')];
      if (el.scrollHeight > el.clientHeight) {
        const top = layoutBox(el.getBoundingClientRect()).top - el.scrollTop;
        const middles = lines.map((line) => layoutBox(line.getBoundingClientRect())).map((box) => Math.floor((box.top + box.bottom) / 2 - top));
        const last = middles.filter((middle) => middle <= place.maxHeight).at(-1);
        if (last !== undefined) el.style.maxHeight = `${last}px`;
      }
      const chosen = lines.find((line) => line.getAttribute("aria-selected") === "true") ?? null;
      if (chosen !== at) chosen?.scrollIntoView({ block: "nearest" });
      at = chosen;
      look();
    };
    lay();
    const watch = new MutationObserver(lay);
    watch.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-selected"] });
    return () => watch.disconnect();
  }, [place.maxHeight]);
  return (
    <div
      {...rest}
      ref={frame}
      onScroll={look}
      style={{
        position: "fixed",
        ...place,
        overflowY: "auto",
        // The line that the arrows reach stands clear of the fades.
        scrollPaddingBlock: fade,
        zIndex: 30,
        boxSizing: "border-box",
        padding: ROOM,
        borderRadius: radius.md,
        border: `1px solid ${color.border}`,
        background: color.surfaceRaised,
        boxShadow: "0 8px 24px rgb(0 0 0 / 0.4)",
      }}
    >
      <div aria-hidden="true" data-more={more.above ? "above" : undefined} style={{ ...fades, top: -ROOM, margin: `-${ROOM}px -${ROOM}px ${ROOM - fade}px`, background: `linear-gradient(to bottom, ${color.surfaceRaised}, transparent)`, visibility: more.above ? "visible" : "hidden" }} />
      {children}
      <div aria-hidden="true" data-more={more.under ? "under" : undefined} style={{ ...fades, bottom: -ROOM, margin: `-${fade}px -${ROOM}px 0`, background: `linear-gradient(to top, ${color.surfaceRaised}, transparent)`, visibility: more.under ? "visible" : "hidden" }} />
    </div>
  );
}
