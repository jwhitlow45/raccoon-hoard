import { useId, type CSSProperties, type ReactNode } from "react";
import type { ListCover } from "#shared/pages.ts";
import { PAGE_TYPES, type PageType } from "#shared/pageTypes.ts";
import { pagePath } from "../lib/router.ts";
import { color, font, gap, leading, lineHeight, touch, weight } from "../lib/theme.ts";
import { CoverAvatar } from "./coverAvatar.ts";
import { Link } from "./Link.tsx";

/** The height of the name and one line under it, a little less than the target, which holds it in its middle. */
const TWO_LINES = 2 * lineHeight;

/**
 * A page in a list that says something of it, as **Trash**, **Who knows
 * what** and **Linked from** do: its cover, or its type's mark in the
 * cover's slot (docs/design/m4b-covers.md, section 5.3), its name and
 * type, and under the name the list's own lines. The whole entry is the
 * link, so the lines can stand close under the name and the target is
 * still 44 px tall. A screen reader hears the name and the type as the
 * link's name, and the lines as its description. With no lines, `null`, the
 * name stands level with the cover alone, and nothing describes it.
 */
export function PageEntry({ campaignId, pageId, type, cover, size, children, lines, nameStyle, style }: { campaignId: string; pageId: string; type: PageType; cover: ListCover | null; size: number; children: ReactNode; lines: ReactNode | null; nameStyle?: CSSProperties; style?: CSSProperties }) {
  const id = useId();
  return (
    <Link
      href={pagePath(campaignId, pageId)}
      aria-labelledby={`${id}-name`}
      aria-describedby={lines === null ? undefined : `${id}-lines`}
      style={{ display: "flex", alignItems: "flex-start", gap: gap.within, boxSizing: "border-box", minWidth: 0, minHeight: touch, padding: `${(touch - TWO_LINES) / 2}px 0`, color: color.text, textDecoration: "none", ...style }}
    >
      {/* Level with the name and the first line, wherever the lines after them end. */}
      <span style={{ flex: "0 0 auto", display: "flex", marginTop: (TWO_LINES - size) / 2 }}>
        <CoverAvatar campaignId={campaignId} type={type} cover={cover} size={size} />
      </span>
      <span style={{ flex: "1 1 0", minWidth: 0, minHeight: TWO_LINES, display: "flex", flexDirection: "column", justifyContent: "center" }}>
        <span id={`${id}-name`} style={{ display: "flex", alignItems: "center", gap: gap.within, minWidth: 0 }}>
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: weight.strong, ...nameStyle }}>{children}</span>
          <span style={{ flex: "0 0 auto", color: color.textMuted, fontSize: font.small }}>{PAGE_TYPES[type].label}</span>
        </span>
        {lines !== null && (
          <span id={`${id}-lines`} style={{ display: "flex", flexDirection: "column", fontSize: font.small, color: color.textMuted, lineHeight: leading.body, overflowWrap: "anywhere" }}>
            {lines}
          </span>
        )}
      </span>
    </Link>
  );
}
