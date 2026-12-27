import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import fc from "fast-check";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import * as Y from "yjs";
import { runSettings } from "#core/testing/property.ts";
import { CLOSE } from "#shared/live/limits.ts";
import type { LiveFacts, ModeWhy } from "#shared/live/messages.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { setPreview, withReadOnlyScope, withScope } from "../campaigns/scope.ts";
import { asShown } from "../fixtures/asShown.ts";
import { insertSession, liveConfig, openSocket, until, type TestSession, type TestSocket } from "../fixtures/live.ts";
import { freshIp, insertAccount, insertImage, insertPage, insertUse, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { projectImages, projectLabels, projectLinks } from "../pages/project.ts";
import { anchorsIn } from "../pages/secrets.ts";
import { LogCapture } from "../testing.ts";
import { docsOf, editorJson, jsonOf } from "../fixtures/liveStates.ts";
import { liveOf } from "./socket.ts";

/**
 * The live projection against an independent model (docs/design/m5-coediting.md,
 * section 12's Projection row, as milestone 5a's commit 2 builds it).
 * Random campaigns of DMs, Players and Viewers, pages of every audience and
 * owner, former members' and Viewers' only-me pages among them, secrets of
 * every audience in random order, links and images in bodies and inside
 * secrets, the trash and the archive. Sockets of every member open pages,
 * as their own viewer or, a DM's alone, as a preview of the party or of a
 * Player (section 5.10), two for each member, so every rule meets a viewer
 * with two tabs (LIVE-ANSWERS-OPUS-10), and random writes run between the steps: through
 * the real routes (a page's or a secret's audience, **Delete page**,
 * **Restore**, **Delete now**, a role change, a removal, a leave and an
 * archive or a reopen), each sent by an account the model lets make it or
 * by one it refuses, which must answer the exact status and code the model
 * gives, or as the owner in SQL followed by the 60-second check. Every run
 * also tries directed steps among its random ones: a Player or a Viewer
 * opens a page on both its sockets and loses it, and gains and loses a
 * secret on a page it holds, and a floor over 10 runs or more fails when
 * one of those never occurred, since a run's random steps can leave a try
 * nothing to reach (LIVE-ANSWERS-OPUS-11).
 * After each step every message each socket received is held to the model
 * as the state then stands:
 *
 * - An `opened` or `update` concerns only a page its viewer reads, and names exactly the secrets that viewer reads, in the model's order, with their anchors beside the body's state alone.
 * - Every state an `opened`, an `update` or a `reset` carries holds the JSON of the very document it names, each seeded with words of its own, a state comes only with its history, and a stored state vector reaches a writer with no preview alone.
 * - A page the viewer lost closes `gone`, a refused open answers `gone` whatever the reason, and every page still held keeps the model's mode, reason and secrets.
 * - `mode` is edit exactly when the model says W, no preview and outside the trash (D-261222-150). A `mode` comes only for a change of the mode or its reason, carries the model's reason when it turns a page read, and the page's facts.
 * - `rev` and `labels` reach a writer with no preview alone, as `bodyRev` does (M5D-OPUS-43).
 * - Each `facts` equals `projectLinks()`'s and `projectImages()`'s answers, and a writer's labels `projectLabels()`'s, read in a transaction of the same scope, a preview's in a read-only one with `hoard.preview` set, and holds the handles, targets, images and labels the model gives.
 * - Mode numbers rise by one at each `opened` and `mode`, and a departed account's sockets close `4001` with the reason `ended` and nothing sent before.
 * - An `opened` or `closed` carries the number of the open it answers, or of the open whose subscription it ends (D-261225-1), and nothing about a page comes after the socket's `close` of it (D-261224-2).
 *
 * The model reads nothing from the database. After every step the stored
 * roles, archive, audiences, lists and trash are checked against it, so a
 * model that drifted fails as itself and never as a message.
 */

const { seed, runs } = runSettings(process.env);
const ACCOUNTS = 5;
const ROLES = ["dm", "player", "viewer"] as const;
type Role = (typeof ROLES)[number];
type ItemAudience = "dms" | "party" | "chosen";
/** How long a step's answers may take on a loaded machine. */
const WAIT_MS = 20_000;
/** A page ID no campaign holds, which every socket must answer as one its viewer may not read. */
const MISSING_PAGE = "00000000-0000-4000-8000-000000000000";
/** The access read every open, recheck and 60-second check makes, by a name only its statement holds. */
const ACCESS_READ = /as secret_ids/;

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let port: number;
let accounts: string[];
/** A page of another campaign that every account reads there, which no socket of a run's campaign may open. */
let foreignPage: string;

/** The next query on the app's pool whose text matches `pattern`, held before it runs until the test resolves `resume`. */
let gate: { pattern: RegExp; reached: () => void; resume: Promise<void> } | null = null;

/** The app's pool, through which a test holds one query while it sends the socket more. */
function gated(inner: pg.Pool): pg.Pool {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop !== "connect") return Reflect.get(target, prop, receiver);
      return (...args: unknown[]) => {
        if (args.length > 0) return (target.connect as (...a: unknown[]) => unknown)(...args);
        return wrapped();
      };
      async function wrapped() {
        const client = await target.connect();
        return new Proxy(client, {
          get(c, p, r) {
            if (p !== "query") return Reflect.get(c, p, r);
            return async (text: unknown, ...rest: unknown[]) => {
              const held = gate;
              if (held && typeof text === "string" && held.pattern.test(text)) {
                gate = null;
                held.reached();
                await held.resume;
              }
              return (c.query as (...a: unknown[]) => Promise<unknown>)(text, ...rest);
            };
          },
        });
      }
    },
  });
}

/** Holds the next access read until the answer's `open()` is called. */
function holdNextRead(): { reached: Promise<void>; open: () => void } {
  let reached!: () => void;
  let open!: () => void;
  const reachedP = new Promise<void>((resolve) => (reached = resolve));
  const resume = new Promise<void>((resolve) => (open = resolve));
  gate = { pattern: ACCESS_READ, reached, resume };
  return { reached: reachedP, open };
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  // The 60-second check runs only when a step asks for it, so an owner's write in SQL reaches the sockets at the moment the model says it does.
  app = await buildApp({ config: liveConfig(db.url), pool: gated(pool), log: new LogCapture(), dist: null, live: { checkMs: 3_600_000 } });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
  accounts = [];
  for (let i = 0; i < ACCOUNTS; i++) accounts.push(await insertAccount(owner, { displayName: `Account ${i}` }));
  const other = await seedCampaign(
    owner,
    accounts.map((a, i) => [a, i === 0 ? "dm" : "player"] as const),
  );
  foreignPage = await insertPage(owner, { campaign: other, audience: "party" });
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

// The model: R, W and O of docs/design/m4-audiences.md, section 2, with a preview's viewer (section 5.4), and the live
// socket's mode, revision and reason of docs/design/m5-coediting.md, sections 2 and 5.9.

/** A document's JSON as seeded, its own words in each, which no write of a run changes. */
type DocJson = { type: "doc"; content: unknown[] };
type SecretModel = { id: string; audience: ItemAudience; readers: number[]; at: number; place: number; anchor: string; body: DocJson };
type PageModel = { id: string; owner: number | null; audience: ItemAudience | "author"; readers: number[]; trashed: boolean; deleted: boolean; rev: number; secrets: SecretModel[]; body: DocJson };

/** A body or secret of its own words, so a state sent for one document that holds another's fails. */
function wordsDoc(words: string): DocJson {
  return { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: words }] }] };
}
/** A link row by its source page's place, inside one of its secrets or its body, to a page by place or to none. */
type LinkModel = { handle: string; source: number; secret: string | null; target: number | null; detached: boolean; label: string | null };
/** An image's use by a page's body or one of its secrets. */
type UseModel = { page: number; secret: string | null; image: string };
type Model = { campaign: string; roles: Array<Role | null>; archived: boolean; pages: PageModel[]; links: LinkModel[]; uses: UseModel[] };
/** Whom a subscription reads as: the socket's own account, the party, or a Player by account. */
type Preview = "party" | number | null;

/** The viewer the policies read for: the account itself, or a DM's party or Player, else no one (D-261206-13). */
function viewerOf(m: Model, account: number, preview: Preview): { role: Role | null; id: number | null } {
  const role = m.roles[account] ?? null;
  if (preview === null) return { role, id: role === null ? null : account };
  if (role !== "dm") return { role: null, id: null };
  if (preview === "party") return { role: "viewer", id: null };
  return m.roles[preview] === "player" ? { role: "player", id: preview } : { role: null, id: null };
}

