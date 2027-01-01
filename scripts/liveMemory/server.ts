import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import v8 from "node:v8";
import pg from "pg";
import sharp from "sharp";
import { yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import type * as Y from "yjs";
import { sha256, randomToken } from "#core/server/tokens.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { SEND_BUFFER } from "#shared/live/limits.ts";
import { buildApp } from "#server/app.ts";
import { loadConfig } from "#server/config.ts";
import { getPool, startDatabase } from "#server/db.ts";
import { Decoder } from "#server/images/decode.ts";
import { CGROUP_DIR, residentGate, unreclaimable } from "#server/images/gate.ts";
import { deliver, queue, type Outlet } from "#server/live/deliver.ts";
import { liveOf } from "#server/live/socket.ts";
import { body, build, decode, denseAtBound, densestDmPage, type Built } from "./shapes.ts";

/**
 * The full-load memory run's server (docs/design/m5-coediting.md, section
 * 7 and Appendix F, D-261222-33, D-261222-43, D-261222-44): the real app,
 * booted as server/main.ts boots it, with a control port the run's driver
 * (scripts/liveMemory/drive.ts) asks to measure the shapes, read 600 MiB
 * of files and decode, seed accounts, queue outbound bytes to its sockets
 * and fill the heap's rows. It runs in the app's Linux image under the
 * image's heap flags, in a 1,024 MiB container, and samples the heap and
 * the container's memory the kernel cannot reclaim every 100 ms.
 *
 * Milestone 5a's first commit holds no rooms, places, joins or holds yet,
 * so the heap's rows are filled by the run itself with what they will
 * hold: decoded documents of each shape counted by the estimate, guard
 * records, parsed waiting frames, joined pieces and hold records. Commit 4
 * runs it again against the real ones.
 *
 * `SCALE` below 1 shrinks every count, for the small run on a laptop that
 * checks the script works: never the full run there.
 */

const MIB = 1024 * 1024;
const KIB = 1024;
const SCALE = Number(process.env.LIVE_MEMORY_SCALE ?? "1");
const CONTROL_PORT = Number(process.env.CONTROL_PORT ?? "3001");
const FILE_DIR = process.env.FILE_DIR ?? path.join(tmpdir(), "live-memory-files");

const config = loadConfig();
// The run starts as the server's boot does, so the locks a start holds count in its connections.
const lock = await startDatabase(config, { warn: () => undefined }, { onLost: () => process.exit(1) });
const pool = getPool(config);
const owner = new pg.Pool({ connectionString: config.DATABASE_URL, max: 4 });
// Lines at warn and above only: the run's own counts are what it reports.
const app = await buildApp({ config, pool, dist: null, log: { write: (line: string) => (JSON.parse(line).level >= 40 ? process.stdout.write(line) : undefined) } });
// A JSON answer as large as a page's, for the slow readers.
const BIG = JSON.stringify({ text: "x".repeat(MIB - 12) });
app.get("/probe/big", async (_req, reply) => reply.type("application/json").send(BIG));
await app.listen({ port: config.PORT, host: config.HOST });

const gc = () => (globalThis as { gc?: () => void }).gc?.();

// ------------------------------------------------------------ sampling

const heapLimit = v8.getHeapStatistics().heap_size_limit;
/** `live` is the heap after a full collection, the budget's own measure: garbage is the margin's. */
const peaks = { heap: 0, live: 0, rss: 0, unreclaimable: 0, current: 0, external: 0, sock: 0 };

const STAT_FIELDS = ["anon", "file", "kernel", "sock", "shmem", "active_file", "inactive_file", "slab_reclaimable", "slab_unreclaimable"];

async function cgroup(): Promise<{ current: number; stat: Record<string, number> } | null> {
  try {
    const [current, stat] = await Promise.all([readFile(`${CGROUP_DIR}/memory.current`, "utf8"), readFile(`${CGROUP_DIR}/memory.stat`, "utf8")]);
    const fields: Record<string, number> = {};
    for (const line of stat.split("\n")) {
      const [name, value] = line.trim().split(/\s+/);
      if (name && STAT_FIELDS.includes(name)) fields[name] = Number(value);
    }
    return { current: Number(current.trim()), stat: fields };
  } catch {
    return null;
  }
}

type Sample = { heap: number; young: number; rss: number; external: number; arrayBuffers: number; unreclaimable: number | null; current: number | null; stat: Record<string, number> | null };

async function sample(collect = false): Promise<Sample> {
  if (collect) gc();
  const heap = v8.getHeapStatistics().used_heap_size;
  const young = v8.getHeapSpaceStatistics().find((s) => s.space_name === "new_space")?.space_used_size ?? 0;
  const { rss, external, arrayBuffers } = process.memoryUsage();
  const [u, c] = await Promise.all([unreclaimable(), cgroup()]);
  peaks.heap = Math.max(peaks.heap, heap);
  if (collect) peaks.live = Math.max(peaks.live, heap);
  peaks.rss = Math.max(peaks.rss, rss);
  peaks.external = Math.max(peaks.external, external);
  if (u !== null) peaks.unreclaimable = Math.max(peaks.unreclaimable, u);
  if (c !== null) {
    peaks.current = Math.max(peaks.current, c.current);
    peaks.sock = Math.max(peaks.sock, c.stat.sock ?? 0);
  }
  return { heap, young, rss, external, arrayBuffers, unreclaimable: u, current: c?.current ?? null, stat: c?.stat ?? null };
}
setInterval(() => void sample(), 100).unref();

/** Lets the server's own sockets and timers run between steps of a long fill, so a heartbeat never finds a pong unread. */
const yieldTurn = () => new Promise((resolve) => setImmediate(resolve));

// ------------------------------------------------------------ the shapes

/** Each shape's estimate against the heap a decoded copy takes, at rest, after a full collection. */
async function shapes(): Promise<Array<Record<string, unknown>>> {
  const full = Math.floor(256 * KIB * SCALE);
  const built: Built[] = [
    build("ordinary paragraphs", body("ordinary", full)),
    build("long ASCII runs", body("longAscii", full)),
    build("runs with one wide character", body("oneWide", full)),
    build("CJK", body("cjk", full)),
    build("a full page of few long paragraphs", body("fewLong", full)),
    { ...denseAtBound(full, 3), shape: "one-letter runs between hard breaks, at its bound" },
  ];
  const rows = [];
  for (const b of built) {
    // A first decode compiles code no copy holds, and the engine optimizes
    // the decoder in whichever round its calls reach the count, so one round
    // can carry kilobytes a copy that are no copy's. The median of five
    // rounds after a decode left out is the copy's own heap.
    decode(b.state);
    const held: Y.Doc[] = [];
    const rounds: number[] = [];
    for (let round = 0; round < 5; round++) {
      held.length = 0;
      gc();
      const before = v8.getHeapStatistics().used_heap_size;
      for (let i = 0; i < 8; i++) held.push(decode(b.state));
      gc();
      rounds.push(Math.round((v8.getHeapStatistics().used_heap_size - before) / held.length));
    }
    held.length = 0;
    const measured = [...rounds].sort((x, y) => x - y)[2]!;
    rows.push({ shape: b.shape, jsonBytes: b.jsonBytes, stateBytes: b.state.length, structs: b.structs, estimate: b.estimate, measured, rounds, ratio: Number((measured / b.estimate).toFixed(3)) });
  }
  return rows;
}

// ------------------------------------------------------------ files and a decode

/** Writes and reads 600 MiB of files, then decodes an image through the gate, as a server after image traffic would, then two large ones in a row. */
async function filesThenDecode(): Promise<Record<string, unknown>> {
  await mkdir(FILE_DIR, { recursive: true });
  const before = await sample();
  const chunk = randomBytes(MIB);
  const files = Math.round(600 * SCALE);
  for (let i = 0; i < files; i += 50) {
    const name = path.join(FILE_DIR, `f${i}`);
    const parts: Buffer[] = [];
    for (let j = 0; j < Math.min(50, files - i); j++) parts.push(chunk);
    await writeFile(name, Buffer.concat(parts));
  }
  let read = 0;
  for (let i = 0; i < files; i += 50) {
    for await (const part of createReadStream(path.join(FILE_DIR, `f${i}`))) read += (part as Buffer).length;
  }
  const afterReads = await sample();
  const tmp = path.join(FILE_DIR, "tmp");
  await mkdir(tmp, { recursive: true });
  const input = path.join(tmp, "input.png");
  await writeFile(input, await sharp({ create: { width: 1200, height: 800, channels: 3, background: { r: 40, g: 90, b: 60 } } }).png().toBuffer());
  const decoder = new Decoder();
  let decoded: string;
  try {
    const out = await decoder.decode(input, tmp);
    decoded = `${out.format} ${out.width}x${out.height}`;
  } catch (err) {
    decoded = `refused: ${(err as Error).message}`;
  } finally {
    await decoder.close();
  }
  const large = await twoLargeDecodes(tmp);
  await rm(FILE_DIR, { recursive: true, force: true });
  return { readBytes: read, before, afterReads, decoded, large };
}

/**
 * The passing picture whose decode peaked highest in the app's image, 439
 * MiB: an interlaced 16-bit RGBA PNG at 10,240 by 2,560 px, its whole copy
 * 200 MiB (docs/design/m4b-images.md, Appendix A). libvips holds a whole
 * interlaced image to write one, so a process of its own writes it and
 * exits, and the memory the gate reads next is the server's own.
 */
function largePicture(file: string): Promise<void> {
  const write = "const { default: sharp } = await import(process.argv[1]); await sharp({ create: { width: 10240, height: 2560, channels: 4, background: { r: 180, g: 60, b: 30, alpha: 0.5 } } }).toColourspace('rgb16').png({ progressive: true, compressionLevel: 9 }).toFile(process.argv[2]);";
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["--input-type=module", "-e", write, import.meta.resolve("sharp"), file], (err) => (err ? reject(err) : resolve()));
  });
}

