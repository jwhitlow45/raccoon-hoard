import { z } from "zod";
import type { ListCover, PageAudience, RevealItemKind } from "./pages.ts";
import type { PageType } from "./pageTypes.ts";

/*
 * **Who knows what** (docs/design/m4-audiences.md, sections 4, 5.5 and 7,
 * D-261206-16, D-261206-39): for a campaign's DMs alone, each Player, then
 * the party, and for one of them what they read now, from the current
 * audiences, reader lists and trash, then what they read before and no
 * longer do, from history, 100 at a time. Since milestone 4c a list holds
 * a page's secrets, its real name and its fields' values only some read
 * beside the page itself, each an entry of its own with its page.
 */

/** The most entries one request answers (section 7). */
export const KNOWS_PAGE_SIZE = 100;

/** The party's list, which counts what every Player and Viewer reads, in place of a Player's account ID. */
export const PARTY = "party";

const Uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  .transform((id) => id.toLowerCase());

/**
 * An entry's place in a member's list, which a request after the first 100
 * sends back as `after`: its page's ID for the page itself, and the page's
 * ID with the item for a secret, the real name or a field's value,
 * `<page>/secret/<id>`, `<page>/title/` or `<page>/field/<key>`.
 */
const EntryKey = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\/secret\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\/title\/|\/field\/[a-z_]{1,32})?$/i)
  .transform((key) => key.toLowerCase());

/**
 * `GET .../who-knows-what?member=&after=`: no member for the list of
 * members, else a Player's account ID, in any case, or `party`, and after
 * the first 100 the last entry's key. `after` goes with a member alone.
 */
export const WhoKnowsQuery = z
  .object({ member: z.union([z.literal(PARTY), Uuid]).optional(), after: EntryKey.optional() })
  .refine((q) => q.after === undefined || q.member !== undefined, { message: "after goes with a member", path: ["after"] });
export type WhoKnowsInput = z.input<typeof WhoKnowsQuery>;

/** A Player as the list of members names them. */
export type KnowsMember = { id: string; displayName: string; role: "player" };

/**
 * The change that dates an entry, as the member's list reads it: when it
 * happened, whether it took the page from the member (`hidden`), and how
 * the member read the page on the side that let them, as one of the party
 * or as a chosen Player.
 */
export type KnowsChange = { at: string; hidden: boolean; via: "party" | "chosen" };

/**
 * One entry of a member's list: a page, or one of its items
 * (docs/design/m4-audiences.md, sections 5.5 and 5.12), `item` saying which,
 * with the secret's ID and its first words, or the field's key and `value`,
 * its value as a DM reads it, a field of pages by their names
 * (D-261225-14). `entry` is
 * its place in the list, which `after` sends back. `reads` says whether
 * they read it now, from the current audiences, readers and trash, never
 * from history: an item only while they read its page too. `change` is,
 * for an entry they read, the change of it that gave it to them, or null
 * once history no longer keeps it, and for one they no longer read, the
 * newest change of it kept that gave or took it, which "may remember"
 * dates. `audience` is the entry's own audience as a DM reads it, the
 * page's or the item's, which **Share again** widens, `valueAt` which
 * value a real name's or a field's entry is of, as the page's own answer
 * says it (`TrueValuePart`), and `cover` its page's cover as a DM reads it
 * (docs/design/m4b-covers.md, section 4).
 */
export type KnowsEntry = {
  entry: string;
  item: RevealItemKind;
  secretId?: string;
  key?: string;
  excerpt?: string;
  value?: string | number | string[];
  valueAt?: string;
  pageId: string;
  title: string;
  type: PageType;
  reads: boolean;
  trashed: boolean;
  audience: PageAudience;
  change: KnowsChange | null;
  cover: ListCover | null;
};

/** The list of members: each Player, by display name. The party is always there and needs no row. */
export type KnowsMembersAnswer = { members: KnowsMember[] };

/**
 * A member's list: what they read now, newest first, then what they no
 * longer read, newest first, and the last entry's key when more follow. A
 * Player's leaves out what the party reads now, which the party's own says.
 * `counts` is how many entries the whole list holds of each.
 */
export type KnowsEntriesAnswer = { entries: KnowsEntry[]; after: string | null; counts: { reads: number; hidden: number } };
