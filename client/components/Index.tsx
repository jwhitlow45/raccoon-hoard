import { initials, memberCountWords } from "../lib/campaignWords.ts";
import { HOME, MEMBERS, PAGE_TYPES, SETTINGS, sectionPath, type Section } from "../lib/sections.ts";
import { color, font, radius, space, touch, weight } from "../lib/theme.ts";
import { Link } from "./Link.tsx";

/** What the index shows of its campaign. */
export type IndexCampaign = { id: string; name: string; memberCount: number };

/**
 * The campaign's index: who the campaign is, Home, each page type with its
 * mark and count, and below them **Members** and **Settings**. The same
 * list stands at the side on a wide screen and in the menu on a phone,
 * where each row is a full 44 px target. Its first row, the campaign with
 * its member count, opens **Your campaigns** (docs/design/m2-campaigns.md,
 * section 8).
 */
export function Index({ campaign, current, rowHeight }: { campaign: IndexCampaign; current: Section; rowHeight: number }) {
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
          <span style={{ fontSize: font.tiny, color: color.textMuted }}>{memberCountWords(campaign.memberCount)}</span>
        </span>
      </Link>
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 2 }}>
        {[HOME, ...PAGE_TYPES].map((section) => (
          <li key={section.slug}>
            <IndexRow href={sectionPath(campaign.id, section)} section={section} current={section.slug === current.slug} height={rowHeight} />
          </li>
        ))}
      </ul>
      {/* The campaign's own pages, apart from the page types. */}
      <ul style={{ listStyle: "none", margin: 0, marginTop: space(2), padding: `${space(2)}px 0 0`, borderTop: `1px solid ${color.border}`, display: "flex", flexDirection: "column", gap: 2 }}>
        {[MEMBERS, SETTINGS].map((section) => (
          <li key={section.slug}>
            <IndexRow href={sectionPath(campaign.id, section)} section={section} current={current.slug === section.slug} height={rowHeight} />
          </li>
        ))}
      </ul>
      <p style={{ margin: 0, marginTop: "auto", padding: `${space(3)}px ${space(2.5)}px 0`, fontSize: 12, color: color.textMuted, lineHeight: 1.5 }}>
        Empty sections fill in as you add pages. Nothing to set up first.
      </p>
    </div>
  );
}

function IndexRow({ href, section, current, height }: { href: string; section: Section; current: boolean; height: number }) {
  const counted = PAGE_TYPES.includes(section);
  return (
    <Link
      href={href}
      aria-current={current ? "page" : undefined}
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
          0<span style={visuallyHidden}> pages</span>
        </span>
      )}
    </Link>
  );
}

/** Read by a screen reader, drawn nowhere. */
export const visuallyHidden = { position: "absolute", width: 1, height: 1, overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" } as const;

/** A campaign's crest: its initials on crest yellow. */
export function Crest({ name }: { name: string }) {
  return (
    <span
      aria-hidden="true"
      style={{ flex: "0 0 auto", width: 28, height: 28, borderRadius: 8, background: color.crest, color: color.ink, display: "inline-flex", alignItems: "center", justifyContent: "center", fontWeight: weight.bold, fontSize: 12 }}
    >
      {initials(name)}
    </span>
  );
}