/**
 * Two of those decoded in a row by one decoder, as a busy server meets
 * them. The first one's child ends once it answers, and its job waits for
 * that exit, so what its peak left is gone before the second reads the
 * gate and the container is back near rest (D-261225-4). Each read of the
 * gate is kept with the container's memory read just before it.
 */
async function twoLargeDecodes(tmp: string): Promise<{ decoded: string[]; beforeFirst: number | null; afterFirst: number | null; reads: Array<{ unreclaimable: number | null; refused: boolean }> }> {
  const input = path.join(tmp, "large.png");
  await largePicture(input);
  /** The container's memory the kernel cannot reclaim before the first decode, the process that wrote the picture gone. */
  const beforeFirst = await unreclaimable();
  const gate = residentGate();
  const reads: Array<{ unreclaimable: number | null; refused: boolean }> = [];
  const decoder = new Decoder({
    gate: async () => {
      const read = { unreclaimable: await unreclaimable(), refused: true };
      reads.push(read);
      await gate();
      read.refused = false;
    },
  });
  const decoded: string[] = [];
  /** The container's memory the kernel cannot reclaim once the first decode is answered and its child gone. */
  let afterFirst: number | null = null;
  try {
    for (let i = 0; i < 2; i++) {
      try {
        const out = await decoder.decode(input, tmp);
        decoded.push(`${out.format} ${out.width}x${out.height}`);
      } catch (err) {
        decoded.push(`refused: ${(err as Error).message}`);
      }
      if (i === 0) afterFirst = await unreclaimable();
    }
  } finally {
    await decoder.close();
  }
  return { decoded, beforeFirst, afterFirst, reads };
}

