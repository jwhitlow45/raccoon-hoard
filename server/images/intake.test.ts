import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, mock, test } from "node:test";
import { ImageError } from "./errors.ts";
import { openIntakeFile, receiveToFile } from "./intake.ts";
import { instanceTmpDir } from "./paths.ts";
import { prepareImageDir, TMP_MAX_AGE_MS } from "./upload.ts";

/*
 * The intake's body and its temporary files (docs/design/m4b-images.md,
 * sections 1 and 5.2, section 12's Intake row): a body counted and hashed
 * as it streams, cut off past its size, its deadline or its rate after the
 * grace, or when it ends early, the intake's folder made again and its
 * exclusive open retried once on ENOENT, and a start that deletes only old
 * temporary files and empty folders. The route's own refusals are
 * server/http/images.itest.ts's.
 */

const dir = mkdtempSync(join(tmpdir(), "hoard-intake-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const fresh = () => join(dir, `body-${randomUUID()}`);

const limits = { maxBytes: 1_000, deadlineMs: 2_000, minBytesPerSec: 1_000, graceMs: 200, checkEveryMs: 20 };

describe("receiving a body", () => {
  test("a body is written whole, counted and hashed", async () => {
    const path = fresh();
    const source = new PassThrough();
    const done = receiveToFile(source, await openIntakeFile(path), limits);
    source.write(Buffer.alloc(300, 1));
    source.end(Buffer.alloc(200, 2));
    const got = await done;
    const bytes = Buffer.concat([Buffer.alloc(300, 1), Buffer.alloc(200, 2)]);
    assert.equal(got.size, 500);
    assert.deepEqual(got.sha256, createHash("sha256").update(bytes).digest());
    assert.deepEqual(readFileSync(path), bytes);
  });

  test("past its size it is too large, and the source is paused, not destroyed, so the refusal can be answered", async () => {
    const source = new PassThrough();
    const done = receiveToFile(source, await openIntakeFile(fresh()), limits);
    source.write(Buffer.alloc(1_001));
    await assert.rejects(done, (err: unknown) => err instanceof ImageError && err.status === 413 && err.code === "too_large");
    assert.equal(source.destroyed, false);
    assert.equal(source.isPaused(), true);
  });

  test("under its rate after the grace, or past its deadline, it is too slow", async () => {
    const trickle = new PassThrough();
    const slow = receiveToFile(trickle, await openIntakeFile(fresh()), limits);
    trickle.write(Buffer.alloc(10));
    await assert.rejects(slow, (err: unknown) => err instanceof ImageError && err.status === 408 && err.code === "too_slow");
    const steady = new PassThrough();
    const late = receiveToFile(steady, await openIntakeFile(fresh()), { ...limits, maxBytes: 1e9, minBytesPerSec: 1, deadlineMs: 300 });
    const timer = setInterval(() => steady.write(Buffer.alloc(100)), 20);
    try {
      await assert.rejects(late, (err: unknown) => err instanceof ImageError && err.code === "too_slow");
    } finally {
      clearInterval(timer);
    }
  });

  test("the clock of the day neither keeps a slow body nor ends a good one, however it is set meanwhile", async () => {
    const day = Date.now();
    let reads = 0;
    const clock = mock.method(Date, "now", () => day);
    const silent = new PassThrough();
    try {
      const late = receiveToFile(silent, await openIntakeFile(fresh()), { ...limits, minBytesPerSec: 0, deadlineMs: 300 });
      const waited = new Promise((_, reject) => setTimeout(() => reject(new Error("still waiting")), 2_000).unref());
      await assert.rejects(Promise.race([late, waited]), (err: unknown) => err instanceof ImageError && err.code === "too_slow", "a clock that stands still");
      clock.mock.mockImplementation(() => day + ++reads * 3_600_000);
      const source = new PassThrough();
      const done = receiveToFile(source, await openIntakeFile(fresh()), { ...limits, minBytesPerSec: 1 });
      source.write(Buffer.alloc(100));
      await new Promise((r) => setTimeout(r, 100));
      source.end(Buffer.alloc(100));
      assert.equal((await done).size, 200, "a clock set an hour ahead again and again");
    } finally {
      clock.mock.restore();
      silent.destroy();
    }
  });

  test("a body that ends before its end, or fails, is an aborted upload", async () => {
    const source = new PassThrough();
    const done = receiveToFile(source, await openIntakeFile(fresh()), limits);
    source.write(Buffer.alloc(10));
    source.destroy();
    await assert.rejects(done, (err: unknown) => err instanceof ImageError && err.status === 400 && err.code === "upload_aborted");
    const failing = new PassThrough();
    const failed = receiveToFile(failing, await openIntakeFile(fresh()), limits);
    failing.destroy(new Error("socket hang up"));
    await assert.rejects(failed, (err: unknown) => err instanceof ImageError && err.code === "upload_aborted");
  });

  test("a body already destroyed before its turn is an aborted upload at once, not at the rate check after the grace", async () => {
    const gone = new PassThrough();
    gone.destroy();
    await new Promise((r) => setImmediate(r));
    const started = performance.now();
    // A grace and a deadline far past the test's own time, so only the check of the source itself can answer.
    const done = receiveToFile(gone, await openIntakeFile(fresh()), { ...limits, graceMs: 5_000, deadlineMs: 5_000 });
    await assert.rejects(done, (err: unknown) => err instanceof ImageError && err.status === 400 && err.code === "upload_aborted");
    assert.ok(performance.now() - started < 1_000, `${performance.now() - started} ms`);
  });
});

describe("the intake's file", () => {
  test("its folder is made first, the open is exclusive, and an open that meets ENOENT is tried once more", async () => {
    const path = join(dir, "made", randomUUID(), "intake-1");
    await (await openIntakeFile(path)).close();
    assert.ok(existsSync(path));
    await assert.rejects(openIntakeFile(path), /EEXIST/);
    const calls: string[] = [];
    const enoent = () => Object.assign(new Error("gone"), { code: "ENOENT" });
    let opens = 0;
    const handle = await openIntakeFile(join(dir, "raced", "intake-2"), {
      mkdir: (async (p: string, o: unknown) => {
        calls.push("mkdir");
        return mkdir(p, o as Parameters<typeof mkdir>[1]);
      }) as typeof mkdir,
      open: (async (p: string, f: string, m: number) => {
        calls.push("open");
        if (opens++ === 0) throw enoent();
        return open(p, f, m);
      }) as typeof open,
    });
    await handle.close();
    assert.deepEqual(calls, ["mkdir", "open", "mkdir", "open"]);
    await assert.rejects(
      openIntakeFile(join(dir, "gone", "intake-3"), {
        mkdir: (async () => undefined) as typeof mkdir,
        open: (async () => {
          throw enoent();
        }) as typeof open,
      }),
      /gone/,
      "a second ENOENT is the server's own failure",
    );
  });
});

describe("a start's image folder", () => {
  test("makes its folders, deletes temporary files older than 24 hours one at a time and empty folders, and keeps the rest", async () => {
    const root = join(dir, "start");
    const other = randomUUID();
    const otherTmp = instanceTmpDir(root, other);
    const emptyTmp = instanceTmpDir(root, randomUUID());
    mkdirSync(otherTmp, { recursive: true });
    mkdirSync(emptyTmp, { recursive: true });
    const old = join(otherTmp, "intake-old");
    const young = join(otherTmp, "intake-young");
    const loose = join(root, "tmp", "stray-old");
    for (const p of [old, young, loose]) writeFileSync(p, "x");
    const longAgo = (Date.now() - TMP_MAX_AGE_MS - 60_000) / 1_000;
    utimesSync(old, longAgo, longAgo);
    utimesSync(loose, longAgo, longAgo);
    await prepareImageDir(root, randomUUID());
    for (const folder of ["campaigns", "tmp", "trash"]) assert.ok(existsSync(join(root, folder)), folder);
    assert.ok(!existsSync(old), "an old upload's file goes");
    assert.ok(!existsSync(loose));
    assert.ok(existsSync(young), "another instance's upload in flight stays whole");
    assert.ok(existsSync(otherTmp), "a folder that still holds a file stays");
    assert.ok(!existsSync(emptyTmp), "an empty folder goes");
  });

  test("a start racing another instance's first upload after a long idle leaves the upload whole (section 12's Cleanup row)", async () => {
    const root = join(dir, "race");
    const idle = randomUUID();
    // The idle instance's folder is empty, as every upload it took is long done, so another start removes it.
    await prepareImageDir(root, idle);
    const body = join(instanceTmpDir(root, idle), "intake-first");
    let starts = 0;
    // The other instance starts between the idle one making its folder again and opening its file in it.
    const handle = await openIntakeFile(body, {
      mkdir: (async (p: string, o: unknown) => {
        const made = await mkdir(p, o as Parameters<typeof mkdir>[1]);
        if (starts++ === 0) {
          await prepareImageDir(root, randomUUID());
          assert.ok(!existsSync(instanceTmpDir(root, idle)), "the start removed the empty folder");
        }
        return made;
      }) as typeof mkdir,
      open,
    });
    await handle.writeFile("the whole upload");
    await handle.close();
    await prepareImageDir(root, randomUUID());
    assert.equal(readFileSync(body, "utf8"), "the whole upload", "and a later start leaves the young file whole");
  });

  test("a folder the server cannot write stops the start with words naming the setting", { skip: process.getuid?.() === 0 }, async () => {
    const locked = join(dir, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    try {
      await assert.rejects(prepareImageDir(join(locked, "images"), randomUUID()), /IMAGE_DIR must be a folder the server can write/);
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});
