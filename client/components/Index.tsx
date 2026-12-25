import type { PageCounts } from "#shared/pages.ts";
import { initials, memberCountWords } from "../lib/campaignWords.ts";
import { HOME, MEMBERS, PAGE_TYPES, SETTINGS, sectionPath, TRASH, WHO_KNOWS, type Section } from "../lib/sections.ts";
import { color, font, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { Link } from "./Link.tsx";
import { Words } from "./Words.tsx";

/** What the index shows of its campaign. */
export type IndexCampaign = { id: string; name: string; memberCount: number };

/**
 * The campaign's index: who the campaign is, Home, each page type with its
 * mark and the count of its pages the reader can read outside the trash
 * (docs/design/m3-pages.md, section 5.9), and below them **Members**,
 * for a DM **Who knows what** (docs/design/m4-audiences.md, section 5.5),
 * **Settings** and, for a DM or Player, **Trash**, none of which a
 * preview shows (`own` false, docs/design/m4-audiences.md, section 5.4). The same
 * list stands at the side on a wide screen and in the menu on a phone,
 * where each row is a full 44 px target. Its first row, the campaign with
 * its member count, opens **Your campaigns** (docs/design/m2-campaigns.md,
 * section 8). `current` is null while the shell knows no section to mark.
 * `adds` says whether the reader can add pages here, which the last line is
 * for.
 */
export function Index({ campaign, current, rowHeight, counts, trash = false, whoKnows = false, adds = false, own = true }: { campaign: IndexCampaign; current: Section | null; rowHeight: number | string; counts: PageCounts | null; trash?: boolean; whoKnows?: boolean; adds?: boolean; own?: boolean }) {
  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 2 }}>
      <Link
        href="/campaigns"
        aria-label={`${campaign.name}, ${memberCountWords(campaign.memberCount)}. Your campaigns`}
        style={{ display: "flex", alignItems: "center", gap: space(2.5), minHeight: touch, padding: `0 ${space(2)}px`, marginBottom: space(1.5), borderRadius: radius.md, color: color.text, textDecoration: "none" }}
      >
        <Crest name={campaign.name} />
        <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
          <span style={{ fontWeight: weight.strong, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{campaign.name}</span>
          <span style={{ fontSize: font.tiny, color: color.textMuted, lineHeight: leading.body }}>{memberCountWords(campaign.memberCount)}</span>
        </span>
      </Link>
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 2 }}>
        {[HOME, ...PAGE_TYPES].map((section) => (
          <li key={section.slug}>
            <IndexRow href={sectionPath(campaign.id, section)} section={section} current={section.slug === current?.slug} height={rowHeight} count={section.type && counts ? counts[section.type] : null} />
          </li>
        ))}
      </ul>
      {/* The campaign's own pages, apart from the page types. */}
      {own && <ul style={{ listStyle: "none", margin: `${space(2)}px 0 0`, padding: `${space(2)}px 0 0`, borderTop: `1px solid ${color.border}`, display: "flex", flexDirection: "column", gap: 2 }}>
        {[MEMBERS, ...(whoKnows ? [WHO_KNOWS] : []), SETTINGS, ...(trash ? [TRASH] : [])].map((section) => (
          <li key={section.slug}>
            <IndexRow href={sectionPath(campaign.id, section)} section={section} current={current?.slug === section.slug} height={rowHeight} count={null} />
          </li>
        ))}
      </ul>}
      {adds && (
        <p style={{ margin: "auto 0 0", padding: `${space(3)}px ${space(2.5)}px 0`, fontSize: 12, color: color.textMuted, lineHeight: 1.5 }}>
          Empty sections fill in as you add pages. Nothing to set up first.
        </p>
      )}
    </div>
  );
}

function IndexRow({ href, section, current, height, count }: { href: string; section: Section; current: boolean; height: number | string; count: number | null }) {
  const counted = PAGE_TYPES.includes(section);
  return (
    <Link
      href={href}
      aria-current={current ? "page" : undefined}
      data-chosen={current ? "" : undefined}
      style={{
        display: "flex",
        alignItems: "center",
        gap: space(2.5),
        minHeight: height,
        padding: `0 ${space(2.5)}px`,
        borderRadius: radius.md,
        color: color.text,
        textDecoration: "none",
        ...(current ? { background: color.surfaceRaised, fontWeight: weight.strong, boxShadow: `inset 0 0 0 1px ${color.crest}` } : {}),
      }}
    >
      <span aria-hidden="true" style={{ flex: "0 0 auto", width: 8, height: 8, borderRadius: 2, background: section.mark }} />
      <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{section.label}</span>
      {counted && (
        <span style={{ flex: "0 0 auto", fontFamily: font.mono, fontSize: 12, color: color.textMuted, fontWeight: weight.regular }}>
          {(count ?? 0).toLocaleString("en-US")}
          <span style={visuallyHidden}>{count === 1 ? " page" : " pages"}</span>
        </span>
      )}
    </Link>
  );
}

/**
 * Read by a screen reader, drawn nowhere. It keeps its own place in the
 * page, with no `top` and `left`, since an outcome takes the focus before
 * its words are drawn, and the page scrolls to where they stand. So a box
 * that scrolls needs a `position`, or what stands at the end of its content
 * gives the page around it as much room to scroll.
 */
export const visuallyHidden = { position: "absolute", width: 1, height: 1, overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" } as const;

/** A campaign's crest: its initials on crest yellow. */
export function Crest({ name }: { name: string }) {
  return (
    <span
      aria-hidden="true"
      style={{ flex: "0 0 auto", width: 28, height: 28, borderRadius: 8, background: color.crest, color: color.ink, display: "inline-flex", alignItems: "center", justifyContent: "center", fontWeight: weight.bold, fontSize: 12 }}
    >
      <Words>{initials(name)}</Words>
    </span>
  );
}

