/**
 * The campaign's index (docs/design/exploration.md, section 10): Home, then
 * one entry per page type, each with its colored mark and its count. A type
 * color always sits beside the type's name, never alone, and was picked to
 * read on the dark surfaces.
 */
export type Section = {
  slug: string;
  label: string;
  /** The mark's color. */
  mark: string;
  /** What an empty section says goes there (docs/design/ux-pass.md, rule 7). */
  empty: string;
};

export const HOME: Section = { slug: "", label: "Home", mark: "#a7a5ad", empty: "" };

export const PAGE_TYPES: readonly Section[] = [
  { slug: "sessions", label: "Sessions", mark: "#d4c5a9", empty: "No sessions yet. Each one you plan or play shows here, newest first." },
  { slug: "quests", label: "Quests", mark: "#6fabff", empty: "No quests yet. Add the hooks and goals the party can chase." },
  { slug: "people", label: "People", mark: "#ffb25b", empty: "No people yet. Add who the party meets, or type @ and a new name in the session log." },
  { slug: "places", label: "Places", mark: "#3ecf8e", empty: "No places yet. Add the towns, ruins and rooms the party visits." },
  { slug: "factions", label: "Factions", mark: "#b794f6", empty: "No factions yet. Add the guilds, cults and courts that pull the strings." },
  { slug: "items", label: "Items", mark: "#f07ab0", empty: "No items yet. Add the treasure, relics and odd keys the party finds." },
  { slug: "bestiary", label: "Bestiary", mark: "#ff7b72", empty: "No creatures yet. Add the monsters the party faces, each with a stat block." },
  { slug: "maps", label: "Maps", mark: "#4cc9e0", empty: "No maps yet. Add the maps you show the party." },
  { slug: "handouts", label: "Handouts", mark: "#8f8d96", empty: "No handouts yet. Add the letters and notes you give the party." },
];

/** The campaign's Members and Settings, below the page types in the index (docs/design/m2-campaigns.md, section 8). They hold no pages, so they have no count. */
export const MEMBERS: Section = { slug: "members", label: "Members", mark: "#a7a5ad", empty: "" };
export const SETTINGS: Section = { slug: "settings", label: "Settings", mark: "#a7a5ad", empty: "" };

/** The section a campaign path's slug names, Home for anything else. */
export function sectionAt(slug: string): Section {
  return [...PAGE_TYPES, MEMBERS, SETTINGS].find((s) => s.slug === slug) ?? HOME;
}

/** A section of a campaign: `/c/<id>` for Home and `/c/<id>/<section>` for each page type, Members and Settings (docs/design/m2-campaigns.md, section 5.1). */
export function sectionPath(campaignId: string, section: Section): string {
  return section === HOME ? `/c/${campaignId}` : `/c/${campaignId}/${section.slug}`;
}
