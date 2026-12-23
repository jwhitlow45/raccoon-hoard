import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { DEVELOPMENT_SECRET_KEY } from "./config.ts";
import { prepareDatabase, runSchemaOn } from "./db.ts";
import { storedImagePaths, trashedImagePaths, type StoredImage } from "./images/paths.ts";
import { trashDay } from "./images/trash.ts";
import { TEST_APP_ROLE } from "./itesting.ts";
import { finishRestore, RESTORE_IMAGES_INCOMPLETE, RESTORE_NOT_AT_END, RESTORE_UNFINISHED, type FinishedRestore } from "./restore.ts";

/**
 * docker/backup-images.sh, run as docker-compose.server.yml's `backup` and
 * `restore` services run it (docs/design/m4b-images.md, section 5.10 and
 * Appendix J, section 12's Backups row, and m4b-covers.md's section 11 row
 * for commit 6): in docker/backup.Dockerfile's image, built from the
 * postgres image the compose file pins, as the app's user with every
 * capability dropped, a read-only root and the compose file's own mounts,
 * environment and limits, read from `docker compose config`. Its database
 * is a postgres of the same image on an internal network of the test's
 * own, under the alias `postgres`, published to this machine's loopback
 * alone so the test can seed it.
 *
 * Image files here are random bytes behind a WebP file's RIFF header, which
 * holds their length as every file the pipeline writes does, under the
 * names server/images/paths.ts gives them: the script copies by name and
 * length, and reads only that header, to tell a damaged file from its copy.
 * They are written as the app writes them, by UID 1000, owner-only. Where
 * the app's behavior matters, the mover taking a file to the trash, the
 * test does it as the app does, as that user through the image volume.
 *
 * Needs Docker. Every container, network, volume and image is named
 * HOARD_DOCKER_PREFIX (default `hoard-itest`), `backup` and a random
 * suffix, and is removed when the tests end.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PREFIX = process.env.HOARD_DOCKER_PREFIX ?? "hoard-itest";
const RUN = `${PREFIX}-backup-${randomBytes(4).toString("hex")}`;
const NETWORK = `${RUN}-data`;
const VOLUMES = { images: `${RUN}-images`, backups: `${RUN}-backups`, spy: `${RUN}-spy` };
const IMAGE = `${RUN}:test`;
const PG = `${RUN}-postgres`;
const PASSWORD = randomBytes(12).toString("hex");
const IMAGES = "/data/images";
const NO_SCHEMA = "The database has no Raccoon Hoard schema of this version yet. Start hoard first, then back up.";

type Result = { code: number; stdout: string; stderr: string };

function exec(cmd: string, args: string[], opts: { input?: string; env?: Record<string, string> } = {}): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...opts.env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(opts.input ?? "");
  });
}

/** exec() with stdout as bytes, for a run whose stdout is an archive. */
function execBytes(cmd: string, args: string[]): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: ROOT, env: process.env });
    const out: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr }));
    child.stdin.end();
  });
}

async function docker(args: string[], input?: string): Promise<string> {
  const r = await exec("docker", args, { input });
  if (r.code !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The compose file's services ----------------------------------------------------

type Service = {
  image?: string;
  pull_policy?: string;
  dns_opt?: string[];
  build?: { context: string; dockerfile: string; args: Record<string, string> };
  user?: string;
  entrypoint?: string[];
  command?: string[] | null;
  networks: Record<string, unknown>;
  environment: Record<string, string>;
  volumes: Array<{ type: string; source: string; target: string; read_only?: boolean }>;
  cap_drop?: string[];
  cap_add?: string[];
  security_opt?: string[];
  read_only?: boolean;
  tmpfs?: string[];
  init?: boolean;
  profiles?: string[];
  deploy?: { resources?: { limits?: { cpus?: string; memory?: string; pids?: number } } };
};
type ComposeConfig = { services: Record<string, Service>; networks: Record<string, { internal?: boolean }> };

async function composeConfig(profile: boolean): Promise<ComposeConfig> {
  const r = await exec("docker", ["compose", "-f", "docker-compose.server.yml", ...(profile ? ["--profile", "backup"] : []), "config", "--format", "json"], {
    env: { POSTGRES_PASSWORD: "check", PUBLIC_ORIGIN: "https://hoard.example.com", SECRET_KEY: "check" },
  });
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout) as ComposeConfig;
}

let config: ComposeConfig;
const containers = new Set<string>();

type RunOptions = {
  env?: Record<string, string>;
  /** A run named so stays after it ends, for a detached run. */
  detach?: string;
  /** The /tmp tmpfs's options in place of the compose file's, for a /tmp too small. */
  tmp?: string;
  /** A `--add-host` entry, for a name the run's lookups find elsewhere. */
  addHost?: string;
  /** The entrypoint in place of the service's, as a documented run's `--entrypoint` gives it. */
  entrypoint?: string[];
  /** More `-v` mounts, for a folder of the test's own. */
  mounts?: string[];
};

/**
 * `docker run` for a service as the compose file defines it, with the test's
 * own network, volumes and image, and the test's database password.
 */
function serviceArgs(name: "backup" | "restore", args: string[], opts: RunOptions = {}): string[] {
  const s = config.services[name]!;
  const out = ["run", ...(opts.detach ? ["-d", "--name", opts.detach] : ["--rm"]), "-i"];
  if (s.user) out.push("--user", s.user);
  if (s.read_only) out.push("--read-only");
  if (s.init) out.push("--init");
  for (const cap of s.cap_drop ?? []) out.push("--cap-drop", cap);
  for (const cap of s.cap_add ?? []) out.push("--cap-add", cap);
  for (const opt of s.security_opt ?? []) out.push("--security-opt", opt);
  for (const o of s.dns_opt ?? []) out.push("--dns-option", o);
  if (opts.addHost) out.push("--add-host", opts.addHost);
  for (const m of opts.mounts ?? []) out.push("-v", m);
  for (const t of s.tmpfs ?? []) out.push("--tmpfs", opts.tmp !== undefined && t.startsWith("/tmp:") ? `/tmp:${opts.tmp}` : t);
  const limits = s.deploy?.resources?.limits;
  if (limits?.memory) out.push("--memory", limits.memory);
  if (limits?.cpus) out.push("--cpus", limits.cpus);
  if (limits?.pids) out.push("--pids-limit", String(limits.pids));
  for (const network of Object.keys(s.networks)) {
    assert.equal(network, "hoard-data", "the database's network alone");
    out.push("--network", NETWORK);
  }
  const env = { ...s.environment, PGPASSWORD: PASSWORD, ...opts.env };
  for (const [k, v] of Object.entries(env)) out.push("-e", `${k}=${v}`);
  for (const v of s.volumes) {
    const source = v.type === "volume" ? VOLUMES[v.source === "hoard-images" ? "images" : v.source === "hoard-backups" ? "backups" : (assert.fail(v.source) as never)] : v.source;
    out.push("-v", `${source}:${v.target}${v.read_only ? ":ro" : ""}`);
  }
  const [entry, ...entryArgs] = opts.entrypoint ?? s.entrypoint ?? [];
  out.push("--entrypoint", entry!, IMAGE, ...entryArgs, ...(args.length > 0 ? args : (s.command ?? [])));
  return out;
}

function backup(env: Record<string, string> = {}, opts: RunOptions = {}): Promise<Result> {
  return exec("docker", serviceArgs("backup", [], { ...opts, env }));
}

function restore(name: string, env: Record<string, string> = {}, opts: RunOptions = {}): Promise<Result> {
  return exec("docker", serviceArgs("restore", [name], { ...opts, env }));
}

/**
 * Setting aside as docs/operations.md runs it, every time it gives the
 * command: the restore service with its entrypoint and arguments from the
 * documented run.
 */
function setAside(opts: RunOptions = {}): Promise<Result> {
  const [entrypoint, ...args] = setAsideRun();
  return exec("docker", serviceArgs("restore", args, { ...opts, entrypoint: [entrypoint!] }));
}

/** Setting aside's entrypoint and arguments, from each time docs/operations.md gives its command. */
function setAsideRun(): string[] {
  const runs = [...readFileSync(path.join(ROOT, "docs/operations.md"), "utf8").matchAll(/^ *(docker compose --progress quiet -f docker-compose\.server\.yml --profile backup run --rm --entrypoint (\S+) restore (.* set-aside))$/gm)];
  assert.ok(runs.length >= 2, "the Backups section and the restore's step 3 each give it");
  assert.ok(runs.every((run) => run[1] === runs[0]![1]), "the same command each time");
  const [, , entrypoint, args] = runs[0]!;
  return [entrypoint!, ...args!.split(" ")];
}

/**
 * A command docs/operations.md gives for the `backup` or the `restore`
 * service with an entrypoint, run as that service runs it, with each path
 * it names on a volume replaced, in order, by the test's. `args` matches
 * what follows the service's name, to the command's end.
 */
function documented(args: RegExp, paths: string[]): Promise<Result> {
  const text = readFileSync(path.join(ROOT, "docs/operations.md"), "utf8");
  const m = new RegExp(`^ *docker compose --progress quiet -f docker-compose\\.server\\.yml --profile backup run --rm --entrypoint (\\S+) (backup|restore) (${args.source})$`, "m").exec(text);
  assert.ok(m, `docs/operations.md gives ${args.source}`);
  const [, entrypoint, service, rest] = m;
  const given = rest!.split(" ");
  const named = given.filter((a) => /^\/(data\/images\/(campaigns|set-aside|trash)|backups\/images)\//.test(a));
  assert.equal(named.length, paths.length, `the command names ${paths.length} paths`);
  let next = 0;
  const swapped = given.map((a) => (named.includes(a) ? paths[next++]! : a));
  return exec("docker", serviceArgs(service as "backup" | "restore", swapped, { entrypoint: [entrypoint!] }));
}

/** The image's PATH, which a run's own folder of commands goes in front of. */
let imagePath = "";

/**
 * What syncSpy()'s `sync` runs: it writes to stderr what it is about to put
 * on disk, how many copies on the backups volume are under a .part name and
 * how many under their final name, and whether the restore's list of files
 * at another length is on the image volume, then runs the real one.
 */
const SYNC_SPY = [
  "#!/bin/sh",
  "parts=$(( $(find /backups/images -type f -name '*.part' 2>/dev/null | wc -l) ))",
  "finals=$(( $(find /backups/images -type f ! -name '*.part' 2>/dev/null | wc -l) ))",
  "list=no",
  "[ -e /data/images/restore-other-length ] && list=yes",
  'echo "test sync: $parts parts, $finals finals, list $list" >&2',
  'exec /bin/sync "$@"',
  "",
].join("\n");

/**
 * Options for a run whose `sync` is SYNC_SPY, from a volume of the test's
 * own in front of the image's PATH, and a reading of what each call wrote.
 */
function syncSpy(): { opts: RunOptions; calls: (stderr: string) => Array<{ parts: number; finals: number; list: boolean }> } {
  return {
    opts: { mounts: [`${VOLUMES.spy}:/test-bin:ro`], env: { PATH: `/test-bin:${imagePath}` } },
    calls: (stderr) =>
      [...stderr.matchAll(/^test sync: (\d+) parts, (\d+) finals, list (yes|no)$/gm)].map((m) => ({ parts: Number(m[1]), finals: Number(m[2]), list: m[3] === "yes" })),
  };
}

/** A shell as the app's user, UID 1000, with the image volume writable and the backups volume at /backups, read-only unless `backups` says so. */
async function asApp(script: string, opts: { backups?: "rw" } = {}): Promise<string> {
  const r = await exec(
    "docker",
    ["run", "--rm", "-i", "--network", "none", "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
      "-v", `${VOLUMES.images}:${IMAGES}`, "-v", `${VOLUMES.backups}:/backups${opts.backups === "rw" ? "" : ":ro"}`, "--entrypoint", "sh", IMAGE, "-s"],
    { input: `set -e\numask 077\n${script}` },
  );
  assert.equal(r.code, 0, r.stderr);
  return r.stdout;
}

/** A run left going in the background, to pause, kill or resume, as RaccoonVTT's check drives its own. */
class Detached {
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }

  static async start(service: "backup" | "restore", args: string[], env: Record<string, string>, opts: RunOptions = {}): Promise<Detached> {
    const name = `${RUN}-run-${randomBytes(4).toString("hex")}`;
    containers.add(name);
    await docker(serviceArgs(service, args, { ...opts, env, detach: name }));
    return new Detached(name);
  }

  async pausedAt(point: string, timeoutMs = 60_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if ((await exec("docker", ["exec", this.name, "test", "-e", `/tmp/.test-paused-${point}`])).code === 0) return;
      await sleep(100);
    }
    throw new Error(`${this.name} never paused at ${point}: ${await this.logs()}`);
  }

  async resume(): Promise<void> {
    await docker(["exec", this.name, "touch", "/tmp/.test-resume"]);
  }

  async kill(): Promise<void> {
    await exec("docker", ["kill", this.name]);
    await this.remove();
  }

  async done(): Promise<{ code: number; logs: string }> {
    const waited = await docker(["wait", this.name]);
    const logs = await this.logs();
    await this.remove();
    return { code: Number(waited.trim()), logs };
  }

  async logs(): Promise<string> {
    const r = await exec("docker", ["logs", this.name]);
    return r.stdout + r.stderr;
  }

  async remove(): Promise<void> {
    await exec("docker", ["rm", "-f", this.name]);
    containers.delete(this.name);
  }
}

// The database ----------------------------------------------------------------

let port = 0;
const url = (db = "hoard") => `postgres://hoard:${PASSWORD}@127.0.0.1:${port}/${db}`;

