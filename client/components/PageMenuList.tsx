import { useSyncExternalStore, type CSSProperties } from "react";
import type { Audience, MatchRow } from "#shared/pages.ts";
import { PAGE_TYPE_KEYS, PAGE_TYPES, type PageType } from "#shared/pageTypes.ts";
import { AVATAR } from "../lib/coverView.ts";
import { alsoWords, createWords, LINK_WORDS } from "../lib/linkWords.ts";
import type { PageMenu } from "../lib/pageMenu.ts";
import { onlyWords, markOf } from "../lib/pageWords.ts";
import { useLayoutFrom } from "../lib/scale.ts";
import { color, font, gap, layout, radius, space, touch, weight } from "../lib/theme.ts";
import { AudienceWord } from "./Audience.tsx";
import { CoverAvatar } from "./coverAvatar.ts";
import { useDmCount } from "./dmCount.ts";
import { selectStyle } from "./Field.tsx";
import { Icon } from "./Icon.tsx";
import { visuallyHidden } from "./Index.tsx";
import { MarkedName } from "./MarkedName.tsx";

/**
 * The page menu's rows (docs/design/m3-pages.md, section 5.7, Appendix G):
 * each readable page the match route answered, with its cover, or its
 * type's mark where it has none, its type's label and its Status mark, an Other name as "Mira Vell · also
 * Harbormaster", then **Create Person "Mira"** with who sees it,
 * under the words in a layout too narrow for both, and
 * a type to pick. The editor draws it at the cursor and the properties
 * panel under a pages field. Every row keeps the focus where it was as it
 * is pressed, so the editor's cursor stays at the `@`, and a row clicked
 * while the answer to the text typed is on its way acts once it comes and
 * still holds that row (M3E-ASTRA-09). `pick` and `create` get the
 * interaction the click began in, for the caller to take once it can act
 * (M3E-SEC-06). The row of a page that the field holds already ends in a
 * check (`held`), since the dark row is only where the keys stand.
 */
