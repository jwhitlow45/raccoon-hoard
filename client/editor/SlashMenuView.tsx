import { useSyncExternalStore } from "react";
import { EDITOR_WORDS } from "../lib/editorWords.ts";
import { menuPlace } from "../lib/menuPlace.ts";
import { layoutEdges, layoutView } from "../lib/scale.ts";
import { color, font, radius, space, touch, weight } from "../lib/theme.ts";
import type { SlashStore } from "./slash.ts";
import { useGuardBehindLine } from "./useGuardBehindLine.ts";

/** The `/` menu at the slash, as a listbox the editor's keys move through (docs/design/m3-pages.md, section 5.4). */
export function SlashMenuView({ store }: { store: SlashStore }) {
  const state = useSyncExternalStore(store.subscribe, store.get);
  const pressedLine = useGuardBehindLine(state.open);
  if (!state.open) return null;
  return (
    <div
      role="listbox"
      aria-label="Blocks"
      style={{
        position: "fixed",
        ...menuPlace(layoutEdges(state.rect), layoutView(), { width: 260, tallest: 280, gap: space(1), margin: space(4) }),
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
      {state.items.length === 0 ? (
        <p style={{ margin: 0, padding: space(2), color: color.textMuted, fontSize: font.small }}>{EDITOR_WORDS.noBlock}</p>
      ) : (
        state.items.map((item, i) => (
          <div
            key={item.key}
            role="option"
            aria-selected={i === state.index}
            onMouseDown={(e) => {
              e.preventDefault();
              pressedLine();
              state.choose(item);
            }}
            style={{
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              minHeight: touch,
              padding: `0 ${space(3)}px`,
              borderRadius: radius.sm,
              background: i === state.index ? color.bg : "transparent",
              color: color.text,
              fontSize: font.body14,
              fontWeight: i === state.index ? weight.strong : weight.regular,
            }}
          >
            {item.label}
          </div>
        ))
      )}
    </div>
  );
}
