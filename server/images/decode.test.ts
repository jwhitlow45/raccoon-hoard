import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { Decoder, startDecoder } from "./decode.ts";
import { ImageError } from "./errors.ts";
import { flat, noise } from "./testing.ts";

/*
 * The decoder child as it runs (docs/design/m4b-images.md, section 5.4,
 * section 12's Decoder row): an empty environment, a lower priority than
 * the server and, on Linux, the first place in line for the OOM killer,
 * and a child killed mid-job, one past its time, whose exit its answer
 * waits for, one that exits at start, which is not the image's fault, and
 * a kept one that ends idle, each answered with its code while the next
 * job runs on a new child, and every job in a child of its own. The random sequences of the same events are
 * server/images/decode.prop.test.ts's.
 */

const dir = mkdtempSync(join(tmpdir(), "hoard-decode-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const small = join(dir, "small.png");
writeFileSync(small, await flat(64, 48).png().toBuffer());
const big = join(dir, "big.jpg");
writeFileSync(big, await noise(6_000, 4_000).jpeg({ quality: 95 }).toBuffer());

/** A start that keeps each child it makes, so a test can kill one, and `sent` resolves once the first job is sent to a child. */
function kept(): { start: () => ChildProcess; children: ChildProcess[]; sent: Promise<void> } {
  const children: ChildProcess[] = [];
  let jobSent: () => void = () => undefined;
  const sent = new Promise<void>((resolve) => (jobSent = resolve));
  const start = () => {
    const child = startDecoder() as ChildProcess;
    const send = child.send.bind(child) as (message: unknown) => boolean;
    child.send = ((message: unknown) => {
      const queued = send(message);
      if (typeof message === "object" && message !== null && "input" in message) jobSent();
      return queued;
    }) as ChildProcess["send"];
    return children[children.push(child) - 1]!;
  };
  return { children, start, sent };
}

const noLeftovers = (tmp: string) => assert.deepEqual(readdirSync(tmp).filter((f) => /^(copy|full|phone)-/.test(f)), [], "no temporary file is left");

describe("the decoder child", () => {
  test("holds none of the server's environment, runs at a lower priority, and on Linux goes first at the memory limit", async (t) => {
    process.env.HOARD_CANARY_SECRET = "canary-secret-value";
    const decoder = new Decoder();
    try {
      const probe = await decoder.probe();
      // VIPSHOME is libvips's own, which it sets as it loads, and macOS adds one of its own to every process.
      assert.deepEqual(
        probe.env.filter((k) => k !== "VIPSHOME" && !k.startsWith("__CF")),
        [],
        `the child's environment: ${probe.env.join(", ")}`,
      );
      // Tests run under `nice` have a server as low as that already, so nothing shows whether the child lowered its own.
      if (getPriority() < 10) assert.ok(probe.niceness > getPriority(), `niceness ${probe.niceness} above the server's ${getPriority()}`);
      else t.diagnostic(`The child's lower priority was not checked: these tests run at ${getPriority()} already.`);
      assert.equal(probe.niceness, Math.max(10, getPriority()));
      if (process.platform === "linux") assert.equal(probe.oomScoreAdj, "1000");
    } finally {
      delete process.env.HOARD_CANARY_SECRET;
      await decoder.close();
    }
  });

  test("a child killed mid-job answers bad_image and logs its end, and the next job runs on a new child", async () => {
    const { start, children, sent } = kept();
    const ended: unknown[] = [];
    const decoder = new Decoder({ start, log: { warn: (fields, msg) => void ended.push([msg, fields]) } });
    try {
      const job = decoder.decode(big, dir);
      // Once the job is the child's, as a decoder flaw or the kernel would end it.
      await sent;
      children[0]!.kill("SIGKILL");
      await assert.rejects(job, (err: unknown) => err instanceof ImageError && err.status === 422 && err.code === "bad_image");
      assert.deepEqual(ended, [["image decoder ended", { code: null, signal: "SIGKILL" }]]);
      noLeftovers(dir);
      const next = await decoder.decode(small, dir);
      assert.equal(next.width, 64);
      assert.equal(children.length, 2, "a new child");
      rmSync(next.full.path);
    } finally {
      await decoder.close();
    }
  });

  test("a job past its time answers 503 busy with Retry-After 5, the child is killed, and the next job runs", async () => {
    // A child that settles and then never answers, as a decode stuck in a loop would.
    const hanger = join(dir, "hanger.mjs");
    writeFileSync(hanger, "process.send({ ready: true }); process.on('message', () => undefined);\n");
    const children: ChildProcess[] = [];
    let first = true;
    const decoder = new Decoder({
      jobMs: 150,
      start: () => {
        const child = first ? fork(hanger, [], { env: {}, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] }) : (startDecoder() as ChildProcess);
        first = false;
        return children[children.push(child) - 1]!;
      },
    });
    try {
      await assert.rejects(decoder.decode(small, dir), (err: unknown) => err instanceof ImageError && err.status === 503 && err.code === "busy" && err.retryAfter === 5);
      noLeftovers(dir);
      assert.equal(children[0]!.signalCode, "SIGKILL", "the stuck child is killed, and gone by the answer");
      decoder.jobMs = 30_000;
      const next = await decoder.decode(small, dir);
      assert.equal(next.height, 48);
      assert.equal(children.length, 2, "on a new child");
      rmSync(next.full.path);
    } finally {
      await decoder.close();
    }
  });

  test("a close during a job answers it 503 busy at once and leaves no file", async () => {
    const { start, sent } = kept();
    const decoder = new Decoder({ start });
    const job = decoder.decode(big, dir);
    await sent;
    const closed = performance.now();
    await decoder.close();
    await assert.rejects(job, (err: unknown) => err instanceof ImageError && err.status === 503 && err.code === "busy");
    // Well under the job's 30 seconds, which a job the close forgot would wait out.
    assert.ok(performance.now() - closed < 1_000, `${performance.now() - closed} ms`);
    noLeftovers(dir);
    await assert.rejects(decoder.decode(small, dir), (err: unknown) => err instanceof ImageError && err.code === "busy", "a closed decoder takes no job");
  });

  test("a child's own busy, sharp's timeout, answers 503 busy with Retry-After 5, and the next job runs on a new child", async () => {
    const busy = join(dir, "busy.mjs");
    // The first child answers busy, and every later one decodes.
    writeFileSync(busy, "process.send({ ready: true }); process.on('message', (m) => process.send(process.argv[2] === 'ok' ? { id: m.id, ok: true, format: 'png', width: 1, height: 1, fullBytes: 1, phoneBytes: null, still: false } : { id: m.id, ok: false, code: 'busy' }));\n");
    let started = 0;
    const decoder = new Decoder({
      start: () => {
        started++;
        return fork(busy, [started === 1 ? "busy" : "ok"], { env: {}, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
      },
    });
    try {
      await assert.rejects(decoder.decode(small, dir), (err: unknown) => err instanceof ImageError && err.status === 503 && err.code === "busy" && err.retryAfter === 5);
      noLeftovers(dir);
      assert.equal((await decoder.decode(small, dir)).width, 1);
      assert.equal(started, 2, "a refusal the child answered ends the child, as every answer does");
    } finally {
      await decoder.close();
    }
  });

  test("a child that exits at start answers 503 busy, since the image never reached it, and the next job starts a working one", async () => {
    const quitter = join(dir, "quitter.mjs");
    writeFileSync(quitter, "process.exit(3);\n");
    let first = true;
    const ended: unknown[] = [];
    const decoder = new Decoder({
      start: () => {
        if (!first) return startDecoder();
        first = false;
        return fork(quitter, [], { env: {}, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
      },
      log: { warn: (fields, msg) => void ended.push([msg, fields]) },
    });
    try {
      await assert.rejects(decoder.decode(small, dir), (err: unknown) => err instanceof ImageError && err.status === 503 && err.code === "busy");
      assert.deepEqual(ended, [["image decoder ended", { code: 3, signal: null }]]);
      const next = await decoder.decode(small, dir);
      assert.equal(next.width, 64);
      rmSync(next.full.path);
    } finally {
      await decoder.close();
    }
  });

  test("each job runs in a child of its own, ended once the job is answered, a refusal's too (D-261225-4)", async () => {
    const { start, children } = kept();
    const text = join(dir, "text.txt");
    writeFileSync(text, "just some text");
    const decoder = new Decoder({ start });
    try {
      rmSync((await decoder.decode(small, dir)).full.path);
      assert.equal(decoder.childAlive, false, "the child ends with its answer");
      await assert.rejects(decoder.decode(text, dir), (err: unknown) => err instanceof ImageError && err.code === "unsupported_type");
      assert.equal(decoder.childAlive, false);
      rmSync((await decoder.decode(small, dir)).full.path);
      assert.equal(children.length, 3, "each job started a child");
      await new Promise((r) => setTimeout(r, 200));
      for (const child of children) assert.ok(child.exitCode !== null || child.signalCode !== null, "every child exited");
    } finally {
      await decoder.close();
    }
  });

  test("a kept child, the probe's, idle past its time ends, and the next job starts a new one", async () => {
    const { start, children } = kept();
    const decoder = new Decoder({ start, idleMs: 100, keepChild: true });
    try {
      rmSync((await decoder.decode(small, dir)).full.path);
      assert.ok(decoder.childAlive);
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(decoder.childAlive, false);
      assert.ok(children[0]!.exitCode !== null || children[0]!.signalCode !== null, "the first child exited");
      rmSync((await decoder.decode(small, dir)).full.path);
      assert.equal(children.length, 2);
    } finally {
      await decoder.close();
    }
  });

  test("a decode answered while 7 wait: the eighth waits its turn and the ninth is refused busy", async () => {
    const decoder = new Decoder();
    try {
      const started = performance.now();
      const jobs = Array.from({ length: 8 }, () => decoder.decode(small, dir));
      await assert.rejects(decoder.decode(small, dir), (err: unknown) => err instanceof ImageError && err.status === 503 && err.retryAfter === 5);
      const done = await Promise.all(jobs);
      assert.equal(done.length, 8);
      for (const d of done) rmSync(d.full.path);
      assert.ok(performance.now() - started < 30_000);
    } finally {
      await decoder.close();
    }
  });
});
