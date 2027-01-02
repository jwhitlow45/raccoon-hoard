import { randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import net from "node:net";
import WebSocket from "ws";
import { CLOSE, LIVE_VERSION, livePath, MAX_FRAME_BYTES, RECEIVED_ACROSS, RECEIVED_BYTES, SOCKET_CAPS } from "#shared/live/limits.ts";

/**
 * The full-load memory run's driver (docs/design/m5-coediting.md, section 7
 * and Appendix F): it drives scripts/liveMemory/server.ts from another
 * container, as members' browsers and the proxy would, and checks the
 * budget's gates. It opens 400 sockets, one an account and 16 an address,
 * timing each upgrade and measuring a socket's memory, finds the 401st
 * refused, stops reading on every socket while the server queues bytes to
 * them, holds the HTTP cap's 64 connections open with 9 of them slow
 * readers, and fills the heap's rows with the dense shapes, then with the
 * text shapes. It fills the same queued bytes with the smallest message
 * and checks they hold no more than they were counted. Last, every socket in turn holds the most received bytes it can
 * short of its bound, a network read of whole messages that ends in the
 * start of a frame, then more of that frame, until the cap across the server
 * cuts the sockets past it, and a socket that closes frees what it held. It prints its numbers as JSON,
 * writes a summary for the CI run's page, and exits 1 when a gate fails.
 *
 * `SOCKETS` below 400 is for the small run on a laptop that checks the
 * script works, which skips the gates only a Linux container can meet.
 */

const MIB = 1024 * 1024;
const KIB = 1024;
const APP = process.env.APP_URL ?? "http://127.0.0.1:3000";
const CONTROL = process.env.CONTROL_URL ?? "http://127.0.0.1:3001";
const ORIGIN = process.env.PUBLIC_ORIGIN ?? "https://hoard.example.com";
const COOKIE = process.env.SESSION_COOKIE ?? "hoard";
const SOCKETS = Number(process.env.SOCKETS ?? String(SOCKET_CAPS.total));
const FULL = SOCKETS >= SOCKET_CAPS.total;
/** Set in CI: the gates that need the container's cgroup and the pinned socket buffers must find them. */
const LINUX = process.env.REQUIRE_LINUX === "1";

/** The gates, from Appendix F: 85 percent of `--max-old-space-size=704`, and the resident table's 1,022.6 MiB. */
const HEAP_GATE = 0.85 * 704 * MIB;
const RESIDENT_GATE = 1_022.6 * MIB;
/**
 * Appendix F's row for received bytes: each socket's floor and the cap above the floors across the server, which counts
 * the network read an unfinished frame keeps (D-261225-60). A run of fewer sockets than it takes to reach the cap holds
 * each socket's bound and its kept read.
 */
const RECEIVED_GATE = Math.min(SOCKETS * RECEIVED_ACROSS.floor + RECEIVED_ACROSS.cap, SOCKETS * (RECEIVED_BYTES + MAX_FRAME_BYTES));
/** A stalled socket's bytes in the kernel, both ends: 64 KiB to send, 64 KiB to receive, with room for the kernel's rounding. */
const KERNEL_GATE = 256 * KIB;

const mib = (n: number | null | undefined) => (n === null || n === undefined ? null : Number((n / MIB).toFixed(1)));
const kib = (n: number) => Number((n / KIB).toFixed(1));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function control<T = Record<string, unknown>>(route: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`${CONTROL}${route}`, { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(600_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${route}: ${res.status} ${text}`);
  return JSON.parse(text) as T;
}

type Stats = {
  heap: number;
  young: number;
  rss: number;
  external: number;
  arrayBuffers: number;
  unreclaimable: number | null;
  current: number | null;
  stat: Record<string, number> | null;
  peaks: { heap: number; live: number; rss: number; unreclaimable: number; current: number; external: number; sock: number };
  heapLimit: number;
  sockets: number;
  httpConnections: number;
  answersWaiting: number;
  queued: number;
  aboveFloors: number;
  receivedAbove: number;
};

const stats = (gc = false) => control<Stats>("/stats", { gc });

/** The server's numbers once its buffers stop shrinking, so memory an earlier round leaves is not counted as the next one's baseline. */
async function settled(): Promise<Stats> {
  let last = await stats(true);
  for (let i = 0; i < 25; i++) {
    await wait(200);
    const next = await stats(true);
    if (next.arrayBuffers >= last.arrayBuffers - 64 * KIB) return next;
    last = next;
  }
  return last;
}

/** The numbers a step reports, in MiB. */
function brief(s: Stats): Record<string, unknown> {
  return {
    heapMiB: mib(s.heap),
    youngMiB: mib(s.young),
    rssMiB: mib(s.rss),
    externalMiB: mib(s.external),
    unreclaimableMiB: mib(s.unreclaimable),
    currentMiB: mib(s.current),
    sockMiB: mib(s.stat?.sock),
    anonMiB: mib(s.stat?.anon),
    kernelMiB: mib(s.stat?.kernel),
    sockets: s.sockets,
    httpConnections: s.httpConnections,
    answersWaitingMiB: mib(s.answersWaiting),
    queuedMiB: mib(s.queued),
  };
}

async function untilControl(): Promise<void> {
  for (let i = 0; i < 240; i++) {
    try {
      await stats();
      return;
    } catch {
      await wait(500);
    }
  }
  throw new Error("the memory run's server never answered");
}

type Member = { session: string; token: string; campaign: string; account: string };

/** Each socket's address: 16 to one, as the per-address cap allows. */
const addressOf = (i: number) => `10.77.${Math.floor(i / SOCKET_CAPS.perAddress)}.${(i % SOCKET_CAPS.perAddress) + 1}`;

type Open = { ws: WebSocket; closes: Array<number> };

/** Opens a member's socket, sends `hello` and resolves at `welcome`, with the time it took. */
function open(m: Member, address: string): Promise<{ socket: Open; ms: number }> {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${APP.replace(/^http/, "ws")}${livePath(m.campaign)}`, {
      headers: { cookie: `${COOKIE}=${m.token}`, origin: ORIGIN, "cf-connecting-ip": address },
      perMessageDeflate: false,
    });
    const socket: Open = { ws, closes: [] };
    ws.on("error", () => undefined);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`refused ${res.statusCode}`)));
    ws.once("open", () => ws.send(JSON.stringify({ t: "hello", v: LIVE_VERSION, session: m.session, tab: randomUUID() })));
    // After the welcome, the only frames are the run's queued relays, which are not JSON and need no reading.
    const welcome = (data: WebSocket.RawData) => {
      if ((JSON.parse(data.toString()) as { t: string }).t !== "welcome") return;
      ws.off("message", welcome);
      resolve({ socket, ms: performance.now() - started });
    };
    ws.on("message", welcome);
    ws.once("close", (code) => {
      socket.closes.push(code);
      reject(new Error(`closed ${code} before welcome`));
    });
  });
}