// ------------------------------------------------------------ accounts

/** `count` accounts, each with a session, as members of campaigns of 50, made as the owner. */
async function seed(count: number): Promise<Array<{ session: string; token: string; campaign: string; account: string }>> {
  const out = [];
  let campaign = "";
  for (let i = 0; i < count; i++) {
    if (i % 50 === 0) {
      campaign = randomUUID();
      await owner.query("insert into campaigns (id, name) values ($1, $2)", [campaign, `Memory run ${i / 50}`]);
    }
    const account = randomUUID();
    await owner.query("insert into users (id, email, display_name, password_hash) values ($1, $2, $3, 'not-a-hash')", [account, `${account}@example.com`, `Member ${i}`]);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [campaign, account, i % 50 === 0 ? "dm" : "player"]);
    const session = randomUUID();
    const token = randomToken();
    await owner.query("insert into auth_sessions (id, user_id, token_hash, device_label, expires_at) values ($1, $2, $3, 'Memory run', now() + interval '1 day')", [session, account, sha256(token)]);
    out.push({ session, token, campaign, account });
  }
  return out;
}

// ------------------------------------------------------------ outbound bytes

/**
 * Queued outbound bytes through the send buffer's own counts, to the
 * server's cap, with every peer stopped reading: each socket topped up to
 * its account's floor, 128 KiB still waiting in the process once the
 * kernel's buffers for it are full, then three sockets filling all that
 * is kept above the floors, 64 MiB counted in all. Each relay is 16 KiB,
 * sent as a frame with a 4-byte header, and counted with the fixed cost
 * of a queued message. Whole relays leave each floor and the room above
 * the floors short of their bound by less than a relay, so a last, shorter
 * relay fills each to its bound exactly, and the cap the run checks is
 * the one the counts reach.
 */
