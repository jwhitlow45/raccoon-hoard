import { useSyncExternalStore } from "react";
import type { Audience, MatchRow } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { PageMenuList } from "../components/PageMenuList.tsx";
import { menuPlace } from "../lib/menuPlace.ts";
import { layoutEdges, layoutView } from "../lib/scale.ts";
import { color, font, leading, radius, space, wholeLine } from "../lib/theme.ts";
import { MENU_ID, type MentionMenuStore } from "./pageLinks.ts";
import { useGuardBehindLine } from "./useGuardBehindLine.ts";

/**
 * The page menu at the cursor that `@` or `[[` opened (docs/design/m3-pages.md,
 * section 5.7), below the trigger when there is room, else above it, as the
 * `/` menu sits. The editor's keys move through it while the cursor stays
 * in the text.
 */
export function MentionMenuView({ store, audience, focusEditor }: { store: MentionMenuStore; audience: Audience; focusEditor: () => void }) {
  const state = useSyncExternalStore(store.subscribe, store.get);
  const pressedLine = useGuardBehindLine(state.open);
  if (!state.open) return null;
  const pick = (row: MatchRow) => {
    pressedLine();
    state.choose(row);
  };
  const create = (type: PageType, title: string) => {
    pressedLine();
    state.create(type, title);
  };
  return (
    <div
      style={{
        position: "fixed",
        ...menuPlace(layoutEdges(state.rect), layoutView(), { width: 340, tallest: 320, gap: space(1), margin: space(4) }),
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
      <PageMenuList menu={state.menu} audience={audience} label="Pages" id={MENU_ID} pick={pick} create={create} typeChosen={focusEditor} />
      {state.error !== null && (
        <p role="status" style={{ margin: 0, padding: space(2), color: color.dangerText, fontSize: font.small, lineHeight: wholeLine(font.small, leading.body) }}>
          {state.error}
        </p>
      )}
    </div>
  );
}
