import { HOME, PAGE_TYPES, sectionPath, type Section } from "../lib/sections.ts";
import { color, font, radius, space, touch, weight } from "../lib/theme.ts";
import { Link } from "./Link.tsx";

/**
 * The campaign's index: who the campaign is, Home, and each page type with
 * its mark and count. The same list stands at the side on a wide screen and
 * in the menu on a phone, where each row is a full 44 px target.
 */
export function Index({ campaign, current, rowHeight }: { campaign: string; current: Section; rowHeight: number }) {
  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 2 }}>
      <div style={{ display: "flex", alignItems: "center", gap: space(2.5), minHeight: touch, padding: `0 ${space(2)}px`, marginBottom: space(1.5) }}>
        <span
          aria-hidden="true"
          style={{ flex: "0 0 auto", width: 28, height: 28, borderRadius: 8, background: color.crest, color: color.ink, display: "inline-flex", alignItems: "center", justifyContent: "center", fontWeight: weight.bold, fontSize: 12 }}
        >
          {initials(campaign)}
        </span>
        <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
          <span style={{ fontWeight: weight.strong, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{campaign}</span>
          <span style={{ fontSize: font.tiny, color: color.textMuted }}>Just you so far</span>
        </span>
      </div>
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 2 }}>
        {[HOME, ...PAGE_TYPES].map((section) => (
          <li key={section.slug}>
            <IndexRow section={section} current={section.slug === current.slug} height={rowHeight} />
          </li>
        ))}
      </ul>
      <p style={{ margin: 0, marginTop: "auto", padding: `${space(3)}px ${space(2.5)}px 0`, fontSize: 12, color: color.textMuted, lineHeight: 1.5 }}>
        Empty sections fill in as you add pages. Nothing to set up first.
      </p>
    </div>
  );
}

function IndexRow({ section, current, height }: { section: Section; current: boolean; height: number }) {
  const home = section === HOME;
  return (
    <Link
      href={sectionPath(section)}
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
      {!home && (
        <span style={{ flex: "0 0 auto", fontFamily: font.mono, fontSize: 12, color: color.textMuted, fontWeight: weight.regular }}>
          0<span style={visuallyHidden}> pages</span>
        </span>
      )}
    </Link>
  );
}

/** Read by a screen reader, drawn nowhere. */
export const visuallyHidden = { position: "absolute", width: 1, height: 1, overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" } as const;

function initials(name: string): string {
  const words = name.split(/\s+/).filter((w) => /^[A-Za-z0-9]/.test(w) && !/^(the|a|an|of)$/i.test(w));
  return (words.length > 0 ? words : [name])
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");
}