async function queueOutbound(): Promise<Record<string, unknown>> {
  const live = liveOf(app);
  const sockets = [...live.sockets];
  const relay = Buffer.alloc(16 * KIB, 0x61);
  const counted = relay.length + SEND_BUFFER.perMessage;
  const log = { warn: (f: Record<string, unknown>, m: string) => console.log(JSON.stringify({ ...f, msg: m })) };
  const sent = new Map<Outlet, number>();
  /** Queues a relay of `bytes`, counts its frame, header and all, as sent, and says whether it was queued. */
  const send = (s: Outlet, bytes = relay.length) => {
    const queued = queue(s, Buffer.alloc(bytes, 0x61), live.buffers, log);
    if (queued) sent.set(s, (sent.get(s) ?? 0) + bytes + (bytes < 126 ? 2 : 4));
    return queued;
  };
  /**
   * Fills `room()` with whole relays, a round of sockets at a time, then
   * one shorter relay, so less than a message's fixed cost is left. Stops
   * at a relay the counts refuse, which the gates report. Answers how many
   * it sent.
   */
  const fill = (to: Outlet[], room: () => number) => {
    let added = 0;
    while (room() >= counted) {
      if (!send(to[added % to.length]!)) return added;
      added++;
    }
    const rest = room() - SEND_BUFFER.perMessage;
    if (rest > 0 && send(to[added % to.length]!, rest)) added++;
    return added;
  };
  // The kernel takes what its buffers hold a moment after each send, so the floors are topped up until it takes no more.
  for (let round = 0; round < 50; round++) {
    let added = 0;
    for (const s of sockets) added += fill([s], () => SEND_BUFFER.floor - s.queued);
    if (added === 0 && round > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const deep = sockets.slice(0, 3);
  fill(deep, () => live.buffers.aboveFloorCap - live.buffers.aboveFloors);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  // What left the process for each socket and is not in ws's buffer waits in the kernel, at either end of the connection.
  const inKernel = sockets.map((s) => (sent.get(s) ?? 0) - s.ws.bufferedAmount);
  const [wmem, rmem] = await Promise.all([readFile("/proc/sys/net/ipv4/tcp_wmem", "utf8").catch(() => ""), readFile("/proc/sys/net/ipv4/tcp_rmem", "utf8").catch(() => "")]);
  return {
    sockets: sockets.length,
    total: live.buffers.total,
    aboveFloors: live.buffers.aboveFloors,
    closedForOverload: sockets.filter((s) => s.settled).length,
    inKernelMax: Math.max(0, ...inKernel),
    inKernelMean: inKernel.length === 0 ? 0 : Math.round(inKernel.reduce((x, y) => x + y, 0) / inKernel.length),
    kernel: deep.map((s) => ({ sent: sent.get(s) ?? 0, waiting: s.ws.bufferedAmount, inKernel: (sent.get(s) ?? 0) - s.ws.bufferedAmount })),
    tcp_wmem: wmem.trim(),
    tcp_rmem: rmem.trim(),
  };
}

/**
 * The same cap reached with the smallest message, a 12-byte `pong`, so
 * the fixed cost counted with each queued message is checked against what
 * it holds (M5A1-OPUS-17, D-261223-121). Every peer has stopped reading.
 * Each socket's kernel buffers are filled first with 16 KiB relays, so
 * what follows stays in the process, then pongs top each socket up to its
 * account's floor, and three sockets fill what is kept above the floors.
 * It answers what the pongs hold after a collection, heap and buffers
 * outside it, beside what they were counted.
 */
async function queueSmall(): Promise<Record<string, unknown>> {
  const live = liveOf(app);
  const sockets = [...live.sockets];
  const relay = Buffer.alloc(16 * KIB, 0x61);
  const log = { warn: (f: Record<string, unknown>, m: string) => console.log(JSON.stringify({ ...f, msg: m })) };
  // A relay that stays counted is one the kernel could not take whole: that socket's buffers are full.
  for (let round = 0; round < 50; round++) {
    const open = sockets.filter((s) => s.queued === 0 && !s.settled);
    if (open.length === 0) break;
    for (const s of open) queue(s, Buffer.from(relay), live.buffers, log);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  const usage = () => {
    gc();
    gc();
    const m = process.memoryUsage();
    return m.heapUsed + m.external;
  };
  const before = usage();
  const countedBefore = live.buffers.total;
  const each = Buffer.byteLength(JSON.stringify({ t: "pong" })) + SEND_BUFFER.perMessage;
  let messages = 0;
  const send = (s: Outlet) => {
    if (deliver(s, { t: "pong" }, live.buffers, log)) messages++;
  };
  for (const s of sockets) while (!s.closing && s.queued + each <= SEND_BUFFER.floor) send(s);
  const deep = sockets.slice(0, 3);
  for (let i = 0; live.buffers.aboveFloors + each <= live.buffers.aboveFloorCap && i < 1_000_000; i++) send(deep[i % deep.length]!);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const held = usage() - before;
  const counted = live.buffers.total - countedBefore;
  return {
    messages,
    countedBytes: counted,
    heldBytes: held,
    countedPerMessage: each,
    heldPerMessage: messages === 0 ? 0 : Math.round(held / messages),
    total: live.buffers.total,
    closedForOverload: sockets.filter((s) => s.settled).length,
  };
}

// ------------------------------------------------------------ the heap's rows

let ballast: unknown[] = [];

function room(state: Uint8Array): { doc: Y.Doc; records: Int32Array } {
  // 128 KiB of the guard's records beside each room's documents.
  return { doc: decode(state), records: new Int32Array(32 * KIB) };
}

/** A body of `shape` whose room, with its records, fits a floor of 512 KiB by the estimate. */
function floorState(make: (bytes: number) => Built): Built {
  let bytes = Math.floor(200 * KIB);
  for (;;) {
    const built = make(bytes);
    if (built.estimate + 128 * KIB <= 512 * KIB) return built;
    bytes = Math.floor(bytes * 0.85);
  }
}

const textShapes = [
  (bytes: number) => build("longAscii", body("longAscii", bytes)),
  (bytes: number) => build("oneWide", body("oneWide", bytes)),
  (bytes: number) => build("cjk", body("cjk", bytes)),
  (bytes: number) => build("fewLong", body("fewLong", bytes)),
  (bytes: number) => build("ordinary", body("ordinary", bytes)),
];

type Prepared = { floors: Built[]; workspace: Built[]; shares: Built[] };
const prepared: Partial<Record<"dense" | "text", Prepared>> = {};

/**
 * The states each variant's rows decode, built ahead: growing the dense
 * shape to its bound takes seconds of one core, which the fill itself
 * must not spend while the run's sockets wait.
 */
function prepare(variant: "dense" | "text"): Record<string, unknown> {
  const started = performance.now();
  if (variant === "dense") {
    const dmPage = densestDmPage(SCALE);
    prepared.dense = { floors: [floorState((bytes) => denseAtBound(Math.floor(bytes / 3), 5))], workspace: dmPage, shares: dmPage };
  } else {
    const full = textShapes.map((make) => make(Math.floor(256 * KIB * SCALE)));
    prepared.text = { floors: textShapes.map(floorState), workspace: full, shares: full };
  }
  const p = prepared[variant]!;
  const summary = (list: Built[]) => list.slice(0, 6).map((b) => ({ shape: b.shape, structs: b.structs, stateBytes: b.state.length, estimate: b.estimate }));
  return { variant, ms: Math.round(performance.now() - started), floors: summary(p.floors), workspace: { documents: p.workspace.length, estimate: p.workspace.reduce((n, b) => n + b.estimate, 0), first: summary(p.workspace.slice(0, 1)) } };
}

/**
 * Fills every row of the heap budget with what it will hold, by the
 * estimate: waiting input, joins, route holds, 400 floors, the 32 places
 * and the shares above the floors, with `variant`'s shapes, then answers
 * each row's estimate and the heap after a full collection.
 */
async function fill(variant: "dense" | "text"): Promise<Record<string, unknown>> {
  const p = prepared[variant];
  if (!p) throw new Error(`prepare ${variant} first`);
  const started = performance.now();
  const rows: Record<string, number> = {};
  const add = (row: string, estimate: number, value: unknown) => {
    rows[row] = (rows[row] ?? 0) + estimate;
    ballast.push(value);
  };
  // Waiting input: 64 MiB of edit frames, held parsed, each its own strings.
  const update = randomBytes(12 * KIB).toString("base64");
  const frame = JSON.stringify({ t: "edit", page: randomUUID(), n: 1, m: 1, seen: 0, parts: { body: { history: randomUUID(), update } } });
  for (let n = 0; n < (64 * MIB * SCALE) / frame.length; n++) {
    add("waiting input", frame.length, JSON.parse(frame.replace('"n":1', `"n":${n}`)));
    if (n % 500 === 0) await yieldTurn();
  }
  // Joins: 32 MiB of slices of 48 KiB and one 8 MiB edit, joined and parsed.
  for (let n = 0; n < (32 * MIB * SCALE) / (48 * KIB); n++) add("joins", 48 * KIB, randomBytes(36 * KIB).toString("base64"));
  const joined = `{"t":"edit","parts":{"body":{"update":"${randomBytes(Math.floor(6 * MIB * SCALE)).toString("base64")}"}}}`;
  add("joins", joined.length * 2, [joined, JSON.parse(joined)]);
  await yieldTurn();
  // Route holds: 1,024 records of 16 KiB.
  for (let n = 0; n < 1024 * SCALE; n++) add("route holds", 16 * KIB, { page: randomUUID(), readers: Array.from({ length: 200 }, () => randomUUID()), n });
  await yieldTurn();
  // Floors: 400 rooms alone, each 512 KiB at most by the estimate.
  for (let n = 0; n < 400 * SCALE; n++) {
    const s = p.floors[n % p.floors.length]!;
    add("floors", s.estimate + 128 * KIB, room(s.state));
    if (n % 20 === 0) await yieldTurn();
  }
  // Places: every scratch, conversion and encode, up to 98.875 MiB, a body's conversion charged at its estimate again.
  // The largest workspace first, the DM page's documents scratched and its body converted, then whatever else still fits.
  const placesCap = 98.875 * MIB * SCALE;
  for (let pass = 0, added = true; added; pass++) {
    added = false;
    for (const [i, s] of p.workspace.entries()) {
      const convert = pass === 0 && i === 0;
      const cost = s.estimate * (convert ? 2 : 1) + (convert ? 64 * KIB : 0);
      if ((rows.places ?? 0) + cost > placesCap) continue;
      const doc = decode(s.state);
      const converted = convert ? yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment("prosemirror"), editorSchema).toJSON() : null;
      add("places", cost, { doc, converted });
      added = true;
      if (i % 20 === 0) await yieldTurn();
    }
  }
  // Above the floors: 72 MiB for DM pages and 30 MiB kept for owner pages, 102 MiB in all.
  const sharesCap = 102 * MIB * SCALE;
  if (variant === "dense") {
    // The densest DM page at its bound, its 101 documents and their records, then densest owner bodies while they fit.
    add("shares", p.shares.reduce((n, s) => n + s.estimate, 0) + 128 * KIB, { docs: p.shares.map((s) => decode(s.state)), records: new Int32Array(32 * KIB) });
    const owner = p.shares[0]!;
    while ((rows.shares ?? 0) + owner.estimate + 128 * KIB <= sharesCap) add("shares", owner.estimate + 128 * KIB, room(owner.state));
  } else {
    for (let i = 0; (rows.shares ?? 0) + p.shares[i % p.shares.length]!.estimate + 128 * KIB <= sharesCap; i++) {
      const s = p.shares[i % p.shares.length]!;
      add("shares", s.estimate + 128 * KIB, room(s.state));
      if (i % 20 === 0) await yieldTurn();
    }
  }
  const now = await sample(true);
  const mib = (n: number) => Number((n / MIB).toFixed(1));
  return { variant, ms: Math.round(performance.now() - started), rows: Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, mib(v)])), estimateMiB: mib(Object.values(rows).reduce((x, y) => x + y, 0)), after: now };
}

