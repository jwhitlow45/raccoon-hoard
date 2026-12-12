import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { lstat, mkdir, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { campaignFolder, storedImagePaths, trashDayFolder, trashedCampaignFolder, trashedImagePaths } from "./paths.ts";
import { EARLY_TRASH_HOURS, emptyTrashEarly, moveFile, moveFolder, purgeTrash, TRASH_HOURS, trashDay, type MoveFs } from "./trash.ts";

/*
 * The image trash on its own (docs/design/m4b-images.md, section 5.10,
 * section 12's Cleanup row): a day deleted once its last moment is more
 * than 48 hours past and not a moment before, under the floor each file
 * that moved more than 2 hours ago whatever its day, and moves that set a
 * file's time to the move, merge into a day that holds the campaign's
 * folder, count a file gone from its place as moved and only that, a
 * rename whose target's folder the early emptying removed being tried
 * again. The mover, the
 * sweep and the orphan sweep that call these run against the database in
 * server/images/cleanup.itest.ts.
 */

const root = mkdtempSync(join(tmpdir(), "hoard-trash-"));
after(() => rmSync(root, { recursive: true, force: true }));

const HOUR = 3_600_000;

function folder(): string {
  const dir = join(root, randomUUID());
  mkdirSync(dir);
  return dir;
}

function put(path: string, text = "bytes"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/** Every file under a folder, as paths below it, sorted. */
function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort();
}

const image = (campaignId: string, phone = true) => ({ campaignId, id: randomUUID(), pipeline: 2, phone });

describe("the trash's days", () => {
  test("a day goes once its last moment is more than 48 hours past, and not a millisecond before", async () => {
    const dir = folder();
    put(join(trashDayFolder(dir, "2026-12-10"), "campaigns", "x"));
    put(join(trashDayFolder(dir, "2026-12-11"), "campaigns", "y"));
    mkdirSync(join(dir, "trash", "not-a-day"), { recursive: true });
    const dayEnds = Date.parse("2026-12-11T00:00:00Z");
    assert.deepEqual(await purgeTrash(dir, dayEnds + TRASH_HOURS * HOUR - 1), [], "the 10th's last moment is 48 hours past only at the next millisecond");
    assert.deepEqual(await purgeTrash(dir, dayEnds + TRASH_HOURS * HOUR), ["2026-12-10"]);
    assert.ok(!existsSync(trashDayFolder(dir, "2026-12-10")));
    assert.ok(existsSync(trashDayFolder(dir, "2026-12-11")), "the next day waits its own 48 hours");
    assert.ok(existsSync(join(dir, "trash", "not-a-day")), "anything that is no day stays");
    assert.deepEqual(await purgeTrash(folder(), Date.now()), [], "a folder with no trash yet");
  });

  test("so a file waits between 48 and 72 hours, by the moment of its day it moved", async () => {
    const dir = folder();
    const early = Date.parse("2026-12-10T00:00:00Z");
    const late = Date.parse("2026-12-10T23:59:59Z");
    for (const at of [early, late]) {
      const from = put(join(dir, "campaigns", "a", String(at)));
      await moveFile(from, join(trashDayFolder(dir, trashDay(new Date(at))), "campaigns", "a", String(at)), new Date(at));
    }
    assert.deepEqual(await purgeTrash(dir, late + TRASH_HOURS * HOUR), [], "the file moved last waited 48 hours");
    assert.deepEqual(await purgeTrash(dir, early + 72 * HOUR), ["2026-12-10"], "and the first 72");
  });
});

describe("the trash under the disk floor", () => {
  test("every file that moved more than 2 hours ago goes, whatever its day, the rest stay, and empty folders go with the files", async () => {
    const dir = folder();
    const now = Date.parse("2026-12-12T12:00:00Z");
    const c = randomUUID();
    const moved = async (at: number) => {
      const one = image(c);
      const from = storedImagePaths(dir, one);
      for (const path of [from.full, from.phone!, from.small]) put(path);
      const to = trashedImagePaths(dir, trashDay(new Date(at)), one);
      for (const [a, b] of [
        [from.full, to.full],
        [from.phone!, to.phone!],
        [from.small, to.small],
      ] as const)
        assert.equal(await moveFile(a, b, new Date(at)), true);
      return to;
    };
    const older = await moved(now - EARLY_TRASH_HOURS * HOUR - 1);
    const yesterday = await moved(now - 20 * HOUR);
    const recent = await moved(now - EARLY_TRASH_HOURS * HOUR + 60_000);
    assert.deepEqual(await emptyTrashEarly(dir, now), ["2026-12-11", "2026-12-12"], "the days it took files from");
    for (const path of [older.full, older.small, yesterday.full, yesterday.phone!]) assert.ok(!existsSync(path), path);
    for (const path of [recent.full, recent.phone!, recent.small]) assert.ok(existsSync(path), "a file that moved under 2 hours ago stays, whatever the day's age");
    assert.ok(!existsSync(trashDayFolder(dir, "2026-12-11")), "a day left empty goes");
    assert.deepEqual(await emptyTrashEarly(dir, now), [], "a second run finds nothing more");
    const edge = await moved(now - EARLY_TRASH_HOURS * HOUR);
    assert.deepEqual(await emptyTrashEarly(dir, now), [], "a file that has waited exactly 2 hours waits on");
    assert.ok(existsSync(edge.full));
  });

  test("a file's wait counts from its move, not from when it was written", async () => {
    const dir = folder();
    const now = Date.now();
    const from = put(join(dir, "campaigns", "a", "old"));
    utimesSync(from, new Date(now - 30 * 24 * HOUR), new Date(now - 30 * 24 * HOUR));
    const to = join(trashDayFolder(dir, trashDay(new Date(now))), "campaigns", "a", "old");
    assert.equal(await moveFile(from, to, new Date(now)), true);
    assert.equal(statSync(to).mtimeMs, now);
    assert.deepEqual(await emptyTrashEarly(dir, now + HOUR), [], "an old file just moved waits its 2 hours");
    assert.equal(existsSync(to), true);
  });

  test("a stop ends the early emptying within one file, and the next run goes on (M4B5-ASTRA-02)", async () => {
    const dir = folder();
    const now = Date.now();
    const day = trashDay(new Date(now));
    const waited = new Date(now - 3 * HOUR);
    const files = ["f1", "f2"].map((name) => {
      const path = put(join(trashDayFolder(dir, day), "campaigns", "a", "ab", name));
      utimesSync(path, waited, waited);
      return path;
    });
    assert.deepEqual(await emptyTrashEarly(dir, now, () => true), [], "a stop before the walk deletes nothing");
    assert.ok(files.every((path) => existsSync(path)));
    // The stop is read before the day, its three folders and the first file, and then before the second file.
    let reads = 0;
    assert.deepEqual(await emptyTrashEarly(dir, now, () => ++reads > 5), [day]);
    assert.equal(files.filter((path) => existsSync(path)).length, 1, "one file deleted, the other left for the next run");
    assert.deepEqual(await emptyTrashEarly(dir, now), [day]);
    assert.ok(files.every((path) => !existsSync(path)));
  });
});

describe("moves into the trash", () => {
  test("a file gone from its place counts as moved, and a move repeated after it moved changes nothing", async () => {
    const dir = folder();
    const from = put(join(dir, "campaigns", "a", "f"), "first");
    const to = join(dir, "trash", "2026-12-12", "campaigns", "a", "f");
    assert.equal(await moveFile(from, to, new Date()), true);
    assert.equal(await moveFile(from, to, new Date()), false);
    assert.equal(readFileSync(to, "utf8"), "first");
    assert.equal(statSync(dirname(to)).mode & 0o777, 0o700, "folders it makes are the owner's alone");
  });

  test("a campaign's folder moves whole into a day without it, and merges file by file into a day that holds it, keeping both", async () => {
    const dir = folder();
    const c = randomUUID();
    const day = "2026-12-12";
    const [first, second, third] = [image(c), image(c, false), image(c)];
    // The first image was swept and moved earlier today, so the day holds the campaign's folder already.
    const one = storedImagePaths(dir, first);
    for (const path of [one.full, one.phone!, one.small]) put(path);
    const oneTo = trashedImagePaths(dir, day, first);
    for (const [a, b] of [
      [one.full, oneTo.full],
      [one.phone!, oneTo.phone!],
      [one.small, oneTo.small],
    ] as const)
      await moveFile(a, b, new Date());
    for (const img of [second, third]) {
      const p = storedImagePaths(dir, img);
      for (const path of [p.full, p.phone, p.small]) if (path) put(path);
    }
    put(join(campaignFolder(dir, c), "zz", "left-by-hand"), "kept");
    const before = files(campaignFolder(dir, c));
    assert.equal(await moveFolder(campaignFolder(dir, c), trashedCampaignFolder(dir, day, c), new Date()), before.length);
    assert.ok(!existsSync(campaignFolder(dir, c)), "the campaign's folder left its place");
    assert.deepEqual(
      files(trashedCampaignFolder(dir, day, c)),
      [...before, ...[oneTo.full, oneTo.phone!, oneTo.small].map((p) => p.slice(trashedCampaignFolder(dir, day, c).length + 1))].sort(),
      "the day holds every file, the earlier ones and the folder's, at their own paths",
    );
    assert.equal(await moveFolder(campaignFolder(dir, c), trashedCampaignFolder(dir, day, c), new Date()), 0, "a folder gone from its place counts as moved");

    // A day without the campaign takes its folder in one rename, each file's time set to the move's.
    const d = randomUUID();
    const fourth = image(d);
    const p = storedImagePaths(dir, fourth);
    const written = new Date(Date.now() - 30 * 24 * HOUR);
    for (const path of [p.full, p.phone!, p.small]) utimesSync(put(path), written, written);
    const at = new Date();
    assert.equal(await moveFolder(campaignFolder(dir, d), trashedCampaignFolder(dir, day, d), at), 3);
    const to = trashedImagePaths(dir, day, fourth);
    assert.ok([to.full, to.phone!, to.small].every((path) => existsSync(path)));
    assert.deepEqual([to.full, to.phone!, to.small].map((path) => statSync(path).mtimeMs), [at.getTime(), at.getTime(), at.getTime()], "so the floor counts the wait from the move");
  });

  test("a move cut off midway finishes on the next run, counting what it moved before as moved", async () => {
    const dir = folder();
    const c = randomUUID();
    const day = "2026-12-12";
    const imgs = [image(c), image(c), image(c)];
    for (const img of imgs) {
      const p = storedImagePaths(dir, img);
      for (const path of [p.full, p.phone!, p.small]) put(path);
    }
    // The first run moved the first image's files and half the second's, then stopped.
    const [a, b] = [storedImagePaths(dir, imgs[0]!), storedImagePaths(dir, imgs[1]!)];
    const [aTo, bTo] = [trashedImagePaths(dir, day, imgs[0]!), trashedImagePaths(dir, day, imgs[1]!)];
    await moveFile(a.full, aTo.full, new Date());
    await moveFile(a.phone!, aTo.phone!, new Date());
    await moveFile(a.small, aTo.small, new Date());
    await moveFile(b.full, bTo.full, new Date());
    // The folder's move after the campaign's deletion then finds part of it in the day already.
    assert.equal(await moveFolder(campaignFolder(dir, c), trashedCampaignFolder(dir, day, c), new Date()), 5);
    for (const img of imgs) {
      const to = trashedImagePaths(dir, day, img);
      for (const path of [to.full, to.phone!, to.small]) assert.ok(existsSync(path), path);
    }
    assert.ok(!existsSync(campaignFolder(dir, c)));
  });

  describe("a rename that meets ENOENT", () => {
    /**
     * The real calls, each logged, with `before(n)` run ahead of the nth
     * rename: the early emptying removing the target's folder, or another
     * mover taking the source, between the folder's making and the rename.
     */
    function racing(before: (n: number, from: string, to: string) => void): { fs: MoveFs; calls: string[] } {
      const calls: string[] = [];
      let renames = 0;
      return {
        calls,
        fs: {
          mkdir: (async (p: string, o: unknown) => {
            calls.push("mkdir");
            return mkdir(p, o as Parameters<typeof mkdir>[1]);
          }) as typeof mkdir,
          rename: (async (from: string, to: string) => {
            calls.push("rename");
            before(renames++, from, to);
            return rename(from, to);
          }) as typeof rename,
          lstat: (async (p: string) => {
            calls.push("lstat");
            return lstat(p);
          }) as typeof lstat,
        },
      };
    }
    const emptied = (n: number, from: string, to: string, times = 1) => {
      if (n < times) rmSync(dirname(to), { recursive: true });
    };

    test("a file whose target folder went makes it again and moves, and one taken meanwhile counts as moved", async () => {
      const dir = folder();
      const from = put(join(dir, "campaigns", "a", "f"), "first");
      const to = join(dir, "trash", "2026-12-12", "campaigns", "a", "f");
      const raced = racing(emptied);
      assert.equal(await moveFile(from, to, new Date(), raced.fs), true, "the source was still in place");
      assert.deepEqual(raced.calls, ["mkdir", "rename", "lstat", "mkdir", "rename"]);
      assert.equal(readFileSync(to, "utf8"), "first");
      assert.ok(!existsSync(from), "and it left its place");

      const gone = put(join(dir, "campaigns", "a", "g"));
      const taken = racing((n, source) => unlinkSync(source));
      assert.equal(await moveFile(gone, join(dir, "trash", "2026-12-12", "campaigns", "a", "g"), new Date(), taken.fs), false);
      assert.deepEqual(taken.calls, ["mkdir", "rename", "lstat"], "a source gone is the one ENOENT read as moved");
    });

    test("a second ENOENT throws, so the mover keeps its rows, and the file stays in place", async () => {
      const dir = folder();
      const from = put(join(dir, "campaigns", "a", "f"));
      const to = join(dir, "trash", "2026-12-12", "campaigns", "a", "f");
      const raced = racing((n, source, target) => emptied(n, source, target, 2));
      await assert.rejects(moveFile(from, to, new Date(), raced.fs), (err: NodeJS.ErrnoException) => err.code === "ENOENT");
      assert.deepEqual(raced.calls, ["mkdir", "rename", "lstat", "mkdir", "rename"]);
      assert.ok(existsSync(from));
    });

    test("a folder above the target's that went while the target's was made is made once more, and a second ENOENT throws with the file in place (M4B5-OPUS-8)", async () => {
      const dir = folder();
      // mkdir's own calls, the first `times` of them failing as a recursive mkdir does when a folder it made goes before the next level.
      const failing = (times: number): { fs: MoveFs; calls: string[] } => {
        const calls: string[] = [];
        let made = 0;
        return {
          calls,
          fs: {
            mkdir: (async (p: string, o: unknown) => {
              calls.push("mkdir");
              if (made++ < times) throw Object.assign(new Error("a folder above went"), { code: "ENOENT" });
              return mkdir(p, o as Parameters<typeof mkdir>[1]);
            }) as typeof mkdir,
            rename: (async (from: string, to: string) => {
              calls.push("rename");
              return rename(from, to);
            }) as typeof rename,
            lstat: (async (p: string) => {
              calls.push("lstat");
              return lstat(p);
            }) as typeof lstat,
          },
        };
      };
      const from = put(join(dir, "campaigns", "a", "f"), "first");
      const to = join(dir, "trash", "2026-12-12", "campaigns", "a", "f");
      const once = failing(1);
      assert.equal(await moveFile(from, to, new Date(), once.fs), true);
      assert.deepEqual(once.calls, ["mkdir", "mkdir", "rename"]);
      assert.equal(readFileSync(to, "utf8"), "first");

      const other = put(join(dir, "campaigns", "a", "g"));
      const twice = failing(2);
      await assert.rejects(moveFile(other, join(dir, "trash", "2026-12-12", "campaigns", "a", "g"), new Date(), twice.fs), (err: NodeJS.ErrnoException) => err.code === "ENOENT");
      assert.deepEqual(twice.calls, ["mkdir", "mkdir"]);
      assert.ok(existsSync(other));
    });

    test("a campaign's folder whose target folder went makes it again and moves whole, and one taken meanwhile counts for nothing", async () => {
      const dir = folder();
      const c = randomUUID();
      const one = image(c);
      const p = storedImagePaths(dir, one);
      for (const path of [p.full, p.phone!, p.small]) put(path);
      const day = "2026-12-12";
      const raced = racing(emptied);
      assert.equal(await moveFolder(campaignFolder(dir, c), trashedCampaignFolder(dir, day, c), new Date(), raced.fs), 3);
      assert.deepEqual(raced.calls, ["mkdir", "rename", "lstat", "mkdir", "rename"]);
      const to = trashedImagePaths(dir, day, one);
      assert.ok([to.full, to.phone!, to.small].every((path) => existsSync(path)));
      assert.ok(!existsSync(campaignFolder(dir, c)));

      const d = randomUUID();
      put(storedImagePaths(dir, image(d)).full);
      const taken = racing((n, source) => rmSync(source, { recursive: true }));
      assert.equal(await moveFolder(campaignFolder(dir, d), trashedCampaignFolder(dir, day, d), new Date(), taken.fs), 0);
      assert.deepEqual(taken.calls, ["mkdir", "rename", "lstat"]);

      const e = randomUUID();
      put(storedImagePaths(dir, image(e)).full);
      const twice = racing((n, source, target) => emptied(n, source, target, 2));
      await assert.rejects(moveFolder(campaignFolder(dir, e), trashedCampaignFolder(dir, day, e), new Date(), twice.fs), (err: NodeJS.ErrnoException) => err.code === "ENOENT");
      assert.ok(existsSync(campaignFolder(dir, e)), "a second ENOENT throws and leaves the folder in place");
    });
  });
});
