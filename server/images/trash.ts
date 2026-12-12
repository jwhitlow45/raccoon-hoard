import type { Dirent } from "node:fs";
import { lstat, mkdir, readdir, rename, rm, rmdir, stat, unlink, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { imageFolder, isTrashDay, trashDayFolder } from "./paths.ts";

/*
 * The image trash (docs/design/m4b-images.md, sections 1 and 5.10,
 * D-261208-127, D-261208-141). A deleted image's files are never unlinked
 * at once: they move to `trash/<UTC day>/`, under the same path below the
 * day as below IMAGE_DIR, and wait there 48 hours after their day ends,
 * since a backup copies the files a dump names minutes after the dump,
 * from another container, and a file deleted between the two must still
 * be there to copy. When IMAGE_DIR's disk is under its 2 GiB floor, files
 * that have waited 2 hours go first, since a full disk stops every upload.
 *
 * Each move sets the file's modified time to the moment it moved, so the
 * trash knows how long each file has waited even when a campaign's folder
 * moved whole into a day. A move that fails after that leaves the file in
 * its place with the new time, and the orphan sweep, which reads the times
 * under `campaigns/`, then counts its 24 hours from that failed move.
 *
 * `trashDay()` and `purgeTrash()` are copied from raccoon-vtt's
 * server/assets/store.ts at commit 282963d130ec, for paths by row
 * (server/images/paths.ts builds every one), with moves that merge into a
 * day that holds the campaign's folder already and that are safe to
 * repeat: a file gone from its place counts as moved, so a mover cut off
 * midway finishes on its next run.
 */

/** How long a deleted file waits after its day ends (section 5.10). */
export const TRASH_HOURS = 48;

/** How long a deleted file waits while IMAGE_DIR's disk is under its floor (D-261208-141). */
export const EARLY_TRASH_HOURS = 2;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The day a deletion files a file under, in UTC, so the purge's arithmetic never meets a clock change. */
export function trashDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** An error's code, for the two a move takes as an answer rather than a failure. */
function codeOf(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** The calls a rename into the trash makes, which a test replaces to remove a folder between two of them. */
export type MoveFs = { mkdir: typeof mkdir; rename: typeof rename; lstat: typeof lstat };

const MOVE_FS: MoveFs = { mkdir, rename, lstat };

/**
 * Makes a folder and those above it, owner only, as every folder the server
 * makes under IMAGE_DIR. The early emptying removes each trash folder it
 * leaves empty, so one made a moment ago, above the one being made, can go
 * before the next level is made, which then fails with ENOENT: that is
 * tried once more, as the intake tries its own folder (M4B5-OPUS-8).
 */
async function makeFolder(folder: string, fs: MoveFs): Promise<void> {
  try {
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  } catch (err) {
    if (codeOf(err) !== "ENOENT") throw err;
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  }
}

/**
 * Renames `from` to `to`, making `to`'s folder first. The early emptying
 * removes each trash folder it leaves empty, so the folder made a moment
 * ago can be gone by the rename, which then fails with ENOENT as it does
 * when `from` is gone. Only `from` gone answers false. With it still in
 * place the folder is made again and the rename tried once more, and a
 * second failure throws, so the mover keeps its rows for the next run.
 */
async function renameInto(from: string, to: string, fs: MoveFs): Promise<boolean> {
  await makeFolder(dirname(to), fs);
  try {
    await fs.rename(from, to);
    return true;
  } catch (err) {
    if (codeOf(err) !== "ENOENT") throw err;
  }
  try {
    await fs.lstat(from);
  } catch (err) {
    if (codeOf(err) === "ENOENT") return false;
    throw err;
  }
  await makeFolder(dirname(to), fs);
  await fs.rename(from, to);
  return true;
}

/**
 * Moves one file to its place in the trash, its modified time set to `at`
 * first, so the trash counts its wait from the move. False when the file
 * is gone from its place already: moved by an earlier run, by the orphan
 * sweep, or never placed.
 */
export async function moveFile(from: string, to: string, at: Date, fs: MoveFs = MOVE_FS): Promise<boolean> {
  try {
    await utimes(from, at, at);
  } catch (err) {
    if (codeOf(err) === "ENOENT") return false;
    throw err;
  }
  // The same name twice in one day holds the same bytes, since an ID's files never change, so replacing it loses nothing.
  return renameInto(from, to, fs);
}

/** Sets every file's modified time under `folder` to `at`, and answers how many there are, or null when the folder is gone. */
async function touchAll(folder: string, at: Date): Promise<number | null> {
  let entries: Dirent[];
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch (err) {
    if (codeOf(err) === "ENOENT" || codeOf(err) === "ENOTDIR") return null;
    throw err;
  }
  let files = 0;
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      files += (await touchAll(path, at)) ?? 0;
    } else if (entry.isFile()) {
      try {
        await utimes(path, at, at);
        files++;
      } catch (err) {
        if (codeOf(err) !== "ENOENT") throw err;
      }
    }
  }
  return files;
}

