import { PAGE_TYPES as TYPES, type PageType } from "#shared/pageTypes.ts";

/** The icons of the index's lines, by Lucide's names, drawn from client/components/sectionIcons.ts. */
export type SectionIcon = "house" | "calendar-days" | "flag" | "swords" | "speech" | "castle" | "crown" | "gem" | "library-big" | "paw-print" | "map" | "mail-open" | "users" | "lightbulb" | "settings" | "trash-2";

/**
 * The campaign's index (docs/design/exploration.md, section 10): Home, then
 * one entry per page type, each with its mark, an icon in a color of its own
 * (D-261225-40), and its count. A mark always sits beside the type's name,
 * never alone, and its color was picked to read on the dark surfaces, as a
 * line as thin as the icon's too.
 */
export type Section = {
  slug: string;
  label: string;
  /** The mark's icon, no other section's. */
  icon: SectionIcon;
  /** The mark's color. */
  mark: string;
  /** What an empty section says goes there (docs/design/ux-pass.md, rule 7). */
  empty: string;
  /** The page type a type's section lists, which its count, its list and New page read. */
  type?: PageType;
};

export const HOME: Section = { slug: "", label: "Home", icon: "house", mark: "#a7a5ad", empty: "" };

/** A page type's section: its slug and words from shared/pageTypes.ts, its mark and its empty words from here. */
function typeSection(type: PageType, icon: SectionIcon, mark: string, empty: string): Section {
  return { slug: TYPES[type].slug, label: TYPES[type].section, icon, mark, empty, type };
}

/** The page types in the index's order (docs/design/m3-pages.md, section 5.9, D-261202-18). */
export const PAGE_TYPES: readonly Section[] = [
  typeSection("session", "calendar-days", "#d4c5a9", "No sessions yet. Each one you plan or play shows here, newest first."),
  typeSection("quest", "flag", "#6fabff", "No quests yet. Add the hooks and goals the party can chase."),
  typeSection("character", "swords", "#e38cf2", "No characters yet. Add the party's characters, and the rivals who mirror them."),
  typeSection("person", "speech", "#ffb25b", "No people yet. Add who the party meets, or type @ and a new name in the session log."),
  typeSection("place", "castle", "#3ecf8e", "No places yet. Add the towns, ruins and rooms the party visits."),
  typeSection("faction", "crown", "#b794f6", "No factions yet. Add the guilds, cults and courts that pull the strings."),
  typeSection("item", "gem", "#f07ab0", "No items yet. Add the treasure, relics and odd keys the party finds."),
  typeSection("lore", "library-big", "#c3e66b", "No lore yet. Add the histories, gods and legends behind the campaign."),
  typeSection("creature", "paw-print", "#ff7b72", "No creatures yet. Add the monsters the party faces, each with a stat block."),
  typeSection("map", "map", "#4cc9e0", "No maps yet. Add the maps you show the party."),
  typeSection("handout", "mail-open", "#9d9ba5", "No handouts yet. Add the letters and notes you give the party."),
];

/** The section that lists pages of a type. */
export function sectionOfType(type: PageType): Section {
  const section = PAGE_TYPES.find((s) => s.type === type);
  if (!section) throw new Error(`no section lists ${type} pages`);
  return section;
}

/** The campaign's Members and Settings, below the page types in the index (docs/design/m2-campaigns.md, section 8). They hold no pages, so they have no count. */
export const MEMBERS: Section = { slug: "members", label: "Members", icon: "users", mark: "#a7a5ad", empty: "" };
/** The invite panel of Members, as the line that a link there can open (navigation.ts). */
export const INVITE_LINE = "invite";
export const SETTINGS: Section = { slug: "settings", label: "Settings", icon: "settings", mark: "#a7a5ad", empty: "" };
/**
 * **Who knows what**, below Members for DMs alone, at `/c/<id>/who-knows-what`
 * (docs/design/m4-audiences.md, sections 5.5 and 8, D-261206-16). It has no
 * count.
 */
export const WHO_KNOWS: Section = { slug: "who-knows-what", label: "Who knows what", icon: "lightbulb", mark: "#a7a5ad", empty: "" };
/** The trash, below Settings for DMs and Players, at `/c/<id>/trash` (docs/design/m3-pages.md, section 5.9). It has no count. */
export const TRASH: Section = { slug: "trash", label: "Trash", icon: "trash-2", mark: "#a7a5ad", empty: "" };

/** The section a campaign path's slug names, Home for anything else. */
export function sectionAt(slug: string): Section {
  return [...PAGE_TYPES, MEMBERS, WHO_KNOWS, SETTINGS, TRASH].find((s) => s.slug === slug) ?? HOME;
}

/** A section of a campaign: `/c/<id>` for Home and `/c/<id>/<section>` for each page type, Members, Who knows what, Settings and the trash (docs/design/m2-campaigns.md, section 5.1). */
export function sectionPath(campaignId: string, section: Section): string {
  return section === HOME ? `/c/${campaignId}` : `/c/${campaignId}/${section.slug}`;
}
