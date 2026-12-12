/**
 * The eleven page types, the index section each fills and the fields each
 * starts with (docs/design/m3-pages.md, Appendix B, D-261202-19). A type
 * adds fields and a place in the index, never a new kind of screen. The
 * server checks a field's key and value against these, and the client
 * draws the properties panel from them, so both read this one list.
 */

/** Every type, in Appendix B's order, the order `pages.type`'s check in db/schema.sql lists them. */
export const PAGE_TYPE_KEYS = ["person", "character", "creature", "place", "faction", "item", "quest", "session", "lore", "handout", "map"] as const;
export type PageType = (typeof PAGE_TYPE_KEYS)[number];

/**
 * The mark a Status value puts on the page's name in links, mentions,
 * lists, the menu, previews and Linked from (section 5.8): a line through
 * it with a skull for Dead or a broken shield for Destroyed, and a question
 * mark for Missing.
 */
export type StatusMark = "dead" | "missing" | "destroyed";

/** A choice field's value: its key is what the field's row stores (section 1, Fields). */
export type Choice = { key: string; label: string; mark?: StatusMark };

/**
 * What a field holds, which decides its value's shape (section 1, Fields):
 * one line of text, a whole number within the field's bounds, one of its
 * choices, a real date, links to pages of the types it names, or Other
 * names.
 */
export type FieldKind =
  | { kind: "text" }
  | { kind: "number"; min: number; max: number }
  | { kind: "choice"; choices: readonly Choice[] }
  | { kind: "date" }
  | { kind: "pages"; max: number; types: readonly PageType[] }
  | { kind: "names"; max: number };

/** A field of a type: its key, which `page_fields.key` stores, the label the panel shows, and its kind. */
export type Field = { key: string; label: string } & FieldKind;

export type PageTypeInfo = {
  type: PageType;
  /** The type's own word, as in "New person" and "Create Person "Mira"". */
  label: string;
  /** Its section of the index and its list. */
  section: string;
  /** The section's place in a campaign's path, `/c/<id>/<slug>` (section 5.9). */
  slug: string;
  fields: readonly Field[];
};

/** Every type also has Other names, up to 10 names by the title's rule (Appendix B). */
export const OTHER_NAMES = "other_names";
const otherNames: Field = { key: OTHER_NAMES, label: "Other names", kind: "names", max: 10 };

const dead: Choice = { key: "dead", label: "Dead", mark: "dead" };
const missing: Choice = { key: "missing", label: "Missing", mark: "missing" };
const destroyed: Choice = { key: "destroyed", label: "Destroyed", mark: "destroyed" };

const status = (...choices: Choice[]): Field => ({ key: "status", label: "Status", kind: "choice", choices });
const pages = (key: string, label: string, max: number, ...types: PageType[]): Field => ({ key, label, kind: "pages", max, types });
const text = (key: string, label: string): Field => ({ key, label, kind: "text" });

const alive: Choice = { key: "alive", label: "Alive" };
const location = pages("location", "Location", 1, "place");
const factions = pages("factions", "Factions", 5, "faction");

export const PAGE_TYPES: Readonly<Record<PageType, PageTypeInfo>> = {
  person: { type: "person", label: "Person", section: "People", slug: "people", fields: [status(alive, dead, missing), location, factions, otherNames] },
  character: {
    type: "character",
    label: "Character",
    section: "Characters",
    slug: "characters",
    fields: [status(alive, dead, missing), text("class", "Class and level"), text("played_by", "Played by"), location, factions, otherNames],
  },
  creature: { type: "creature", label: "Creature", section: "Bestiary", slug: "bestiary", fields: [status(alive, dead, missing), pages("found_in", "Found in", 5, "place"), otherNames] },
  place: { type: "place", label: "Place", section: "Places", slug: "places", fields: [status({ key: "standing", label: "Standing" }, destroyed), pages("part_of", "Part of", 1, "place"), otherNames] },
  faction: {
    type: "faction",
    label: "Faction",
    section: "Factions",
    slug: "factions",
    fields: [
      status({ key: "active", label: "Active" }, { key: "disbanded", label: "Disbanded" }, destroyed),
      pages("leaders", "Leaders", 5, "person", "character"),
      pages("based_in", "Based in", 1, "place"),
      otherNames,
    ],
  },
  item: {
    type: "item",
    label: "Item",
    section: "Items",
    slug: "items",
    fields: [
      status({ key: "intact", label: "Intact" }, missing, destroyed),
      {
        key: "rarity",
        label: "Rarity",
        kind: "choice",
        choices: [
          { key: "common", label: "Common" },
          { key: "uncommon", label: "Uncommon" },
          { key: "rare", label: "Rare" },
          { key: "very_rare", label: "Very rare" },
          { key: "legendary", label: "Legendary" },
          { key: "artifact", label: "Artifact" },
        ],
      },
      pages("held_by", "Held by", 1, "person", "character"),
      location,
      otherNames,
    ],
  },
  quest: {
    type: "quest",
    label: "Quest",
    section: "Quests",
    slug: "quests",
    fields: [
      status({ key: "rumor", label: "Rumor" }, { key: "active", label: "Active" }, { key: "done", label: "Done" }, { key: "failed", label: "Failed" }, { key: "abandoned", label: "Abandoned" }),
      pages("giver", "Quest giver", 1, "person", "character"),
      location,
      otherNames,
    ],
  },
  session: {
    type: "session",
    label: "Session",
    section: "Sessions",
    slug: "sessions",
    fields: [{ key: "number", label: "Number", kind: "number", min: 0, max: 10_000 }, { key: "date", label: "Date", kind: "date" }, otherNames],
  },
  lore: { type: "lore", label: "Lore", section: "Lore", slug: "lore", fields: [otherNames] },
  handout: { type: "handout", label: "Handout", section: "Handouts", slug: "handouts", fields: [pages("from", "From", 1, "person", "character", "faction"), otherNames] },
  map: { type: "map", label: "Map", section: "Maps", slug: "maps", fields: [pages("shows", "Shows", 1, "place"), otherNames] },
};

/** Whether text names a page type, as a request's or a stored row's type must before it is used. */
export function isPageType(text: string): text is PageType {
  return (PAGE_TYPE_KEYS as readonly string[]).includes(text);
}

/** The type's field with this key, or undefined when the type has none, as for a field a type change dropped. */
export function fieldOf(type: PageType, key: string): Field | undefined {
  return PAGE_TYPES[type].fields.find((f) => f.key === key);
}

/** The mark a stored Status value puts on the page's name, or null for an unmarked value or one the type does not list. */
export function statusMark(type: PageType, value: string): StatusMark | null {
  const field = fieldOf(type, "status");
  if (field?.kind !== "choice") return null;
  return field.choices.find((c) => c.key === value)?.mark ?? null;
}

/**
 * A cover's shape (docs/design/m4b-covers.md, section 5.3, D-261211-107): a
 * round portrait, a wide banner, a square picture with small corners, or
 * the picture whole, as a map or a handout is.
 */
export type CoverShape = "portrait" | "banner" | "square" | "whole";

/**
 * Each type's cover shape, as D-261211-5 lists them. The type decides at
 * display, so **Change type** keeps the cover, its point and its
 * description and stores nothing new.
 */
export const COVER_SHAPES: Readonly<Record<PageType, CoverShape>> = {
  person: "portrait",
  character: "portrait",
  creature: "portrait",
  place: "banner",
  faction: "banner",
  item: "square",
  quest: "banner",
  session: "banner",
  lore: "banner",
  handout: "whole",
  map: "whole",
};