/**
 * Moves a campaign's folder to its place in the trash, whole in one rename
 * when the day holds none of it yet, or file by file into the folder the
 * day holds already. Answers the files it moved, 0 when the folder is gone
 * from its place.
 */
export async function moveFolder(from: string, to: string, at: Date, fs: MoveFs = MOVE_FS): Promise<number> {
  const files = await touchAll(from, at);
  if (files === null) return 0;
  try {
    return (await renameInto(from, to, fs)) ? files : 0;
  } catch (err) {
    const code = codeOf(err);
    if (code !== "ENOTEMPTY" && code !== "EEXIST") throw err;
  }
  return mergeFolder(from, to, at, fs);
}

/** Moves what `from` holds into `to`, which is there already, and removes `from` once it is empty. */
async function mergeFolder(from: string, to: string, at: Date, fs: MoveFs): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(from, { withFileTypes: true });
  } catch (err) {
    if (codeOf(err) === "ENOENT") return 0;
    throw err;
  }
  let moved = 0;
  for (const entry of entries) {
    const [source, target] = [join(from, entry.name), join(to, entry.name)];
    if (entry.isDirectory()) moved += await moveFolder(source, target, at, fs);
    else if (entry.isFile() && (await moveFile(source, target, at, fs))) moved++;
  }
  // A file placed meanwhile, as by an upload whose commit then fails, keeps the folder for the orphan sweep.
  await rmdir(from).catch(() => undefined);
  return moved;
}

/** The trash's day folders, in order, leaving anything that is not a day alone. */
async function trashDays(dir: string): Promise<string[]> {
  try {
    return (await readdir(imageFolder(dir, "trash"))).filter(isTrashDay).sort();
  } catch (err) {
    if (codeOf(err) === "ENOENT") return [];
    throw err;
  }
}

/**
 * Deletes each trash day whose last moment is more than 48 hours past, so
 * every file waits at least that long, whichever moment of its day it was
 * deleted. Anything in the trash that is not a day folder is left alone.
 * Answers the days deleted.
 */
export async function purgeTrash(dir: string, now: number): Promise<string[]> {
  const purged: string[] = [];
  for (const day of await trashDays(dir)) {
    const dayEnds = Date.parse(`${day}T00:00:00Z`) + DAY_MS;
    if (now - dayEnds < TRASH_HOURS * HOUR_MS) continue;
    await rm(trashDayFolder(dir, day), { recursive: true, force: true });
    purged.push(day);
  }
  return purged;
}

/**
 * Under the disk floor (D-261208-141): deletes every file in the trash that
 * moved there more than 2 hours ago, whatever its day, and then the
 * folders that leaves empty, the days included. Answers the days it
 * deleted files from. It reads `stopping` before each folder and file, so
 * a stop ends a walk of a large trash within one file, and the next run
 * goes on (M4B5-ASTRA-02).
 */
export async function emptyTrashEarly(dir: string, now: number, stopping: () => boolean = () => false): Promise<string[]> {
  const before = now - EARLY_TRASH_HOURS * HOUR_MS;
  const emptied: string[] = [];
  for (const day of await trashDays(dir)) {
    if (stopping()) break;
    const folder = trashDayFolder(dir, day);
    if ((await deleteOlder(folder, before, stopping)) > 0) emptied.push(day);
    await rmdir(folder).catch(() => undefined);
  }
  return emptied;
}

/** Deletes the files under `folder` modified before `before`, and each folder below it left empty, until `stopping`. Answers the files deleted. */
async function deleteOlder(folder: string, before: number, stopping: () => boolean): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch (err) {
    if (codeOf(err) === "ENOENT" || codeOf(err) === "ENOTDIR") return 0;
    throw err;
  }
  let deleted = 0;
  for (const entry of entries) {
    if (stopping()) break;
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      deleted += await deleteOlder(path, before, stopping);
      await rmdir(path).catch(() => undefined);
      continue;
    }
    try {
      if ((await stat(path)).mtimeMs < before) {
        await unlink(path);
        deleted++;
      }
    } catch (err) {
      if (codeOf(err) !== "ENOENT") throw err;
    }
  }
  return deleted;
}
