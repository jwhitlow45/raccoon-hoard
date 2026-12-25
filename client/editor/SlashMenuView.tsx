import { useSyncExternalStore } from "react";
import { EDITOR_WORDS } from "../lib/editorWords.ts";
import { color, font, radius, space, touch, weight } from "../lib/theme.ts";
import { CursorMenu } from "./CursorMenu.tsx";
import type { SlashStore } from "./slash.ts";
import { useGuardBehindLine } from "./useGuardBehindLine.ts";

/** The `/` menu at the slash, as a listbox the editor's keys move through (docs/design/m3-pages.md, section 5.4). */
export function SlashMenuView({ store }: { store: SlashStore }) {
  const state = useSyncExternalStore(store.subscribe, store.get);
  const pressedLine = useGuardBehindLine(state.open);
  if (!state.open) return null;
  return (
    <CursorMenu role="listbox" aria-label="Blocks" line={state.line} width={260} tallest={300}>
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
              pressedLine(e.nativeEvent);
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
    </CursorMenu>
  );
}