export function PageMenuList({
  menu,
  audience,
  types,
  label,
  id,
  held = [],
  pick,
  create,
  typeChosen,
}: {
  menu: PageMenu;
  /** Who sees a page made here, at the end of the create row. */
  audience: Audience;
  /** The types the create row offers: a pages field's, or every type. */
  types?: readonly PageType[] | undefined;
  label: string;
  id: string;
  held?: readonly string[];
  pick: (row: MatchRow, turn: number) => void;
  create: (type: PageType, title: string, turn: number) => void;
  /** The type picker changed, so the caller can give the focus back. */
  typeChosen?: () => void;
}) {
  const state = useSyncExternalStore(menu.subscribe, menu.get);
  const dmCount = useDmCount();
  const keep = (e: { preventDefault: () => void }) => e.preventDefault();
  const words = state.status === "offline" ? LINK_WORDS.offline : state.status === "failed" ? LINK_WORDS.failed : null;
  const shownTypes = types ?? PAGE_TYPE_KEYS;
  const roomy = useLayoutFrom(layout.smallestPhone);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.line }}>
      {state.recent && state.rows.length > 0 && <p style={heading}>{LINK_WORDS.recent}</p>}
      <div role="listbox" id={id} aria-label={label} style={{ display: "flex", flexDirection: "column" }}>
        {state.rows.map((row, i) => (
          <div key={row.id} id={`${id}-${i}`} role="option" aria-selected={i === state.index} onMouseDown={keep} onClick={() => {
              const turn = menu.turn();
              void menu.confirm({ kind: "page", row }).then((chosen) => chosen?.kind === "page" && pick(chosen.row, turn));
            }} style={option(i === state.index)}>
            {/* The page's cover, or its type's mark in the cover's slot, so the names line up (docs/design/m4b-covers.md, section 5.3). */}
            <CoverAvatar campaignId={menu.campaignId} type={row.type} cover={row.cover} size={AVATAR.menu} />
            <span style={{ flex: "1 1 auto", minWidth: 0, display: "flex", alignItems: "center", gap: space(1.5), overflow: "hidden" }}>
              <MarkedName title={row.title} mark={markOf(row.type, row.status)} />
              {row.name !== null && <span style={{ flex: "0 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: color.textMuted }}>· {alsoWords(row.name)}</span>}
            </span>
            <span style={{ flex: "0 0 auto", color: color.textMuted, fontSize: font.small }}>{PAGE_TYPES[row.type].label}</span>
            {held.length > 0 && (
              // Held in every row, so the types stay in one column.
              <span style={{ flex: "0 0 16px", display: "inline-flex" }}>
                {held.includes(row.id) && (
                  <>
                    <Icon name="check" size={16} />
                    <span style={visuallyHidden}>{LINK_WORDS.held}</span>
                  </>
                )}
              </span>
            )}
          </div>
        ))}
        {state.create !== null && state.status !== "offline" && (
          <div id={`${id}-${state.rows.length}`} role="option" aria-selected={state.index === state.rows.length} onMouseDown={keep} onClick={() => {
              if (state.create === null) return;
              const turn = menu.turn();
              void menu.confirm({ kind: "create", title: state.create, type: state.type }).then((chosen) => chosen?.kind === "create" && create(chosen.type, chosen.title, turn));
            }} style={{ ...option(state.index === state.rows.length), ...(roomy ? {} : { flexDirection: "column", alignItems: "flex-start", justifyContent: "center", gap: gap.line, padding: `${space(2)}px ${space(2.5)}px` }) }}>
            <span style={{ flex: roomy ? "1 1 auto" : "none", minWidth: 0, maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: weight.strong }}>{createWords(state.type, state.create)}</span>
            <AudienceWord kind="only">{onlyWords(audience, dmCount)}</AudienceWord>
          </div>
        )}
      </div>
      {state.create !== null && state.status !== "offline" && shownTypes.length > 1 && (
        <select
          aria-label={LINK_WORDS.createType}
          value={state.type}
          onChange={(e) => {
            menu.setType(e.target.value as PageType);
            typeChosen?.();
          }}
          style={{ ...selectStyle, minHeight: touch }}
        >
          {shownTypes.map((t) => (
            <option key={t} value={t}>
              {PAGE_TYPES[t].label}
            </option>
          ))}
        </select>
      )}
      {words !== null && (
        <p role="status" style={{ ...heading, textTransform: "none", letterSpacing: 0, fontWeight: weight.regular }}>
          {words}
        </p>
      )}
      {state.status === "ready" && state.rows.length === 0 && state.create === null && <p style={{ ...heading, textTransform: "none", letterSpacing: 0, fontWeight: weight.regular }}>{LINK_WORDS.none}</p>}
    </div>
  );
}

/**
 * A text field's attributes as the combobox that opens a page menu under
 * it (B5-OPUS-10): the list it controls, whether it shows, and the row the
 * arrows highlight, while the focus stays in the field.
 */
export function useMenuCombobox(menu: PageMenu | null, id: string, open: boolean): { role?: "combobox"; "aria-autocomplete"?: "list"; "aria-expanded"?: boolean; "aria-controls"?: string; "aria-activedescendant"?: string } {
  const state = useSyncExternalStore(menu?.subscribe ?? noSubscribe, () => menu?.get() ?? null);
  // A field with no page menu, as the link field where links are not offered, stays a plain text field.
  if (menu === null || state === null) return {};
  const size = menu.size();
  return {
    role: "combobox",
    "aria-autocomplete": "list",
    "aria-expanded": open,
    ...(open ? { "aria-controls": id } : {}),
    ...(open && size > 0 ? { "aria-activedescendant": `${id}-${Math.min(state.index, size - 1)}` } : {}),
  };
}

const noSubscribe = () => () => undefined;

const heading: CSSProperties = { margin: 0, padding: `${space(1)}px ${space(2)}px`, color: color.textMuted, fontSize: font.small, fontWeight: weight.bold, textTransform: "uppercase", letterSpacing: "0.06em" };

function option(active: boolean): CSSProperties {
  return {
    cursor: "pointer",
    display: "flex",
    alignItems: "center",
    gap: space(2),
    minHeight: touch,
    minWidth: 0,
    padding: `0 ${space(2.5)}px`,
    borderRadius: radius.sm,
    background: active ? color.bg : "transparent",
    color: color.text,
    fontSize: font.body14,
    fontWeight: active ? weight.strong : weight.regular,
  };
}
