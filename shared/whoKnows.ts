import { z } from "zod";
import type { ListCover, PageAudience } from "./pages.ts";
import type { PageType } from "./pageTypes.ts";

/*
 * **Who knows what** (docs/design/m4-audiences.md, sections 4, 5.5 and 7,
 * D-261206-16, D-261206-39): for a campaign's DMs alone, each Player, then
 * the party, and for one of them what they read now, from the current
 * audiences, reader lists and trash, then what they read before and no
 * longer do, from history, 100 at a time.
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
 * `GET .../who-knows-what?member=&after=`: no member for the list of
 * members, else a Player's account ID, in any case, or `party`, and after
 * the first 100 the last entry's page ID. `after` goes with a member alone.
 */
export const WhoKnowsQuery = z
  .object({ member: z.union([z.literal(PARTY), Uuid]).optional(), after: Uuid.optional() })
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
 * One page of a member's list. `reads` says whether they read it now, from
 * the page's current audience, readers and trash, never from history.
 * `change` is, for a page they read, the change that gave it to them, or
 * null once history no longer keeps it, and for one they no longer read,
 * the newest change kept that gave or took it, which "may remember" dates.
 * `audience` is the page's audience as a DM reads it, which **Share again**
 * widens, and `cover` its cover as a DM reads it (docs/design/m4b-covers.md,
 * section 4).
 */
export type KnowsEntry = {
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

/** A member's list: what they read now, newest first, then what they no longer read, newest first, and the last entry's page ID when more follow. */
export type KnowsEntriesAnswer = { entries: KnowsEntry[]; after: string | null };