/** R: an only-me page to its owner while a member, with no preview, a DM's page to a DM, and outside the trash a shared one to its readers. */
function readable(m: Model, account: number, preview: Preview, p: PageModel | undefined): boolean {
  if (!p || p.deleted) return false;
  if (p.owner !== null) return preview === null && p.owner === account && m.roles[account] !== null;
  const v = viewerOf(m, account, preview);
  if (v.role === "dm") return true;
  if (p.trashed) return false;
  return (p.audience === "party" && (v.role === "player" || v.role === "viewer")) || (p.audience === "chosen" && v.role === "player" && p.readers.includes(v.id!));
}

/** A secret: its page's R, then every one for a DM, the party's for a Player or a Viewer, and a chosen one for a Player it names. */
function readsSecret(m: Model, account: number, preview: Preview, p: PageModel, s: SecretModel): boolean {
  if (!readable(m, account, preview, p)) return false;
  const v = viewerOf(m, account, preview);
  return v.role === "dm" || (s.audience === "party" && (v.role === "player" || v.role === "viewer")) || (s.audience === "chosen" && v.role === "player" && s.readers.includes(v.id!));
}

/** W with no preview: in an open campaign, a DM writes a page with no owner, and a DM or Player their own only-me page. */
function writes(m: Model, account: number, preview: Preview, p: PageModel): boolean {
  if (preview !== null || p.deleted) return false;
  const role = m.roles[account];
  if (m.archived || (role !== "dm" && role !== "player")) return false;
  return p.owner === null ? role === "dm" : p.owner === account;
}

/** O: who writes a page by role, whatever the archive, a preview's viewer included. */
function writesByRole(m: Model, account: number, preview: Preview, p: PageModel): boolean {
  if (p.owner === null) return viewerOf(m, account, preview).role === "dm";
  return p.owner === account && preview === null;
}

/** Edit mode is W, no preview and outside the trash (D-261222-150). */
function modeOf(m: Model, account: number, preview: Preview, p: PageModel): "read" | "edit" {
  return writes(m, account, preview, p) && !p.trashed ? "edit" : "read";
}

/** The reason a subscription carries: none in edit mode, else why the page reads. */
function reasonOf(m: Model, account: number, preview: Preview, p: PageModel): ModeWhy | null {
  return modeOf(m, account, preview, p) === "edit" ? null : whyOf(m, account, preview, p);
}

/** Why a page reads: its writer sent it to the trash, the campaign is archived for one who writes it by role, or else the role. */
function whyOf(m: Model, account: number, preview: Preview, p: PageModel): "trashed" | "archived" | "role" {
  if (p.trashed && writes(m, account, preview, p)) return "trashed";
  if (m.archived && writesByRole(m, account, preview, p)) return "archived";
  return "role";
}

function byOrder(a: SecretModel, b: SecretModel): number {
  return a.at - b.at || a.place - b.place || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The secrets the viewer reads, by index, then place, then ID. */
function secretsOf(m: Model, account: number, preview: Preview, p: PageModel): SecretModel[] {
  return p.secrets.filter((s) => readsSecret(m, account, preview, p, s)).sort(byOrder);
}

function secretOn(p: PageModel, id: string | null): SecretModel | undefined {
  return id === null ? undefined : p.secrets.find((s) => s.id === id);
}

/** Whether a row inside a secret, or in the body, is one the viewer reads. */
function readsPart(m: Model, account: number, preview: Preview, p: PageModel, secret: string | null): boolean {
  if (secret === null) return true;
  const s = secretOn(p, secret);
  return s !== undefined && readsSecret(m, account, preview, p, s);
}

/** The link map's handles and targets: attached rows the viewer reads whose target it reads outside the trash. */
function linksOf(m: Model, account: number, preview: Preview, p: PageModel): Record<string, string> {
  const at = m.pages.indexOf(p);
  const out: Record<string, string> = {};
  for (const l of m.links) {
    if (l.source !== at || l.detached || l.target === null || !readsPart(m, account, preview, p, l.secret)) continue;
    const t = m.pages[l.target]!;
    if (t.trashed || !readable(m, account, preview, t)) continue;
    out[l.handle] = t.id;
  }
  return out;
}

/** The images the body and the readable secrets use, by ID. */
function imagesOf(m: Model, account: number, preview: Preview, p: PageModel): string[] {
  const at = m.pages.indexOf(p);
  return [...new Set(m.uses.filter((u) => u.page === at && readsPart(m, account, preview, p, u.secret)).map((u) => u.image))].sort();
}

/** A writer's stored labels: every labeled row of the page it reads, detached or not, whatever its target. */
function labelsOf(m: Model, account: number, preview: Preview, p: PageModel): Record<string, string> {
  const at = m.pages.indexOf(p);
  return Object.fromEntries(m.links.filter((l) => l.source === at && l.label !== null && readsPart(m, account, preview, p, l.secret)).map((l) => [l.handle, l.label!]));
}

/** What a Player's leaving the role does to every list: out of each, an emptied `chosen` back to `dms` (hoard_forget_reader()). */
function setRole(m: Model, account: number, role: Role | null): void {
  if (m.roles[account] === "player" && role !== "player") {
    for (const listed of m.pages.flatMap((p): Array<{ audience: string; readers: number[] }> => [p, ...p.secrets])) {
      if (!listed.readers.includes(account)) continue;
      listed.readers = listed.readers.filter((r) => r !== account);
      if (listed.audience === "chosen" && listed.readers.length === 0) listed.audience = "dms";
    }
  }
  m.roles[account] = role;
}

/** A page gone for good: its secrets, its rows and its uses with it, and links to it dead. */
function deletePage(m: Model, p: PageModel): void {
  const at = m.pages.indexOf(p);
  p.deleted = true;
  p.secrets = [];
  m.links = m.links.filter((l) => l.source !== at);
  for (const l of m.links) if (l.target === at) l.target = null;
  m.uses = m.uses.filter((u) => u.page !== at);
}

function deleteSecret(m: Model, p: PageModel, s: SecretModel): void {
  p.secrets = p.secrets.filter((x) => x !== s);
  m.links = m.links.filter((l) => l.secret !== s.id);
  m.uses = m.uses.filter((u) => u.secret !== s.id);
}

const playersOf = (m: Model, picks: readonly boolean[]): number[] => picks.flatMap((on, i) => (on && m.roles[i] === "player" ? [i] : []));
const withRoles = (m: Model, pass: (role: Role | null) => boolean): number[] => m.roles.flatMap((r, i) => (pass(r) ? [i] : []));
const livePages = (m: Model): PageModel[] => m.pages.filter((p) => !p.deleted);
const liveSecrets = (m: Model): Array<{ page: PageModel; secret: SecretModel }> => livePages(m).flatMap((page) => page.secrets.map((secret) => ({ page, secret })));
const idsOf = (readers: readonly number[]): string[] => readers.map((r) => accounts[r]!).sort();

/** An audience a write asks for, its chosen Players kept to the campaign's Players, and one with none to pick only you. */
function audienceOf(m: Model, to: { audience: ItemAudience; readers: boolean[] }): { audience: ItemAudience; readers: number[] } {
  const readers = to.audience === "chosen" ? playersOf(m, to.readers) : [];
  return to.audience === "chosen" && readers.length === 0 ? { audience: "dms", readers: [] } : { audience: to.audience, readers };
}

// The shapes.

type Shape<A> = A extends fc.Arbitrary<infer T> ? T : never;

const itemShape = fc.record({ audience: fc.constantFrom<ItemAudience>("dms", "party", "chosen"), readers: fc.array(fc.boolean(), { minLength: ACCOUNTS, maxLength: ACCOUNTS }) });
/** A secret's audience and place: its index among the body's two and its order there, ties left to its ID. */
const secretShape = fc.record({ item: itemShape, at: fc.nat({ max: 1 }), place: fc.nat({ max: 2 }) });
/** A DM page of an audience, or an only-me page of any account by place: a member of any role, or one who left. */
const pageShape = fc.record({
  audience: fc.constantFrom<ItemAudience | "author">("dms", "party", "chosen", "author"),
  owner: fc.nat({ max: ACCOUNTS - 1 }),
  readers: fc.array(fc.boolean(), { minLength: ACCOUNTS, maxLength: ACCOUNTS }),
  trashed: fc.nat({ max: 4 }).map((n) => n === 0),
  secrets: fc.array(secretShape, { maxLength: 3 }),
});
const worldShape = fc.record({
  roles: fc.array(fc.option(fc.constantFrom(...ROLES), { nil: null, freq: 5 }), { minLength: ACCOUNTS, maxLength: ACCOUNTS }),
  firstDm: fc.nat({ max: ACCOUNTS - 1 }),
  archived: fc.nat({ max: 5 }).map((n) => n === 0),
  pages: fc.array(pageShape, { minLength: 1, maxLength: 6 }),
  // Each from a page by place, in its body or inside one of its secrets, to a page by place or to none, a dead link.
  links: fc.array(fc.record({ source: fc.nat(), secret: fc.option(fc.nat(), { nil: null }), target: fc.option(fc.nat(), { nil: null, freq: 6 }), detached: fc.nat({ max: 4 }).map((n) => n === 0), labeled: fc.boolean() }), { maxLength: 6 }),
  // Each a new image of its page's own budget, used by the page's body or by one of its secrets.
  images: fc.array(fc.record({ page: fc.nat(), secret: fc.option(fc.nat(), { nil: null }) }), { maxLength: 4 }),
});

const previewShape = fc.oneof(
  { arbitrary: fc.constant<Preview>(null), weight: 3 },
  { arbitrary: fc.constant<Preview>("party"), weight: 1 },
  { arbitrary: fc.nat({ max: ACCOUNTS - 1 }) as fc.Arbitrary<Preview>, weight: 2 },
);
/** Whether a write is sent by an account the model lets make it, or by one it refuses. */
const fitShape = fc.nat({ max: 4 }).map((n) => n > 0);
/** Opens of one socket sent together, each a page by place, another campaign's or none, as the socket's own viewer or a preview. */
const openShape = fc.record({ kind: fc.constant("open" as const), client: fc.nat(), pages: fc.array(fc.record({ page: fc.nat(), preview: previewShape }), { minLength: 1, maxLength: 3 }) });
const sqlShape = fc.oneof(
  fc.record({ what: fc.constant("share" as const), page: fc.nat(), to: itemShape }),
  fc.record({ what: fc.constant("trash" as const), page: fc.nat() }),
  fc.record({ what: fc.constant("reveal" as const), secret: fc.nat(), to: itemShape }),
  fc.record({ what: fc.constant("add" as const), page: fc.nat(), secret: secretShape }),
  fc.record({ what: fc.constant("drop" as const), secret: fc.nat() }),
  fc.record({ what: fc.constant("move" as const), secret: fc.nat(), at: fc.nat({ max: 1 }), place: fc.nat({ max: 2 }) }),
  fc.record({ what: fc.constant("role" as const), account: fc.nat({ max: ACCOUNTS - 1 }), role: fc.option(fc.constantFrom(...ROLES), { nil: null }) }),
  fc.record({ what: fc.constant("archive" as const) }),
  fc.record({ what: fc.constant("delete" as const), page: fc.nat() }),
);
const stepShape = fc.oneof(
  { arbitrary: openShape, weight: 5 },
  { arbitrary: fc.record({ kind: fc.constant("close" as const), client: fc.nat(), page: fc.nat() }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("share" as const), fit: fitShape, actor: fc.nat(), page: fc.nat(), to: itemShape }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constant("reveal" as const), fit: fitShape, actor: fc.nat(), secret: fc.nat(), to: itemShape }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constantFrom("trash" as const, "restore" as const, "purge" as const), fit: fitShape, actor: fc.nat(), page: fc.nat() }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constant("role" as const), fit: fitShape, actor: fc.nat(), target: fc.nat(), role: fc.constantFrom(...ROLES) }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("remove" as const), fit: fitShape, actor: fc.nat(), target: fc.nat() }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("leave" as const), fit: fitShape, actor: fc.nat(), heir: fc.nat() }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("archive" as const), fit: fitShape, actor: fc.nat() }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("sql" as const), change: sqlShape }), weight: 3 },
);
type Step = Shape<typeof stepShape>;
/**
 * Steps every run tries beside its random ones, since chance alone reaches
 * them too rarely (LIVE-ANSWERS-OPUS-2): a Player or a Viewer, by place
 * among them, opens a page on each of its sockets and loses it, and gains
 * and loses a secret on a page it holds, each at a place among the random
 * steps before the first that can change a role, so the run still holds
 * one (LIVE-ANSWERS-SOL-05).
 */