/** An upgrade the server must refuse: its status and the time to the answer. */
function refused(m: Member, address: string): Promise<{ status: number; ms: number }> {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${APP.replace(/^http/, "ws")}${livePath(m.campaign)}`, { headers: { cookie: `${COOKIE}=${m.token}`, origin: ORIGIN, "cf-connecting-ip": address }, perMessageDeflate: false });
    ws.on("error", () => undefined);
    ws.once("unexpected-response", (req, res) => {
      resolve({ status: res.statusCode ?? 0, ms: performance.now() - started });
      req.destroy();
    });
    ws.once("open", () => {
      ws.terminate();
      reject(new Error("upgraded past the cap"));
    });
  });
}

/** Opens a connection that sends nothing, as an idle keep-alive does. */
function idle(): Promise<net.Socket> {
  const url = new URL(APP);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(url.port), url.hostname, () => resolve(socket));
    socket.on("error", reject);
  });
}

/** Asks for the 1 MiB answer and stops reading, so it waits in the server. */
function slowReader(i: number): Promise<net.Socket> {
  const url = new URL(APP);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(url.port), url.hostname, () => {
      socket.write(`GET /probe/big HTTP/1.1\r\nhost: ${url.host}\r\ncf-connecting-ip: 10.78.0.${i + 1}\r\n\r\n`);
      socket.once("data", () => {
        socket.pause();
        resolve(socket);
      });
    });
    socket.on("error", reject);
  });
}

/** A whole frame as a client sends it, masked, of a payload a 16-bit length can say. */
function frame(opcode: number, payload: Buffer): Buffer {
  const mask = Buffer.from([0x5a, 0xa5, 0x3c, 0xc3]);
  const head = payload.length < 126 ? Buffer.from([0x80 | opcode, 0x80 | payload.length]) : Buffer.from([0x80 | opcode, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] = body[i]! ^ mask[i % 4]!;
  return Buffer.concat([head, mask, body]);
}

/**
 * Has a socket hold the most received bytes it can short of its bound:
 * whole `ping` messages and pongs, 60 KiB in one write so one network read
 * can carry them, ending in the first bytes of one more frame, which keep
 * the read they came in, then the rest of that frame but its end. ws
 * copies a message's fragments into buffers of their own, so only an
 * unfinished frame keeps a read (server/live/wsReads.test.ts). How much of
 * the 60 KiB one read carries is the kernel's to say, so a run holds less
 * than the row's worst. But all that follows the last whole message counts
 * however it arrives: 60 pongs nobody asked for, 7.7 KiB, and 63.8 KiB of
 * the largest frame. So 400 sockets come to at least 24.8 MiB above their
 * floors, past the cap across the server.
 */
function holdReceived(ws: WebSocket): void {
  const raw = (ws as unknown as { _socket: net.Socket })._socket;
  const ping = frame(0x1, Buffer.from(`{"t":"ping"}${" ".repeat(26 * KIB - 12)}`));
  const pong = frame(0xa, Buffer.alloc(125, "p"));
  // The longest a 16-bit length can say, one byte short of the bound. It never ends, so nothing reads what it says.
  const unfinished = frame(0x1, Buffer.alloc(MAX_FRAME_BYTES - 1, " "));
  const begun = 16;
  raw.write(Buffer.concat([ping, ping, ...Array.from({ length: 60 }, () => pong), unfinished.subarray(0, begun)]));
  // A margin stays for the answers to the server's pings meanwhile, which land in the frame as its payload.
  raw.write(unfinished.subarray(begun, unfinished.length - 256));
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
const round = (n: number) => Number(n.toFixed(1));

const report: Record<string, unknown> = { sockets: SOCKETS, linux: LINUX };
const failures: string[] = [];
const gate = (ok: boolean, what: string) => {
  if (!ok) failures.push(what);
};

await untilControl();
try {
  const rest = await stats(true);
  report.atRest = brief(rest);
  report.heapLimitMiB = mib(rest.heapLimit);

  // The shapes: every estimate at or above the heap a decoded copy holds.
  const shapes = await control<Array<{ shape: string; estimate: number; measured: number; ratio: number }>>("/shapes");
  report.shapes = shapes;
  for (const s of shapes) gate(s.measured <= s.estimate, `shape "${s.shape}": measured ${s.measured} bytes past its estimate ${s.estimate}`);

  // 600 MiB of files read, then a decode through the gate, then two large decodes in a row.
  const files = await control<{
    decoded: string;
    afterReads: { unreclaimable: number | null; current: number | null };
    large: { decoded: string[]; beforeFirst: number | null; afterFirst: number | null; reads: Array<{ unreclaimable: number | null; refused: boolean }> };
  }>("/files");
  report.files = {
    decoded: files.decoded,
    afterReadsUnreclaimableMiB: mib(files.afterReads.unreclaimable),
    afterReadsCurrentMiB: mib(files.afterReads.current),
    large: {
      decoded: files.large.decoded,
      beforeFirstUnreclaimableMiB: mib(files.large.beforeFirst),
      afterFirstUnreclaimableMiB: mib(files.large.afterFirst),
      gateReads: files.large.reads.map((r) => ({ unreclaimableMiB: mib(r.unreclaimable), refused: r.refused })),
    },
  };
  gate(!files.decoded.startsWith("refused"), `the decode after 600 MiB of file reads was ${files.decoded}`);
  if (LINUX) gate(files.afterReads.unreclaimable !== null, "the container's cgroup could not be read");
  // The first's child is gone by its answer, so the container is near rest again and the second is never refused for it
  // (D-261225-4). Near is within 64 MiB, the server's own heap and the decode's buffers its parent may keep.
  const [firstLarge, secondLarge] = files.large.decoded;
  gate(firstLarge !== undefined && !firstLarge.startsWith("refused"), `the first of two large decodes in a row was ${firstLarge ?? "missing"}`);
  gate(secondLarge !== undefined && !secondLarge.startsWith("refused"), `the second of two large decodes in a row was ${secondLarge ?? "missing"}`);
  const { beforeFirst, afterFirst } = files.large;
  if (beforeFirst !== null && afterFirst !== null) gate(afterFirst - beforeFirst <= 64 * MIB, `after the first large decode the container held ${mib(afterFirst - beforeFirst)} MiB more than before it`);
  else if (LINUX) gate(false, "the container's memory around the first large decode could not be read");

  report.prepare = { dense: await control("/prepare", { variant: "dense" }), text: await control("/prepare", { variant: "text" }) };

  // 400 sockets, one an account, timed and measured as they open.
  const members = await control<Member[]>("/seed", { count: SOCKETS + 1 });
  const before = await stats(true);
  const sockets: Open[] = [];
  const upgradeMs: number[] = [];
  const steps: Array<Record<string, unknown>> = [{ open: 0, ...brief(before) }];
  const every = Math.max(1, Math.floor(SOCKETS / 4));
  for (let i = 0; i < SOCKETS; i++) {
    const { socket, ms } = await open(members[i]!, addressOf(i));
    sockets.push(socket);
    upgradeMs.push(ms);
    if ((i + 1) % every === 0) steps.push({ open: i + 1, ...brief(await stats(true)) });
  }
  const full = await stats(true);
  const per = (a: number | null, b: number | null) => (a === null || b === null ? null : kib((a - b) / SOCKETS));
  report.socketsOpening = steps;
  report.aSocket = { heapKiB: per(full.heap, before.heap), rssKiB: per(full.rss, before.rss), unreclaimableKiB: per(full.unreclaimable, before.unreclaimable) };
  const last = upgradeMs.slice(-Math.min(20, upgradeMs.length));
  report.upgrade = { firstMs: round(upgradeMs[0]!), medianMs: round(median(upgradeMs)), lastTwentyMedianMs: round(median(last)), lastTwentyMaxMs: round(Math.max(...last)) };
  if (FULL) {
    const past = await refused(members[SOCKETS]!, "10.79.0.1");
    report.upgrade = { ...(report.upgrade as object), refusedPastCapStatus: past.status, refusedPastCapMs: round(past.ms) };
    gate(past.status === 429, `the socket past the cap answered ${past.status}, not 429`);
  }

  // The everyday routes still answer at once with every socket open.
  const health = await Promise.all(Array.from({ length: 32 }, async (_, i) => {
    const started = performance.now();
    const res = await fetch(`${APP}/healthz`, { headers: { "cf-connecting-ip": `10.80.0.${i + 1}` } });
    await res.arrayBuffer();
    return { status: res.status, ms: performance.now() - started };
  }));
  report.healthz = { allOk: health.every((h) => h.status === 200), medianMs: round(median(health.map((h) => h.ms))), maxMs: round(Math.max(...health.map((h) => h.ms))) };
  gate(health.every((h) => h.status === 200), "a /healthz answer during the run was not 200");

  // Each variant: the heap's rows held, then every socket stalled with bytes queued and the HTTP cap held open.
  const rounds: Record<string, unknown> = {};
  let kernelChecked: Record<string, unknown> = {};
  for (const variant of ["dense", "text"] as const) {
    const filled = await control<Record<string, unknown>>("/fill", { variant });
    for (const s of sockets) s.ws.pause();
    const stalledAt = performance.now();
    const queued = await control<{ kernel: Array<{ sent: number; waiting: number; inKernel: number }>; inKernelMax: number; inKernelMean: number; closedForOverload: number; tcp_wmem: string; tcp_rmem: string; total: number }>("/queue");
    const held: net.Socket[] = [];
    const idleCount = 64 - 9;
    for (let i = 0; i < idleCount; i++) held.push(await idle());
    for (let i = 0; i < 9; i++) held.push(await slowReader(i));
    await wait(1_500);
    const loaded = await stats(true);
    for (const h of held) h.destroy();
    for (const s of sockets) s.ws.resume();
    const stalledMs = performance.now() - stalledAt;
    let drained = await stats();
    for (let i = 0; i < 100 && drained.queued > 0; i++) {
      await wait(200);
      drained = await stats();
    }
    await control("/release");
    rounds[variant] = { filled, queuedMiB: mib(queued.total), closedForOverload: queued.closedForOverload, loaded: brief(loaded), stalledSeconds: round(stalledMs / 1000), drainedQueuedMiB: mib(drained.queued) };
    kernelChecked = { tcp_wmem: queued.tcp_wmem, tcp_rmem: queued.tcp_rmem, inKernelMaxKiB: kib(queued.inKernelMax), inKernelMeanKiB: kib(queued.inKernelMean), deepSocketsKiB: queued.kernel.map((k) => ({ inKernel: kib(k.inKernel), stillQueued: kib(k.waiting) })) };
    // At full load the queued bytes reach the server's 64 MiB cap, and nothing closes for them.
    if (FULL) gate(queued.total >= 63 * MIB && queued.closedForOverload === 0, `${variant}: ${mib(queued.total)} MiB queued with ${queued.closedForOverload} sockets closed for it, not the cap's 64 MiB with none`);
    if (LINUX) {
      gate(queued.inKernelMax <= KERNEL_GATE, `a stalled socket held ${kib(queued.inKernelMax)} KiB in the kernel, past ${kib(KERNEL_GATE)}`);
      const max = (line: string) => Number(line.trim().split(/\s+/)[2]);
      gate(max(queued.tcp_wmem) === 64 * KIB, `tcp_wmem is "${queued.tcp_wmem}", not pinned at 64 KiB`);
      gate(max(queued.tcp_rmem) === 64 * KIB, `tcp_rmem is "${queued.tcp_rmem}", not pinned at 64 KiB`);
    }
    gate(drained.queued === 0, `${variant}: ${mib(drained.queued)} MiB still queued after the peers read again`);
  }
  // The same cap in pongs, each 12 bytes and the fixed cost of a queued message (D-261223-121): what they hold after a
  // collection stays within what they were counted, or the shares would let a stream of small messages fill the memory.
  {
    for (const s of sockets) s.ws.pause();
    const small = await control<{ messages: number; countedBytes: number; heldBytes: number; countedPerMessage: number; heldPerMessage: number; total: number; closedForOverload: number }>("/queue-small");
    for (const s of sockets) s.ws.resume();
    let drained = await stats();
    for (let i = 0; i < 100 && drained.queued > 0; i++) {
      await wait(200);
      drained = await stats();
    }
    rounds.small = { messages: small.messages, countedPerMessage: small.countedPerMessage, heldPerMessage: small.heldPerMessage, countedMiB: mib(small.countedBytes), heldMiB: mib(small.heldBytes), queuedMiB: mib(small.total), closedForOverload: small.closedForOverload, drainedQueuedMiB: mib(drained.queued) };
    if (FULL) {
      gate(small.total >= 63 * MIB && small.closedForOverload === 0, `small: ${mib(small.total)} MiB queued with ${small.closedForOverload} sockets closed for it, not the cap's 64 MiB with none`);
      gate(small.heldBytes <= small.countedBytes, `small: a queued pong held ${small.heldPerMessage} bytes, past the ${small.countedPerMessage} counted`);
    }
    gate(drained.queued === 0, `small: ${mib(drained.queued)} MiB still queued after the peers read again`);
  }
  report.rounds = rounds;
  report.kernel = kernelChecked;

  const closedEarly = sockets.filter((s) => s.closes.length > 0 || s.ws.readyState !== WebSocket.OPEN).length;
  report.socketsClosedDuringRun = closedEarly;
  gate(closedEarly === 0, `${closedEarly} sockets closed during the run`);

  // Received bytes (D-261223-103, D-261225-60): every socket in turn holds what it can short of its bound, until the
  // cap above the floors across the server cuts the socket whose read passes it, and each socket after it.
  const beforeHeld = await settled();
  for (const s of sockets) {
    holdReceived(s.ws);
    await wait(5);
  }
  await wait(1_500);
  const held = await settled();
  const cut = sockets.filter((s) => s.ws.readyState !== WebSocket.OPEN).length;
  const grew = held.arrayBuffers - beforeHeld.arrayBuffers;
  // A socket that closes gives back what it held at once.
  const closing = sockets.find((s) => s.ws.readyState === WebSocket.OPEN);
  let freed: number | null = null;
  if (closing !== undefined) {
    closing.ws.terminate();
    await wait(500);
    freed = held.receivedAbove - (await stats(true)).receivedAbove;
  }
  report.received = {
    arrayBuffersMiB: mib(grew),
    aSocketKiB: cut === SOCKETS ? null : kib(grew / (SOCKETS - cut)),
    unreclaimableMiB: held.unreclaimable === null || beforeHeld.unreclaimable === null ? null : mib(held.unreclaimable - beforeHeld.unreclaimable),
    countedAboveFloorsMiB: mib(held.receivedAbove),
    rowMiB: mib(RECEIVED_GATE),
    socketsCut: cut,
    freedByOneKiB: freed === null ? null : kib(freed),
  };
  gate(held.receivedAbove <= RECEIVED_ACROSS.cap, `the sockets counted ${mib(held.receivedAbove)} MiB above their floors, past the cap's ${mib(RECEIVED_ACROSS.cap)} MiB`);
  // At full load the sockets pass the cap. Each one it cuts gives back less than its own bound, and nobody else gives
  // any back, so the count ends that close below the cap. Sockets cut for another reason would leave it far below. A run
  // so small that no kernel's reads could pass the cap cuts nobody.
  if (FULL) gate(cut > 0 && held.receivedAbove > RECEIVED_ACROSS.cap - RECEIVED_BYTES, `${cut} sockets were cut with ${mib(held.receivedAbove)} MiB counted above the floors, not at the cap's ${mib(RECEIVED_ACROSS.cap)} MiB`);
  else if (SOCKETS * (MAX_FRAME_BYTES + 64 * KIB - RECEIVED_ACROSS.floor) <= RECEIVED_ACROSS.cap) gate(cut === 0, `${cut} sockets were cut below the cap across the server`);
  gate(grew <= RECEIVED_GATE, `the sockets' received bytes held ${mib(grew)} MiB, past the row's ${mib(RECEIVED_GATE)} MiB`);
  gate(freed !== null && freed > 0, "no socket was left open, or one that closed freed none of its counted bytes");

  const end = await stats(true);
  report.peaks = {
    liveHeapMiB: mib(end.peaks.live),
    sampledHeapMiB: mib(end.peaks.heap),
    rssMiB: mib(end.peaks.rss),
    externalMiB: mib(end.peaks.external),
    unreclaimableMiB: mib(end.peaks.unreclaimable),
    currentMiB: mib(end.peaks.current),
    sockMiB: mib(end.peaks.sock),
  };
  report.gates = { liveHeapMiB: mib(HEAP_GATE), unreclaimableMiB: mib(RESIDENT_GATE), kernelKiB: kib(KERNEL_GATE) };
  gate(end.peaks.live <= HEAP_GATE, `peak heap after collection ${mib(end.peaks.live)} MiB, past 85 percent of 704 MiB, ${mib(HEAP_GATE)} MiB`);
  if (LINUX) gate(end.peaks.unreclaimable > 0 && end.peaks.unreclaimable <= RESIDENT_GATE, `peak unreclaimable ${mib(end.peaks.unreclaimable)} MiB, past ${mib(RESIDENT_GATE)} MiB`);

  for (const s of sockets) s.ws.close(CLOSE.normal);
  await control("/stop").catch(() => undefined);
} catch (err) {
  failures.push(`the run stopped: ${(err as Error).message}`);
  await control("/stop").catch(() => undefined);
}

