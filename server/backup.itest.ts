import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { DEVELOPMENT_SECRET_KEY } from "./config.ts";
import { prepareDatabase, runSchemaOn } from "./db.ts";
import { storedImagePaths, trashedImagePaths, type StoredImage } from "./images/paths.ts";
import { trashDay } from "./images/trash.ts";
import { TEST_APP_ROLE } from "./itesting.ts";
import { finishRestore, RESTORE_UNFINISHED } from "./restore.ts";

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
 * Image files here are random bytes under the names server/images/paths.ts
 * gives them: the script copies by name and length and never looks inside.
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
const VOLUMES = { images: `${RUN}-images`, backups: `${RUN}-backups` };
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

async function docker(args: string[], input?: string): Promise<string> {
  const r = await exec("docker", args, { input });
  if (r.code !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The compose file's services ----------------------------------------------------

type Service = {
  image?: string;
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

/**
 * `docker run` for a service as the compose file defines it, with the test's
 * own network, volumes and image, and the test's database password. A run
 * named `name` stays after it ends, for a detached run.
 */
function serviceArgs(name: "backup" | "restore", args: string[], opts: { env?: Record<string, string>; detach?: string } = {}): string[] {
  const s = config.services[name]!;
  const out = ["run", ...(opts.detach ? ["-d", "--name", opts.detach] : ["--rm"]), "-i"];
  if (s.user) out.push("--user", s.user);
  if (s.read_only) out.push("--read-only");
  if (s.init) out.push("--init");
  for (const cap of s.cap_drop ?? []) out.push("--cap-drop", cap);
  for (const cap of s.cap_add ?? []) out.push("--cap-add", cap);
  for (const opt of s.security_opt ?? []) out.push("--security-opt", opt);
  for (const t of s.tmpfs ?? []) out.push("--tmpfs", t);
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
  const [entry, ...entryArgs] = s.entrypoint ?? [];
  out.push("--entrypoint", entry!, IMAGE, ...entryArgs, ...(args.length > 0 ? args : (s.command ?? [])));
  return out;
}

function backup(env: Record<string, string> = {}): Promise<Result> {
  return exec("docker", serviceArgs("backup", [], { env }));
}

function restore(name: string, env: Record<string, string> = {}): Promise<Result> {
  return exec("docker", serviceArgs("restore", [name], { env }));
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

  static async start(service: "backup" | "restore", args: string[], env: Record<string, string>): Promise<Detached> {
    const name = `${RUN}-run-${randomBytes(4).toString("hex")}`;
    containers.add(name);
    await docker(serviceArgs(service, args, { env, detach: name }));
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
      lines.push(`mkdir -p ${IMAGES}/${path.posix.dirname(file)} && head -c ${size} /dev/urandom > ${IMAGES}/${file}`);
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

// The parts -------------------------------------------------------------------

describe("docker/backup-images.sh", { concurrency: false }, () => {
  before(async () => {
    assert.equal((await exec("docker", ["version", "--format", "{{.Server.Version}}"])).code, 0, "these tests need Docker");
    config = await composeConfig(true);
    const postgres = config.services.postgres!;
    const build = config.services.backup!.build!;
    await docker(["build", "-q", "--network", "none", "-t", IMAGE, "-f", path.join(build.context, build.dockerfile), ...Object.entries(build.args).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]), build.context]);
    await docker(["network", "create", "--internal", NETWORK]);
    for (const v of Object.values(VOLUMES)) await docker(["volume", "create", v]);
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

  test("the compose services: the postgres image's own build, the app's user with no capabilities, the database's network alone, the images read-only for the backup, no secret key, and neither starts with up", async () => {
    const { postgres, backup: b, restore: r, hoard } = config.services;
    for (const [name, s] of [["backup", b!], ["restore", r!]] as const) {
      assert.deepEqual(s.build?.args, { POSTGRES_IMAGE: postgres!.image }, `${name} is built from the postgres image`);
      assert.equal(path.basename(s.build!.dockerfile), "backup.Dockerfile");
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
    assert.deepEqual(r!.entrypoint, ["sh", "/backup/backup-images.sh", "restore"]);
    assert.equal(config.networks["hoard-data"]?.internal, true, "no route out");
    assert.ok("SECRET_KEY" in hoard!.environment);
    assert.deepEqual(Object.keys((await composeConfig(false)).services).sort(), ["egress", "hoard", "postgres"], "up starts neither");

    // The image makes /backups the app user's, so a new backups volume starts writable by the backup alone.
    assert.equal((await docker(["run", "--rm", "--network", "none", "--entrypoint", "stat", IMAGE, "-c", "%u:%g %a", "/backups"])).trim(), "1000:1000 700");
    // And the reason the services run as that user: root without capabilities cannot read an image the app keeps owner-only.
    const [image] = await addImages(await campaign([[(await account()).id, "dm"]]), 1);
    const file = `${IMAGES}/${filesOf(image!)[0]}`;
    const asRoot = await exec("docker", ["run", "--rm", "--network", "none", "--user", "0:0", "--cap-drop", "ALL", "-v", `${VOLUMES.images}:${IMAGES}:ro`, "--entrypoint", "cat", IMAGE, file]);
    assert.notEqual(asRoot.code, 0);
    assert.match(asRoot.stderr, /Permission denied/);
    await withDb((c) => c.query("delete from assets where id = $1", [image!.id]));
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

  test("a good backup lists three files an image from the dump's own rows, copies each whole, leaves out sessions, email links, rate counts and the restore's table, and keeps every deleted account's ID", async () => {
    const dm = await account();
    const c = await campaign([[dm.id, "dm"]]);
    const images = [...(await addImages(c, 2)), ...(await addImages(c, 1, { phone: false })), ...(await addImages(c, 1, { phone: false, pipeline: 1 }))];
    // What the dump must not hold.
    await withDb(async (db) => {
      await db.query("insert into auth_sessions (id, user_id, token_hash, device_label, expires_at) values ($1, $2, $3, 'Test device', now() + interval '1 day')", [randomUUID(), dm.id, randomBytes(32)]);
      await db.query("insert into email_tokens (token_hash, purpose, email, user_id, expires_at) values ($1, 'confirm', $2, $3, now() + interval '1 day')", [randomBytes(32), dm.email, dm.id]);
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
      for (const table of ["auth_sessions", "email_tokens", "rate_events"]) {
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

  test("a restore runs as the app's user, puts each file back at its row's place, a file copied from the trash and all three of an image among them, and leaves the server refusing to start until finish-restore deletes again the accounts deleted since", async () => {
    const dm = await account();
    const player = await account();
    const c = await campaign([[dm.id, "dm"], [player.id, "player"]]);
    const [stays, swept] = await addImages(c, 2);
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
    assert.equal(await count("select 1 from deleted_accounts where id = $1", [player.id]), 1, "the record holds the deletion since the dump");
    assert.equal(await count("select 1 from restore_pending"), 1);
    assert.equal((await asApp(`[ -e ${IMAGES}/restore-pending ] && echo marked`)).trim(), "marked");
    assert.ok(lines(await asApp(`cat ${IMAGES}/deleted-accounts`)).includes(player.id), "and so does the image volume's file");
    await assert.rejects(prepareDatabase({ DATABASE_URL: url(), appRole: TEST_APP_ROLE, secretKey: DEVELOPMENT_SECRET_KEY }, { warn: () => undefined }), { message: RESTORE_UNFINISHED });

    // finish-restore, as the admin command runs it, then the file mark it removes from the image volume.
    const done = await withPool((pool) => finishRestore({ pool, dir: "/nonexistent-image-dir", schema: () => runSchemaOn(pool, TEST_APP_ROLE), choices: new Map(), ask: null, cleanup: { afterDeletion: async () => undefined } }));
    assert.ok(done?.accounts.includes(player.id));
    assert.equal(await count("select 1 from users where id = $1", [player.id]), 0);
    await clearMarks();
    await prepareDatabase({ DATABASE_URL: url(), appRole: TEST_APP_ROLE, secretKey: DEVELOPMENT_SECRET_KEY }, { warn: () => undefined });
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
    await withPool((pool) => finishRestore({ pool, dir: "/nonexistent-image-dir", schema: () => runSchemaOn(pool, TEST_APP_ROLE), choices: new Map(), ask: null, cleanup: { afterDeletion: async () => undefined } }));
    await clearMarks();
  });

  test("the restore refuses a backup that is not good, a deleted-accounts list it cannot read, its own or the newest, a backup missing a listed file, and a connected database, before it marks anything", async () => {
    const dm = await account();
    const c = await campaign([[dm.id, "dm"]]);
    const [image] = await addImages(c, 1);
    const older = await goodOnce();
    const name = await goodOnce();
    const nothingMarked = async (what: string) => {
      assert.equal(await count("select 1 from restore_pending"), 0, what);
      assert.equal((await asApp(`[ -e ${IMAGES}/restore-pending ] && echo marked || echo none`)).trim(), "none", what);
      assert.equal(await count("select 1 from users where id = $1", [dm.id]), 1, what);
    };
    // Changes made after the backups, which a refused restore must leave.
    const later = await account();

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
    await nothingMarked("not good");

    for (const [what, script, words] of [
      ["a line that is no ID", `printf 'not an id\\n' >> /backups/${older}.deleted`, `${older}'s list of deleted accounts can't be read whole`],
      ["an unreadable list", `chmod 000 /backups/${older}.deleted`, `${older}'s list of deleted accounts can't be read whole`],
      ["no list", `mv /backups/${older}.deleted /backups/held`, `${older}'s list of deleted accounts can't be read whole`],
    ] as const) {
      const saved = await asApp(`cp /backups/${older}.deleted /tmp/x 2>/dev/null && cat /tmp/x || true`);
      await asApp(script, { backups: "rw" });
      const r = await restore(older);
      assert.equal(r.code, 1, what);
      assert.match(r.stderr, new RegExp(`^${words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), what);
      await nothingMarked(what);
      await asApp(`rm -f /backups/${older}.deleted /backups/held && printf '%s' '${saved}' > /backups/${older}.deleted`, { backups: "rw" });
    }
    // Another backup's list, the newest's among them, read whichever backup is chosen.
    await asApp(`chmod 000 /backups/${name}.deleted`, { backups: "rw" });
    const newest = await restore(older);
    assert.equal(newest.code, 1);
    assert.match(newest.stderr, new RegExp(`^${name}'s list of deleted accounts can't be read whole, and every backup's list is read, whichever is chosen`));
    await nothingMarked("the newest list");
    await asApp(`chmod 600 /backups/${name}.deleted`, { backups: "rw" });

    const missing = filesOf(image!)[0]!;
    await asApp(`mv /backups/images/${missing} /backups/held && rm -f ${IMAGES}/${missing}`, { backups: "rw" });
    const short = await restore(name);
    assert.equal(short.code, 1);
    assert.match(short.stderr, new RegExp(`^1 of the \\d+ image files ${name} lists are missing from the backups volume`));
    await nothingMarked("a missing file");
    await asApp(`mv /backups/held /backups/images/${missing} && cp /backups/images/${missing} ${IMAGES}/${missing}`, { backups: "rw" });

    const held = new pg.Client({ connectionString: url() });
    await held.connect();
    try {
      const connected = await restore(name);
      assert.equal(connected.code, 1);
      assert.match(connected.stderr, /^Something is still connected to the database\. Stop hoard first/);
    } finally {
      await held.end();
    }
    await nothingMarked("a connected database");
    assert.equal(await count("select 1 from users where id = $1", [later.id]), 1);
  });

  test("a restore killed before the dump, or right after the dump is back, leaves the server refusing to start, and running it again finishes it", async () => {
    const name = await goodOnce();
    for (const point of ["marked", "restored"]) {
      const after = await account();
      const run = await Detached.start("restore", [name], { BACKUP_TEST_PAUSE: point });
      await run.pausedAt(point);
      await run.kill();
      assert.equal(await count("select 1 from restore_pending"), 1, point);
      assert.equal((await asApp(`[ -e ${IMAGES}/restore-pending ] && echo marked`)).trim(), "marked", point);
      await assert.rejects(prepareDatabase({ DATABASE_URL: url(), appRole: TEST_APP_ROLE, secretKey: DEVELOPMENT_SECRET_KEY }, { warn: () => undefined }), { message: RESTORE_UNFINISHED }, point);
      assert.equal(await count("select 1 from users where id = $1", [after.id]), point === "marked" ? 1 : 0, `${point}: the database is ${point === "marked" ? "untouched" : "the dump's"}`);
      const again = await restore(name);
      assert.equal(again.code, 0, again.stdout + again.stderr);
      assert.equal(await count("select 1 from users where id = $1", [after.id]), 0);
      await clearMarks();
    }
  });
});