// ------------------------------------------------------------ control

const handlers: Record<string, (body: Record<string, unknown>) => Promise<unknown>> = {
  "/stats": async (b) => {
    const live = liveOf(app);
    return { ...(await sample(b.gc === true)), peaks, heapLimit, sockets: live.sockets.size, httpConnections: live.connections.size, answersWaiting: live.connections.waitingBytes, queued: live.buffers.total, aboveFloors: live.buffers.aboveFloors, receivedAbove: live.received.total };
  },
  "/shapes": async () => shapes(),
  "/files": async () => filesThenDecode(),
  "/prepare": async (b) => prepare(b.variant === "text" ? "text" : "dense"),
  "/seed": async (b) => seed(Number(b.count ?? 0)),
  "/queue": async () => queueOutbound(),
  "/queue-small": async () => queueSmall(),
  "/fill": async (b) => fill(b.variant === "text" ? "text" : "dense"),
  "/release": async () => {
    ballast = [];
    return sample(true);
  },
  "/reset-peaks": async () => {
    for (const key of Object.keys(peaks) as Array<keyof typeof peaks>) peaks[key] = 0;
    return sample();
  },
  "/stop": async () => {
    setTimeout(() => {
      void app.close().then(async () => {
        await pool.end();
        await owner.end();
        await lock.release();
        process.exit(0);
      });
    }, 100);
    return { stopping: true };
  },
};

http
  .createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      const handler = handlers[(req.url ?? "").split("?")[0]!];
      if (!handler) {
        res.writeHead(404).end();
        return;
      }
      handler(raw ? (JSON.parse(raw) as Record<string, unknown>) : {}).then(
        (answer) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer)),
        (err: unknown) => res.writeHead(500).end(JSON.stringify({ error: String((err as Error)?.stack ?? err) })),
      );
    });
  })
  .listen(CONTROL_PORT, "0.0.0.0", () => console.log(JSON.stringify({ msg: "memory run server ready", port: config.PORT, control: CONTROL_PORT, heapLimit, scale: SCALE })));