report.failures = failures;
console.log(JSON.stringify(report, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) {
  const p = report.peaks as Record<string, number>;
  const lines = [
    "## The full-load memory run",
    "",
    `${failures.length === 0 ? "Every gate passed." : `Failed: ${failures.join("; ")}.`}`,
    "",
    "| Measure | Value | Gate |",
    "| --- | --- | --- |",
    `| Peak heap after a full collection | ${p.liveHeapMiB} MiB | ${mib(HEAP_GATE)} MiB |`,
    `| Peak heap sampled every 100 ms | ${p.sampledHeapMiB} MiB | |`,
    `| Peak unreclaimable memory of the container | ${p.unreclaimableMiB} MiB | ${mib(RESIDENT_GATE)} MiB |`,
    `| Peak memory.current | ${p.currentMiB} MiB | |`,
    `| Peak socket buffers (memory.stat sock) | ${p.sockMiB} MiB | |`,
    `| A socket | ${JSON.stringify(report.aSocket)} | |`,
    `| Upgrade | ${JSON.stringify(report.upgrade)} | |`,
    `| Received bytes held, every socket at its bound until the cap across the server | ${JSON.stringify(report.received)} | ${mib(RECEIVED_GATE)} MiB |`,
    `| A queued pong, held and counted | ${JSON.stringify((report.rounds as { small?: unknown } | undefined)?.small)} | held within counted |`,
    `| Two large decodes in a row | ${JSON.stringify((report.files as { large?: unknown } | undefined)?.large)} | neither refused |`,
    "",
    "<details><summary>Every number</summary>",
    "",
    "```json",
    JSON.stringify(report, null, 2),
    "```",
    "",
    "</details>",
    "",
  ];
  await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join("\n"));
}
process.exit(failures.length === 0 ? 0 : 1);
