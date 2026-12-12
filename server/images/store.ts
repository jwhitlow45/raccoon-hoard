import { randomUUID } from "node:crypto";
import { mkdir, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { ImageFacts } from "#shared/images.ts";
import type { Queryable } from "../auth/tx.ts";
import { PIPELINE } from "./budget.ts";
import type { Decoded } from "./decode.ts";
import { storedImagePaths, type StoredImage } from "./paths.ts";

/*
 * What an upload reads and writes of the image tables
 * (docs/design/m4b-images.md, sections 5.2 and 5.11): its budget's image
 * of the same bytes for reuse, its budget's counted bytes, and the row it
 * inserts. Each runs in campaign scope as the app's role, so I decides
 * what the reuse finds and the budget's policy what its count reads, and
 * nothing here reads a use or an image of another budget. Every answer an
 * image goes out in is built from its row. The projection
 * (server/pages/project.ts) reads image facts for every other answer, as
 * server/pages/projectSource.test.ts holds.
 */

/** An image's row as an upload answers it, with its counted bytes for the log line. */
export type ImageRow = ImageFacts & { bytes: number };

type Row = { id: string; width: number; height: number; phone: boolean; still: boolean; bytes: number };

const toRow = (r: Row): ImageRow => ({ id: r.id, width: r.width, height: r.height, phone: r.phone, still: r.still, bytes: r.bytes });

/** The image of a budget with these bytes' digest, read under I, which its budget's writers always read, or null. */
export async function findBySha(tx: Queryable, campaignId: string, ownerId: string | null, sha256: Buffer): Promise<ImageRow | null> {
  const { rows } = await tx.query<Row>(
    `select a.id, a.width, a.height, a.phone, a.still, a.bytes from assets a
      where a.campaign_id = $1 and a.owner_id is not distinct from $2 and a.sha256 = $3`,
    [campaignId, ownerId, sha256],
  );
  return rows[0] ? toRow(rows[0]) : null;
}

/** A budget's counted bytes, read under its policy, which only its writers pass. A budget with no image yet has no row. */
export async function budgetBytes(tx: Queryable, campaignId: string, ownerId: string | null): Promise<number> {
  const { rows } = await tx.query<{ bytes: string }>("select b.bytes from image_bytes b where b.campaign_id = $1 and b.owner_id is not distinct from $2", [campaignId, ownerId]);
  return Number(rows[0]?.bytes ?? 0);
}

/** Restarts a reused image's 48 hours (section 5.2), for a writer of its budget. */
export async function keepImage(tx: Queryable, imageId: string): Promise<void> {
  await tx.query("select hoard_keep_image($1)", [imageId]);
}

/** A new image's row, or null when a twin upload of the same bytes to the same budget took the key first (section 6, rule 3). */
export async function insertImage(
  tx: Queryable,
  image: { campaignId: string; id: string; ownerId: string | null; sha256: Buffer; width: number; height: number; phone: boolean; still: boolean; bytes: number; createdBy: string },
): Promise<ImageRow | null> {
  const { rows } = await tx.query<Row>(
    `insert into assets (campaign_id, id, owner_id, sha256, pipeline, width, height, phone, still, bytes, created_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict (campaign_id, owner_id, sha256) do nothing
     returning id, width, height, phone, still, bytes`,
    [image.campaignId, image.id, image.ownerId, image.sha256, PIPELINE, image.width, image.height, image.phone, image.still, image.bytes, image.createdBy],
  );
  return rows[0] ? toRow(rows[0]) : null;
}

/** A decoded image's files, moved from `tmp/` to their places under a new random ID. Answers what names them. */
export async function placeFiles(dir: string, campaignId: string, decoded: Decoded): Promise<StoredImage & { paths: string[] }> {
  const stored: StoredImage = { campaignId, id: randomUUID(), pipeline: PIPELINE, phone: decoded.phone !== null };
  const target = storedImagePaths(dir, stored);
  const paths: string[] = [];
  // Owner only, as every folder the server makes under IMAGE_DIR.
  await mkdir(dirname(target.full), { recursive: true, mode: 0o700 });
  try {
    await rename(decoded.full.path, target.full);
    paths.push(target.full);
    if (decoded.phone && target.phone) {
      await rename(decoded.phone.path, target.phone);
      paths.push(target.phone);
    }
    await rename(decoded.small.path, target.small);
    paths.push(target.small);
  } catch (err) {
    await removeFiles(paths);
    throw err;
  }
  return { ...stored, paths };
}

export async function removeFiles(paths: readonly string[]): Promise<void> {
  await Promise.all(paths.map((p) => unlink(p).catch(() => undefined)));
}
