import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { APP_DIR, checkDatabaseDisk, FREE_DISK_CACHE_MS, FREE_DISK_FLOOR, FreeDisk, hasFreeDisk, type DiskStats } from "./disk.ts";

/** The free-disk stop's reading of the database's disk (docs/design/m3-pages.md, section 7), with `statfs()` stubbed. */

const gib = (n: number): DiskStats => ({ bavail: n * 262_144, bsize: 4_096 });

describe("hasFreeDisk()", () => {
  test("is true from 2 GiB free, in blocks of any size, and bigint answers too", async () => {
    assert.equal(await hasFreeDisk("/db", FREE_DISK_FLOOR, async () => gib(2)), true);
    assert.equal(await hasFreeDisk("/db", FREE_DISK_FLOOR, async () => ({ bavail: 2_097_151, bsize: 1_024 })), false);
    assert.equal(await hasFreeDisk("/db", FREE_DISK_FLOOR, async () => ({ bavail: 524_288n, bsize: 4_096n })), true);
    assert.equal(await hasFreeDisk("/db", 0, async () => gib(0)), true);
  });
});

describe("FreeDisk", () => {
  test("reads DATABASE_DISK_DIR, or the app's own folder, once in 10 seconds", async () => {
    let now = 0;
    const asked: string[] = [];
    let stats = gib(3);
    const disk = new FreeDisk(
      "/var/lib/postgresql",
      async (dir) => {
        asked.push(dir);
        return stats;
      },
      () => now,
    );
    assert.equal(await disk.free(), true);
    stats = gib(1);
    now = FREE_DISK_CACHE_MS - 1;
    assert.equal(await disk.free(), true, "the reading still stands");
    now = FREE_DISK_CACHE_MS;
    assert.equal(await disk.free(), false);
    assert.deepEqual(asked, ["/var/lib/postgresql", "/var/lib/postgresql"]);
    const own: string[] = [];
    await new FreeDisk(undefined, async (dir) => {
      own.push(dir);
      return gib(3);
    }).free();
    assert.deepEqual(own, [APP_DIR]);
  });

  test("a reading that fails counts as a full disk and is not kept", async () => {
    let fail = true;
    const disk = new FreeDisk(
      "/db",
      async () => {
        if (fail) throw new Error("EACCES");
        return gib(3);
      },
      () => 0,
    );
    assert.equal(await disk.free(), false);
    fail = false;
    assert.equal(await disk.free(), true);
  });
});

describe("checkDatabaseDisk()", () => {
  test("stops the boot for a folder it cannot measure, and lets an unset one pass", () => {
    checkDatabaseDisk({});
    checkDatabaseDisk({ DATABASE_DISK_DIR: "/db" }, () => undefined);
    assert.throws(
      () =>
        checkDatabaseDisk({ DATABASE_DISK_DIR: "/nope" }, () => {
          throw new Error("ENOENT: no such file or directory");
        }),
      /^Error: DATABASE_DISK_DIR must be a folder on the database's disk that the server can read: ENOENT/,
    );
  });
});
