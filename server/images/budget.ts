import type { ImageCap } from "#shared/images.ts";
import type { Config } from "../config.ts";

/*
 * Budgets (docs/design/m4b-images.md, sections 1 and 7, D-261208-104 to
 * D-261208-107): an image belongs to the budget of the page it is added
 * for, the DMs' for a DM page whatever its audience and the owner's own for
 * an only-me page, and counts each of its files rounded up to the disk's 4
 * KiB block, with 1 KiB for its row, so a flood of tiny images still meets
 * its budget.
 */

/** The disk's block, to which each file's bytes are rounded up. */
export const BLOCK_BYTES = 4_096;

/** What an image's row and its index entries count. */
export const ROW_BYTES = 1_024;

/**
 * The recipe that made an image's files, part of their names, so a later
 * recipe's files never collide with these (section 1). 2 is the recipe of
 * three files, the small one beside the full and phone ones
 * (docs/design/m4b-covers.md, section 1, D-261211-104).
 */
export const PIPELINE = 2;

const blocks = (bytes: number) => Math.ceil(bytes / BLOCK_BYTES) * BLOCK_BYTES;

/** The counted bytes of an image whose full file holds `full` bytes, whose phone file, if any, `phone`, and whose small file `small`. */
export function countedBytes(full: number, phone: number | null, small: number): number {
  return blocks(full) + (phone === null ? 0 : blocks(phone)) + blocks(small) + ROW_BYTES;
}

/** A budget's limit and its name in a refusal: the DMs' for a page with no owner, the owner's own otherwise. */
export function budgetOf(ownerId: string | null, config: Pick<Config, "IMAGE_BYTES_DMS" | "IMAGE_BYTES_PER_PLAYER">): { max: number; cap: ImageCap } {
  return ownerId === null ? { max: config.IMAGE_BYTES_DMS, cap: "dms" } : { max: config.IMAGE_BYTES_PER_PLAYER, cap: "player" };
}
