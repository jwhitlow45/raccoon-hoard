import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ImageSize } from "#shared/images.ts";

/*
 * Every path under IMAGE_DIR (docs/design/m4b-images.md, sections 1 and
 * 5.11): an image's files under `campaigns/`, their places in the trash
 * under `trash/<day>/`, the temporary files under `tmp/<instance>/`, and
 * the folders a start makes. Each part is checked
 * before it is joined, the IDs as lower-case UUIDs, the size as `full`,
 * `phone` or `small` and the pipeline as a whole number, even though every caller
 * passes values from the server's own rows, since a path is the wrong place
 * to trust anything. Two source tests (server/images/paths.test.ts) fail
 * any other file that builds a path under `campaigns/` or `trash/`, and any
 * file but server/images/serve.ts that opens one there for reading.
 *
 * `tempFile()` is copied from raccoon-vtt's server/assets/upload.ts at
 * commit 282963d130ec, with the instance's own folder and the decoder's
 * outputs among its prefixes.
 */

/** A row's IDs in the form the database answers them, which alone may name a file. */
const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The folders a start makes under IMAGE_DIR (section 1). */
export const IMAGE_FOLDERS = ["campaigns", "tmp", "trash"] as const;
export type ImageFolder = (typeof IMAGE_FOLDERS)[number];

/** One of IMAGE_DIR's own folders. */
export function imageFolder(dir: string, folder: ImageFolder): string {
  if (!(IMAGE_FOLDERS as readonly string[]).includes(folder)) throw new Error("an image folder is campaigns, tmp or trash");
  return join(dir, folder);
}

function checkId(id: string): string {
  if (!LOWER_UUID.test(id)) throw new Error("an image path part is not a lower-case UUID");
  return id;
}

function checkPipeline(pipeline: number): number {
  if (!Number.isInteger(pipeline) || pipeline < 1 || pipeline > 999) throw new Error("an image path's pipeline is not a whole number from 1 to 999");
  return pipeline;
}

function checkSize(size: string): ImageSize {
  if (size !== "full" && size !== "phone" && size !== "small") throw new Error("an image path's size is not full, phone or small");
  return size;
}

/** What names an image's files: its campaign, its ID, the recipe that made them and whether a phone file sits beside the full one. */
export type StoredImage = { campaignId: string; id: string; pipeline: number; phone: boolean };

/** What names one of an image's files, with its size: its campaign, its ID and the recipe that made it. */
export type ImageFile = Pick<StoredImage, "campaignId" | "id" | "pipeline">;

declare const READABLE: unique symbol;

/**
 * An image the viewer reads under the policies, as `projectImage()` in
 * server/pages/project.ts answers it after one read under I, the only
 * value `imagePath()` takes (section 5.11). Only that function makes one
 * (`readableImage()`), which the source test holds to project.ts.
 */
export type ReadableImage = Readonly<StoredImage> & { readonly [READABLE]: true };

/** A row read under I, marked readable. Called by project.ts alone. */
export function readableImage(row: StoredImage): ReadableImage {
  checkId(row.campaignId);
  checkId(row.id);
  checkPipeline(row.pipeline);
  return Object.freeze({ campaignId: row.campaignId, id: row.id, pipeline: row.pipeline, phone: row.phone === true }) as ReadableImage;
}

/**
 * `campaigns/<campaign>/<first two characters of the ID>/<ID>-<size>-v<pipeline>.webp`
 * below `root`: IMAGE_DIR for an image's own place, or a trash day's
 * folder for its place in the trash (section 1).
 */
function fileBelow(root: string, image: ImageFile, size: ImageSize): string {
  const id = checkId(image.id);
  return join(root, "campaigns", checkId(image.campaignId), id.slice(0, 2), `${id}-${checkSize(size)}-v${checkPipeline(image.pipeline)}.webp`);
}

/**
 * The file a read serves, from an image the viewer read under I. `phone`
 * for an image with no phone file is its full file, which is then at most
 * 1,024 px (section 5.3). Every image has a small file
 * (docs/design/m4b-covers.md, section 1, D-261211-106).
 */
export function imagePath(dir: string, image: ReadableImage, size: ImageSize): string {
  return fileBelow(dir, image, size === "phone" && !image.phone ? "full" : size);
}

/**
 * Where an image's files live, for the writers alone: an upload placing
 * them, and later the mover, the trash and the orphan sweep. Every image
 * has a small file beside its full one (docs/design/m4b-covers.md, section
 * 1), so each of those takes it with the others.
 */
