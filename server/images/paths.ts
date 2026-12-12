import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ImageSize } from "#shared/images.ts";

/*
 * Every path under IMAGE_DIR (docs/design/m4b-images.md, sections 1 and
 * 5.11): an image's files under `campaigns/`, the temporary files under
 * `tmp/<instance>/`, and the folders a start makes. Each part is checked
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

/** `campaigns/<campaign>/<first two characters of the ID>/<ID>-<size>-v<pipeline>.webp` under IMAGE_DIR (section 1). */
function filePath(dir: string, image: StoredImage, size: ImageSize): string {
  const id = checkId(image.id);
  return join(imageFolder(dir, "campaigns"), checkId(image.campaignId), id.slice(0, 2), `${id}-${checkSize(size)}-v${checkPipeline(image.pipeline)}.webp`);
}

/**
 * The file a read serves, from an image the viewer read under I. `phone`
 * for an image with no phone file is its full file, which is then at most
 * 1,024 px (section 5.3). Every image has a small file
 * (docs/design/m4b-covers.md, section 1, D-261211-106).
 */
export function imagePath(dir: string, image: ReadableImage, size: ImageSize): string {
  return filePath(dir, image, size === "phone" && !image.phone ? "full" : size);
}

/**
 * Where an image's files live, for the writers alone: an upload placing
 * them, and later the mover, the trash and the orphan sweep. Every image
 * has a small file beside its full one (docs/design/m4b-covers.md, section
 * 1), so each of those takes it with the others.
 */
export function storedImagePaths(dir: string, image: StoredImage): { full: string; phone: string | null; small: string } {
  return { full: filePath(dir, image, "full"), phone: image.phone ? filePath(dir, image, "phone") : null, small: filePath(dir, image, "small") };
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