const directedShape = fc.record({ lose: fc.nat(), secret: fc.nat(), loseAt: fc.nat(), secretAt: fc.nat() });
type Directed = { kind: "lose" | "secret"; client: number };

// The sockets.

/**
 * The test's own pace for a socket's `open`, `close` and `ping`, under the
 * server's 10 a second with a burst of 30 (OTHER_RATE), so no message of a
 * step is dropped as a flood.
 */
class Pace {
  #tokens = 25;
  #at = Date.now();

  async take(): Promise<void> {
    for (;;) {
      const now = Date.now();
      this.#tokens = Math.min(25, this.#tokens + ((now - this.#at) * 8) / 1000);
      this.#at = now;
      if (this.#tokens >= 1) {
        this.#tokens -= 1;
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.ceil(((1 - this.#tokens) * 1000) / 8)));
    }
  }
}

/** A page a socket holds, as the messages it received built it. */
/** A page a socket holds, with the anchors it was sent, which come only once it holds the body's state (STORED-DOCS-OPUS-11). */
type Sub = { o: number; preview: Preview; mode: "read" | "edit"; why: ModeWhy | null; secrets: string[]; anchored: boolean; anchors: Map<string, string> };
type Client = {
  account: number;
  socket: TestSocket;
  view: Map<string, Sub>;
  /** The opens sent this step and not yet answered, by page, with whether the model expects `too_many_pages`. */
  asked: Map<string, { o: number; preview: Preview; tooMany: boolean }>;
  /** How many of the socket's messages the checks have read. */
  seen: number;
  /** The last mode number the socket received. */
  m: number;
  pace: Pace;
  /** Whether it sent an open or a close this step. */
  sent: boolean;
  closed: boolean;
};
type Run = { m: Model; sessions: TestSession[]; clients: Client[] };

async function connect(campaign: string, session: TestSession): Promise<TestSocket> {
  const s = await openSocket({ port, campaign, cookie: session.cookie, headers: { "cf-connecting-ip": freshIp() } });
  await s.hello(session);
  return s;
}

/** A ping answered, so the server has read everything the socket sent before and the socket has every message the server sent before the pong. */
async function roundTrip(c: Client): Promise<void> {
  await c.pace.take();
  c.socket.send({ t: "ping" });
  const pong = c.socket.next("pong", WAIT_MS);
  pong.catch(() => undefined);
  await Promise.race([
    pong,
    c.socket.closed.then(({ code, reason }) => {
      throw new Error(`the socket of account ${c.account} closed ${code} ${reason}`);
    }),
  ]);
}

/** Seeds a run's campaign as the owner, opens two sockets for each member, and returns the model. */
async function seedRun(shape: Shape<typeof worldShape>): Promise<Run> {
  const roles = [...shape.roles];
  roles[shape.firstDm] = "dm";
  // A member who is no DM, with a socket, so every run's directed steps have somebody to lose a page.
  if (!roles.some((r) => r === "player" || r === "viewer")) roles[(shape.firstDm + 1) % ACCOUNTS] = "player";
  const order = [shape.firstDm, ...roles.flatMap((r, i) => (r !== null && i !== shape.firstDm ? [i] : []))];
  const campaign = await seedCampaign(
    owner,
    order.map((i) => [accounts[i]!, roles[i]!] as const),
    { archived: shape.archived },
  );
  const m: Model = { campaign, roles, archived: shape.archived, pages: [], links: [], uses: [] };
  for (const [n, ps] of shape.pages.entries()) {
    const target = audienceOf(m, { audience: ps.audience === "author" ? "dms" : ps.audience, readers: ps.readers });
    const ownerOf = ps.audience === "author" ? ps.owner : null;
    const body = wordsDoc(`The body of page ${n}`);
    const id = await insertPage(owner, {
      campaign,
      body,
      owner: ownerOf === null ? undefined : accounts[ownerOf],
      audience: ownerOf === null ? target.audience : undefined,
      readers: ownerOf === null && target.audience === "chosen" ? idsOf(target.readers) : undefined,
      trashedAt: ps.trashed ? new Date() : null,
    });
    // A revision of its own, so a page's `rev` read from another page fails.
    await owner.query("update pages set body_rev = $2 where id = $1", [id, n + 1]);
    const page: PageModel = { id, owner: ownerOf, audience: ownerOf === null ? target.audience : "author", readers: ownerOf === null ? target.readers : [], trashed: ps.trashed, deleted: false, rev: n + 1, secrets: [], body };
    m.pages.push(page);
    // Secrets are a DM page's alone.
    if (ownerOf === null) for (const s of ps.secrets) await addSecret(m, page, s);
  }
  for (const [n, l] of shape.links.entries()) {
    const source = l.source % m.pages.length;
    const p = m.pages[source]!;
    const secret = l.secret === null || p.secrets.length === 0 ? null : p.secrets[l.secret % p.secrets.length]!.id;
    const link: LinkModel = { handle: randomUUID(), source, secret, target: l.target === null ? null : l.target % m.pages.length, detached: l.detached, label: l.labeled ? `Label ${n}` : null };
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at, source_secret, label)
       values ($1, $2, $3, 'body', $4, '', 0, 0, case when $5 then now() end, $6, $7)`,
      [p.id, link.handle, campaign, link.target === null ? null : m.pages[link.target]!.id, link.detached, link.secret, link.label],
    );
    m.links.push(link);
  }
  for (const [n, i] of shape.images.entries()) {
    const at = i.page % m.pages.length;
    const p = m.pages[at]!;
    const secret = i.secret === null || p.secrets.length === 0 ? null : p.secrets[i.secret % p.secrets.length]!.id;
    // Each image a size and phone flag of its own, so facts that gave one image's for another fail, unless
    // `projectImages()` itself swapped them, since `checkFacts()` reads its answer too.
    const image = await insertImage(owner, {
      campaign,
      owner: p.owner === null ? undefined : accounts[p.owner],
      createdBy: p.owner === null ? accounts[shape.firstDm] : undefined,
      width: 100 + n,
      height: 200 + n,
      phone: n % 2 === 0,
    });
    await insertUse(owner, campaign, p.id, image, secret ?? undefined);
    m.uses.push({ page: at, secret, image });
  }
  const sessions: TestSession[] = [];
  for (const account of accounts) sessions.push(await insertSession(owner, account));
  const clients: Client[] = [];
  for (const [account, role] of roles.entries()) {
    if (role === null) continue;
    for (let k = 0; k < 2; k++) {
      const socket = await connect(campaign, sessions[account]!);
      clients.push({ account, socket, view: new Map(), asked: new Map(), seen: socket.messages.length, m: 0, pace: new Pace(), sent: false, closed: false });
    }
  }
  return { m, sessions, clients };
}

/**
 * The anchor a write of the app gives a secret at block `at`: the one for that index in the page's stored body state.
 * With no state, a room's load builds the body and each anchor again from its index, so until then the secret takes
 * an anchor of its own, and an anchor sent for another secret fails.
 */
async function anchorFor(page: PageModel, id: string, at: number): Promise<Buffer> {
  const { rows } = await owner.query<{ state: Buffer | null }>("select body_ydoc as state from pages where id = $1", [page.id]);
  const state = rows[0]?.state ?? null;
  if (state === null) return randomBytes(6);
  const body = new Y.Doc();
  Y.applyUpdate(body, state);
  return Buffer.from(anchorsIn(body, [{ id, at }]).get(id)!);
}

/** A secret as the owner, with the anchor a write of the app gives it. */
async function addSecret(m: Model, page: PageModel, s: Shape<typeof secretShape>): Promise<void> {
  const { audience, readers } = audienceOf(m, s.item);
  const id = randomUUID();
  const anchor = await anchorFor(page, id, s.at);
  const body = wordsDoc(`The secret ${id}`);
  await owner.query("insert into page_secrets (campaign_id, page_id, id, audience, readers, body, anchor, at, place) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [
    m.campaign,
    page.id,
    id,
    audience,
    idsOf(readers),
    JSON.stringify(body),
    anchor,
    s.at,
    s.place,
  ]);
  page.secrets.push({ id, audience, readers, at: s.at, place: s.place, anchor: anchor.toString("base64"), body });
}

function pick<T>(list: readonly T[], n: number): T | undefined {
  return list.length === 0 ? undefined : list[n % list.length];
}

function liveClients(run: Run): Client[] {
  return run.clients.filter((c) => !c.closed);
}

function call(run: Run, who: number, method: "POST" | "DELETE", path: string, body?: unknown) {
  const session = run.sessions[who]!;
  return app.inject({
    method,
    url: `/api/campaigns/${run.m.campaign}${path}`,
    remoteAddress: freshIp(),
    // A JSON type with no body answers 400 bad_request, so it goes only with a body, as the client sends it.
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), "sec-fetch-site": "same-origin", cookie: session.cookie, [PAGE_SESSION_HEADER]: session.id },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

/** A refusal a route answers, by its status and code. */
type Refusal = { status: number; error: string };

/** What the model knows of a refused write's actor and page, from which each route's refusal follows. */
type Refused = { route: "audience" | "trash" | "restore" | "purge" | "role" | "remove" | "leave" | "archive"; role: Role | null; archived: boolean; reads: boolean; writes: boolean };

/**
 * The refusal the model expects, in the order each route checks: the
 * membership, the role, the archive, then the page under W, answered
 * `403 read_only` where its viewer reads it and `404` where it does not
 * (D-261206-32), and last what the page itself refuses: an only-me page
 * shares with no one, and **Delete now** takes a page in the trash alone.
 */
function refusalFor(r: Refused): Refusal {
  if (r.role === null) return { status: 404, error: "not_found" };
  if (r.route === "role" || r.route === "remove" || r.route === "archive") return { status: 403, error: "dm_only" };
  if (r.role === "viewer") return { status: 403, error: "read_only" };
  if (r.archived) return { status: 409, error: "campaign_archived" };
  if (!r.writes) return r.reads ? { status: 403, error: "read_only" } : { status: 404, error: "not_found" };
  if (r.route === "audience") return { status: 400, error: "invalid_body" };
  if (r.route === "purge") return { status: 409, error: "not_in_trash" };
  throw new Error(`a refusal the model does not know: ${JSON.stringify(r)}`);
}

/** A route's answer: a success when the model lets the account make the write, else the exact refusal it expects. */
function answered(res: { statusCode: number; body: string }, want: Refusal | null, label: string): void {
  if (want === null) {
    assert.ok(res.statusCode >= 200 && res.statusCode < 300, `${label} answered ${res.statusCode} ${res.body}`);
    return;
  }
  const error = res.statusCode >= 400 ? ((JSON.parse(res.body) as { error?: unknown }).error ?? null) : null;
  assert.deepEqual({ status: res.statusCode, error }, want, `${label} was refused as the model says: ${res.body}`);
}

/** The model's facts about the actor and the page a refused write names. */
function refused(m: Model, route: Refused["route"], actor: number, p?: PageModel): Refused {
  return {
    route,
    role: m.roles[actor] ?? null,
    archived: m.archived,
    reads: p !== undefined && readable(m, actor, null, p),
    writes: p !== undefined && writesByRole(m, actor, null, p),
  };
}

/** The audience route's body for an audience the model holds. */
function audienceBody(to: { audience: ItemAudience; readers: number[] }, item?: { kind: "secret"; id: string }): object {
  return { audience: to.audience, ...(to.audience === "chosen" ? { readers: to.readers.map((r) => accounts[r]!) } : {}), ...(item === undefined ? {} : { item }) };
}

/** What a DM's screen shows of whom a page's secrets are set for, which a share of the page says (D-261225-17). */
function shownOf(page: PageModel) {
  return { secrets: page.secrets.map(({ id, audience, readers }) => ({ id, audience, readers: readers.map((r) => ({ id: accounts[r]!, displayName: "" })) })) };
}

/** The account a write is sent by: one of those the model lets make it, or with `fit` false one of the rest, or null when there is none. */
function actorFor(fit: boolean, n: number, allowed: (account: number) => boolean): number | null {
  const all = Array.from({ length: ACCOUNTS }, (_, i) => i);
  return pick(all.filter((a) => allowed(a) === fit), n) ?? null;
}

/** Runs one step against the server and the model, and answers the accounts that departed in it. */
async function apply(run: Run, step: Step, label: string): Promise<Set<number>> {
  const m = run.m;
  const departed = new Set<number>();
  switch (step.kind) {
    case "open": {
      const c = pick(liveClients(run), step.client);
      if (!c) break;
      const choices = [...m.pages.map((p) => p.id), foreignPage, MISSING_PAGE];
      const picks = [...new Map(step.pages.map((x) => [choices[x.page % choices.length]!, x.preview] as const))];
      // Opens sent together stay within the 4 pages, so `too_many_pages` never turns on how far the server got with the first: only a lone open past them meets it.
      const sent = picks.length === 1 || c.view.size + picks.length <= 4 ? picks : picks.slice(0, Math.max(1, 4 - c.view.size));
      for (const [page, preview] of sent) {
        const tooMany = !c.view.has(page) && c.view.size >= 4;
        await c.pace.take();
        const o = c.socket.open(page, preview === null ? undefined : preview === "party" ? "party" : accounts[preview]);
        c.asked.set(page, { o, preview, tooMany });
      }
      c.sent = true;
      break;
    }
    case "close": {
      const c = pick(liveClients(run), step.client);
      const page = c && pick([...c.view.keys()], step.page);
      if (!c || page === undefined) break;
      c.view.delete(page);
      await c.pace.take();
      c.socket.send({ t: "close", page });
      c.sent = true;
      break;
    }
    case "share": {
      const p = pick(livePages(m), step.page);
      if (!p) break;
      const allowed = (a: number) => m.roles[a] === "dm";
      const actor = actorFor(step.fit, step.actor, allowed);
      if (actor === null) break;
      const to = audienceOf(m, step.to);
      const ok = allowed(actor) && !m.archived && p.owner === null;
      answered(await call(run, actor, "POST", `/pages/${p.id}/audience`, asShown(shownOf(p), audienceBody(to))), ok ? null : refusalFor(refused(m, "audience", actor, p)), label);
      if (ok) Object.assign(p, to);
      break;
    }
    case "reveal": {
      const found = pick(liveSecrets(m), step.secret);
      if (!found) break;
      const allowed = (a: number) => m.roles[a] === "dm";
      const actor = actorFor(step.fit, step.actor, allowed);
      if (actor === null) break;
      const to = audienceOf(m, step.to);
      const ok = allowed(actor) && !m.archived;
      answered(await call(run, actor, "POST", `/pages/${found.page.id}/audience`, audienceBody(to, { kind: "secret", id: found.secret.id })), ok ? null : refusalFor(refused(m, "audience", actor, found.page)), label);
      if (ok) Object.assign(found.secret, to);
      break;
    }
    case "trash":
    case "restore":
    case "purge": {
      const p = pick(livePages(m), step.page);
      if (!p) break;
      const allowed = (a: number) => writes(m, a, null, p);
      const actor = actorFor(step.fit, step.actor, allowed);
      if (actor === null) break;
      if (step.kind === "trash") {
        answered(await call(run, actor, "DELETE", `/pages/${p.id}`), allowed(actor) ? null : refusalFor(refused(m, "trash", actor, p)), label);
        if (allowed(actor)) p.trashed = true;
      } else if (step.kind === "restore") {
        answered(await call(run, actor, "POST", `/pages/${p.id}/restore`), allowed(actor) ? null : refusalFor(refused(m, "restore", actor, p)), label);
        if (allowed(actor)) p.trashed = false;
      } else {
        // Delete now takes a page in the trash alone.
        const ok = allowed(actor) && p.trashed;
        answered(await call(run, actor, "DELETE", `/trash/${p.id}`), ok ? null : refusalFor(refused(m, "purge", actor, p)), label);
        if (ok) deletePage(m, p);
      }
      break;
    }
    case "role":
    case "remove": {
      const allowed = (a: number) => m.roles[a] === "dm";
      const actor = actorFor(step.fit, step.actor, allowed);
      if (actor === null) break;
      const target = pick(withRoles(m, (r) => r !== null).filter((a) => a !== actor), step.target);
      if (target === undefined) break;
      const ok = allowed(actor);
      if (step.kind === "role") {
        answered(await call(run, actor, "POST", `/members/${accounts[target]}/role`, { role: step.role }), ok ? null : refusalFor(refused(m, "role", actor)), label);
        if (ok) setRole(m, target, step.role);
      } else {
        answered(await call(run, actor, "DELETE", `/members/${accounts[target]}`, { endSharedInvites: false }), ok ? null : refusalFor(refused(m, "remove", actor)), label);
        if (ok) {
          setRole(m, target, null);
          departed.add(target);
        }
      }
      break;
    }
    case "leave": {
      const allowed = (a: number) => m.roles[a] !== null;
      const actor = actorFor(step.fit, step.actor, allowed);
      if (actor === null) break;
      const others = withRoles(m, (r) => r !== null).filter((a) => a !== actor);
      // The last DM leaves only by handing the campaign to another member (D-261201-19).
      const lastDm = m.roles[actor] === "dm" && withRoles(m, (r) => r === "dm").length === 1;
      const heir = lastDm ? pick(others, step.heir) : undefined;
      if (lastDm && heir === undefined) break;
      const ok = allowed(actor);
      answered(await call(run, actor, "POST", "/leave", heir === undefined ? {} : { handTo: accounts[heir] }), ok ? null : refusalFor(refused(m, "leave", actor)), label);
      if (ok) {
        if (heir !== undefined) setRole(m, heir, "dm");
        setRole(m, actor, null);
        departed.add(actor);
      }
      break;
    }
    case "archive": {
      const allowed = (a: number) => m.roles[a] === "dm";
      const actor = actorFor(step.fit, step.actor, allowed);
      if (actor === null) break;
      const ok = allowed(actor);
      answered(await call(run, actor, "POST", m.archived ? "/reopen" : "/archive"), ok ? null : refusalFor(refused(m, "archive", actor)), label);
      if (ok) m.archived = !m.archived;
      break;
    }
    case "sql": {
      if (!(await changeAsOwner(m, step.change, departed))) break;
      await liveOf(app).rechecks.checkNow(m.campaign);
      break;
    }
  }
  return departed;
}

/** A write as the owner, past the routes and their holds, as another process makes one. False when there was none to make. */
async function changeAsOwner(m: Model, change: Shape<typeof sqlShape>, departed: Set<number>): Promise<boolean> {
  switch (change.what) {
    case "share": {
      const p = pick(livePages(m).filter((x) => x.owner === null), change.page);
      if (!p) return false;
      const to = audienceOf(m, change.to);
      await owner.query("update pages set audience = $2, readers = $3 where id = $1", [p.id, to.audience, idsOf(to.readers)]);
      Object.assign(p, to);
      return true;
    }
    case "trash": {
      const p = pick(livePages(m), change.page);
      if (!p) return false;
      p.trashed = !p.trashed;
      await owner.query("update pages set trashed_at = $2 where id = $1", [p.id, p.trashed ? new Date() : null]);
      return true;
    }
    case "reveal": {
      const found = pick(liveSecrets(m), change.secret);
      if (!found) return false;
      const to = audienceOf(m, change.to);
      await owner.query("update page_secrets set audience = $3, readers = $4 where page_id = $1 and id = $2", [found.page.id, found.secret.id, to.audience, idsOf(to.readers)]);
      Object.assign(found.secret, to);
      return true;
    }
    case "add": {
      const p = pick(livePages(m).filter((x) => x.owner === null), change.page);
      if (!p) return false;
      await addSecret(m, p, change.secret);
      return true;
    }
    case "drop": {
      const found = pick(liveSecrets(m), change.secret);
      if (!found) return false;
      await owner.query("delete from page_secrets where page_id = $1 and id = $2", [found.page.id, found.secret.id]);
      deleteSecret(m, found.page, found.secret);
      return true;
    }
    case "move": {
      const found = pick(liveSecrets(m), change.secret);
      if (!found) return false;
      // As a save moves a secret: its index and place, with the anchor for that index.
      const anchor = await anchorFor(found.page, found.secret.id, change.at);
      await owner.query("update page_secrets set at = $3, place = $4, anchor = $5 where page_id = $1 and id = $2", [found.page.id, found.secret.id, change.at, change.place, anchor]);
      Object.assign(found.secret, { at: change.at, place: change.place, anchor: anchor.toString("base64") });
      return true;
    }
    case "role": {
      const next = [...m.roles];
      next[change.account] = change.role;
      // The trigger keeps a DM, so a change that would leave none is no write anyone can make.
      if (!next.includes("dm") || m.roles[change.account] === change.role) return false;
      const id = accounts[change.account];
      if (change.role === null) await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [m.campaign, id]);
      else await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3) on conflict (campaign_id, account_id) do update set role = excluded.role", [m.campaign, id, change.role]);
      if (change.role === null) departed.add(change.account);
      setRole(m, change.account, change.role);
      return true;
    }
    case "archive": {
      m.archived = !m.archived;
      await owner.query("update campaigns set archived_at = $2 where id = $1", [m.campaign, m.archived ? new Date() : null]);
      return true;
    }
    case "delete": {
      const p = pick(livePages(m), change.page);
      if (!p) return false;
      await owner.query("delete from pages where id = $1", [p.id]);
      deletePage(m, p);
      return true;
    }
  }
}

/**
 * Waits until everything a step set off has reached the sockets: each
 * departed account's sockets closed, everything the others sent read by
 * the server, the executor idle, and every message it sent received.
 */
async function settle(run: Run, departed: ReadonlySet<number>, label: string): Promise<void> {
  for (const c of liveClients(run)) {
    if (!departed.has(c.account)) continue;
    const timeout = new Promise<never>((_, fail) => setTimeout(() => fail(new Error(`account ${c.account}'s socket stayed open after it departed: ${label}`)), WAIT_MS).unref());
    const closed = await Promise.race([c.socket.closed, timeout]);
    assert.deepEqual(closed, { code: CLOSE.ended, reason: "ended" }, `a departed account's socket closes 4001, its reason naming nothing: ${label}`);
    const after = c.socket.messages.slice(c.seen).filter((x) => x.t !== "pong");
    assert.deepEqual(after, [], `a departed account's socket receives nothing before its close: ${label}`);
    c.closed = true;
  }
  const open = liveClients(run);
  await Promise.all(open.filter((c) => c.sent).map((c) => roundTrip(c)));
  await until("the campaign's executor to run what it holds", () => liveOf(app).executors.find(run.m.campaign)?.idle ?? true, WAIT_MS);
  await Promise.all(open.map((c) => roundTrip(c)));
  for (const c of open) c.sent = false;
}

/** The facts the functions answer for the viewer now, in a transaction of the viewer's scope, a preview's read only. */
async function factsNow(run: Run, account: number, preview: Preview, page: string, writer: boolean): Promise<LiveFacts> {
  const campaign = run.m.campaign;
  const read = async (tx: pg.PoolClient): Promise<LiveFacts> => {
    const links = await projectLinks(tx, campaign, page);
    const images = await projectImages(tx, campaign, page);
    return writer ? { links, images, labels: await projectLabels(tx, campaign, page) } : { links, images };
  };
  const scope = { account: accounts[account]!, campaign };
  if (preview === null) return withScope(pool, scope, read);
  return withReadOnlyScope(pool, scope, async (tx) => {
    await setPreview(tx, preview === "party" ? "party" : accounts[preview]!);
    return read(tx);
  });
}

function keys(msg: object): string[] {
  return Object.keys(msg).sort();
}

async function checkFacts(run: Run, c: Client, preview: Preview, p: PageModel, facts: LiveFacts, label: string): Promise<void> {
  const m = run.m;
  const writer = writes(m, c.account, preview, p);
  assert.deepEqual(keys(facts), writer ? ["images", "labels", "links"] : ["images", "links"], `labels reach a writer alone: ${label}`);
  assert.deepEqual(facts, await factsNow(run, c.account, preview, p.id, writer), `facts equal the projection's for the viewer: ${label}`);
  assert.deepEqual(
    Object.fromEntries(Object.entries(facts.links).map(([handle, l]) => [handle, l.pageId])),
    linksOf(m, c.account, preview, p),
    `the link map holds the model's handles and targets: ${label}`,
  );
  assert.deepEqual(
    facts.images.map((i) => i.id),
    imagesOf(m, c.account, preview, p),
    `the images are the model's: ${label}`,
  );
  if (writer) assert.deepEqual(facts.labels, labelsOf(m, c.account, preview, p), `a writer's labels are the model's: ${label}`);
}

/** One message a socket received, held to the model as the step left it, and applied to the socket's view. */
async function checkMessage(run: Run, c: Client, msg: Record<string, unknown>, label: string): Promise<void> {
  const m = run.m;
  const page = msg.page as string;
  const p = m.pages.find((x) => x.id === page && !x.deleted);
  const at = `${String(msg.t)} for page ${page} to account ${c.account}: ${label}`;
  switch (msg.t) {
    case "pong":
      return;
    case "opened": {
      const asked = c.asked.get(page);
      assert.ok(asked && !asked.tooMany && msg.o === asked.o, `an opened answers the latest open, by its number: ${at}`);
      c.asked.delete(page);
      assert.ok(p && readable(m, c.account, asked.preview, p), `an opened concerns a page its viewer reads: ${at}`);
      const writer = writes(m, c.account, asked.preview, p);
      assert.deepEqual(keys(msg), writer ? ["body", "facts", "m", "mode", "o", "page", "rev", "secrets", "t"] : ["body", "facts", "m", "mode", "o", "page", "secrets", "t"], `rev reaches a writer alone: ${at}`);
      assert.equal(msg.m, ++c.m, `mode numbers rise by one: ${at}`);
      const mode = modeOf(m, c.account, asked.preview, p);
      assert.equal(msg.mode, mode, `the mode is the model's: ${at}`);
      if (writer) assert.equal(msg.rev, p.rev, `a writer's revision is its page's: ${at}`);
      const secrets = secretsOf(m, c.account, asked.preview, p);
      const anchored = (msg.body as { state: string | null }).state !== null;
      assert.deepEqual(
        idsAndAnchors(msg.secrets),
        secrets.map((s) => (anchored ? { id: s.id, anchor: s.anchor } : { id: s.id })),
        `exactly the secrets the viewer reads, in order, with their anchors beside a body's state alone: ${at}`,
      );
      checkDocuments(p, msg, writer, at);
      await checkFacts(run, c, asked.preview, p, msg.facts as LiveFacts, at);
      c.view.set(page, { o: asked.o, preview: asked.preview, mode, why: reasonOf(m, c.account, asked.preview, p), secrets: secrets.map((s) => s.id), anchored, anchors: new Map(anchored ? secrets.map((s) => [s.id, s.anchor]) : []) });
      return;
    }
    case "update": {
      const sub = c.view.get(page);
      assert.ok(sub, `an update concerns a page the socket holds: ${at}`);
      assert.ok(p && readable(m, c.account, sub.preview, p), `an update concerns a page its viewer reads: ${at}`);
      const { anchors: moved, ...listed } = msg.secrets as { add?: unknown; remove?: string[]; order: string[]; anchors?: Record<string, string> };
      if (moved !== undefined) {
        // A room's load built the body again, or a save moved a secret: only anchors the subscription holds a body's
        // state for, each the stored one of a secret its viewer reads now, and only those that changed.
        assert.ok(sub.anchored && Object.keys(moved).length > 0, `anchors only beside a body's state, and never none: ${at}`);
        const now = new Map(secretsOf(m, c.account, sub.preview, p).map((s) => [s.id, s.anchor]));
        for (const [id, anchor] of Object.entries(moved)) {
          assert.equal(anchor, now.get(id), `a moved anchor is the stored one of a secret the viewer reads: ${at}`);
          assert.notEqual(anchor, sub.anchors.get(id), `an anchor goes only once it changed: ${at}`);
          sub.anchors.set(id, anchor);
        }
      }
      if (msg.facts === undefined) {
        assert.deepEqual(keys(msg), ["page", "secrets", "t"], `moved anchors alone carry no facts: ${at}`);
        assert.deepEqual({ listed, moved: moved !== undefined }, { listed: { order: sub.secrets }, moved: true }, `moved anchors keep the viewer's order: ${at}`);
        return;
      }
      assert.deepEqual(keys(msg), ["facts", "page", "secrets", "t"], `an update's fields: ${at}`);
      const want = secretsOf(m, c.account, sub.preview, p);
      const ids = want.map((s) => s.id);
      const add = want.filter((s) => !sub.secrets.includes(s.id)).map((s) => (sub.anchored ? { id: s.id, anchor: s.anchor } : { id: s.id }));
      const remove = sub.secrets.filter((id) => !ids.includes(id));
      assert.notDeepEqual(ids, sub.secrets, `an update comes only for a change of the viewer's secrets: ${at}`);
      const sent = listed;
      assert.deepEqual(
        { ...(sent.add === undefined ? {} : { add: idsAndAnchors(sent.add) }), ...(sent.remove === undefined ? {} : { remove: sent.remove }), order: sent.order },
        { ...(add.length > 0 ? { add } : {}), ...(remove.length > 0 ? { remove } : {}), order: ids },
        `the secrets gained and lost and the viewer's order: ${at}`,
      );
      checkDocuments(p, msg, writes(m, c.account, sub.preview, p), at);
      await checkFacts(run, c, sub.preview, p, msg.facts as LiveFacts, at);
      sub.secrets = ids;
      for (const id of [...sub.anchors.keys()]) if (!ids.includes(id)) sub.anchors.delete(id);
      for (const x of add) if (x.anchor !== undefined) sub.anchors.set(x.id, x.anchor);
      if (m.roles[c.account] !== "dm") {
        if (add.length > 0) met.gained++;
        if (remove.length > 0) met.lost++;
      }
      return;
    }
    case "mode": {
      const sub = c.view.get(page);
      assert.ok(sub, `a mode concerns a page the socket holds: ${at}`);
      assert.ok(p && readable(m, c.account, sub.preview, p), `a mode concerns a page its viewer reads: ${at}`);
      assert.equal(msg.m, ++c.m, `mode numbers rise by one: ${at}`);
      const mode = modeOf(m, c.account, sub.preview, p);
      const why = reasonOf(m, c.account, sub.preview, p);
      assert.equal(msg.mode, mode, `the mode is the model's: ${at}`);
      assert.ok(mode !== sub.mode || why !== sub.why, `a mode comes only for a change of the mode or its reason: ${at}`);
      const writer = writes(m, c.account, sub.preview, p);
      assert.deepEqual(keys(msg), ["facts", "m", "mode", "page", ...(writer ? ["rev"] : []), "t", ...(why === null ? [] : ["why"])], `a reason only for read, a revision only for a writer: ${at}`);
      if (why !== null) assert.equal(msg.why, why, `read carries the model's reason: ${at}`);
      if (writer) assert.equal(msg.rev, p.rev, `a writer's revision is its page's: ${at}`);
      await checkFacts(run, c, sub.preview, p, msg.facts as LiveFacts, at);
      sub.mode = mode;
      sub.why = why;
      return;
    }
    case "reset": {
      const sub = c.view.get(page);
      assert.ok(sub, `a reset concerns a page the socket holds: ${at}`);
      assert.ok(p && readable(m, c.account, sub.preview, p), `a reset concerns a page its viewer reads: ${at}`);
      assert.deepEqual(keys(msg), ["doc", "history", "page", "rebase", "state", "t"], `a reset's fields: ${at}`);
      assert.ok(msg.doc === "body" || sub.secrets.includes(msg.doc as string), `a reset names the body or a secret the viewer reads: ${at}`);
      checkDocuments(p, msg, false, at);
      if (msg.doc === "body") sub.anchored = true;
      return;
    }
    case "closed": {
      assert.deepEqual(keys(msg), ["o", "page", "t", "why"], `a closed carries nothing of the page: ${at}`);
      const asked = c.asked.get(page);
      if (msg.why === "too_many_pages") {
        assert.ok(asked?.tooMany && msg.o === asked.o, `too_many_pages answers only an open past 4 pages, by its number: ${at}`);
        c.asked.delete(page);
        return;
      }
      assert.equal(msg.why, "gone", `nothing but gone or too_many_pages closes a page here: ${at}`);
      if (asked) {
        assert.ok(!asked.tooMany && msg.o === asked.o && !readable(m, c.account, asked.preview, p), `an open answers gone, by its number, only for a page its viewer may not read: ${at}`);
        c.asked.delete(page);
      } else {
        const sub = c.view.get(page);
        assert.ok(sub && msg.o === sub.o, `gone closes a page the socket holds, with the number of the open it came from: ${at}`);
        assert.ok(!readable(m, c.account, sub.preview, p), `gone closes only a page its viewer lost: ${at}`);
        if (m.roles[c.account] !== "dm" && m.roles[c.account] !== undefined) met.held++;
      }
      c.view.delete(page);
      return;
    }
    default:
      assert.fail(`no message but the page's own: ${at}`);
  }
}

/**
 * What a member who is no DM met over all runs: a page it held lost, and a
 * secret gained and lost on a page it held. The floor after the runs fails
 * when one of them never occurred, so a server that keeps a lost page open
 * for a Player or a Viewer fails even where the steps miss it.
 */
const met = { held: 0, gained: 0, lost: 0 };

/** The steps of a directed one, each made from the model as the steps before it left it. */
async function* directedSteps(run: Run, d: Directed): AsyncGenerator<Step> {
  const m = run.m;
  const noDm = () => liveClients(run).filter((x) => m.roles[x.account] === "player" || m.roles[x.account] === "viewer");
  const c = pick(noDm(), d.client);
  if (!c) return;
  const dms: ItemAudience = "dms";
  const none = Array.from({ length: ACCOUNTS }, () => false);
  // A DM page it reads outside the trash, the one it holds first, or a new one the party reads when there is none.
  const shown = (x: PageModel) => x.owner === null && !x.trashed && readable(m, c.account, null, x);
  let p = livePages(m).find((x) => shown(x) && c.view.has(x.id)) ?? livePages(m).find(shown);
  if (!p) {
    const body = wordsDoc(`The body of page ${m.pages.length}`);
    const id = await insertPage(owner, { campaign: m.campaign, audience: "party", body });
    const rev = m.pages.length + 1;
    await owner.query("update pages set body_rev = $2 where id = $1", [id, rev]);
    p = { id, owner: null, audience: "party", readers: [], trashed: false, deleted: false, rev, secrets: [], body };
    m.pages.push(p);
  }
  const page = p;
  // On each of the account's sockets, so a loss must reach both tabs.
  for (const tab of liveClients(run).filter((x) => x.account === c.account)) {
    const at = () => liveClients(run).indexOf(tab);
    if (tab.closed || tab.view.has(page.id)) continue;
    if (tab.view.size >= 4) yield { kind: "close", client: at(), page: 0 };
    if (tab.closed) continue;
    yield { kind: "open", client: at(), pages: [{ page: m.pages.indexOf(page), preview: null }] };
  }
  if (c.closed || !c.view.has(page.id)) return;
  const dmPages = () => livePages(m).filter((x) => x.owner === null);
  if (d.kind === "lose") {
    if (!m.archived) yield { kind: "share", fit: true, actor: 0, page: livePages(m).indexOf(page), to: { audience: dms, readers: none } };
    else yield { kind: "sql", change: { what: "share", page: dmPages().indexOf(page), to: { audience: dms, readers: none } } };
    return;
  }
  yield { kind: "sql", change: { what: "add", page: dmPages().indexOf(page), secret: { item: { audience: "party", readers: none }, at: 0, place: 0 } } };
  const added = page.secrets.at(-1);
  if (!added || c.closed || !c.view.has(page.id)) return;
  const secret = () => liveSecrets(m).findIndex((x) => x.secret.id === added.id);
  if (!m.archived) yield { kind: "reveal", fit: true, actor: 0, secret: secret(), to: { audience: dms, readers: none } };
  else yield { kind: "sql", change: { what: "reveal", secret: secret(), to: { audience: dms, readers: none } } };
}

/**
 * Each document a message carries holds the model's JSON for that very document, the body's or the secret's by ID,
 * read back through the editor's schema, so no state carries another document's words, and only a writer with no
 * preview takes a stored state vector.
 */
function checkDocuments(p: PageModel, msg: Record<string, unknown>, writer: boolean, at: string): void {
  for (const { doc, d } of docsOf(msg)) {
    const json = doc === "body" ? p.body : p.secrets.find((s) => s.id === doc)?.body;
    assert.ok(json, `a document of the page: ${at}`);
    assert.ok(!("diff" in d), `an open with no \`have\` takes whole states: ${at}`);
    if (d.storedSv !== undefined) assert.ok(writer, `a stored state vector reaches a writer alone: ${at}`);
    // A write that drops a document's state gives it a new history, which then stands alone (ROOMS-ASTRA-01).
    if (d.state !== null) assert.ok(d.history !== null, `a state comes only under its history: ${at}`);
    if (d.state !== null) assert.deepEqual(jsonOf(d.state), editorJson(json), `the state of ${doc} holds its own JSON: ${at}`);
  }
}

/** The documents of the secrets an `opened` or `update` sends, as their IDs and anchors alone, which the model holds. */
function idsAndAnchors(secrets: unknown): Array<{ id: string; anchor?: string }> {
  return (secrets as Array<{ id: string; anchor?: string }>).map((s) => (s.anchor === undefined ? { id: s.id } : { id: s.id, anchor: s.anchor }));
}

/** Every message since the last step, in order, then every page each socket holds against the model. */
async function verify(run: Run, label: string): Promise<void> {
  const m = run.m;
  // A writer's open builds a body that has no state again and stores each secret's anchor from its `at` (Appendix J),
  // so the model takes each anchor as stored.
  const stored = await owner.query<{ id: string; anchor: string }>("select id::text as id, translate(encode(anchor, 'base64'), E'\\n', '') as anchor from page_secrets where campaign_id = $1", [m.campaign]);
  const anchors = new Map(stored.rows.map((r) => [r.id, r.anchor]));
  for (const p of m.pages) for (const s of p.secrets) s.anchor = anchors.get(s.id) ?? s.anchor;
  for (const c of liveClients(run)) {
    const fresh = c.socket.messages.slice(c.seen);
    c.seen = c.socket.messages.length;
    for (const msg of fresh) await checkMessage(run, c, msg, label);
    assert.deepEqual([...c.asked.keys()], [], `every open was answered: account ${c.account}: ${label}`);
    for (const [page, sub] of c.view) {
      const p = m.pages.find((x) => x.id === page && !x.deleted);
      const at = `page ${page} held by account ${c.account} as ${String(sub.preview)}: ${label}`;
      assert.ok(p && readable(m, c.account, sub.preview, p), `a page its viewer lost closed gone: ${at}`);
      assert.equal(sub.mode, modeOf(m, c.account, sub.preview, p), `the page holds the model's mode: ${at}`);
      assert.equal(sub.why, reasonOf(m, c.account, sub.preview, p), `the page holds the model's reason: ${at}`);
      assert.deepEqual(
        sub.secrets,
        secretsOf(m, c.account, sub.preview, p).map((s) => s.id),
        `the page holds the model's secrets: ${at}`,
      );
      assert.deepEqual(
        [...sub.anchors].sort(),
        sub.anchored ? secretsOf(m, c.account, sub.preview, p).map((s) => [s.id, s.anchor]).sort() : [],
        `the page holds each stored anchor of the secrets its viewer reads, and none without the body's state: ${at}`,
      );
    }
  }
}

/** The stored roles, archive, audiences, lists and trash against the model, so a model that drifted fails as itself. */
async function checkStored(run: Run, label: string): Promise<void> {
  const m = run.m;
  const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1);
  const { rows: campaign } = await owner.query<{ archived: boolean }>("select archived_at is not null as archived from campaigns where id = $1", [m.campaign]);
  assert.equal(campaign[0]?.archived, m.archived, `the model's archive: ${label}`);
  const { rows: members } = await owner.query<{ account_id: string; role: Role }>("select account_id, role from campaign_members where campaign_id = $1", [m.campaign]);
  const roles = new Map(members.map((r) => [r.account_id, r.role]));
  assert.deepEqual(
    accounts.map((a) => roles.get(a) ?? null),
    m.roles,
    `the model's roles: ${label}`,
  );
  const { rows: pages } = await owner.query<{ id: string; audience: string; readers: string[]; trashed: boolean }>(
    "select id, audience, readers, trashed_at is not null as trashed from pages where campaign_id = $1",
    [m.campaign],
  );
  assert.deepEqual(
    pages.map((r) => ({ ...r, readers: [...r.readers].sort() })).sort(byId),
    livePages(m)
      .map((p) => ({ id: p.id, audience: p.audience, readers: idsOf(p.readers), trashed: p.trashed }))
      .sort(byId),
    `the model's pages: ${label}`,
  );
  const { rows: secrets } = await owner.query<{ id: string; page: string; audience: string; readers: string[]; at: number; place: number }>(
    "select id, page_id as page, audience, readers, at, place from page_secrets where campaign_id = $1",
    [m.campaign],
  );
  assert.deepEqual(
    secrets.map((r) => ({ ...r, readers: [...r.readers].sort() })).sort(byId),
    liveSecrets(m)
      .map(({ page, secret: s }) => ({ id: s.id, page: page.id, audience: s.audience, readers: idsOf(s.readers), at: s.at, place: s.place }))
      .sort(byId),
    `the model's secrets: ${label}`,
  );
}

/** A step as the failure names it, with the roles and the archive it ran against. */
function describeStep(m: Model, n: number, step: Step): string {
  return `step ${n} ${JSON.stringify(step)} with roles ${JSON.stringify(m.roles)}${m.archived ? ", archived" : ""}`;
}

test(
  "every live message concerns only pages and secrets its viewer reads at that moment, with the model's mode, revision, order and facts, through writes, departures, the trash, the archive and previews",
  { timeout: 1_200_000 },
  async () => {
    await fc.assert(
      fc.asyncProperty(worldShape, fc.array(openShape, { minLength: 1, maxLength: 6 }), fc.array(stepShape, { minLength: 3, maxLength: 12 }), directedShape, async (shape, opens, steps, directed) => {
        const run = await seedRun(shape);
        const plan: Array<Step | Directed> = [...steps];
        // Before any step that can take a member's role, so the Player or Viewer the world holds is still there for them.
        const room = () => {
          const at = plan.findIndex((x) => x.kind === "role" || x.kind === "remove" || x.kind === "leave" || (x.kind === "sql" && (x as Step & { kind: "sql" }).change.what === "role"));
          return (at === -1 ? plan.length : at) + 1;
        };
        plan.splice(directed.loseAt % room(), 0, { kind: "lose", client: directed.lose });
        plan.splice(directed.secretAt % room(), 0, { kind: "secret", client: directed.secret });
        let n = 0;
        const take = async (step: Step) => {
          const label = describeStep(run.m, n++, step);
          const departed = await apply(run, step, label);
          await settle(run, departed, label);
          await verify(run, label);
          await checkStored(run, label);
        };
        try {
          for (const step of [...opens, ...plan]) {
            if (step.kind === "lose" || step.kind === "secret") {
              for await (const made of directedSteps(run, step as Directed)) await take(made);
            } else await take(step as Step);
          }
        } finally {
          for (const c of liveClients(run)) {
            c.socket.ws.close();
            await c.socket.closed;
          }
        }
      }),
      // 30 seeds take about 25 seconds here, which keeps the file within a minute on GitHub: the directed steps, not the
      // count, reach the losses chance meets too rarely.
      { seed, numRuns: runs ?? 30 },
    );
    // A single run replayed by its seed can leave its tries nothing to reach, so the floor counts over 10 runs or more.
    if ((runs ?? 30) >= 10) assert.ok(met.held > 0 && met.gained > 0 && met.lost > 0, `a member who is no DM lost a page it held, and gained and lost a secret on one: ${JSON.stringify(met)}`);
  },
);

/** A DM's campaign of `count` pages the party reads, and a socket of the DM's. */
async function capWorld(count: number): Promise<{ socket: TestSocket; pages: string[] }> {
  const dm = accounts[0]!;
  const campaign = await seedCampaign(owner, [[dm, "dm"]]);
  const pages: string[] = [];
  for (let i = 0; i < count; i++) pages.push(await insertPage(owner, { campaign, audience: "party" }));
  return { socket: await connect(campaign, await insertSession(owner, dm)), pages };
}

/** The first message about `page` the socket received. */
async function answerFor(s: TestSocket, page: string): Promise<Record<string, unknown>> {
  await until(`an answer for ${page}`, () => s.messages.some((x) => x.page === page), WAIT_MS);
  return s.messages.find((x) => x.page === page)!;
}

test("an open that arrives while another open reads its page still counts that page, so a socket never holds a fifth", async () => {
  const { socket: s, pages } = await capWorld(5);
  for (const page of pages.slice(0, 3)) {
    s.open(page);
    assert.equal((await answerFor(s, page)).t, "opened");
  }
  const held = holdNextRead();
  s.open(pages[3]!);
  await held.reached;
  const fifth = s.open(pages[4]!);
  // The pong comes once the server has read the fifth open and decided whether it fits.
  s.send({ t: "ping" });
  await s.next("pong", WAIT_MS);
  held.open();
  assert.equal((await answerFor(s, pages[3]!)).t, "opened");
  assert.deepEqual(await answerFor(s, pages[4]!), { t: "closed", page: pages[4], o: fifth, why: "too_many_pages" });
  s.ws.close();
  await s.closed;
});

test("a held page opened again while its open waits counts once, so a fourth page still opens", async () => {
  const { socket: s, pages } = await capWorld(4);
  const [a, b, c, d] = pages as [string, string, string, string];
  for (const page of [a, b, c]) {
    s.open(page);
    assert.equal((await answerFor(s, page)).t, "opened");
  }
  const before = s.messages.length;
  // The executor runs one task at a time: with b's open held at its read, a's waits in the queue.
  const held = holdNextRead();
  s.open(b);
  await held.reached;
  s.open(a);
  s.open(d);
  s.send({ t: "ping" });
  await s.next("pong", WAIT_MS);
  held.open();
  await until("three answers", () => s.messages.slice(before).filter((x) => x.t !== "pong").length >= 3, WAIT_MS);
  const answers = s.messages.slice(before).filter((x) => x.t !== "pong");
  assert.deepEqual(
    answers.map((x) => [x.page, x.t]).sort(),
    [
      [a, "opened"],
      [b, "opened"],
      [d, "opened"],
    ].sort(),
  );
  s.ws.close();
  await s.closed;
});
