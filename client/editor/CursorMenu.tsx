import { useEffect, useLayoutEffect, useReducer, useRef, useState, type ComponentProps } from "react";
import { menuPlace, type MenuLine } from "../lib/menuPlace.ts";
import { layoutBox, layoutEdges, layoutSeen, onSeen } from "../lib/scale.ts";
import { color, fade, radius, space } from "../lib/theme.ts";

/** The frame's own room around its lines. */
const ROOM = space(1);

/**
 * The frame of a menu in the text, `/`'s and `@`'s, at the line where its
 * character stands (docs/design/m3-pages.md, section 5.4). It reads where
 * `line` is each time the part of the window in view changes, as a phone's
 * keyboard comes, so it stands beside the character and over the keyboard
 * (WORDS-04). One with more lines than it has room for ends in the middle
 * of a line, since an end between two looks like the end of the list, and
 * fades out there while more follow. It scrolls to the line that the arrows
 * reach.
 */
export function CursorMenu({ line, width, tallest, children, ...rest }: { line: () => MenuLine | null; width: number; tallest: number } & Pick<ComponentProps<"div">, "role" | "aria-label" | "children">) {
  const frame = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const [, placeAgain] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onSeen(placeAgain), []);
  // A line that is not drawn for a moment leaves the menu where it was.
  const stood = useRef<MenuLine>({ left: 0, top: 0, bottom: 0 });
  stood.current = line() ?? stood.current;
  const place = menuPlace(layoutEdges(stood.current), layoutSeen(), { width, tallest, gap: space(1), margin: space(4) });
  const look = () => {
    const el = frame.current!;
    setMore(el.scrollTop + el.clientHeight < el.scrollHeight - 1);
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
        // The line that the arrows reach stands clear of the fade.
        scrollPaddingBottom: fade,
        zIndex: 30,
        boxSizing: "border-box",
        padding: ROOM,
        borderRadius: radius.md,
        border: `1px solid ${color.border}`,
        background: color.surfaceRaised,
        boxShadow: "0 8px 24px rgb(0 0 0 / 0.4)",
      }}
    >
      {children}
      <div aria-hidden="true" data-more={more ? "" : undefined} style={{ position: "sticky", bottom: -ROOM, height: fade, margin: `-${fade}px -${ROOM}px 0`, background: `linear-gradient(to top, ${color.surfaceRaised}, transparent)`, pointerEvents: "none", visibility: more ? "visible" : "hidden" }} />
    </div>
  );
}