/** A connection of its own for each use, so none is left open when the restore looks for connected clients. */
async function withDb<T>(fn: (c: pg.Client) => Promise<T>, db = "hoard"): Promise<T> {
  const client = new pg.Client({ connectionString: url(db) });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function withPool<T>(fn: (p: pg.Pool) => Promise<T>, db = "hoard"): Promise<T> {
  const pool = new pg.Pool({ connectionString: url(db) });
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  return withDb(async (c) => (await c.query<{ n: number }>(`select count(*)::int as n from (${sql}) as q`, values)).rows[0]?.n ?? 0);
}

async function account(): Promise<{ id: string; email: string }> {
  const id = randomUUID();
  const email = `${id.slice(0, 8)}@example.com`;
  await withDb((c) => c.query("insert into users (id, email, display_name, password_hash) values ($1, $2, 'Test account', 'not-a-hash')", [id, email]));
  return { id, email };
}

async function campaign(members: Array<[string, "dm" | "player"]>): Promise<string> {
  const id = randomUUID();
  await withDb(async (c) => {
    await c.query("insert into campaigns (id, name, created_by) values ($1, 'Driftwood', $2)", [id, members[0]![0]]);
    for (const [who, role] of members) await c.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who, role]);
  });
  return id;
}

type Image = StoredImage & { sizes: number[] };

/** The relative paths of an image's files, as the backup lists them: every file `storedImagePaths()` names, the small one from pipeline 2 on. */
function filesOf(image: StoredImage): string[] {
  const paths = storedImagePaths(IMAGES, image);
  return [paths.full, paths.phone, image.pipeline >= 2 ? paths.small : null].filter((p): p is string => p !== null).map((p) => path.posix.relative(IMAGES, p));
}

/**
 * A shell line that writes a whole WebP file of `size` bytes, as far as the
 * script reads one: `RIFF`, the length after the first 8 bytes,
 * little-endian, `WEBP`, then random bytes.
 */
function webpFile(file: string, size: number): string {
  const n = size - 8;
  const length = [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255].map((b) => `\\${b.toString(8).padStart(3, "0")}`).join("");
  return `printf 'RIFF${length}WEBP' > ${file} && head -c ${size - 12} /dev/urandom >> ${file}`;
}

/** Images of the campaign, rows and files, the files written by the app's user, owner-only. */
async function addImages(campaignId: string, n: number, opts: { phone?: boolean; pipeline?: number } = {}): Promise<Image[]> {
  const images: Image[] = Array.from({ length: n }, () => ({ campaignId, id: randomUUID(), pipeline: opts.pipeline ?? 2, phone: opts.phone ?? true, sizes: [] }));
  await withDb(async (c) => {
    for (const image of images) {
      await c.query(
        `insert into assets (campaign_id, id, sha256, pipeline, width, height, phone, still, bytes) values ($1, $2, $3, $4, 2048, 1536, $5, false, 13312)`,
        [campaignId, image.id, randomBytes(32), image.pipeline, image.phone],
      );
    }
  });
  const lines: string[] = [];
  for (const image of images) {
    for (const file of filesOf(image)) {
      const size = 1000 + Math.floor(Math.random() * 3000);
      image.sizes.push(size);
      lines.push(`mkdir -p ${IMAGES}/${path.posix.dirname(file)} && ${webpFile(`${IMAGES}/${file}`, size)}`);
    }
  }
  await asApp(lines.join("\n"));
  return images;
}

/** As the mover takes a deleted image's files: to today's trash day, under the same path. */
async function toTrash(image: StoredImage): Promise<void> {
  const day = trashDay(new Date());
  const from = storedImagePaths(IMAGES, image);
  const to = trashedImagePaths(IMAGES, day, image);
  const moves = [[from.full, to.full], [from.phone, to.phone], [from.small, to.small]].filter(([a]) => a !== null);
  await asApp(moves.map(([a, b]) => `[ -e ${a} ] && mkdir -p ${path.posix.dirname(b!)} && mv ${a} ${b}`).join("\n"));
}

/** The sha256 of each file the paths name, on the image volume (`images`) or in the backup's copy (`store`). */
async function digests(paths: string[], where: "images" | "store"): Promise<Record<string, string>> {
  const root = where === "images" ? IMAGES : "/backups/images";
  const out = await asApp(paths.map((p) => `if [ -e ${root}/${p} ]; then sha256sum ${root}/${p} | cut -d' ' -f1; else echo none; fi`).join("\n"));
  const lines = out.trim().split("\n");
  return Object.fromEntries(paths.map((p, i) => [p, lines[i]!]));
}

type BackupsState = { good: string[]; names: string[]; parts: string[]; store: string[] };

async function backups(): Promise<BackupsState> {
  const out = await asApp(`cd /backups && (ls -1 | grep '^hoard-' || true); echo '--'; find /backups -name '*.part' | sort; echo '--'; (cd /backups/images 2>/dev/null && find . -type f | sed 's|^./||' | sort) || true`);
  const [top = "", parts = "", store = ""] = out.split("--\n");
  const names = top.split("\n").filter(Boolean);
  return { names, good: names.filter((n) => n.endsWith(".good")).map((n) => n.slice(0, -5)).sort(), parts: parts.split("\n").filter(Boolean), store: store.split("\n").filter(Boolean) };
}

async function newestGood(): Promise<string> {
  const name = (await backups()).good.at(-1);
  assert.ok(name, "a good backup");
  return name;
}

/** The backup a run's last line names as good. */
function goodIn(output: string): string {
  const m = /^backup (hoard-\d{4}-\d{2}-\d{2}-\d{6}-[a-z0-9]{8}): good, \d+ byte dump, \d+ image files copied$/m.exec(output);
  assert.ok(m, output);
  return m[1]!;
}

async function goodOnce(): Promise<string> {
  const r = await backup();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const name = goodIn(r.stdout);
  assert.equal(await newestGood(), name, "names sort by the time each run started");
  return name;
}

const read = (file: string) => asApp(`cat /backups/${file}`);
const lines = (text: string) => text.split("\n").filter(Boolean);

/** Brings the database back to a state the restore can use: no connection open, and the marks cleared as finish-restore would. */
async function clearMarks(): Promise<void> {
  await withDb((c) => c.query("delete from restore_pending"));
  await asApp(`rm -f ${IMAGES}/restore-pending`);
}

/** A file at the image volume's top, or null when there is none. */
async function volumeFile(name: string): Promise<string | null> {
  const out = await asApp(`if [ -e ${IMAGES}/${name} ]; then echo here; cat ${IMAGES}/${name}; fi`);
  return out.startsWith("here\n") ? out.slice(5) : null;
}

/**
 * finish-restore as the admin command runs it, on the image volume's own
 * deleted-accounts file and mark, copied to a folder here, which it reads,
 * and then the mark it removes, removed from the volume too.
 */
