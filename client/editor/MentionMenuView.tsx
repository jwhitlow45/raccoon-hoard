import { useSyncExternalStore } from "react";
import type { Audience } from "#shared/pages.ts";
import { PageMenuList } from "../components/PageMenuList.tsx";
import { color, font, leading, radius, space } from "../lib/theme.ts";
import { MENU_ID, type MentionMenuStore } from "./pageLinks.ts";

/**
 * The page menu at the cursor that `@` or `[[` opened (docs/design/m3-pages.md,
 * section 5.7), below the trigger when there is room, else above it, as the
 * `/` menu sits. The editor's keys move through it while the cursor stays
 * in the text.
 */
export function MentionMenuView({ store, audience, focusEditor }: { store: MentionMenuStore; audience: Audience; focusEditor: () => void }) {
  const state = useSyncExternalStore(store.subscribe, store.get);
  if (!state.open) return null;
  const width = Math.min(340, innerWidth - 2 * space(4));
  const left = Math.max(space(4), Math.min(state.rect.left, innerWidth - width - space(4)));
  const below = innerHeight - state.rect.bottom > 320 || state.rect.top < 320;
  return (
    <div
      style={{
        position: "fixed",
        left,
        ...(below ? { top: state.rect.bottom + space(1) } : { bottom: innerHeight - state.rect.top + space(1) }),
        width,
        maxHeight: 320,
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
      <PageMenuList menu={state.menu} audience={audience} label="Pages" id={MENU_ID} pick={state.choose} create={state.create} typeChosen={focusEditor} />
      {state.error !== null && (
        <p role="status" style={{ margin: 0, padding: space(2), color: color.dangerText, fontSize: font.small, lineHeight: leading.body }}>
          {state.error}
        </p>
      )}
    </div>
  );
}
