import { z } from "zod";
// Sets zod's jitless mode before the schemas below are made (shared/accounts.ts says why).
import "../accounts.ts";
import type { PageImage } from "../images.ts";
import type { LinkMap } from "../pages.ts";
import { BODY_MAX_HANDLES, SECRETS_MAX } from "./check.ts";

/*
 * A body save as the client sends it and the server answers it
 * (docs/design/m3-pages.md, sections 4 and 5.5). The document itself is
 * checked by `checkBody()`, which this schema leaves to it.
 */

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The highest revision a save may start from, so the next one still fits Postgres's `int`. */
export const BODY_REV_MAX = 2_147_483_646;

/**
 * The most IDs a save's `deleted` holds: the page's stored secrets and
 * those of the one save before it whose answer has not come, 100 each. A
 * page's last edits go behind a save still out, and name the deletions
 * either outcome of that save leaves (docs/design/m4-audiences.md, section
 * 5.9, client/lib/secretDeletes.ts).
 */
export const DELETED_MAX = 2 * SECRETS_MAX;

/**
 * `POST .../pages/:pageId/body`: the revision the save starts from, a new
 * random save ID, the document, each new link's target page by its
 * handle, and the secrets **Delete secret** deleted that the page may
 * still store, by ID, at most 200 (docs/design/m4-audiences.md, section
 * 5.9, D-261206-20): a stored secret the document leaves out stays unless
 * `deleted` names it, and an ID the page does not store is ignored. A save
 * whose answer was lost is sent again unchanged, and the server knows it by
 * its save ID.
 */
export const SaveBodyRequest = z.object({
  baseRev: z.number().int().min(0).max(BODY_REV_MAX),
  saveId: z.string().regex(UUID_V4).transform((id) => id.toLowerCase()),
  doc: z.unknown(),
  newLinks: z
    .record(z.string().regex(UUID_V4), z.string().regex(UUID_V4))
    .refine((links) => Object.keys(links).length <= BODY_MAX_HANDLES, "at most 500 new links")
    .default({}),
  deleted: z
    .array(z.string().regex(UUID_V4).transform((id) => id.toLowerCase()))
    .max(DELETED_MAX)
    .default([]),
});
export type SaveBodyInput = z.input<typeof SaveBodyRequest>;

/**
 * The save route's answer: the revision the body now has, and the page's
 * link map and the facts of the images its body uses, projected when it
 * answers, so an image pasted by its ID is sized as the page's own are
 * (docs/design/m4b-images.md, section 5.3), the stored label of each
 * link row that has one, by handle, which the editor sets its mentions'
 * text to (docs/design/m4-audiences.md, section 5.11), and `kept`, the
 * IDs of the stored secrets the page holds that the save's document left
 * out, which the editor shows again from a fresh read, so a DM never
 * reveals or keeps a secret the screen does not show (M4C2-SEC-06).
 */
export type SaveBodyAnswer = { bodyRev: number; links: LinkMap; images: PageImage[]; labels: Record<string, string>; kept: string[] };

/**
 * `409 page_changed`, beside its code: the revision the page's body has
 * now and the IDs of the stored secrets its writer reads at that
 * revision, read in one statement under the policies
 * (docs/design/m4-audiences.md, section 5.9). The editor names a deletion
 * against them, so **Keep my version** knows what the page stores
 * whatever became of a save whose answer was lost. A page holds at most
 * 100 secrets, so a longer list is no answer the editor takes.
 */
export const PageChangedAnswer = z.object({
  bodyRev: z.number().int().min(0),
  secrets: z
    .array(z.string().regex(UUID_V4).transform((id) => id.toLowerCase()))
    .max(SECRETS_MAX),
});
export type PageChangedAnswer = z.output<typeof PageChangedAnswer>;

/**
 * The save route's body limit (docs/design/m4-audiences.md, section 7): a
 * DM's document at its most, 512 KiB, with room for the save's other
 * fields and for JSON escapes the canonical form leaves out. Every other
 * route keeps milestone 1's 64 KiB.
 */
export const SAVE_REQUEST_MAX_BYTES = 768 * 1024;
