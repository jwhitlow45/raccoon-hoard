import { useSyncExternalStore } from "react";
import { EDITOR_WORDS } from "../lib/editorWords.ts";
import { color, font, radius, space, touch, weight } from "../lib/theme.ts";
import type { SlashStore } from "./slash.ts";

/** The `/` menu at the slash, as a listbox the editor's keys move through (docs/design/m3-pages.md, section 5.4). */
export function SlashMenuView({ store }: { store: SlashStore }) {
  const state = useSyncExternalStore(store.subscribe, store.get);
  if (!state.open) return null;
  const width = Math.min(260, innerWidth - 2 * space(4));
  const left = Math.max(space(4), Math.min(state.rect.left, innerWidth - width - space(4)));
  // Below the slash when there is room, else above it.
  const below = innerHeight - state.rect.bottom > 280 || state.rect.top < 280;
  return (
    <div
      role="listbox"
      aria-label="Blocks"
      style={{
        position: "fixed",
        left,
        ...(below ? { top: state.rect.bottom + space(1) } : { bottom: innerHeight - state.rect.top + space(1) }),
        width,
        maxHeight: 280,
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