export function storedImagePaths(dir: string, image: StoredImage): { full: string; phone: string | null; small: string } {
  return { full: fileBelow(dir, image, "full"), phone: image.phone ? fileBelow(dir, image, "phone") : null, small: fileBelow(dir, image, "small") };
}

/** One file of an image under `campaigns/`, by its size, for the orphan sweep, which finds a size in a file's name. */
export function storedImageFile(dir: string, image: ImageFile, size: ImageSize): string {
  return fileBelow(dir, image, size);
}

/** A campaign's folder under `campaigns/`, which its deletion moves whole and the orphan sweep lists. */
export function campaignFolder(dir: string, campaignId: string): string {
  return join(imageFolder(dir, "campaigns"), checkId(campaignId));
}

/** A UTC day as `trashDay()` writes it, `YYYY-MM-DD`, which alone names a day of the trash. */
const TRASH_DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** Whether a name is a day of the trash, `YYYY-MM-DD` of a date that exists. */
export function isTrashDay(name: string): boolean {
  if (!TRASH_DAY.test(name)) return false;
  const day = new Date(`${name}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === name;
}

function checkDay(day: string): string {
  if (!isTrashDay(day)) throw new Error("a trash day is not a UTC date as YYYY-MM-DD");
  return day;
}

/** `trash/<day>/` under IMAGE_DIR, which holds the files deleted that UTC day (section 1). */
export function trashDayFolder(dir: string, day: string): string {
  return join(imageFolder(dir, "trash"), checkDay(day));
}

/**
 * Where an image's files wait in the trash: under the day they were moved,
 * at the same path below it as below IMAGE_DIR, so a backup finds a file it
 * listed under any day by that path (section 1, D-261208-127).
 */
export function trashedImagePaths(dir: string, day: string, image: StoredImage): { full: string; phone: string | null; small: string } {
  const root = trashDayFolder(dir, day);
  return { full: fileBelow(root, image, "full"), phone: image.phone ? fileBelow(root, image, "phone") : null, small: fileBelow(root, image, "small") };
}

/** One file of an image in the trash, by its size, as `trashedImagePaths()` places it. */
export function trashedImageFile(dir: string, day: string, image: ImageFile, size: ImageSize): string {
  return fileBelow(trashDayFolder(dir, day), image, size);
}

/** A campaign's folder in the trash, where its deletion moves its folder whole, at the same path below the day. */
export function trashedCampaignFolder(dir: string, day: string, campaignId: string): string {
  return join(trashDayFolder(dir, day), "campaigns", checkId(campaignId));
}

/** A file's name as the server writes it, `<ID>-<size>-v<pipeline>.webp`, read back. */
const IMAGE_FILE_NAME = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(full|phone|small)-v([1-9][0-9]{0,2})\.webp$/;

/**
 * What a name in a campaign's `<two characters>` folder says, or null for
 * a name the server never writes there, which the orphan sweep leaves
 * alone: the image's ID, the file's size and its pipeline.
 */
export function readImageFileName(name: string): { id: string; size: ImageSize; pipeline: number } | null {
  const m = IMAGE_FILE_NAME.exec(name);
  if (!m) return null;
  return { id: m[1]!, size: m[2] as ImageSize, pipeline: Number(m[3]) };
}

/** Whether a name is a campaign's folder or an image's ID, a lower-case UUID. */
export function isImageId(name: string): boolean {
  return LOWER_UUID.test(name);
}

/**
 * The record of deleted accounts beside the images, one account ID a line,
 * which the app appends once a deletion has committed, so a restore deletes
 * those accounts again even when the database was lost with its own record
 * (section 5.10, D-261208-137). docker/backup-images.sh names it too.
 */
export function deletedAccountsFile(dir: string): string {
  return join(dir, "deleted-accounts");
}

/**
 * The mark the restore service writes before it touches the database, and
 * finish-restore removes last, so the server refuses to start in between
 * (Appendix J). docker/backup-images.sh names it too.
 */
export function restorePendingFile(dir: string): string {
  return join(dir, "restore-pending");
}

/** The folder each running server writes its uploads and the decoder's outputs to, named at its start (section 1). */
export function instanceTmpDir(dir: string, instance: string): string {
  return join(imageFolder(dir, "tmp"), checkId(instance));
}

/** The prefixes of the temporary files: an upload's body, a fetched body, and the decoder's PNG copy and outputs. */
export type TempPrefix = "intake" | "fetch" | "copy" | "full" | "phone" | "small";

/** A fresh name in an instance's temporary folder. The caller deletes the file when done. */
export function tempFile(tmpDir: string, prefix: TempPrefix): string {
  return join(tmpDir, `${prefix}-${randomUUID()}`);
}
