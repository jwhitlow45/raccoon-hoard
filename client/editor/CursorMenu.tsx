import { useLayoutEffect, useRef, type ComponentProps } from "react";
import { menuPlace } from "../lib/menuPlace.ts";
import { layoutBox, layoutEdges, layoutSeen } from "../lib/scale.ts";
import { color, radius, space } from "../lib/theme.ts";

/**
 * The frame of a menu in the text, `/`'s and `@`'s, at the line `rect`
 * where its character stands (docs/design/m3-pages.md, section 5.4). One
 * with more lines than it has room for ends in the middle of a line, since
 * an end between two looks like the end of the list, and it scrolls to the
 * line that the arrows reach.
 */
export function CursorMenu({ rect, width, tallest, children, ...rest }: { rect: { left: number; top: number; bottom: number }; width: number; tallest: number } & Pick<ComponentProps<"div">, "role" | "aria-label" | "children">) {
  const frame = useRef<HTMLDivElement>(null);
  const place = menuPlace(layoutEdges(rect), layoutSeen(), { width, tallest, gap: space(1), margin: space(4) });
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
      style={{
        position: "fixed",
        ...place,
        overflowY: "auto",
        zIndex: 30,
        boxSizing: "border-box",
        padding: space(1),
        borderRadius: radius.md,
        border: `1px solid ${color.border}`,
        background: color.surfaceRaised,
        boxShadow: "0 8px 24px rgb(0 0 0 / 0.4)",
      }}
    >
      {children}
    </div>
  );
}