async function finishFromVolume(opts: { imagesMissing?: boolean } = {}): Promise<FinishedRestore | null> {
  const dir = mkdtempSync(path.join(tmpdir(), "hoard-backup-finish-"));
  try {
    for (const name of ["deleted-accounts", "restore-pending"]) {
      const text = await volumeFile(name);
      if (text !== null) writeFileSync(path.join(dir, name), text);
    }
    const done = await withPool((pool) =>
      finishRestore({
        pool,
        dir,
        schema: () => runSchemaOn(pool, TEST_APP_ROLE),
        choices: new Map(),
        ask: null,
        // The count of missing files reads the image volume, which a process here cannot.
        cleanup: { afterDeletion: async () => undefined, missingFiles: async () => 0 },
        ...opts,
      }),
    );
    if (!existsSync(path.join(dir, "restore-pending"))) await asApp(`rm -f ${IMAGES}/restore-pending`);
    return done;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A refused restore changed nothing: no mark in either place, and an account made before it still there. */
async function nothingMarked(accountId: string, what: string): Promise<void> {
  assert.equal(await count("select 1 from restore_pending"), 0, what);
  assert.equal(await volumeFile("restore-pending"), null, what);
  assert.equal(await count("select 1 from users where id = $1", [accountId]), 1, what);
}

/** The name of the backup a paused run is making: the dump no completion record names yet. */
async function runningName(): Promise<string> {
  const { names } = await backups();
  const dumps = names.filter((n) => n.endsWith(".dump") && !names.includes(n.replace(/\.dump$/, ".good")));
  assert.equal(dumps.length, 1, names.join());
  return dumps[0]!.slice(0, -".dump".length);
}

/** The last line of a run's stderr. */
const lastLine = (text: string) => text.trimEnd().split("\n").at(-1) ?? "";

/** What a backup's refusal says of each file it names at another length than its copy, by its path on the image volume. */
function otherLength(stderr: string): Record<string, string> {
  return Object.fromEntries([...stderr.matchAll(/^backup \S+: at another length than its copy, (.+): (\S+)$/gm)].map((m) => [m[2]!, m[1]!]));
}

/** What a set-aside run says of each file it leaves with its copy, by the path it shows. */
function stayed(stderr: string): Record<string, string> {
  return Object.fromEntries([...stderr.matchAll(/^ {2}(\S+) and its copy stay as they are: (.+)$/gm)].map((m) => [m[1]!, m[2]!]));
}

/** The folder a set-aside run says it moved files into, under the image volume. */
function asideIn(stdout: string): string {
  const aside = /^Setting aside into (set-aside\/\d{4}-\d{2}-\d{2}-\d{6}\.\w{6}) on the image volume:$/m.exec(stdout)?.[1];
  assert.ok(aside, stdout);
  return aside;
}

/** Every file under the image volume's set-aside/, with its bytes' digest, and every folder, as `<path>` or `<path> <sha256>`. */
async function setAsideTree(): Promise<string[]> {
  const out = await asApp(`if [ -d ${IMAGES}/set-aside ]; then cd ${IMAGES} && find set-aside | sort | while read -r p; do if [ -f "$p" ]; then echo "$p $(sha256sum "$p" | cut -d' ' -f1)"; else echo "$p"; fi; done; fi`);
  return lines(out);
}

const startDb = () => prepareDatabase({ DATABASE_URL: url(), appRole: TEST_APP_ROLE, secretKey: DEVELOPMENT_SECRET_KEY }, { warn: () => undefined });

// The parts -------------------------------------------------------------------

describe("docker/backup-images.sh", { concurrency: false }, () => {
  before(async () => {
    assert.equal((await exec("docker", ["version", "--format", "{{.Server.Version}}"])).code, 0, "these tests need Docker");
    config = await composeConfig(true);
    const postgres = config.services.postgres!;
    const build = config.services.backup!.build!;
    await docker(["build", "-q", "--network", "none", "-t", IMAGE, "-f", path.join(build.context, build.dockerfile), ...Object.entries(build.args).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]), build.context]);
    const env = await docker(["image", "inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", IMAGE]);
    imagePath = env.split("\n").find((line) => line.startsWith("PATH="))?.slice("PATH=".length) ?? assert.fail("the image sets PATH");
    await docker(["network", "create", "--internal", NETWORK]);
    for (const v of Object.values(VOLUMES)) await docker(["volume", "create", v]);
    // Root owns a new volume's folder, so root writes the spy, with no capability beyond the owner's.
    await docker(["run", "--rm", "-i", "--network", "none", "--user", "0:0", "--cap-drop", "ALL", "-v", `${VOLUMES.spy}:/test-bin`, "--entrypoint", "sh", IMAGE, "-c", "cat > /test-bin/sync && chmod 755 /test-bin/sync"], SYNC_SPY);
    containers.add(PG);
    await docker(["run", "-d", "--name", PG, "-p", "127.0.0.1::5432", "-e", "POSTGRES_USER=hoard", "-e", `POSTGRES_PASSWORD=${PASSWORD}`, "-e", "POSTGRES_DB=hoard", postgres.image!]);
    await docker(["network", "connect", "--alias", "postgres", NETWORK, PG]);
    port = Number((await docker(["port", PG, "5432/tcp"])).trim().split("\n")[0]?.split(":").at(-1));
    for (let i = 0; ; i++) {
      try {
        await withDb((c) => c.query("select 1"));
        break;
      } catch (err) {
        if (i > 120) throw err;
        await sleep(250);
      }
    }
    await withPool((p) => runSchemaOn(p, TEST_APP_ROLE));
    // The image volume as the app's image makes it: the app user's, owner-only.
    await docker(["run", "--rm", "--network", "none", "--user", "0:0", "--cap-drop", "ALL", "--cap-add", "CHOWN", "-v", `${VOLUMES.images}:${IMAGES}`, "--entrypoint", "sh", IMAGE, "-c", `chmod 700 ${IMAGES} && chown 1000:1000 ${IMAGES}`]);
  });

  after(async () => {
    for (const name of containers) await exec("docker", ["rm", "-f", "-v", name]);
    await exec("docker", ["network", "rm", NETWORK]);
    for (const v of Object.values(VOLUMES)) await exec("docker", ["volume", "rm", "-f", v]);
    await exec("docker", ["image", "rm", "-f", IMAGE]);
  });

  test("the compose services: the postgres image's own build, rebuilt at each run, the app's user with no capabilities, the database's network alone, the images read-only for the backup, no secret key, no volume of the postgres image's own, and neither starts with up", async () => {
    const { postgres, backup: b, restore: r, hoard } = config.services;
    for (const [name, s] of [["backup", b!], ["restore", r!]] as const) {
      assert.deepEqual(s.build?.args, { POSTGRES_IMAGE: postgres!.image }, `${name} is built from the postgres image`);
      assert.equal(path.basename(s.build!.dockerfile), "backup.Dockerfile");
      assert.equal(s.image, b!.image, "one image for both");
      assert.equal(s.pull_policy, "build", `${name}'s image is built at each run, so an update's new postgres pin reaches it, and never pulled`);
      assert.deepEqual(s.tmpfs, ["/tmp:mode=1777,size=16m", "/var/lib/postgresql/data:ro,size=4k,mode=0555"], `${name}: the postgres image's data volume is an empty read-only tmpfs`);
      assert.equal(s.user, "1000:1000", `${name} runs as the app's user`);
      assert.deepEqual(s.cap_drop, ["ALL"]);
      assert.equal(s.cap_add ?? null, null);
      assert.deepEqual(s.security_opt, ["no-new-privileges:true"]);
      assert.equal(s.read_only, true);
      assert.deepEqual(Object.keys(s.networks), ["hoard-data"]);
      assert.deepEqual(Object.keys(s.environment).sort(), ["PGDATABASE", "PGHOST", "PGPASSWORD", "PGUSER"], `${name} never sees SECRET_KEY or the app's settings`);
      assert.deepEqual(s.profiles, ["backup"]);
      const script = s.volumes.find((v) => v.target === "/backup/backup-images.sh");
      assert.equal(script?.read_only, true);
      assert.equal(path.relative(ROOT, script!.source), path.join("docker", "backup-images.sh"));
    }
    const mounts = (s: Service) => Object.fromEntries(s.volumes.filter((v) => v.type === "volume").map((v) => [v.target, `${v.source}${v.read_only ? ":ro" : ""}`]));
    assert.deepEqual(mounts(b!), { "/backups": "hoard-backups", [IMAGES]: "hoard-images:ro" });
    assert.deepEqual(mounts(r!), { "/backups": "hoard-backups:ro", [IMAGES]: "hoard-images" });
    assert.deepEqual([b!.entrypoint, b!.command], [["sh", "/backup/backup-images.sh"], ["once"]]);
    assert.deepEqual(r!.dns_opt, ["timeout:1", "attempts:1"], "the restore's look for hoard waits 2 seconds, not 10");
    assert.deepEqual(r!.entrypoint, ["sh", "/backup/backup-images.sh", "restore"]);
    assert.equal(config.networks["hoard-data"]?.internal, true, "no route out");
    assert.ok("SECRET_KEY" in hoard!.environment);
    assert.deepEqual(Object.keys((await composeConfig(false)).services).sort(), ["egress", "hoard", "postgres"], "up starts neither");

    // The image makes /backups the app user's, so a new backups volume starts writable by the backup alone, and runs as that user.
    assert.equal((await docker(["run", "--rm", "--network", "none", "--entrypoint", "stat", IMAGE, "-c", "%u:%g %a", "/backups"])).trim(), "1000:1000 700");
    assert.equal((await docker(["image", "inspect", IMAGE, "--format", "{{.Config.User}}"])).trim(), "1000:1000");
    // The postgres image declares a volume at its data folder, which Docker would make, writable, for each run: the tmpfs takes its place.
    const probe = `${RUN}-probe`;
    containers.add(probe);
    await docker(serviceArgs("backup", ["usage"], { detach: probe }));
    await docker(["wait", probe]);
    const probed = JSON.parse(await docker(["inspect", probe, "--format", "{{json .Mounts}}"])) as Array<{ Type: string; Destination: string }>;
    assert.deepEqual(probed.filter((m) => m.Type === "volume" && !["/backups", IMAGES].includes(m.Destination)), [], "no anonymous volume");
    await exec("docker", ["rm", "-f", "-v", probe]);
    containers.delete(probe);
    // And the reason the services run as that user: root without capabilities cannot read an image the app keeps owner-only.
    const [image] = await addImages(await campaign([[(await account()).id, "dm"]]), 1);
    const file = `${IMAGES}/${filesOf(image!)[0]}`;
    const asRoot = await exec("docker", ["run", "--rm", "--network", "none", "--user", "0:0", "--cap-drop", "ALL", "-v", `${VOLUMES.images}:${IMAGES}:ro`, "--entrypoint", "cat", IMAGE, file]);
    assert.notEqual(asRoot.code, 0);
    assert.match(asRoot.stderr, /Permission denied/);
    await withDb((c) => c.query("delete from assets where id = $1", [image!.id]));
  });

  test("every documented run of the two services asks compose to be quiet, and the encrypted copy's command writes a whole tar to its stdout though compose builds the image first (M4B6-OPUS-11)", async () => {
    // pull_policy: build makes each run build first, and compose writes the build's progress to the run's stdout unless told not to.
    const runsIn = (file: string) => [...readFileSync(path.join(ROOT, file), "utf8").matchAll(/^.*docker compose .*--profile backup run .*$/gm)].map((m) => m[0]);
    const runs = [...runsIn("docs/operations.md"), ...runsIn("docker-compose.server.yml")];
    assert.ok(runs.length >= 9, runs.join("\n"));
    for (const run of runs) assert.match(run, /docker compose --progress quiet -f docker-compose\.server\.yml /, run);

    // The copy as docs/operations.md gives it, up to the pipe into gpg, through compose, under a project and an image of the test's own: the backup service's build, policy and user, its backups volume alone and no network.
    const copy = runsIn("docs/operations.md").find((run) => run.includes(" tar -C /backups ") && run.includes(" -cf - ."));
    assert.ok(copy);
    const words = copy.split(" | ")[0]!.trim().split(/\s+/).map((word) => word.replaceAll("'", ""));
    const project = `${RUN}-compose`;
    const tag = `${RUN}-compose:test`;
    const folder = mkdtempSync(path.join(tmpdir(), "hoard-backup-compose-"));
    const file = path.join(folder, "compose.json");
    const b = config.services.backup!;
    writeFileSync(
      file,
      JSON.stringify({
        services: {
          backup: {
            image: tag,
            pull_policy: b.pull_policy,
            build: { context: b.build!.context, dockerfile: b.build!.dockerfile, args: b.build!.args },
            profiles: b.profiles,
            user: b.user,
            network_mode: "none",
            volumes: ["backups:/backups"],
          },
        },
        volumes: { backups: {} },
      }),
    );
    const compose = (args: string[]) => ["compose", "-p", project, ...args.map((arg) => (arg === "docker-compose.server.yml" ? file : arg))];
    try {
      assert.deepEqual(words.slice(0, 2), ["docker", "compose"]);
      const marked = await exec("docker", compose([...words.slice(2, words.indexOf("run") + 1), "--rm", "-T", "--entrypoint", "sh", "backup", "-c", ": > /backups/hoard-test.good"]));
      assert.equal(marked.code, 0, marked.stderr);
      const out = await execBytes("docker", compose(words.slice(2)));
      assert.equal(out.code, 0, out.stderr);
      const archive = path.join(folder, "copy.tar");
      writeFileSync(archive, out.stdout);
      const listed = await exec("tar", ["-tf", archive]);
      assert.equal(listed.code, 0, `${listed.stderr}${out.stdout.subarray(0, 200).toString("utf8")}`);
      assert.deepEqual(lines(listed.stdout).map((entry) => entry.replace(/^\.\//, "")).filter(Boolean).sort(), ["hoard-test.good"], "the volume's files, not its lock");
    } finally {
      await exec("docker", ["compose", "-p", project, "-f", file, "--profile", "backup", "down", "-v"]);
      await exec("docker", ["image", "rm", "-f", tag]);
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("a run on a database without this milestone's schema stops before it writes anything, and releases the lock", async () => {
    await withDb((c) => c.query("create database bare"), "hoard");
    try {
      for (let i = 0; i < 2; i++) {
        const r = await backup({ PGDATABASE: "bare" });
        assert.equal(r.code, 1);
        assert.equal(r.stderr, `${NO_SCHEMA}\n`);
      }
      assert.deepEqual((await backups()).names, []);
    } finally {
      await withDb((c) => c.query("drop database bare"), "hoard");
    }
  });

  test("a good backup lists three files an image from the dump's own rows, copies each whole, leaves out sessions, email links, trips to the sign-in provider, rate counts and the restore's table, and keeps every deleted account's ID", async () => {
    const dm = await account();
    const c = await campaign([[dm.id, "dm"]]);
    const images = [...(await addImages(c, 2)), ...(await addImages(c, 1, { phone: false })), ...(await addImages(c, 1, { phone: false, pipeline: 1 }))];
    // What the dump must not hold.
    await withDb(async (db) => {
      const session = randomUUID();
      await db.query("insert into auth_sessions (id, user_id, token_hash, device_label, expires_at) values ($1, $2, $3, 'Test device', now() + interval '1 day')", [session, dm.id, randomBytes(32)]);
      await db.query("insert into email_tokens (token_hash, purpose, email, user_id, expires_at) values ($1, 'confirm', $2, $3, now() + interval '1 day')", [randomBytes(32), dm.email, dm.id]);
      await db.query("insert into sso_flows (token_hash, kind, session_id, user_id, auth_epoch) values ($1, 'link', $2, $3, 1)", [randomBytes(32), session, dm.id]);
      await db.query("insert into sso_proofs (token_hash, change, session_id, user_id, auth_epoch) values ($1, 'email', $2, $3, 1)", [randomBytes(32), session, dm.id]);
      await db.query("insert into rate_events (key, at) values ('signin:test', now())");
      await db.query("insert into restore_pending default values");
    });
    // Deleted accounts: one in the database's record through its trigger, one only in the image volume's file.
    const gone = await account();
    await withDb((db) => db.query("delete from users where id = $1", [gone.id]));
    const onlyFiled = randomUUID();
    await asApp(`printf '%s\\n' ${onlyFiled} >> ${IMAGES}/deleted-accounts`);
    try {
      const name = await goodOnce();
      const listed = lines(await read(`${name}.files`));
      const expected = (await withDb((db) => db.query<StoredImage & { campaign_id: string }>("select campaign_id as \"campaignId\", id, pipeline, phone from assets"))).rows.flatMap(filesOf).sort();
      assert.deepEqual(listed, expected, "the list is the files of every row the dump holds");
      for (const image of images) {
        const own = filesOf(image);
        assert.equal(own.length, image.pipeline === 1 ? 1 : image.phone ? 3 : 2, "full, phone and small, the phone only where the row says so, the small from pipeline 2 on");
        assert.ok(own.every((f) => listed.includes(f)));
        assert.deepEqual(await digests(own, "store"), await digests(own, "images"), "each copied whole");
      }
      const state = await backups();
      assert.deepEqual(state.parts, []);
      assert.ok(listed.every((f) => state.store.includes(f)));

      const toc = await asApp(`pg_restore --list /backups/${name}.dump`);
      for (const table of ["auth_sessions", "email_tokens", "sso_flows", "sso_proofs", "rate_events"]) {
        assert.match(toc, new RegExp(`TABLE public ${table} `), `${table}'s table is in the dump`);
        assert.doesNotMatch(toc, new RegExp(`TABLE DATA public ${table} `), `and its rows are not`);
      }
      assert.match(toc, /TABLE DATA public users /);
      assert.match(toc, /TABLE DATA public deleted_accounts /);
      assert.doesNotMatch(toc, /restore_pending/, "the restore's mark is left out whole");

      const deleted = lines(await read(`${name}.deleted`));
      const recorded = (await withDb((db) => db.query<{ id: string }>("select id from deleted_accounts order by id"))).rows.map((r) => r.id);
      assert.deepEqual(deleted, [...new Set([...recorded, onlyFiled])].sort());
      assert.ok(deleted.includes(gone.id));
      const record = await read(`${name}.good`);
      assert.match(record, new RegExp(`^count=${listed.length}$`, "m"));
      assert.match(record, new RegExp(`^deleted=${name}\\.deleted$`, "m"));
      assert.match(record, new RegExp(`^accounts=${deleted.length}$`, "m"));
      // The backups volume and everything on it are the app user's alone.
      assert.equal((await asApp(`stat -c '%u %a' /backups/${name}.dump /backups/${name}.good /backups/images`)).trim(), "1000 600\n1000 600\n1000 700");
    } finally {
      await withDb((db) => db.query("delete from restore_pending"));
    }
  });

  test("a backup during a sweep that moves one of its files to the trash, before or after it plans the copy, is still good, holding the file", async () => {
    const dm = await account();
    const c = await campaign([[dm.id, "dm"]]);
    for (const point of ["listed", "planned"]) {
      const [kept, swept] = await addImages(c, 2);
      const run = await Detached.start("backup", ["once"], { BACKUP_TEST_PAUSE: point });
      await run.pausedAt(point);
      const sweptFiles = filesOf(swept!);
      const before = await digests(sweptFiles, "images");
      // The sweep deletes the row after the dump, and the mover takes its files to the trash.
      await withDb((db) => db.query("delete from assets where id = $1", [swept!.id]));
      await toTrash(swept!);
      assert.deepEqual(Object.values(await digests(sweptFiles, "images")), ["none", "none", "none"]);
      await run.resume();
      const { code, logs } = await run.done();
      assert.equal(code, 0, logs);
      const name = goodIn(logs);
      const listed = lines(await read(`${name}.files`));
      assert.ok(sweptFiles.every((f) => listed.includes(f)), `${point}: the dump named the swept image`);
      assert.deepEqual(await digests(sweptFiles, "store"), before, `${point}: copied from the trash`);
      assert.ok(filesOf(kept!).every((f) => listed.includes(f)));
    }
  });

  test("a listed file found neither in its place nor in the trash leaves the backup not good, and the next run clears what it left", async () => {
    const dm = await account();
    const c = await campaign([[dm.id, "dm"]]);
    const [image] = await addImages(c, 1);
    const lost = filesOf(image!)[1]!;
    await asApp(`mv ${IMAGES}/${lost} /tmp/held`);
    const goodBefore = (await backups()).good;
    const r = await backup();
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^backup hoard-\S+: partial: 1 of \d+ listed image files are not in the copy\n$/);
    assert.deepEqual((await backups()).good, goodBefore, "no completion record");
    const left = (await backups()).names.filter((n) => !goodBefore.some((g) => n.startsWith(g)));
    assert.ok(left.some((n) => n.endsWith(".dump")) && left.some((n) => n.endsWith(".files")), "its dump and list stay until the next run");
    assert.ok(!left.some((n) => n.endsWith(".deleted")), "no deleted-accounts list without every file");

    await withDb((db) => db.query("delete from assets where id = $1", [image!.id]));
    const name = await goodOnce();
    const after = (await backups()).names;
    for (const n of left) assert.ok(!after.includes(n), `${n} went with the next run`);
    assert.ok(after.includes(`${name}.good`));
  });

  test("the deleted-accounts list is renamed from its .part file before the completion record, and a run killed between leaves no good backup", async () => {
    for (const end of ["kill", "resume"] as const) {
      const goodBefore = (await backups()).good;
      const run = await Detached.start("backup", ["once"], { BACKUP_TEST_PAUSE: "deleted" });
      await run.pausedAt("deleted");
      const state = await backups();
      const part = state.parts.find((p) => p.endsWith(".deleted.part"));
      assert.ok(part, "the list waits under its .part name");
      const name = path.basename(part, ".deleted.part");
      assert.ok(!state.names.includes(`${name}.deleted`) && !state.names.includes(`${name}.good`));
      assert.ok(state.names.includes(`${name}.dump`) && state.names.includes(`${name}.files`), "every file is copied by then");
      if (end === "kill") {
        await run.kill();
        assert.deepEqual((await backups()).good, goodBefore);
        await goodOnce();
        const after = await backups();
        assert.deepEqual(after.parts, []);
        assert.ok(!after.names.some((n) => n.startsWith(name)), "the next run cleared the killed run's files");
      } else {
        await run.resume();
        assert.equal((await run.done()).code, 0);
        const after = await backups();
        assert.ok(after.names.includes(`${name}.deleted`) && after.good.includes(name));
      }
    }
  });

  test("a backup whose list of deleted accounts can't be written or renamed, or whose dump or file list is gone or emptied before its record, writes no completion record", async () => {
    for (const [point, what, script, words] of [
      ["checked", "a list that can't be written", (n: string) => `mkdir /backups/${n}.deleted.part`, "failed: the list of deleted accounts' IDs could not be written"],
      ["deleted", "a list that can't be renamed", (n: string) => `rm /backups/${n}.deleted.part`, "failed: the list of deleted accounts' IDs could not be renamed"],
      ["deleted", "an emptied dump", (n: string) => `: > /backups/${n}.dump`, "failed: the dump or one of its lists was gone or changed before the completion record"],
      ["deleted", "a file list gone", (n: string) => `rm /backups/${n}.files`, "failed: the dump or one of its lists was gone or changed before the completion record"],
    ] as const) {
      const run = await Detached.start("backup", ["once"], { BACKUP_TEST_PAUSE: point });
      await run.pausedAt(point);
      const name = await runningName();
      await asApp(script(name), { backups: "rw" });
      await run.resume();
      const { code, logs } = await run.done();
      assert.equal(code, 1, what);
      assert.equal(lastLine(logs), `backup ${name}: ${words}`, what);
      assert.ok(!(await backups()).good.includes(name), `${what}: no completion record`);
      await asApp(`rm -rf /backups/${name}.deleted.part`, { backups: "rw" });
    }
  });

  test("a backup whose dump is gone, or whose record went first as docs/operations.md deletes one, keeps its list of deleted accounts until a newer good backup holds every ID it does", async () => {
    // Deleted accounts whose only record left is a backup's list: the database and the image volume lost them.
    const forget = async (id: string) => {
      await withDb((db) => db.query("delete from deleted_accounts where id = $1", [id]));
      await asApp(`if [ -e ${IMAGES}/deleted-accounts ]; then grep -v ${id} ${IMAGES}/deleted-accounts > /tmp/kept || true; cat /tmp/kept > ${IMAGES}/deleted-accounts; fi`);
    };
    for (const how of ["the dump gone", "the record deleted first"] as const) {
      const gone = await account();
      await withDb((db) => db.query("delete from users where id = $1", [gone.id]));
      const held = await goodOnce();
      assert.ok(lines(await read(`${held}.deleted`)).includes(gone.id));
      await forget(gone.id);
      await asApp(how === "the dump gone" ? `rm /backups/${held}.dump` : `rm /backups/${held}.good /backups/${held}.dump /backups/${held}.files`, { backups: "rw" });
      const next = await goodOnce();
      assert.ok(lines(await read(`${next}.deleted`)).includes(gone.id), `${how}: the next backup's list holds the ID`);
      assert.ok(!(await backups()).names.some((n) => n.startsWith(held)), `${how}: and only then is the older list deleted`);
    }
  });

  test("the backup's working lists sit on the backups volume, so no number of image files outgrows its /tmp, and go with the next run when a run is killed", async () => {
    const dm = await account();
    const c = await campaign([[dm.id, "dm"]]);
    await addImages(c, 40);
    const tiny = await backup({}, { tmp: "mode=1777,size=4k" });
    assert.equal(tiny.code, 0, tiny.stdout + tiny.stderr);
    goodIn(tiny.stdout);
    const work = () => asApp("ls -a /backups | grep '^\\.work\\.' || true");
    assert.equal((await work()).trim(), "", "the run cleared its own");

    const run = await Detached.start("backup", ["once"], { BACKUP_TEST_PAUSE: "planned" });
    await run.pausedAt("planned");
    assert.notEqual((await work()).trim(), "");
    await run.kill();
    await goodOnce();
    assert.equal((await work()).trim(), "", "the next run cleared the killed run's");
  });

  test("a folder of the image volume the backup cannot read leaves it partial, with words that say so", async () => {
    const dm = await account();
    const c = await campaign([[dm.id, "dm"]]);
    await addImages(c, 1);
    await asApp(`chmod 000 ${IMAGES}/campaigns/${c}`);
    try {
      const r = await backup();
      assert.equal(r.code, 1);
      assert.match(lastLine(r.stderr), /^backup hoard-\S+: partial: the image volume could not be read whole: Permission denied$/);
    } finally {
      await asApp(`chmod 700 ${IMAGES}/campaigns/${c}`);
    }
  });

  test("the start of an ID in the image volume's file, on its own line or with an ID glued after it, is left out with a warning, and a record that can't be read names itself", async () => {
    const [whole, glued, both] = [randomUUID(), randomUUID(), randomUUID()];
    const start = randomUUID().slice(0, 10);
    const saved = (await volumeFile("deleted-accounts")) ?? "";
    // A full disk cut an append short, and the next append began a new line, or, written before every append began with a newline, did not.
    await asApp(`printf '%s\\n%s\\n%s%s\\n%s%s\\n' ${start} ${whole} ${start} ${glued} ${both} ${whole} >> ${IMAGES}/deleted-accounts`);
    try {
      const r = await backup();
      assert.equal(r.code, 0, r.stderr);
      const name = goodIn(r.stdout);
      assert.match(r.stderr, new RegExp(`^backup ${name}: left out the start of an ID on 2 lines of the image volume's deleted-accounts file, from writes cut short\\.$`, "m"));
      const deleted = lines(await read(`${name}.deleted`));
      assert.ok([whole, glued, both].every((id) => deleted.includes(id)), "each whole ID, glued or not");
      assert.ok(!deleted.some((id) => id.startsWith(start)));

      await asApp(`chmod 000 ${IMAGES}/deleted-accounts`);
      const unread = await backup();
      assert.equal(unread.code, 1);
      assert.match(lastLine(unread.stderr), /^backup \S+: failed: the deleted accounts' IDs could not be read whole: the image volume's deleted-accounts file can't be read, or has a line that is no account ID$/);
    } finally {
      await asApp(`chmod 600 ${IMAGES}/deleted-accounts && printf '%s' '${saved}' > ${IMAGES}/deleted-accounts`);
    }
  });

  test("a dump that fails, or that does not read back whole, leaves no backup and nothing of its own", async () => {
    for (const [hook, words] of [
      ["fail", "failed: pg_dump failed with status 3"],
      ["cut", "failed: the dump did not read back whole"],
    ] as const) {
      const before = (await backups()).names;
      const r = await backup({ BACKUP_TEST_DUMP: hook });
      assert.equal(r.code, 1, hook);
      assert.match(lastLine(r.stderr), new RegExp(`^backup hoard-\\S+: ${words}$`), hook);
      assert.deepEqual((await backups()).names.filter((n) => !before.includes(n)), [], `${hook}: no dump left`);
    }
  });

  test("a database with no images backs up good, with an empty file list", async () => {
    await withDb((c) => c.query("create database empty"), "hoard");
    try {
      await withPool((p) => runSchemaOn(p, TEST_APP_ROLE), "empty");
      const r = await backup({ PGDATABASE: "empty" });
      assert.equal(r.code, 0, r.stderr);
      const name = goodIn(r.stdout);
      assert.equal(await read(`${name}.files`), "");
      assert.match(await read(`${name}.good`), /^count=0$/m);
    } finally {
      await withDb((c) => c.query("drop database empty"), "hoard");
    }
  });

  test("a lock that can't be read says so, apart from one another run holds", async () => {
    const run = await Detached.start("backup", ["once"], { BACKUP_TEST_PAUSE: "listed" });
    await run.pausedAt("listed");
    const held = await backup();
    assert.deepEqual([held.code, held.stdout], [1, "A backup or a restore is running.\n"]);
    await run.resume();
    assert.equal((await run.done()).code, 0);

    await asApp("chmod 000 /backups/.lock", { backups: "rw" });
    try {
      const unusable = await backup();
      assert.equal(unusable.code, 1);
      assert.equal(unusable.stderr, "The backups volume's lock can't be made or read. The volume and everything on it must be the app user's, UID 1000. No backup ran.\n");
      const refused = await restore(await newestGood());
      assert.equal(refused.code, 1);
      assert.equal(refused.stderr, "The backups volume's lock can't be made or read. The volume and everything on it must be the app user's, UID 1000. Nothing was restored.\n");
    } finally {
      await asApp("chmod 600 /backups/.lock", { backups: "rw" });
    }
  });

  test("a restore runs as the app's user, puts each file back at its row's place, a file copied from the trash and all three of an image among them, and leaves the server refusing to start until finish-restore deletes again the accounts deleted since", async () => {
    const dm = await account();
    const player = await account();
    const c = await campaign([[dm.id, "dm"], [player.id, "player"]]);
    // The DM has the sign-in provider alone for a way in, which is worth no less for a restore than a password.
    await withDb(async (db) => {
      await db.query("update users set password_hash = null where id = $1", [dm.id]);
      for (const { id } of [dm, player]) await db.query("insert into sso_identities (issuer, subject, user_id, label) values ('https://id.example.com', $1::text, $1::text::uuid, 'bree')", [id]);
    });
    const linked = () => withDb(async (db) => (await db.query<{ user_id: string }>("select i.user_id from sso_identities i join users u on u.id = i.user_id where i.user_id = any($1) and i.subject = i.user_id::text and i.label = 'bree' and (u.password_hash is null) = (u.id = $2)", [[dm.id, player.id], dm.id])).rows.map((r) => r.user_id).sort());
    const [stays, swept] = await addImages(c, 2);
    // A body large enough to be compressed, which the schema stores with lz4 (docs/design/m4-audiences.md, Appendix A).
    const long = randomUUID();
    const words = Array.from({ length: 400 }, (_, i) => `The tide turns at the harbor wall ${i}.`).join(" ");
    await withDb((db) =>
      db.query("insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body, text_bytes) values ($1, $2, 'lore', 'Tides', '{tides}', 'dms', $3, $4, 0)", [
        long,
        c,
        dm.id,
        JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: words }] }] }),
      ]),
    );
    const compression = () => withDb(async (db) => (await db.query<{ method: string | null; column: string }>("select pg_column_compression(p.body) as method, (select a.attcompression::text from pg_attribute a where a.attrelid = 'pages'::regclass and a.attname = 'body') as column from pages p where p.id = $1", [long])).rows[0]);
    assert.deepEqual(await compression(), { method: "lz4", column: "l" });
    // The backup copies the swept image from the trash, where the mover took it after the dump.
    const run = await Detached.start("backup", ["once"], { BACKUP_TEST_PAUSE: "planned" });
    await run.pausedAt("planned");
    await toTrash(swept!);
    await run.resume();
    const { code, logs } = await run.done();
    assert.equal(code, 0, logs);
    const name = goodIn(logs);
    const files = [...filesOf(stays!), ...filesOf(swept!)];
    const copied = await digests(files, "store");

    // Since the backup: the player deleted their account, the trash emptied, and a file of the kept image went too.
    await withDb((db) => db.query("delete from users where id = $1", [player.id]));
    const day = trashDay(new Date());
    await asApp(`rm -rf ${IMAGES}/trash/${day}\nrm -f ${IMAGES}/${filesOf(stays!)[2]}`);
    const untouched = filesOf(stays!)[0]!;
    const stamp = (await asApp(`stat -c '%i %Y' ${IMAGES}/${untouched}`)).trim();

    const r = await restore(name);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^Restored hoard-\S+, with \d+ image files put back and \d+ deleted accounts to delete again\.$/m);
    assert.match(r.stdout, /docker compose -f docker-compose\.server\.yml run --rm hoard node server\/admin\.ts finish-restore\n$/);
    assert.deepEqual(await digests(files, "images"), copied, "every listed file at its place, the trash's copy among them");
    assert.equal((await asApp(`stat -c '%i %Y' ${IMAGES}/${untouched}`)).trim(), stamp, "a file already in place is never written over");
    const owners = (await asApp(files.map((f) => `stat -c '%u %a' ${IMAGES}/${f} ${IMAGES}/${path.posix.dirname(f)}`).join("\n"))).trim().split("\n");
    assert.ok(owners.every((o, i) => o === (i % 2 === 0 ? "1000 600" : "1000 700")), owners.join());
    assert.equal((await asApp(`ls ${IMAGES}/trash 2>/dev/null || true`)).trim(), "", "nothing is put in the trash");

    // The database is the dump's, the player back as they were, and the restore marked unfinished in both places.
    assert.equal(await count("select 1 from users where id = $1", [player.id]), 1);
    assert.equal(await count("select 1 from assets where id = $1", [swept!.id]), 1);
    assert.deepEqual(await linked(), [dm.id, player.id].sort(), "both linked, and the DM still with no password");
    assert.equal(await count("select 1 from deleted_accounts where id = $1", [player.id]), 1, "the record holds the deletion since the dump");
    assert.equal(await count("select 1 from restore_pending"), 1);
    assert.equal((await asApp(`[ -e ${IMAGES}/restore-pending ] && echo marked`)).trim(), "marked");
    assert.ok(lines(await asApp(`cat ${IMAGES}/deleted-accounts`)).includes(player.id), "and so does the image volume's file");
    await assert.rejects(startDb(), { message: RESTORE_UNFINISHED });
    assert.equal((await volumeFile("restore-pending"))?.trim(), "restored", "its end written into its mark");
    // The dump names no compression method, so a server built without lz4 could restore it, and this one's restore
    // writes each value with lz4, the column's own method coming back with the schema's run (B3-FABLE-9).
    assert.deepEqual(await compression(), { method: "lz4", column: "" });

    // finish-restore, as the admin command runs it, on the image volume's own files.
    const done = await finishFromVolume();
    assert.ok(done?.accounts.includes(player.id));
    assert.deepEqual(await compression(), { method: "lz4", column: "l" });
    assert.equal(await count("select 1 from users where id = $1", [player.id]), 0);
    assert.deepEqual(await linked(), [dm.id]);
    assert.equal(await count("select 1 from restore_pending"), 0);
    assert.equal(await volumeFile("restore-pending"), null);
    await startDb();
  });

  test("the restore reads the newest deleted-accounts list on the backups volume, whichever backup is chosen", async () => {
    const early = await goodOnce();
    const gone = await account();
    await withDb((db) => db.query("delete from users where id = $1", [gone.id]));
    const late = await goodOnce();
    assert.ok(lines(await read(`${late}.deleted`)).includes(gone.id));
    assert.ok(!lines(await read(`${early}.deleted`)).includes(gone.id));
    // The database's record and the image volume's file lost it, so only the newest list still holds it.
    await withDb((db) => db.query("delete from deleted_accounts where id = $1", [gone.id]));
    await asApp(`rm -f ${IMAGES}/deleted-accounts`);
    const r = await restore(early);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(await count("select 1 from deleted_accounts where id = $1", [gone.id]), 1);
    assert.ok(lines(await asApp(`cat ${IMAGES}/deleted-accounts`)).includes(gone.id));
    assert.ok(await finishFromVolume());
    await startDb();
  });

  test("the restore refuses a backup that is not good, and a list of deleted accounts that is gone, unreadable, emptied, cut short or holding a line that is no ID, its own or another's, before it marks anything, as the backup refuses such a list", async () => {
    const dm = await account();
    const c = await campaign([[dm.id, "dm"]]);
    await addImages(c, 1);
    // So every list holds at least one ID.
    const gone = await account();
    await withDb((db) => db.query("delete from users where id = $1", [gone.id]));
    const older = await goodOnce();
    const name = await goodOnce();
    const count0 = lines(await read(`${older}.deleted`)).length;
    assert.ok(count0 >= 1);

    const nameless = await restore("hoard-2026-01-01-000000-zzzzzzzz");
    assert.equal(nameless.code, 2);
    assert.match(nameless.stderr, /^hoard-2026-01-01-000000-zzzzzzzz is not a good backup/);
    assert.match(nameless.stderr, /Good backups, oldest first:/);
    assert.equal((await restore("")).code, 2);
    // A dump and its lists with no completion record, as a run stopped before its last step leaves them.
    await asApp(`mv /backups/${older}.good /backups/held`, { backups: "rw" });
    const unrecorded = await restore(older);
    assert.equal(unrecorded.code, 2);
    assert.match(unrecorded.stderr, new RegExp(`^${older} is not a good backup: it has no completion record`));
    await asApp(`mv /backups/held /backups/${older}.good`, { backups: "rw" });
    await nothingMarked(dm.id, "not good");

    const after = " Every list on the backups volume is read, whichever backup is chosen, since the newest holds each deletion before it. Nothing was restored.";
    for (const [whose, what, script, words] of [
      [older, "a line that is no ID", `sed -i '1s/.*/not an id/' /backups/${older}.deleted`, `${older}'s list can't be read, or has a line that is no account ID`],
      [older, "an unreadable list", `chmod 000 /backups/${older}.deleted`, `${older}'s list can't be read, or has a line that is no account ID`],
      [older, "no list", `rm /backups/${older}.deleted`, `${older}'s list is gone`],
      [older, "an emptied list", `: > /backups/${older}.deleted`, `${older}'s list holds 0 IDs where its record counts ${count0}`],
      [older, "a list cut by a line", `sed -i '$d' /backups/${older}.deleted`, `${older}'s list holds ${count0 - 1} IDs where its record counts ${count0}`],
      [older, "a list cut mid-line", `n=$(stat -c %s /backups/${older}.deleted) && head -c $((n - 5)) /backups/${older}.deleted > /tmp/cut && cat /tmp/cut > /backups/${older}.deleted`, `${older}'s list holds ${count0 - 1} IDs where its record counts ${count0}`],
      // Another backup's list, the newest's among them, read whichever backup is chosen.
      [name, "the newest list unreadable", `chmod 000 /backups/${name}.deleted`, `${name}'s list can't be read, or has a line that is no account ID`],
    ] as const) {
      await asApp(`cp /backups/${whose}.deleted /backups/saved`, { backups: "rw" });
      await asApp(script, { backups: "rw" });
      const r = await restore(older);
      assert.equal(r.code, 1, what);
      assert.equal(r.stderr, `The deleted accounts' IDs can't be read whole: ${words}.${after}\n`, what);
      await nothingMarked(dm.id, what);
      const b = await backup();
      assert.equal(b.code, 1, what);
      assert.match(lastLine(b.stderr), new RegExp(`^backup \\S+: failed: the deleted accounts' IDs could not be read whole: ${words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), what);
      await asApp(`rm -f /backups/${whose}.deleted && mv /backups/saved /backups/${whose}.deleted && chmod 600 /backups/${whose}.deleted`, { backups: "rw" });
    }
  });

  test("the restore refuses a file list that does not match its record or its dump, and a backup missing a listed file, before it marks anything", async () => {
    const dm = await account();
    const c = await campaign([[dm.id, "dm"]]);
    const [image] = await addImages(c, 2);
    const name = await goodOnce();
    const listed = lines(await read(`${name}.files`)).length;
    const mismatch = `${name}'s file list does not match its completion record or its dump, so it cannot be restored whole. Nothing was restored. Choose another backup.`;
    for (const [what, script] of [
      ["a list cut by a line", `sed -i '$d' /backups/${name}.files`],
      ["a list cut by a line, and its record's count with it", `sed -i '$d' /backups/${name}.files && sed -i 's/^count=.*/count=${listed - 1}/' /backups/${name}.good`],
    ] as const) {
      await asApp(`cp /backups/${name}.files /backups/saved-files && cp /backups/${name}.good /backups/saved-good`, { backups: "rw" });
      await asApp(script, { backups: "rw" });
      const r = await restore(name);
      assert.equal(r.code, 1, what);
      assert.equal(r.stderr.split("\n")[0], mismatch, what);
      await nothingMarked(dm.id, what);
      await asApp(`mv /backups/saved-files /backups/${name}.files && mv /backups/saved-good /backups/${name}.good`, { backups: "rw" });
    }

    const missing = filesOf(image!)[0]!;
    await asApp(`mv /backups/images/${missing} /backups/held && rm -f ${IMAGES}/${missing}`, { backups: "rw" });
    const short = await restore(name);
    assert.equal(short.code, 1);
    assert.match(short.stderr, new RegExp(`^1 of the \\d+ image files ${name} lists are missing from the backups volume`));
    await nothingMarked(dm.id, "a missing file");
    await asApp(`mv /backups/held /backups/images/${missing} && cp /backups/images/${missing} ${IMAGES}/${missing}`, { backups: "rw" });
  });

  test("the restore refuses while the hoard service answers by name or anything is connected, when the merged list of deleted accounts does not fit in its /tmp, and when it can't write its mark, before it marks anything", async () => {
    const dm = await account();
    const name = await goodOnce();

    // A server left running, idle, with no connection open (D-261212-13).
    const server = `${RUN}-hoard`;
    containers.add(server);
    await docker(["run", "-d", "--name", server, "--network", NETWORK, "--network-alias", "hoard", "--entrypoint", "sleep", IMAGE, "600"]);
    try {
      const running = await restore(name);
      assert.equal(running.code, 1);
      assert.equal(running.stderr, "The hoard service is still running. Stop it first, with docker compose -f docker-compose.server.yml stop hoard, then restore again. Nothing was restored.\n");
      await nothingMarked(dm.id, "the hoard service running");
    } finally {
      await exec("docker", ["rm", "-f", server]);
      containers.delete(server);
    }

    const held = new pg.Client({ connectionString: url() });
    await held.connect();
    try {
      const connected = await restore(name);
      assert.equal(connected.code, 1);
      assert.match(connected.stderr, /^Something is still connected to the database\. Stop hoard first/);
    } finally {
      await held.end();
    }
    await nothingMarked(dm.id, "a connected database");

    // More IDs than a 4 KiB /tmp holds, on a full disk that BusyBox's awk writes to and still exits 0.
    const saved = (await volumeFile("deleted-accounts")) ?? "";
    await asApp(`{ ${Array.from({ length: 200 }, () => `echo ${randomUUID()}`).join("; ")}; } >> ${IMAGES}/deleted-accounts`);
    const seeded = await volumeFile("deleted-accounts");
    try {
      const full = await restore(name, {}, { tmp: "mode=1777,size=4k" });
      assert.equal(full.code, 1, full.stdout + full.stderr);
      assert.equal(full.stderr, "The deleted accounts' IDs did not fit in the restore's /tmp, which holds about 450,000. Nothing was restored.\n");
      await nothingMarked(dm.id, "a /tmp too small");
      assert.equal(await volumeFile("deleted-accounts"), seeded, "the image volume's file as it was");
    } finally {
      await asApp(`printf '%s' '${saved}' > ${IMAGES}/deleted-accounts`);
    }

    // The mark's place taken by a folder, so it can't be written.
    await asApp(`mkdir ${IMAGES}/restore-pending`);
    try {
      const unmarked = await restore(name);
      assert.equal(unmarked.code, 1);
      assert.equal(unmarked.stderr, "The image volume could not be written. Nothing was restored.\n");
      assert.equal(await count("select 1 from restore_pending"), 0);
      assert.equal(await count("select 1 from users where id = $1", [dm.id]), 1);
    } finally {
      await asApp(`rmdir ${IMAGES}/restore-pending`);
    }
  });

  test("an ID appended to the image volume's file while the restore runs, after it merged the records and before it marks anything, stays in the file and goes into the restored record (M4B6-OPUS-12)", async () => {
    const name = await goodOnce();
    const appended = randomUUID();
    const run = await Detached.start("restore", [name], { BACKUP_TEST_PAUSE: "merged" });
    await run.pausedAt("merged");
    // As the admin command's delete-account, run in a container of its own, appends once its deletion commits.
    await asApp(`printf '\\n%s\\n' ${appended} >> ${IMAGES}/deleted-accounts`);
    await run.resume();
    const { code, logs } = await run.done();
    assert.equal(code, 0, logs);
    assert.ok(lines((await volumeFile("deleted-accounts")) ?? "").includes(appended), "the image volume's file keeps it");
    assert.equal(await count("select 1 from deleted_accounts where id = $1", [appended]), 1, "and the restored record holds it");
    assert.ok(await finishFromVolume());
    await startDb();
  });

  test("a backup never copies a file over its copy at another length, at its place or in the trash, and names it, and setting aside moves each aside, puts the copy in its place and lets the next backup be good (M4B6-FABLE-15)", async () => {
    const dm = await account();
    const [placed, trashed] = await addImages(await campaign([[dm.id, "dm"]]), 2);
    await goodOnce();
    // The second image was deleted after the dump of the next backup, its files waiting in the trash, where one is damaged.
    await toTrash(trashed!);
    const day = trashDay(new Date());
    const damagedPlace = filesOf(placed!)[1]!;
    const damagedTrash = path.posix.relative(IMAGES, trashedImagePaths(IMAGES, day, trashed!).full);
    await asApp(`printf 'not the picture' > ${IMAGES}/${damagedPlace}\nprintf 'damaged' > ${IMAGES}/${damagedTrash}`);
    const files = [...filesOf(placed!), ...filesOf(trashed!)];
    const copies = await digests(files, "store");
    const goodBefore = (await backups()).good;

    const refused = await backup();
    assert.equal(refused.code, 1, refused.stdout + refused.stderr);
    assert.deepEqual(otherLength(refused.stderr), { [damagedPlace]: "the file damaged and the copy whole", [damagedTrash]: "the file damaged and the copy whole" }, "each file named, at its place or in the trash, with which side is damaged");
    assert.match(lastLine(refused.stderr), /^backup \S+: failed: 2 listed image files are at another length than their copy, which an image's files never are, so each copy was kept\. Set them aside, then back up again \(docs\/operations\.md, Backups\)\.$/);
    assert.deepEqual(await digests(files, "store"), copies, "no copy written over");
    assert.deepEqual((await backups()).good, goodBefore, "and no completion record");

    const set = await setAside();
    assert.equal(set.code, 0, set.stdout + set.stderr);
    const aside = /^Setting aside into (set-aside\/\d{4}-\d{2}-\d{2}-\d{6}\.\w{6}) on the image volume:$/m.exec(set.stdout)?.[1];
    assert.ok(aside, set.stdout);
    assert.match(set.stdout, new RegExp(`^  ${damagedPlace.replace(/[.]/g, "\\.")}, its copy put in its place$`, "m"));
    assert.match(set.stdout, new RegExp(`^  ${damagedTrash.replace(/[.]/g, "\\.")}$`, "m"));
    assert.match(set.stdout, /^Set aside 2 image files at another length than their copy\.\n$/m);
    assert.deepEqual(await digests([damagedPlace], "images"), await digests([damagedPlace], "store"), "the copy is in its place");
    assert.equal((await asApp(`stat -c '%u %a' ${IMAGES}/${damagedPlace}`)).trim(), "1000 600", "the app's alone");
    assert.equal(await asApp(`cat ${IMAGES}/${aside}/${damagedPlace}`), "not the picture", "the file at its place kept aside");
    assert.equal(await asApp(`cat ${IMAGES}/${aside}/${damagedTrash}`), "damaged", "and the trash's");
    assert.equal((await asApp(`[ -e ${IMAGES}/${damagedTrash} ] || echo gone`)).trim(), "gone", "nothing put back into the trash");
    assert.deepEqual(await digests(files, "store"), copies);

    await goodOnce();
    assert.deepEqual(await digests(files, "store"), copies, "the next backup is good with the copies as they were");
    const again = await setAside();
    assert.equal(again.code, 0, again.stderr);
    assert.equal(again.stdout, "No image file is at another length than its copy. Nothing was set aside.\n");
  });

  test("setting aside puts a copy in place only where the copy is a whole WebP file and the file is not, leaves every other pair as it is, saying which side is damaged as the backup's refusal does, and the documented commands replace a damaged copy under the lock and put a file set aside back (D-261218-7)", async () => {
    const dm = await account();
    const [kept, moved] = await addImages(await campaign([[dm.id, "dm"]]), 2);
    await goodOnce();
    const [copyDamaged, bothWhole, bothDamaged] = filesOf(kept!) as [string, string, string];
    const fileDamaged = filesOf(moved!)[0]!;
    const all = [copyDamaged, bothWhole, bothDamaged, fileDamaged];
    // A copy cut short, as a power cut before its bytes were on disk could leave one, a whole file of another length at
    // its place, a pair each damaged, and a damaged file whose copy is whole.
    await asApp([`truncate -s 600 /backups/images/${copyDamaged}`, `truncate -s 700 /backups/images/${bothDamaged}`].join("\n"), { backups: "rw" });
    await asApp([webpFile(`${IMAGES}/${bothWhole}`, 5_000), ...[bothDamaged, fileDamaged].map((f) => `printf 'not the picture' > ${IMAGES}/${f}`), `printf '%s\\n' ${copyDamaged} > ${IMAGES}/restore-other-length`].join("\n"));
    const before = { images: await digests(all, "images"), store: await digests(all, "store") };
    const treeBefore = await setAsideTree();
    const words = { [copyDamaged]: "the copy damaged and the file whole", [bothWhole]: "both whole", [bothDamaged]: "both damaged" };

    const refused = await backup();
    assert.equal(refused.code, 1, refused.stdout + refused.stderr);
    assert.deepEqual(otherLength(refused.stderr), { ...words, [fileDamaged]: "the file damaged and the copy whole" }, "each named with which side is damaged");

    const set = await setAside();
    assert.equal(set.code, 1, set.stdout + set.stderr);
    const aside = asideIn(set.stdout);
    assert.match(set.stdout, new RegExp(`^  ${fileDamaged.replace(/[.]/g, "\\.")}, its copy put in its place$`, "m"));
    assert.deepEqual(stayed(set.stderr), words, "each other pair named, with which side is damaged");
    assert.equal(lastLine(set.stderr), "Set aside 1 image files at another length than their copy. 3 stay as they are with their copies, as named above (docs/operations.md, Backups). No backup is good while one at its place stays.");
    assert.deepEqual(await digests(all, "images"), { ...before.images, [fileDamaged]: before.store[fileDamaged] }, "only the damaged file with a whole copy took it");
    assert.deepEqual(await digests(all, "store"), before.store, "and no copy changed");
    assert.deepEqual((await setAsideTree()).filter((p) => !treeBefore.includes(p) && p.includes(".webp ")), [`${aside}/${fileDamaged} ${before.images[fileDamaged]}`], "nothing else aside");
    assert.equal(await volumeFile("restore-other-length"), `${copyDamaged}\n`, "the restore's list kept while a file stays");

    // The operator settles each pair that stays: here by replacing its copy with the file at its place.
    for (const file of [copyDamaged, bothWhole, bothDamaged]) {
      const r = await documented(/\/backups\/\.lock rm \/backups\/images\/\S+/, [`/backups/images/${file}`]);
      assert.equal(r.code, 0, r.stdout + r.stderr);
    }
    await goodOnce();
    assert.deepEqual(await digests(all, "store"), await digests(all, "images"), "the next backup copies each file whose copy went, which every backup shares");
    const again = await setAside();
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.equal(again.stdout, "No image file is at another length than its copy. Nothing was set aside.\n");
    assert.equal(await volumeFile("restore-other-length"), null);

    // A file set aside goes back as docs/operations.md says, and the backup refuses it again.
    const back = await documented(/\/backups\/\.lock mv \/data\/images\/set-aside\/\S+ \/data\/images\/campaigns\/\S+/, [`${IMAGES}/${aside}/${fileDamaged}`, `${IMAGES}/${fileDamaged}`]);
    assert.equal(back.code, 0, back.stdout + back.stderr);
    assert.equal(await asApp(`cat ${IMAGES}/${fileDamaged}`), "not the picture");
    const refusedAgain = await backup();
    assert.equal(refusedAgain.code, 1);
    assert.deepEqual(otherLength(refusedAgain.stderr), { [fileDamaged]: "the file damaged and the copy whole" });
    assert.equal((await setAside()).code, 0);
    const removed = await documented(/-rf \/data\/images\/set-aside/, []);
    assert.equal(removed.code, 0, removed.stdout + removed.stderr);
    assert.deepEqual(await setAsideTree(), [], "and what it set aside is deleted with the documented command");
  });

  test("a file in the trash whose copy is damaged stays with it, which no backup refuses once its image is deleted, and the documented command copies the file over its copy under the lock, keeping it for every older backup that lists it (M4BT-OPUS-07)", async () => {
    const dm = await account();
    const [image] = await addImages(await campaign([[dm.id, "dm"]]), 1);
    const older = await goodOnce();
    // Deleted, its row first and then its files to the trash, as the app does, and its copy cut short since.
    await withDb((db) => db.query("delete from assets where id = $1", [image!.id]));
    await toTrash(image!);
    const day = trashDay(new Date());
    const full = filesOf(image!)[0]!;
    const trashed = path.posix.relative(IMAGES, trashedImagePaths(IMAGES, day, image!).full);
    await asApp(`truncate -s 600 /backups/images/${full}`, { backups: "rw" });

    await goodOnce();
    const set = await setAside();
    assert.equal(set.code, 1, set.stdout + set.stderr);
    assert.deepEqual(stayed(set.stderr), { [trashed]: "the copy damaged and the file whole" });
    assert.equal(lastLine(set.stderr), "Set aside 0 image files at another length than their copy. 1 stay as they are with their copies, as named above (docs/operations.md, Backups).", "nothing says a backup is refused");

    const copied = await documented(/\/backups\/\.lock cp \/data\/images\/trash\/\S+ \/backups\/images\/\S+/, [`${IMAGES}/${trashed}`, `/backups/images/${full}`]);
    assert.equal(copied.code, 0, copied.stdout + copied.stderr);
    assert.deepEqual(Object.values(await digests([full], "store")), Object.values(await digests([trashed], "images")), "the copy is the file in the trash");
    const again = await setAside();
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.equal(again.stdout, "No image file is at another length than its copy. Nothing was set aside.\n");
    assert.ok(lines(await read(`${older}.files`)).includes(full), "the older backup that lists it");
    assert.equal((await asApp(`stat -c '%u %a' /backups/images/${full}`)).trim(), "1000 600", "the copy still the app's alone");
  });

  test("a side that cannot be read is named so, never damaged, in the backup's refusal and by set-aside, which counts the pair as failed and moves nothing until its mode is fixed (M4BT-FABLE-08)", async () => {
    const dm = await account();
    const [one, two] = await addImages(await campaign([[dm.id, "dm"]]), 2);
    await goodOnce();
    const copyUnread = filesOf(one!)[0]!;
    const fileUnread = filesOf(two!)[0]!;
    // Each file cut short, one copy and the other file then made unreadable, as a hand's chmod might leave them.
    await asApp([copyUnread, fileUnread].map((f) => `printf 'not the picture' > ${IMAGES}/${f}`).join("\n"));
    await asApp(`chmod 000 /backups/images/${copyUnread}`, { backups: "rw" });
    await asApp(`chmod 000 ${IMAGES}/${fileUnread}`);
    const modes = () => asApp(`stat -c '%a %s' ${IMAGES}/${copyUnread} ${IMAGES}/${fileUnread} /backups/images/${copyUnread} /backups/images/${fileUnread}`);
    const before = await modes();
    try {
      const refused = await backup();
      assert.equal(refused.code, 1, refused.stdout + refused.stderr);
      assert.deepEqual(otherLength(refused.stderr), { [copyUnread]: "the copy cannot be read", [fileUnread]: "the file cannot be read" });

      const set = await setAside();
      assert.equal(set.code, 1, set.stdout + set.stderr);
      assert.equal(set.stdout, "", "nothing moved");
      const fix = "Make each the app user's, UID 1000, readable by it, then set aside again.";
      assert.match(set.stderr, new RegExp(`^  ${copyUnread.replace(/[.]/g, "\\.")} and its copy stay as they are: the copy cannot be read\\. ${fix.replace(/[.]/g, "\\.")}$`, "m"));
      assert.match(set.stderr, new RegExp(`^  ${fileUnread.replace(/[.]/g, "\\.")} and its copy stay as they are: the file cannot be read\\. ${fix.replace(/[.]/g, "\\.")}$`, "m"));
      assert.doesNotMatch(set.stderr, /damaged/, "neither named damaged");
      assert.equal(lastLine(set.stderr), "Set aside 0 image files at another length than their copy. 2 could not be: set aside again.");
      assert.equal(await modes(), before, "both pairs as they were");
    } finally {
      await asApp(`chmod 600 /backups/images/${copyUnread}`, { backups: "rw" });
      await asApp(`chmod 600 ${IMAGES}/${fileUnread}`);
    }
    const again = await setAside();
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /^Set aside 2 image files at another length than their copy\.$/m);
    assert.deepEqual(await digests([copyUnread, fileUnread], "images"), await digests([copyUnread, fileUnread], "store"));
  });

  test("a file whose copy cannot land beside it stays at its place as it was, with no .restoring and nothing aside, the list kept, and a run stopped between linking the file aside and renaming the copy over it leaves the file at its place for the next run to settle, keeping both (M4BTAIL-ASTRA-01, M4BT-OPUS-01)", async () => {
    const dm = await account();
    const [image] = await addImages(await campaign([[dm.id, "dm"]]), 1);
    await goodOnce();
    const file = filesOf(image!)[0]!;
    const folder = `${IMAGES}/${path.posix.dirname(file)}`;
    await asApp(`printf 'not the picture' > ${IMAGES}/${file}\nprintf '%s\\n' ${file} > ${IMAGES}/restore-other-length`);
    const copy = (await digests([file], "store"))[file]!;
    const damaged = (await digests([file], "images"))[file]!;
    const treeBefore = await setAsideTree();
    const restoring = async () => (await asApp(`ls -a ${folder}`)).includes(".restoring");

    // Its folder read-only, so the copy cannot be written beside it.
    await asApp(`chmod 500 ${folder}`);
    try {
      const r = await setAside();
      assert.equal(r.code, 1, r.stdout + r.stderr);
      assert.match(r.stderr, new RegExp(`^  ${file.replace(/[.]/g, "\\.")} could not be set aside, or its copy put in its place$`, "m"));
      assert.equal(lastLine(r.stderr), "Set aside 0 image files at another length than their copy. 1 could not be: set aside again.");
    } finally {
      await asApp(`chmod 700 ${folder}`);
    }
    assert.deepEqual(await digests([file], "images"), { [file]: damaged }, "the file at its place as it was");
    assert.equal(await restoring(), false, "no .restoring left");
    assert.deepEqual(await setAsideTree(), treeBefore, "nothing aside, not even an empty folder");
    assert.equal(await volumeFile("restore-other-length"), `${file}\n`, "and the list kept");

    const [entry, ...args] = setAsideRun();
    const run = await Detached.start("restore", args, { BACKUP_TEST_PAUSE: "linked" }, { entrypoint: [entry!] });
    await run.pausedAt("linked");
    assert.deepEqual(await digests([file], "images"), { [file]: damaged }, "linked aside, the file is still at its place");
    await run.kill();
    assert.deepEqual(await digests([file], "images"), { [file]: damaged }, "and stays there when the run stops");
    const linked = (await setAsideTree()).filter((p) => !treeBefore.includes(p) && p.endsWith(`/${file} ${damaged}`));
    assert.equal(linked.length, 1, "the stopped run's link aside");

    const again = await setAside();
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.deepEqual(await digests([file], "images"), { [file]: copy }, "the next run puts the copy in its place");
    assert.equal(await asApp(`cat ${IMAGES}/${asideIn(again.stdout)}/${file}`), "not the picture", "with the file aside");
    const after = await setAsideTree();
    assert.ok(after.includes(linked[0]!), "and the stopped run's link kept too");
    assert.ok(!after.some((p) => p.includes("/.work.")), "the stopped run's working folder cleared");
    assert.equal(await restoring(), false, "and its .restoring");
    assert.equal(await volumeFile("restore-other-length"), null);
  });

  test("setting aside reads a walk whose errors pass 64 KiB as the failure it is, and a list of its own it could not write in words of their own, setting nothing aside either way (M4BT-FABLE-02)", async () => {
    const dm = await account();
    const [image] = await addImages(await campaign([[dm.id, "dm"]]), 1);
    await goodOnce();
    const file = filesOf(image!)[0]!;
    await asApp(`printf 'not the picture' > ${IMAGES}/${file}\nprintf '%s\\n' ${file} > ${IMAGES}/restore-other-length`);
    const damaged = await digests([file], "images");
    const treeBefore = await setAsideTree();
    const unchanged = async (what: string) => {
      assert.deepEqual(await digests([file], "images"), damaged, `${what}: the file at its place as it was`);
      assert.equal(await volumeFile("restore-other-length"), `${file}\n`, `${what}: the list kept`);
      assert.deepEqual(await setAsideTree(), treeBefore, `${what}: nothing aside, and no working folder left`);
    };

    // 2,000 folders it cannot read, each a line of about 75 bytes of find's words.
    const junk = `${IMAGES}/campaigns/${randomUUID()}`;
    await asApp(`mkdir -p ${junk} && cd ${junk} && i=0 && while [ $i -lt 2000 ]; do mkdir d$i; i=$((i + 1)); done && chmod 000 d*`);
    try {
      const r = await setAside();
      assert.equal(r.code, 1, r.stdout);
      assert.equal(lastLine(r.stderr), "The image volume or the backups volume could not be read whole: Permission denied. Nothing was set aside.");
      assert.equal(r.stdout, "");
    } finally {
      await asApp(`chmod 700 ${junk}/d* && rm -rf ${junk}`);
    }
    await unchanged("a walk it could not read");

    const [entry, ...args] = setAsideRun();
    const run = await Detached.start("restore", args, { BACKUP_TEST_PAUSE: "walking" }, { entrypoint: [entry!] });
    await run.pausedAt("walking");
    // A folder in the list's place, so its write fails as on a full disk, with no words from the walk.
    await asApp(`for work in ${IMAGES}/set-aside/.work.*; do mkdir "$work/found"; done`);
    await run.resume();
    const { code, logs } = await run.done();
    assert.equal(code, 1, logs);
    assert.equal(lastLine(logs), "The image files could not be compared with their copies, since the list of those at another length could not be written whole to the image volume. Nothing was set aside.");
    await unchanged("a list it could not write");

    assert.equal((await setAside()).code, 0);
  });

  test("setting aside keeps its working files on the image volume, so its small /tmp holds any number of files at another length, and has each copy on disk before it says so and removes the restore's list (M4BTAIL-ASTRA-02, M4BT-OPUS-05)", async () => {
    const dm = await account();
    const files = (await addImages(await campaign([[dm.id, "dm"]]), 20)).flatMap(filesOf);
    await goodOnce();
    await asApp([...files.map((f) => `printf 'not the picture' > ${IMAGES}/${f}`), `printf '%s\\n' ${files[0]} > ${IMAGES}/restore-other-length`].join("\n"));
    const spy = syncSpy();
    // 60 files at another length, a line of about 110 bytes each, past a /tmp of 4 KiB.
    const r = await setAside({ ...spy.opts, tmp: "mode=1777,size=4k" });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^Set aside 60 image files at another length than their copy\.$/m);
    assert.deepEqual(spy.calls(r.stderr).map((c) => c.list), [true], "one sync, while the restore's list is still there");
    assert.deepEqual(await digests(files, "images"), await digests(files, "store"));
    assert.equal(await volumeFile("restore-other-length"), null);
    assert.ok(!(await setAsideTree()).some((p) => p.includes("/.work.")), "its working folder gone");
  });

  test("a backup has every new copy on disk under its .part name before any takes its final name, so no power cut leaves a copy cut short under one (D-261218-14)", async () => {
    const dm = await account();
    const files = (await addImages(await campaign([[dm.id, "dm"]]), 2)).flatMap(filesOf);
    const before = (await backups()).store.length;
    const spy = syncSpy();
    const r = await backup(spy.opts.env, spy.opts);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const first = spy.calls(r.stderr)[0];
    const after = await backups();
    assert.deepEqual(after.parts, []);
    assert.ok(files.every((f) => after.store.includes(f)));
    assert.deepEqual({ parts: first?.parts, finals: first?.finals }, { parts: after.store.length - before, finals: before }, "at the first sync each new copy is a .part and none is under its final name");
  });

  test("a restore that cannot write its list of files at another length removes an older one, says so, and keeps its stage at database (M4BT-FABLE-06)", async () => {
    const dm = await account();
    const [image] = await addImages(await campaign([[dm.id, "dm"]]), 1);
    const name = await goodOnce();
    const file = filesOf(image!)[0]!;
    // An older restore's list, and a folder where this one's would be written.
    await asApp([`printf 'not the picture' > ${IMAGES}/${file}`, `printf '%s\\n' campaigns/older > ${IMAGES}/restore-other-length`, `mkdir ${IMAGES}/restore-other-length.part`].join("\n"));
    try {
      const r = await restore(name);
      assert.equal(r.code, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /^The list of the files at another length could not be written to the image volume\. Set them aside, which puts a whole copy in place of each damaged file, then run this restore again\.$/m);
      assert.equal((await volumeFile("restore-pending"))?.trim(), "database");
      assert.equal(await volumeFile("restore-other-length"), null, "no older list left to read");
    } finally {
      await asApp(`rmdir ${IMAGES}/restore-other-length.part`);
    }
    assert.equal((await setAside()).code, 0);
    const again = await restore(name);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.ok(await finishFromVolume());
    await startDb();
  });

  test("a restore that cannot put image files back names the first 10, each missing or at another length than its copy, lists every one at another length on the image volume for setting aside, and finish-restore --images-missing finishes it, deleting every recorded account, where finish-restore alone refuses (D-261212-17, M4B6-OPUS-14)", async () => {
    const dm = await account();
    const images = await addImages(await campaign([[dm.id, "dm"]]), 4);
    const gone = await account();
    const name = await goodOnce();
    await withDb((db) => db.query("delete from users where id = $1", [gone.id]));
    const ours = images.flatMap(filesOf).sort();
    // Eleven files at their place at another length than their copy, which the restore never writes over, and one whose copy it cannot read.
    const unread = ours[5]!;
    const other = ours.filter((file) => file !== unread);
    await asApp(other.map((file) => `printf 'not the picture' > ${IMAGES}/${file}`).join("\n"));
    await asApp(`rm -f ${IMAGES}/${unread} && chmod 000 /backups/images/${unread}`, { backups: "rw" });
    const kind = (file: string) => (file === unread ? "missing" : "at another length than its copy");
    try {
      // cp names the copy it cannot read before the restore's own words.
      const words = (r: Result) => lines(r.stderr).filter((line) => !line.startsWith("cp: ")).join("\n") + "\n";
      const first = await restore(name);
      assert.equal(first.code, 1, first.stdout + first.stderr);
      assert.match(first.stderr, new RegExp(`^cp: can't open '/backups/images/${unread.replace(/[.]/g, "\\.")}': Permission denied$`, "m"));
      assert.equal(
        words(first),
        [
          "The database is restored, but 12 of its image files are not in place: 1 missing (1 failed to copy) and 11 at another length than their copy, which the restore never writes over. The first of them:",
          ...ours.slice(0, 10).map((file) => `  ${kind(file)}: ${file}`),
          "All 11 files at another length are listed in restore-other-length on the image volume. Set them aside, which puts a whole copy in place of each damaged file, then run this restore again.",
          "If files fail each time, finish-restore --images-missing finishes the restore without them (docs/operations.md, Restoring a backup).",
          "",
        ].join("\n"),
      );
      assert.equal(await volumeFile("restore-other-length"), `${other.join("\n")}\n`, "every file at another length, past the 10 named");
      assert.equal((await volumeFile("restore-pending"))?.trim(), "database");

      const set = await setAside();
      assert.equal(set.code, 0, set.stdout + set.stderr);
      assert.match(set.stdout, /^Set aside 11 image files at another length than their copy\.$/m);
      assert.deepEqual(await digests(other, "images"), await digests(other, "store"), "each copy in its place");
      assert.equal(await volumeFile("restore-other-length"), null, "and the list goes once each is set aside");
      // A list left by an earlier restore, which one that finds no file at another length removes.
      await asApp(`printf '%s\\n' ${other[0]} > ${IMAGES}/restore-other-length`);

      const second = await restore(name);
      assert.equal(second.code, 1, second.stdout + second.stderr);
      assert.equal(
        words(second),
        [
          "The database is restored, but 1 of its image files are not in place: 1 missing (1 failed to copy) and 0 at another length than their copy, which the restore never writes over. The first of them:",
          `  missing: ${unread}`,
          "Run this restore again.",
          "If files fail each time, finish-restore --images-missing finishes the restore without them (docs/operations.md, Restoring a backup).",
          "",
        ].join("\n"),
      );
      assert.equal(await volumeFile("restore-other-length"), null);
      assert.equal((await volumeFile("restore-pending"))?.trim(), "database");

      await assert.rejects(finishFromVolume(), { message: RESTORE_IMAGES_INCOMPLETE });
      assert.equal(await count("select 1 from users where id = $1", [gone.id]), 1, "the dump brought it back");
      const done = await finishFromVolume({ imagesMissing: true });
      assert.ok(done?.accounts.includes(gone.id));
      assert.equal(await count("select 1 from users where id = $1", [gone.id]), 0, "and it went again");
      assert.equal(await count("select 1 from restore_pending"), 0);
      await startDb();
    } finally {
      await asApp([`chmod 600 /backups/images/${unread}`, ...ours.map((file) => `rm -f ${IMAGES}/${file} && cp /backups/images/${file} ${IMAGES}/${file}`)].join("\n"), { backups: "rw" });
    }
  });

  test("a machine named hoard outside the database's network, which an engine that forwards unknown names might find, does not stop the restore (M4B6-FABLE-13)", async () => {
    const name = await goodOnce();
    const r = await restore(name, {}, { addHost: "hoard:10.99.0.1" });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(await finishFromVolume());
    await startDb();
  });

  test("a restore killed before the dump, between the dump and its IDs, before the files or before its end leaves the server refusing to start and finish-restore refusing it, and running it again finishes it from the image volume's own record (D-261212-12)", async () => {
    const points = ["marked", "dumped", "restored", "copied"] as const;
    const gone = await Promise.all(points.map(() => account()));
    const dm = await account();
    const [image] = await addImages(await campaign([[dm.id, "dm"]]), 1);
    const name = await goodOnce();
    for (const [i, point] of points.entries()) {
      // Deleted after the dump, so recorded in the database alone, and a file the restore must put back.
      const who = gone[i]!.id;
      await withDb((db) => db.query("delete from users where id = $1", [who]));
      const after = await account();
      await asApp(`rm -f ${IMAGES}/${filesOf(image!)[0]}`);

      const run = await Detached.start("restore", [name], { BACKUP_TEST_PAUSE: point });
      await run.pausedAt(point);
      await run.kill();
      assert.equal(await count("select 1 from restore_pending"), 1, point);
      assert.equal((await volumeFile("restore-pending"))?.trim(), point === "marked" || point === "dumped" ? "" : "database", `${point}: marked, at no end, and the database back once its IDs are`);
      await assert.rejects(startDb(), { message: RESTORE_UNFINISHED }, point);
      assert.equal(await count("select 1 from users where id = $1", [after.id]), point === "marked" ? 1 : 0, `${point}: the database is ${point === "marked" ? "untouched" : "the dump's"}`);
      assert.ok(lines((await volumeFile("deleted-accounts")) ?? "").includes(who), `${point}: the image volume's file holds the deletion`);
      if (point === "dumped") assert.equal(await count("select 1 from deleted_accounts where id = $1", [who]), 0, "the dump's record lacks it, so only the image volume's file holds it");
      await assert.rejects(finishFromVolume(), { message: point === "marked" || point === "dumped" ? RESTORE_NOT_AT_END : RESTORE_IMAGES_INCOMPLETE }, point);
      assert.equal(await count("select 1 from restore_pending"), 1, `${point}: finish-restore changed nothing`);

      const again = await restore(name);
      assert.equal(again.code, 0, again.stdout + again.stderr);
      const done = await finishFromVolume();
      assert.ok(done?.accounts.includes(who), `${point}: deleted again`);
      assert.equal(await count("select 1 from users where id = any($1)", [[who, after.id]]), 0, point);
      const file = filesOf(image!)[0]!;
      assert.deepEqual(await digests([file], "images"), await digests([file], "store"), `${point}: the file put back`);
      await startDb();
    }
  });

  test("a backup taken before an update restores onto the database the update set up, over a table whose key points at pages, a policy that reads pages and a trigger that calls one of the dump's functions, in one transaction that a run stopped partway rolls back (D-261218-9)", async () => {
    const dm = await account();
    const campaignId = await campaign([[dm.id, "dm"]]);
    const pageId = randomUUID();
    await withDb((db) =>
      db.query(`insert into pages (id, campaign_id, type, title, title_keys, audience, body) values ($1, $2, 'place', 'The Docks', '{docks}', 'dms', '{"type":"doc","content":[]}')`, [pageId, campaignId]),
    );
    const [image] = await addImages(campaignId, 1);
    const name = await goodOnce();
    // The public schema's owner, grants and comment, as Postgres and the schema's run leave them.
    const schemaOf = () =>
      withDb(async (db) => (await db.query<{ owner: string; acl: string; comment: string }>("select nspowner::regrole::text as owner, nspacl::text as acl, obj_description(oid, 'pg_namespace') as comment from pg_namespace where nspname = 'public'")).rows[0]);
    const schemaBefore = await schemaOf();
    // What a newer build's schema run adds, as a table no schema of this build makes, named as no milestone's will be.
    const newer = async () => {
      await withDb(async (db) => {
        await db.query("create table public.newer_build_standin (campaign_id uuid not null, page_id uuid not null, body text not null, foreign key (campaign_id, page_id) references public.pages (campaign_id, id) on delete cascade)");
        await db.query("alter table public.newer_build_standin enable row level security");
        await db.query("create policy newer_build_standin_read on public.newer_build_standin using (exists (select 1 from public.pages p where p.campaign_id = newer_build_standin.campaign_id and p.id = newer_build_standin.page_id and p.campaign_id = public.hoard_campaign_id()))");
        await db.query("create trigger newer_build_standin_bytes after delete on public.newer_build_standin for each row execute function public.hoard_page_bytes_moved()");
        await db.query("insert into public.newer_build_standin values ($1, $2, 'The vault is under the docks.')", [campaignId, pageId]);
      });
    };
    await newer();
    const whole = async (what: string) => {
      assert.equal(await count("select 1 from pages where id = $1 and title = 'The Docks'", [pageId]), 1, `${what}: the page`);
      assert.equal(await count("select 1 from assets where id = $1", [image!.id]), 1, `${what}: its image`);
      assert.equal(await count("select 1 from campaign_members where campaign_id = $1 and account_id = $2 and role = 'dm'", [campaignId, dm.id]), 1, `${what}: its DM`);
    };
    const standin = () => withDb(async (db) => (await db.query<{ found: boolean }>("select to_regclass('public.newer_build_standin') is not null as found")).rows[0]!.found);

    // Stopped with the schema dropped and the dump not yet in: nothing of it was committed.
    const run = await Detached.start("restore", [name], { BACKUP_TEST_PAUSE: "emptied" });
    await run.pausedAt("emptied");
    await waitFor(
      "the restore's drop, holding its lock",
      async () => (await count("select 1 from pg_locks l join pg_class c on c.oid = l.relation where c.relname = 'pages' and l.mode = 'AccessExclusiveLock' and l.granted and l.database = (select oid from pg_database where datname = current_database())")) === 1,
    );
    await run.kill();
    await waitFor("the stopped restore's session gone", async () => (await count("select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend'")) === 0);
    assert.equal(await standin(), true, "the newer table is still there");
    assert.equal(await count("select 1 from newer_build_standin"), 1, "with its row");
    await whole("rolled back");
    assert.equal(await count("select 1 from restore_pending"), 1, "and the mark, committed before, stays");
    await assert.rejects(finishFromVolume(), { message: RESTORE_NOT_AT_END });

    // A dump cut short once the schema is dropped, so pg_restore fails partway through its script: nothing commits.
    const cut = await Detached.start("restore", [name], { BACKUP_TEST_PAUSE: "emptied" });
    await cut.pausedAt("emptied");
    const dump = `/backups/${name}.dump`;
    await asApp(`cp ${dump} /backups/whole.hold && truncate -s $(( $(stat -c %s ${dump}) / 2 )) ${dump}`, { backups: "rw" });
    try {
      await cut.resume();
      const { code, logs } = await cut.done();
      assert.equal(code, 1, logs);
      assert.match(logs, /^The database restore failed, and was rolled back\. The server will not start until a restore runs whole\. Fix what the lines above name, then run this restore again, or restore another backup\.$/m);
    } finally {
      await asApp(`mv /backups/whole.hold ${dump}`, { backups: "rw" });
    }
    assert.equal(await standin(), true, "a failed dump leaves the newer table");
    await whole("failed");

    const again = await restore(name);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.equal(await standin(), false, "the database is the dump's alone");
    await whole("restored");
    assert.equal(await count("select 1 from restore_pending"), 1, "the mark's row kept through the drop, so the server still refuses to start");
    assert.ok(await finishFromVolume());
    assert.equal(await count("select 1 from restore_pending"), 0);
    await startDb();
    await whole("finished");
    assert.deepEqual(await schemaOf(), schemaBefore, "the public schema made again as it was");
  });

  test("large objects, which belong to no schema, neither fail a restore nor commit part of one: a backup leaves them out, a restore unlinks those the database holds, and a dump made before that, holding one, restores whole or changes nothing (D-261218-17, M4BT-OPUS-06)", async () => {
    const dm = await account();
    const campaignId = await campaign([[dm.id, "dm"]]);
    const pageId = randomUUID();
    await withDb((db) =>
      db.query(`insert into pages (id, campaign_id, type, title, title_keys, audience, body) values ($1, $2, 'place', 'The Docks', '{docks}', 'dms', '{"type":"doc","content":[]}')`, [pageId, campaignId]),
    );
    // Any role can make one, as db/schema.sql notes, so the app's role alone could have left this.
    const largeObject = async (text: string) => (await withDb((db) => db.query<{ oid: number }>("select lo_from_bytea(0, convert_to($1, 'UTF8')) as oid", [text]))).rows[0]!.oid;
    const largeObjects = () => withDb(async (db) => (await db.query<{ oid: number; text: string }>("select oid, (select convert_from(lo_get(oid), 'UTF8')) as text from pg_largeobject_metadata order by oid")).rows);
    const restored = async (name: string, what: string) => {
      const r = await restore(name);
      assert.equal(r.code, 0, `${what}: ${r.stdout}${r.stderr}`);
      assert.equal(r.stderr, "", `${what}: no warning, as of pg_restore's BEGIN inside the restore's own`);
      assert.ok(await finishFromVolume(), what);
      await startDb();
    };
    // A backup as one made before backups left large objects out: its dump replaced by pg_dump's own, as the
    // backup service runs it, with the script's options but that one.
    const withLargeObjects = async (name: string) => {
      const r = await exec("docker", serviceArgs("backup", ["-c", `umask 077 && exec pg_dump --format=custom --exclude-table=public.restore_pending --exclude-table-data=public.auth_sessions --exclude-table-data=public.email_tokens --exclude-table-data=public.sso_flows --exclude-table-data=public.sso_proofs --exclude-table-data=public.rate_events --file=/backups/${name}.dump`], { entrypoint: ["sh"] }));
      assert.equal(r.code, 0, r.stderr);
      assert.match(await asApp(`pg_restore --list /backups/${name}.dump`), /BLOB/);
    };

    // A backup leaves out the one the database holds, and a restore unlinks it.
    await largeObject("a stray");
    const name = await goodOnce();
    assert.doesNotMatch(await asApp(`pg_restore --list /backups/${name}.dump`), /BLOB/, "the backup leaves large objects out");
    await restored(name, "one held by the database alone");
    assert.deepEqual(await largeObjects(), [], "and the restore unlinks it");

    // A dump that holds one the database holds too, which pg_restore makes again under the same OID.
    const both = await largeObject("in the dump and the database");
    const older = await goodOnce();
    await withLargeObjects(older);
    await restored(older, "one in the dump and the database");
    assert.deepEqual(await largeObjects(), [{ oid: both, text: "in the dump and the database" }], "the dump's, made again");

    // A dump that holds one the database does not, then fails after it, in a policy naming a role that is gone.
    const role = `hoard_itest_gone_${randomBytes(4).toString("hex")}`;
    await withDb(async (db) => {
      await db.query(`create role ${role}`);
      await db.query(`create policy itest_gone on public.pages to ${role} using (true)`);
    });
    const only = await largeObject("in the dump alone");
    const failing = await goodOnce();
    await withLargeObjects(failing);
    await withDb(async (db) => {
      await db.query("select lo_unlink($1)", [only]);
      await db.query("drop policy itest_gone on public.pages");
      await db.query(`drop role ${role}`);
    });
    const after = await account();
    assert.equal((await largeObjects()).length, 1, "the database holds one before the restore");
    const r = await restore(failing);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stderr, new RegExp(`role "${role}" does not exist`));
    assert.match(r.stderr, /^The database restore failed, and was rolled back\./m);
    // The batches before the restore's transaction take the database's own large objects, which the app never makes,
    // and nothing of the transaction commits, so the dump's are not there either (D-261218-18).
    assert.deepEqual(await largeObjects(), [], "nothing committed: the dump's large objects are not there");
    assert.equal(await count("select 1 from users where id = $1", [after.id]), 1, "and the account made after the dump stays");
    assert.equal(await count("select 1 from pages where id = $1", [pageId]), 1);
    await restored(older, "a good backup after the failure");
  });

  test("a restore over 20,000 large objects, which the app's role can make in a second, unlinks them a thousand a transaction before its own, and passes (D-261218-18, M4BT-FABLE-07)", async () => {
    const name = await goodOnce();
    // Owned by the app's role, as one statement injected through it would leave them. In one transaction, unlinking
    // these overflows the lock table at Postgres's default max_locks_per_transaction.
    await withDb(async (db) => {
      await db.query(`set role ${TEST_APP_ROLE}`);
      await db.query("select count(lo_create(0)) from generate_series(1, 20000)");
    });
    assert.ok((await count("select 1 from pg_largeobject_metadata")) >= 20_000);
    const r = await restore(name);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.stderr, "");
    assert.equal(await count("select 1 from pg_largeobject_metadata"), 0, "every one unlinked");
    assert.ok(await finishFromVolume());
    await startDb();
  });

  test("a restore stops its batches at one for each thousand large objects it counted and two more, so something that keeps making them cannot hold it there, and restores nothing (M4BT-OPUS-08)", async () => {
    const name = await goodOnce();
    const after = await account();
    const run = await Detached.start("restore", [name], { BACKUP_TEST_PAUSE: "counted" });
    await run.pausedAt("counted");
    // The count read none, so two batches. Made as the app's role, as a role connected after the restore's check could.
    await withDb(async (db) => {
      await db.query(`set role ${TEST_APP_ROLE}`);
      await db.query("select count(lo_create(0)) from generate_series(1, 5000)");
    });
    await run.resume();
    const { code, logs } = await run.done();
    assert.equal(code, 1, logs);
    assert.match(
      logs,
      /^Something kept making large objects, which the app never makes, while the restore deleted them\. Nothing else in the database was restored, and the server will not start until a restore runs whole\. Stop whatever is connected to the database, then run this restore again\.$/m,
    );
    assert.equal(await count("select 1 from pg_largeobject_metadata"), 3000, "two batches of a thousand, then it stopped");
    assert.equal(await count("select 1 from users where id = $1", [after.id]), 1, "nothing of the dump went in");
    assert.equal(await count("select 1 from restore_pending"), 1, "and the mark stays, so the server will not start");
    await assert.rejects(startDb(), { message: RESTORE_UNFINISHED });

    // Once nothing makes them, the restore runs whole.
    const again = await restore(name);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.equal(await count("select 1 from pg_largeobject_metadata"), 0, "every one unlinked");
    assert.equal(await count("select 1 from users where id = $1", [after.id]), 0, "the dump's database");
    assert.ok(await finishFromVolume());
    await startDb();
  });

  test("a restore's batches end at the first that unlinks fewer than a thousand, so large objects made after its count by something that then stopped do not stop it at the bound (FU1-OPUS-02)", async () => {
    const name = await goodOnce();
    const after = await account();
    const run = await Detached.start("restore", [name], { BACKUP_TEST_PAUSE: "counted" });
    await run.pausedAt("counted");
    // The count read none, so two batches: a thousand, then the last 500, which ends the loop with none left.
    await withDb(async (db) => {
      await db.query(`set role ${TEST_APP_ROLE}`);
      await db.query("select count(lo_create(0)) from generate_series(1, 1500)");
    });
    await run.resume();
    const { code, logs } = await run.done();
    assert.equal(code, 0, logs);
    assert.doesNotMatch(logs, /Something kept making large objects/);
    assert.equal(await count("select 1 from pg_largeobject_metadata"), 0, "every one unlinked");
    assert.equal(await count("select 1 from users where id = $1", [after.id]), 0, "the dump's database");
    assert.ok(await finishFromVolume());
    await startDb();
  });
});

/** Polls until `check` answers true, or fails after 10 seconds. */
async function waitFor(what: string, check: () => Promise<boolean>): Promise<void> {
  const until = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > until) assert.fail(`never: ${what}`);
    await sleep(100);
  }
}
