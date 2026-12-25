import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import type pg from "pg";
import { nameKeys, PAGE_SESSION_HEADER, PURGE_DAYS, type Page, type RevealItem } from "#shared/pages.ts";
import { PAGE_TYPES, type PageType } from "#shared/pageTypes.ts";
import { PREVIEW_HEADER, PREVIEW_PARTY } from "#shared/preview.ts";
import { buildApp } from "../app.ts";
import { createEgress, type Egress } from "../egress.ts";
import { loadConfig } from "../config.ts";
import { storedImagePaths } from "../images/paths.ts";
import { ihdr, pngOf } from "../images/testing.ts";
import { freshIp, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool, type SeedCover, type SeedImage, type SeedPage, type SeedSecret, type SeedTrueValue, type SeedWorld } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { asShown } from "./asShown.ts";
import { PIPELINE } from "../images/budget.ts";

/*
 * The twin harness (docs/design/m4-audiences.md, section 12's Twins, Route
 * catalog and Canaries rows, OPUS-21, OPUS-22). One world is seeded as the
 * owner into two databases, the second with every row one viewer cannot
 * read changed: titles, bodies, fields, sentences, revisions, times, trash
 * states, audiences, reader lists, link targets, history, pages left out
 * and pages added, past caps the viewer's own writes must not count. Each
 * catalog route is then called as that viewer on an app over each
 * database, and every answer must have the same status, body and headers
 * but `Date`, and every rate limit the same spend.
 *
 * RaccoonVTT's twin pattern at 282963d130ec (server/rooms/previewsTesting.ts,
 * previews.twin.test.ts and previews.random.itest.ts) drives two rooms apart
 * only in what a player cannot see and compares the player's frames after
 * every step. Hoard's projection is SQL behind routes, so its twins are two
 * databases compared over HTTP (Appendix F). As in RaccoonVTT, the twins
 * share the ID of every row both hold, and a time the run makes compares by the step that made
 * it, as RaccoonVTT's twins read one fake clock.
 *
 * The model below reads who may read each row from section 2 alone (R, O
 * and the link rows' target filter), so the twin it builds is checked twice:
 * here against the model, and by the test against the policies themselves.
 *
 * Milestone 4c's commit 2 grows the world to secrets on DM pages, of every
 * audience, with links and image uses inside them and order changes
 * between pairs at one index (docs/design/m4-audiences.md, section 5.9).
 * The twin changes, drops and adds every secret its viewer cannot read,
 * its links, uses and order changes with it, and the canaries take each
 * such secret's text, ID and readers.
 *
 * Its commit 3 grows the world to real names behind aliases, DM-only field
 * values and true Other names lists, of every audience (section 5.10), and
 * to the server's labels with the sentence marks of each link row (section
 * 5.11). The twin changes, drops and adds every such value its viewer
 * cannot read, on pages they read too, and the canaries take each one's
 * names, ID and readers, and the labels of mentions in parts they cannot
 * read.
 */

// The catalog.

/**
 * Every route whose answer carries page content or is decided on page rows,
 * as `METHOD /path` in Fastify's form. The twin test calls each one for
 * every viewer, and server/http/routes.itest.ts fails any route Fastify
 * registers that is neither here nor on its list of routes that carry no
 * page content (OPUS-21).
 */
export const TWIN_ROUTES = [
  "GET /api/campaigns/:id",
  "HEAD /api/campaigns/:id",
  "GET /api/campaigns/:id/pages",
  "HEAD /api/campaigns/:id/pages",
  "POST /api/campaigns/:id/pages",
  "POST /api/campaigns/:id/pages/match",
  "POST /api/campaigns/:id/pages/:pageId/duplicate",
  "GET /api/campaigns/:id/pages/:pageId",
  "HEAD /api/campaigns/:id/pages/:pageId",
  "GET /api/campaigns/:id/pages/:pageId/preview",
  "HEAD /api/campaigns/:id/pages/:pageId/preview",
  "GET /api/campaigns/:id/pages/:pageId/linked-from",
  "HEAD /api/campaigns/:id/pages/:pageId/linked-from",
  "POST /api/campaigns/:id/pages/:pageId/body",
  "POST /api/campaigns/:id/pages/:pageId/properties",
  "POST /api/campaigns/:id/pages/:pageId/cover",
  "POST /api/campaigns/:id/pages/:pageId/type",
  "DELETE /api/campaigns/:id/pages/:pageId",
  "POST /api/campaigns/:id/pages/:pageId/restore",
  "GET /api/campaigns/:id/trash",
  "HEAD /api/campaigns/:id/trash",
  "DELETE /api/campaigns/:id/trash/:pageId",
  "POST /api/campaigns/:id/pages/:pageId/audience",
  "GET /api/campaigns/:id/pages/:pageId/history",
  "HEAD /api/campaigns/:id/pages/:pageId/history",
  "GET /api/campaigns/:id/who-knows-what",
  "HEAD /api/campaigns/:id/who-knows-what",
  "POST /api/campaigns/:id/pages/:pageId/images",
  "POST /api/campaigns/:id/pages/:pageId/images/fetch",
  "GET /api/campaigns/:id/images/:imageId/:size",
  "HEAD /api/campaigns/:id/images/:imageId/:size",
] as const;
export type TwinRoute = (typeof TWIN_ROUTES)[number];

// Seeded choices.

/**
 * A seeded source of numbers in [0, 1) (mulberry32), so the world's shape,
 * the twin's changes and the order of the writes follow FC_SEED, and a
 * failure repeats on any machine. IDs and canary text stay random, since
 * only their being unique matters.
 */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Rand = () => number;
const pick = <T>(rand: Rand, xs: readonly T[]): T => {
  const x = xs[Math.floor(rand() * xs.length)];
  if (x === undefined) throw new Error("picked from an empty list");
  return x;
};
function shuffled<T>(rand: Rand, xs: readonly T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Text no other row, request or answer holds, so finding it anywhere means it came from its row. */
const tag = () => randomBytes(5).toString("hex");

/** A page's Other names in an answer's fields, as a names write sends them for its base. */
function namesIn(fields: Record<string, unknown>): string[] {
  const names = fields.other_names;
  return Array.isArray(names) ? names.filter((n): n is string => typeof n === "string") : [];
}

/** Title words the world's pages share, so the menu's matches and the lists by name mix pages each viewer reads with pages they do not. */
const WORDS = ["Mira", "Harbor", "Vault", "Saltmere", "Ledger", "Docks"] as const;

// The world.

/** The caps and budgets of the twins' apps (section 7): the DMs' cap at its least, so a twin can hold pages past it that a Player never counts. */
export const TWIN_CAPS = { PAGES_PER_CAMPAIGN: 100, PAGES_PER_PLAYER: 4, PAGE_BYTES_DMS: 1_048_576, PAGE_BYTES_PER_PLAYER: 1_048_576 } as const;

/** Every seeded time sits in 2025, before any run, so no time a route writes during a run equals one. */
const BASE = Date.parse("2025-01-06T10:00:00.000Z");
const minute = (n: number) => new Date(BASE + n * 60_000);
const MIB = 1_048_576;

type Account = "ash" | "wren" | "bree" | "corin" | "vale" | "lee" | "kit";
const ACCOUNTS: readonly Account[] = ["ash", "wren", "bree", "corin", "vale", "lee", "kit"];
type Role = "dm" | "player" | "viewer";

/**
 * The campaign every viewer is tested in, and a second one: Ash and Wren
 * are its DMs, Wren once a Player who kept an only-me page, Bree and Corin
 * its Players, Vale a Viewer who was once a Player and kept an only-me
 * page, and Lee a Player who left, whose only-me page waits for the purge.
 * In the second campaign Kit is the DM, Ash a Player and Bree a Viewer, so
 * a viewer's roles differ between the two.
 */
const MEMBERS: ReadonlyArray<readonly ["c" | "c2", Account, Role]> = [
  ["c", "ash", "dm"],
  ["c", "wren", "dm"],
  ["c", "bree", "player"],
  ["c", "corin", "player"],
  ["c", "vale", "viewer"],
  ["c2", "kit", "dm"],
  ["c2", "ash", "player"],
  ["c2", "bree", "viewer"],
];

type PageSpec = {
  name: string;
  campaign?: "c2";
  type: PageType;
  audience?: "dms" | "party" | "chosen";
  owner?: Account;
  readers?: Account[];
  trashedBy?: Account;
  status?: string;
  /** Other names, and a character's text fields. */
  names?: boolean;
  /** A page its place field names. */
  place?: string;
  /** Pages its body mentions. */
  mentions?: string[];
  /** A link row its body no longer holds. */
  detached?: string;
  /** A mention whose target was deleted for good. */
  dead?: boolean;
};

/**
 * Pages of every audience, in the trash and out, with fields, mentions,
 * place fields, detached and dead links, written as each author could have
 * written them: a link names only a page its writer read. Some name pages
 * their writers no longer read, a page shared with a Player and hidden or
 * moved to the trash since, and a DM page names a promoted DM's only-me
 * page, which the other DM never reads, so **Duplicate** meets targets its
 * copier cannot read. The spares are pages nothing links to, which a twin
 * leaves out when its viewer cannot read them.
 */
const PAGES: readonly PageSpec[] = [
  { name: "dms1", type: "person", audience: "dms", status: "dead", names: true, place: "partyPlace", mentions: ["party1", "dms2"], detached: "dms2" },
  { name: "dms2", type: "place", audience: "dms", mentions: ["wren1"] },
  { name: "dmsPlace", type: "place", audience: "dms", mentions: ["party1", "dmsTrash"] },
  { name: "dmsTrash", type: "person", audience: "dms", trashedBy: "ash", mentions: ["party1"] },
  { name: "party1", type: "person", audience: "party", status: "alive", names: true, place: "dmsPlace", mentions: ["dms1", "chosenB", "partyPlace"], dead: true },
  { name: "partyPlace", type: "place", audience: "party", place: "dms2" },
  { name: "partyLore", type: "lore", audience: "party", names: true, mentions: ["chosenC"] },
  { name: "partyTrash", type: "character", audience: "party", trashedBy: "wren", mentions: ["party1"] },
  { name: "chosenB", type: "person", audience: "chosen", readers: ["bree"], status: "missing", mentions: ["dms2", "party1"] },
  { name: "chosenC", type: "character", audience: "chosen", readers: ["corin"], names: true, mentions: ["party1"] },
  { name: "chosenBC", type: "place", audience: "chosen", readers: ["bree", "corin"], mentions: ["chosenB"] },
  { name: "chosenTrash", type: "lore", audience: "chosen", readers: ["corin"], trashedBy: "ash" },
  { name: "spareDm", type: "person", audience: "dms" },
  { name: "bree1", type: "character", owner: "bree", names: true, place: "partyPlace", mentions: ["party1", "chosenB", "partyTrash"] },
  { name: "breeTrash", type: "person", owner: "bree", trashedBy: "bree" },
  { name: "spareBree", type: "item", owner: "bree" },
  { name: "corin1", type: "person", owner: "corin", status: "alive", mentions: ["party1", "chosenC", "dmsPlace"] },
  { name: "corinPlace", type: "place", owner: "corin" },
  { name: "spareCorin", type: "lore", owner: "corin" },
  { name: "wren1", type: "lore", owner: "wren", names: true, mentions: ["party1"] },
  { name: "vale1", type: "person", owner: "vale", mentions: ["party1"] },
  { name: "lee1", type: "person", owner: "lee", mentions: ["party1"] },
  { name: "c2dms", campaign: "c2", type: "person", audience: "dms", names: true },
  { name: "c2party", campaign: "c2", type: "place", audience: "party", mentions: ["c2dms"] },
  { name: "c2chosen", campaign: "c2", type: "person", audience: "chosen", readers: ["ash"], mentions: ["c2party"] },
  { name: "c2ash", campaign: "c2", type: "lore", owner: "ash", mentions: ["c2party"] },
];
const SPARES = new Set(["spareDm", "spareBree", "spareCorin"]);

/** Changes of audience the world's history holds, by page, oldest first, with who made each. */
const HISTORY: ReadonlyArray<readonly [string, Account, string, Account[], string, Account[]]> = [
  ["party1", "ash", "dms", [], "party", []],
  ["chosenB", "wren", "dms", [], "chosen", ["bree"]],
  ["chosenBC", "ash", "dms", [], "chosen", ["bree"]],
  ["chosenBC", "wren", "chosen", ["bree"], "chosen", ["bree", "corin"]],
  ["dms1", "ash", "dms", [], "party", []],
  ["dms1", "ash", "party", [], "dms", []],
  ["c2party", "kit", "dms", [], "party", []],
];

/**
 * Changes of an item's audience the world's history holds (section 5.12),
 * after its page's own: a secret's by its name in SECRETS, or a real name's,
 * a true cover's among them, or a field value's by its part, each read
 * only by the campaign's DMs.
 */
const ITEM_HISTORY: ReadonlyArray<{ page: string; by: Account; item: { secret: string } | { part: string }; from: string; fromReaders?: Account[]; to: string; toReaders?: Account[] }> = [
  { page: "party1", by: "ash", item: { secret: "party1Party" }, from: "dms", to: "party" },
  { page: "party1", by: "wren", item: { secret: "party1Bree" }, from: "dms", to: "chosen", toReaders: ["bree"] },
  { page: "party1", by: "ash", item: { part: "title" }, from: "dms", to: "party" },
  // The real name an alias hid on a page the party reads, whose true cover goes with it.
  { page: "partyPlace", by: "ash", item: { part: "title" }, from: "party", to: "dms" },
  { page: "chosenBC", by: "ash", item: { part: "title" }, from: "chosen", fromReaders: ["bree"], to: "chosen", toReaders: ["bree", "corin"] },
  { page: "chosenB", by: "wren", item: { part: "status" }, from: "dms", to: "chosen", toReaders: ["bree"] },
  { page: "chosenB", by: "ash", item: { secret: "chosenBParty" }, from: "dms", to: "party" },
  { page: "dms1", by: "ash", item: { secret: "dms1Party" }, from: "dms", to: "party" },
  { page: "c2party", by: "kit", item: { part: "title" }, from: "dms", to: "party" },
  { page: "chosenBC", by: "ash", item: { part: "other_names" }, from: "dms", to: "chosen", toReaders: ["bree"] },
];

/**
 * Deleted secrets' stamps (M4C2-SEC-05): the DMs' row and a Player's, each
 * past every other time of its page, so a stamp a viewer reads moves its
 * page's time for them and one they cannot read moves nothing.
 */
const STAMPS: ReadonlyArray<{ page: string; reader: Account | null }> = [
  { page: "party1", reader: null },
  { page: "party1", reader: "bree" },
  { page: "party1", reader: "corin" },
  { page: "chosenB", reader: null },
  { page: "chosenB", reader: "bree" },
  { page: "partyLore", reader: "corin" },
  { page: "dms1", reader: null },
  { page: "c2party", reader: null },
  { page: "c2party", reader: "ash" },
];

/**
 * Images of each budget (docs/design/m4b-images.md, sections 1 and 2): the
 * DMs' used on party, DM, chosen and trashed pages and one unused, each
 * member's own used on their only-me page or unused, a departed Player's,
 * and the other campaign's, so I decides each viewer's reads differently.
 * The uses name pages of the image's own budget, as a save makes them.
 */
const IMAGES: ReadonlyArray<{ name: string; campaign?: "c2"; owner?: Account; uses: string[] }> = [
  { name: "dmParty", uses: ["party1", "partyLore"] },
  { name: "dmHidden", uses: ["dms1"] },
  { name: "dmUnused", uses: [] },
  { name: "dmChosen", uses: ["chosenB"] },
  { name: "dmTrash", uses: ["partyTrash"] },
  { name: "breeOwn", owner: "bree", uses: ["bree1"] },
  { name: "breeUnused", owner: "bree", uses: [] },
  { name: "corinOwn", owner: "corin", uses: ["corin1"] },
  { name: "wrenOwn", owner: "wren", uses: ["wren1"] },
  { name: "valeOwn", owner: "vale", uses: [] },
  { name: "leeOwn", owner: "lee", uses: ["lee1"] },
  { name: "c2Party", campaign: "c2", uses: ["c2party"] },
  { name: "c2Dms", campaign: "c2", uses: ["c2dms"] },
  { name: "c2Ash", campaign: "c2", owner: "ash", uses: ["c2ash"] },
  { name: "dmCover", uses: [] },
  { name: "dmHiddenCover", uses: [] },
  { name: "breeCover", owner: "bree", uses: [] },
  // Used only inside secrets, so only those secrets' readers read them (docs/design/m4-audiences.md, section 5.9).
  { name: "dmSecret", uses: [] },
  { name: "dmSecretBree", uses: [] },
];

/**
 * Secrets of DM pages (docs/design/m4-audiences.md, section 5.9, Appendix
 * K), of every audience, at either index of their page's one block: a
 * party page's only the DMs read, two the party reads, one for Bree and one
 * for Corin, a chosen page's for the party and for the DMs, a DM page's
 * for the party, which only the DMs then read, and the other campaign's,
 * with links and images inside some, so each viewer reads some secrets of
 * a page and not others.
 */
const SECRETS: ReadonlyArray<{ name: string; page: string; audience: "dms" | "party" | "chosen"; readers?: Account[]; at: number; mentions?: string[]; image?: string }> = [
  { name: "party1Dms", page: "party1", audience: "dms", at: 0, mentions: ["dms1"], image: "dmSecret" },
  { name: "party1Party", page: "party1", audience: "party", at: 0, mentions: ["partyPlace"] },
  { name: "party1Party2", page: "party1", audience: "party", at: 0 },
  { name: "party1Bree", page: "party1", audience: "chosen", readers: ["bree"], at: 1, mentions: ["chosenB"], image: "dmSecretBree" },
  { name: "party1Corin", page: "party1", audience: "chosen", readers: ["corin"], at: 1, mentions: ["dms2"] },
  { name: "chosenBParty", page: "chosenB", audience: "party", at: 1 },
  { name: "chosenBDms", page: "chosenB", audience: "dms", at: 1 },
  { name: "dms1Party", page: "dms1", audience: "party", at: 0, mentions: ["party1"] },
  { name: "partyLoreDms", page: "partyLore", audience: "dms", at: 1 },
  { name: "c2partyDms", page: "c2party", audience: "dms", at: 0 },
];

/** Pairs of secrets at one index whose order a save swapped: one every party reader reads both of, and two only DMs do. */
const ORDERS: ReadonlyArray<readonly [string, string]> = [
  ["party1Party", "party1Party2"],
  ["party1Dms", "party1Party"],
  ["party1Bree", "party1Corin"],
];

/**
 * Values only some of a DM page's readers read (docs/design/m4-audiences.md,
 * section 5.10, Appendix K): a party page's real name revealed to the party
 * and its Status only the DMs read, a real name only the DMs read behind
 * the alias the party reads, a true Other names list only the DMs read, a
 * real name both of a chosen page's Players read, so each is named to the
 * other in its reader list, a Status for one Player, a class only the DMs
 * read beside the one its Player reads, a Location only the DMs read on a
 * page Bree reads, naming a place she reads through a row of its own, a DM
 * page's real name, and the other campaign's, where Ash is a Player and
 * Bree a Viewer.
 */
const TRUTHS: ReadonlyArray<{ page: string; part: string; audience: "dms" | "party" | "chosen"; readers?: Account[]; place?: string }> = [
  { page: "party1", part: "title", audience: "party" },
  { page: "party1", part: "status", audience: "dms" },
  { page: "partyPlace", part: "title", audience: "dms" },
  { page: "partyLore", part: "other_names", audience: "dms" },
  { page: "chosenBC", part: "title", audience: "chosen", readers: ["bree", "corin"] },
  { page: "chosenB", part: "status", audience: "chosen", readers: ["bree"] },
  { page: "chosenC", part: "class", audience: "dms" },
  { page: "chosenB", part: "location", audience: "dms", place: "chosenBC" },
  { page: "dms1", part: "title", audience: "dms" },
  { page: "c2party", part: "title", audience: "party" },
  { page: "c2dms", part: "other_names", audience: "dms" },
  // True Other names revealed to Bree alone on a page Corin reads too, so the menu finds them for her and never for him.
  { page: "chosenBC", part: "other_names", audience: "chosen", readers: ["bree"] },
];

/**
 * A value for a part of a page only some of its readers read: a real name
 * with its keys, a Status other than `old`, a names list with its keys, or
 * a text field's words. Names hold the world's title words, so the menu's
 * matches by those words meet real names and true Other names too.
 */
function truthOf(rand: Rand, type: PageType, part: string, old: unknown, hidden: boolean): Pick<SeedTrueValue, "value" | "keys"> {
  const word = hidden ? "Hidden" : "True";
  if (part === "title") {
    const name = `${pick(rand, WORDS)} ${word} ${tag()}`;
    return { value: name, keys: nameKeys(name) };
  }
  if (part === "status") return { value: pick(rand, statuses(type).filter((s) => s !== old)), keys: null };
  if (part === "other_names") {
    const names = [`${pick(rand, WORDS)} ${word} ${tag()}`, `${word} name ${tag()}`];
    return { value: names, keys: [...new Set(names.flatMap((n) => nameKeys(n)))] };
  }
  return { value: `${word} ${part} ${tag()}`, keys: null };
}

/** The parts a page of a type may hold a value only some read of, the title's among them, for the twin's added values. */
const truthParts = (type: PageType): string[] => ["title", ...(statuses(type).length > 0 ? ["status"] : []), "other_names"];

/**
 * Pages' covers (docs/design/m4b-covers.md, sections 1 and 5.2), each an
 * image of its page's own budget: one also in its page's body and another
 * page's, one only a party page's cover uses, one only a DM page's cover
 * uses, which no one but a DM reads, covers of pages shared with one Player
 * and in the trash, and each member's own, so every viewer reads some
 * covers and not others. A party place's real name only the DMs read has
 * its true cover, which a Player reads the page without (M4C3-OPUS-5).
 */
const TRUE_COVERS = new Set(["partyPlace"]);
const COVERS: ReadonlyArray<readonly [string, string]> = [
  ["party1", "dmParty"],
  ["partyPlace", "dmCover"],
  ["dms1", "dmHiddenCover"],
  ["chosenB", "dmChosen"],
  ["partyTrash", "dmTrash"],
  ["bree1", "breeCover"],
  ["corin1", "corinOwn"],
  ["wren1", "wrenOwn"],
  ["lee1", "leeOwn"],
  ["c2party", "c2Party"],
  ["c2ash", "c2Ash"],
];

/**
 * The points the run's own cover writes set, as the answers carry them, which
 * no seeded or hidden cover takes, so a canary of a hidden cover's point can
 * never match a point the viewer set themselves.
 */
const RUN_POINTS = [
  [0.2468, 0.1357],
  [0.8642, 0.7531],
] as const;

/** A focal point's number in ten-thousandths, anywhere but the middle and the run's own points, so a canary of it means its row. */
function seededPoint(rand: Rand): number {
  for (;;) {
    const n = 1 + Math.floor(rand() * 9_998);
    if (n !== 5_000 && !RUN_POINTS.flat().some((p) => Math.round(p * 10_000) === n)) return n;
  }
}

/** How a cover's point reads in an answer, `"x":…,"y":…`, both numbers from 0 to 1 as `PageCover` and `ListCover` carry them. */
export const pointText = (cv: Pick<SeedCover, "x" | "y">) => `"x":${cv.x / 10_000},"y":${cv.y / 10_000}`;

/** A PNG of one pixel of a seeded color, made by hand, which the decoder reads as it reads any upload. */
function pixelPng(rand: Rand): Buffer {
  const rgb = [0, 1, 2].map(() => Math.floor(rand() * 256));
  return pngOf([
    { type: "IHDR", data: ihdr(1, 1) },
    { type: "IDAT", data: deflateSync(Buffer.from([0, ...rgb])) },
    { type: "IEND", data: Buffer.alloc(0) },
  ]);
}

/** The counted bytes of an image whose files take `blocks` 4 KiB blocks, with its row's 1 KiB. */
const counted = (blocks: number) => blocks * 4_096 + 1_024;

/**
 * The viewers, each a member of every role, one who left and no session,
 * and a DM who previews Bree and one who previews the party
 * (docs/design/m4-audiences.md, section 5.4), whose every request carries
 * the preview's header, so each catalog route is called under a preview
 * too, a read answering as the Player or the party and every other route
 * `400 previewing`.
 */
export const VIEWERS = ["ash", "wren", "bree", "corin", "vale", "lee", "none", "ashAsBree", "ashAsParty"] as const;
export type ViewerName = (typeof VIEWERS)[number];
export const VIEWER_LABELS: Readonly<Record<ViewerName, string>> = {
  ash: "Ash, a DM",
  wren: "Wren, a DM who was a Player",
  bree: "Bree, a Player",
  corin: "Corin, a Player",
  vale: "Vale, a Viewer who was a Player",
  lee: "Lee, a Player who left",
  none: "no session",
  ashAsBree: "Ash, a DM, previewing Bree",
  ashAsParty: "Ash, a DM, previewing the party",
};

/** A device a viewer sends from: a signed-in session, or none, the address it comes from, and the preview its reads name, if any. */
export type Device = { session: { id: string; token: string } | null; ip: string; preview?: string };

/**
 * Who the model reads for: an account, no one, or a DM's preview of a
 * Player, or of the party (`as` null), in one campaign. A preview reads
 * pages, fields, links and history as the viewer functions do, and the
 * campaigns, members, departures and budgets as its DM does
 * (docs/design/m4-audiences.md, section 2, viewer functions).
 */
export type Reader = string | null | { dm: string; campaign: string; as: string | null };

function isPreview(r: Reader): r is { dm: string; campaign: string; as: string | null } {
  return typeof r === "object" && r !== null;
}

/** The account a reader's requests come from: a preview's DM. */
export function actorOf(r: Reader): string | null {
  return isPreview(r) ? r.dm : r;
}

/** The account a reader reads as: a preview's Player, or none for the party. */
export function accountOf(r: Reader): string | null {
  return isPreview(r) ? r.as : r;
}

/**
 * One device for reads, and writes spread over devices so none passes
 * `page:writes`' 120 a minute. `account` is whom they are signed in as, and
 * `reader` whom the model reads for.
 */
export type Viewer = { name: ViewerName; label: string; account: string | null; reader: Reader; reads: Device; writes: Device[] };

/** A viewer's world before its twin is made, with every page, account and campaign by name. */
export type TwinCase = {
  world: SeedWorld;
  viewer: Viewer;
  campaign: string;
  other: string;
  pages: Readonly<Record<string, string>>;
  accounts: Readonly<Record<Account, string>>;
  images: Readonly<Record<string, string>>;
  /** PNGs the run uploads, base64: the bytes of `dmHidden`, the DMs' image only a DM page uses, and one no world holds. */
  uploads: { hidden: string; fresh: string[] };
};

/** Enough sessions that none passes `page:writes` 120 a minute, with each page's sharing and uploads among its writes. */
const WRITE_DEVICES = 12;

const text = (t: string) => ({ type: "text", text: t });
/** A mention as an editor sends it: the server sets its text to its row's label (docs/design/m4-audiences.md, section 5.11). */
const mention = (link: string, label = "a link") => ({ type: "pageMention", attrs: { link, text: label } });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const doc = (...content: unknown[]) => ({ type: "doc", content });

/** A label the run seeds: neutral words of its own, as a label keeps the name it was set to while its target may be renamed since. */
const label = () => `Label ${tag()}`;

/**
 * A paragraph of mentions as a save stores it (docs/design/m4-audiences.md,
 * section 5.11): `lead`, then each target's mention with its row's label as
 * its text, a null target a dead row, and each row with its label and a
 * sentence of its own words among the other mentions' labels, which its
 * marks place. Each sentence starts with words of its own, so no two rows'
 * sentences are alike and a hidden row's is a canary no other answer holds.
 * Labels are not their targets' titles, since a hidden page's title is a
 * canary wherever a source its viewer reads names it.
 */
function mentionRows(campaign: string, source: string, lead: string, targets: ReadonlyArray<string | null>, secret?: string): { content: unknown[]; rows: SeedWorld["links"] } {
  const handles = targets.map(() => randomUUID());
  const labels = targets.map(() => label());
  const content: unknown[] = [text(lead)];
  for (const [i, handle] of handles.entries()) content.push(mention(handle, labels[i]!), text(" and "));
  content.push(text("the end."));
  const rows = handles.map((handle, i) => {
    const head = `Sentence ${tag()}: `;
    const places = labels.map((l, j) => [head.length + labels.slice(0, j).reduce((n, x) => n + x.length + 5, 0), l.length] as const);
    const marks = handles.flatMap((other, j): Array<[string, number, number]> => (j === i ? [] : [[other, places[j]![0], places[j]![1]]]));
    return {
      campaign,
      source,
      id: handle,
      part: "body",
      target: targets[i]!,
      sentence: `${head}${labels.join(" and ")}.`,
      at: places[i]![0],
      len: places[i]![1],
      detachedAt: null,
      label: labels[i]!,
      marks,
      ...(secret === undefined ? {} : { secret }),
    };
  });
  return { content, rows };
}

/** The pages field of a type that names places, or null for a type with none. */
export function placeField(type: PageType): string | null {
  const field = PAGE_TYPES[type].fields.find((f) => f.kind === "pages" && f.types.includes("place"));
  return field?.key ?? null;
}

/** A type's Status choices, or none. */
function statuses(type: PageType): string[] {
  const field = PAGE_TYPES[type].fields.find((f) => f.key === "status");
  return field?.kind === "choice" ? field.choices.map((c) => c.key) : [];
}

/**
 * The world one viewer is tested in, with that viewer's devices. Labels,
 * which mentions and place entries show, are neutral words, since a label
 * keeps the name it was set to however its target is renamed or hidden.
 */
export function buildCase(name: ViewerName, rand: Rand): TwinCase {
  const accounts = Object.fromEntries(ACCOUNTS.map((a) => [a, randomUUID()])) as Record<Account, string>;
  const world: SeedWorld = { accounts: [], sessions: [], campaigns: [], members: [], departures: [], pages: [], fields: [], links: [], reveals: [], images: [], uses: [] };
  for (const a of ACCOUNTS) world.accounts.push({ id: accounts[a], email: `${a}-${tag()}@example.com`, displayName: `${a[0]!.toUpperCase()}${a.slice(1)} ${tag()}` });
  const campaigns = { c: randomUUID(), c2: randomUUID() };
  world.campaigns.push({ id: campaigns.c, name: `Twin campaign ${tag()}`, createdBy: accounts.ash, createdAt: minute(0) });
  world.campaigns.push({ id: campaigns.c2, name: `Other campaign ${tag()}`, createdBy: accounts.kit, createdAt: minute(1) });
  for (const [c, a, role] of MEMBERS) world.members.push({ campaign: campaigns[c], account: accounts[a], role, joinedAt: minute(2) });
  world.departures.push({ campaign: campaigns.c, account: accounts.lee, id: randomUUID(), departedAt: minute(3) });

  const pages = Object.fromEntries(PAGES.map((p) => [p.name, randomUUID()])) as Record<string, string>;
  for (const [i, spec] of PAGES.entries()) {
    const campaign = campaigns[spec.campaign ?? "c"];
    const id = pages[spec.name]!;
    const { content, rows } = mentionRows(campaign, id, `Body ${tag()} `, [...(spec.mentions ?? []).map((t) => pages[t]!), ...(spec.dead ? [null] : [])]);
    world.links.push(...rows);
    // A row its body no longer holds keeps the label it had and loses its sentence's marks, as a save detaches it.
    if (spec.detached) world.links.push({ campaign, source: id, id: randomUUID(), part: "body", target: pages[spec.detached]!, sentence: `Sentence ${tag()}`, at: 0, len: 6, detachedAt: minute(400 + i), label: label(), marks: null });
    world.pages.push({
      id,
      campaign,
      type: spec.type,
      title: `${pick(rand, WORDS)} ${tag()}`,
      audience: spec.owner ? "author" : (spec.audience ?? "dms"),
      owner: spec.owner ? accounts[spec.owner] : null,
      readers: (spec.readers ?? []).map((r) => accounts[r]),
      createdBy: accounts[spec.owner ?? (spec.campaign ? "kit" : "ash")],
      createdAt: minute(10),
      updatedAt: minute(100 + Math.floor(rand() * 40)),
      body: doc(paragraph(...content)),
      bodyRev: 3,
      textBytes: 1_000,
      trashedAt: spec.trashedBy ? minute(300 + i) : null,
      trashedBy: spec.trashedBy ? accounts[spec.trashedBy] : null,
    });
    const field = (key: string, value: unknown, matchKeys: string[] | null = null) => world.fields.push({ campaign, page: id, key, value, matchKeys, updatedAt: minute(200 + i) });
    if (spec.status) field("status", spec.status);
    if (spec.names) {
      const names = [`Alias ${tag()}`, `${pick(rand, WORDS)} ${tag()}`];
      field("other_names", names, [...new Set(names.flatMap((n) => nameKeys(n)))]);
      if (spec.type === "character") {
        field("class", `Class ${tag()}`);
        field("played_by", `Player ${tag()}`);
      }
    }
    const key = placeField(spec.type);
    if (spec.place && key) {
      // An entry's text is its row's label, and its sentence the field's own words (section 5.11).
      const entry = { link: randomUUID(), text: label() };
      const head = `Sentence ${tag()}: `;
      world.links.push({ campaign, source: id, id: entry.link, part: key, target: pages[spec.place]!, sentence: `${head}${entry.text}`, at: head.length, len: entry.text.length, detachedAt: null, label: entry.text, marks: [] });
      field(key, [entry]);
    }
  }
  const seqs = new Map<string, number>();
  for (const [i, [page, by, from, fromReaders, to, toReaders]] of HISTORY.entries()) {
    const seq = (seqs.get(page) ?? 0) + 1;
    seqs.set(page, seq);
    const spec = PAGES.find((p) => p.name === page)!;
    world.reveals.push({
      campaign: campaigns[spec.campaign ?? "c"],
      page: pages[page]!,
      id: randomUUID(),
      from,
      fromReaders: fromReaders.map((r) => accounts[r]),
      to,
      toReaders: toReaders.map((r) => accounts[r]),
      by: accounts[by],
      seq,
      // Odd milliseconds, so no other seeded time reads the same.
      at: new Date(BASE + 50 * 60_000 + i * 61_007 + 123),
    });
  }

  const hiddenPng = pixelPng(rand);
  const fresh: string[] = [];
  while (fresh.length < PAGES.length) {
    const png = pixelPng(rand).toString("base64");
    if (png !== hiddenPng.toString("base64") && !fresh.includes(png)) fresh.push(png);
  }
  const images = Object.fromEntries(IMAGES.map((i) => [i.name, randomUUID()])) as Record<string, string>;
  for (const [i, spec] of IMAGES.entries()) {
    const campaign = campaigns[spec.campaign ?? "c"];
    const width = 1 + Math.floor(rand() * 2_048);
    const height = 1 + Math.floor(rand() * 2_048);
    const phone = width > 1_024 || height > 1_024;
    world.images!.push({
      id: images[spec.name]!,
      campaign,
      owner: spec.owner ? accounts[spec.owner] : null,
      sha256: spec.name === "dmHidden" ? createHash("sha256").update(hiddenPng).digest("hex") : randomBytes(32).toString("hex"),
      width,
      height,
      phone,
      still: rand() < 0.3,
      bytes: counted(1 + Math.floor(rand() * 4) + (phone ? 1 : 0)),
      createdBy: accounts[spec.owner ?? (spec.campaign ? "kit" : "ash")],
      createdAt: minute(30 + i),
      unusedSince: minute(60 + i),
      file: randomBytes(64 + Math.floor(rand() * 512)).toString("base64"),
    });
    for (const page of spec.uses) world.uses!.push({ campaign, page: pages[page]!, image: images[spec.name]! });
  }
  world.covers = COVERS.map(([page, image], i) => {
    const spec = PAGES.find((p) => p.name === page)!;
    // Every third decorative, so an answer's empty description is compared too.
    return {
      campaign: campaigns[spec.campaign ?? "c"],
      page: pages[page]!,
      image: images[image]!,
      x: seededPoint(rand),
      y: seededPoint(rand),
      description: i % 3 === 1 ? "" : `Cover words ${tag()}`,
      ...(TRUE_COVERS.has(page) ? { part: "true_cover" as const } : {}),
    };
  });
  const secrets = Object.fromEntries(SECRETS.map((s) => [s.name, randomUUID()])) as Record<string, string>;
  world.secrets = [];
  for (const [i, spec] of SECRETS.entries()) {
    const page = PAGES.find((p) => p.name === spec.page)!;
    const campaign = campaigns[page.campaign ?? "c"];
    const id = secrets[spec.name]!;
    const { content, rows } = mentionRows(campaign, pages[spec.page]!, `Secret body ${tag()} `, (spec.mentions ?? []).map((t) => pages[t]!), id);
    world.links.push(...rows);
    const blocks: unknown[] = [paragraph(...content)];
    if (spec.image) {
      blocks.push({ type: "image", attrs: { asset: images[spec.image]!, alt: "" } });
      world.uses!.push({ campaign, page: pages[spec.page]!, image: images[spec.image]!, secret: id });
    }
    world.secrets.push({
      campaign,
      page: pages[spec.page]!,
      id,
      audience: spec.audience,
      readers: (spec.readers ?? []).map((r) => accounts[r]),
      body: doc(...blocks),
      at: spec.at,
      place: SECRETS.slice(0, i).filter((x) => x.page === spec.page && x.at === spec.at).length,
      createdAt: minute(20),
      // Past every page's own time, so a secret a viewer reads moves its page's time for them.
      updatedAt: minute(150 + i),
    });
  }
  world.orders = ORDERS.map(([x, y], i) => {
    const [first, second] = [secrets[x]!, secrets[y]!].sort();
    const page = world.secrets!.find((sc) => sc.id === first)!;
    return { campaign: page.campaign, page: page.page, first: first!, second: second!, changedAt: minute(170 + i) };
  });
  world.trueValues = TRUTHS.map((spec, i) => {
    const page = PAGES.find((p) => p.name === spec.page)!;
    const old = world.fields.find((f) => f.page === pages[spec.page] && f.key === spec.part)?.value;
    return {
      campaign: campaigns[page.campaign ?? "c"],
      page: pages[spec.page]!,
      id: randomUUID(),
      part: spec.part,
      ...truthOf(rand, page.type, spec.part, old, false),
      audience: spec.audience,
      readers: (spec.readers ?? []).map((r) => accounts[r]),
      // Past every page's and secret's own time, so a value a viewer reads moves its page's time for them.
      updatedAt: minute(180 + i),
    };
  });
  // A Location's entry is a row of the value's own, its text the row's label, a name no page-wide entry holds, so its
  // sentence and label are canaries for a viewer who cannot read the value (M4C3-OPUS-9).
  for (const [i, spec] of TRUTHS.entries()) {
    if (spec.place === undefined) continue;
    const tv = world.trueValues[i]!;
    const entry = { link: randomUUID(), text: `Old wharf ${tag()}` };
    Object.assign(tv, { value: [entry], keys: null });
    world.links.push({ campaign: tv.campaign, source: tv.page, id: entry.link, part: spec.part, target: pages[spec.place]!, sentence: `Location: ${entry.text}`, at: 10, len: entry.text.length, detachedAt: null, label: entry.text, marks: [], value: tv.id });
  }

  for (const [i, spec] of ITEM_HISTORY.entries()) {
    const seq = (seqs.get(spec.page) ?? 0) + 1;
    seqs.set(spec.page, seq);
    const page = PAGES.find((p) => p.name === spec.page)!;
    const item = "secret" in spec.item ? { item: "secret" as const, secret: secrets[spec.item.secret]! } : spec.item.part === "title" ? { item: "title" as const } : { item: "field" as const, key: spec.item.part };
    world.reveals.push({
      campaign: campaigns[page.campaign ?? "c"],
      page: pages[spec.page]!,
      id: randomUUID(),
      ...item,
      from: spec.from,
      fromReaders: (spec.fromReaders ?? []).map((r) => accounts[r]),
      to: spec.to,
      toReaders: (spec.toReaders ?? []).map((r) => accounts[r]),
      by: accounts[spec.by],
      seq,
      at: new Date(BASE + 57 * 60_000 + i * 61_009 + 457),
    });
  }
  world.stamps = STAMPS.map((spec, i) => {
    const page = PAGES.find((p) => p.name === spec.page)!;
    // Odd milliseconds past every secret's, value's and order change's own time.
    return { campaign: campaigns[page.campaign ?? "c"], page: pages[spec.page]!, reader: spec.reader === null ? null : accounts[spec.reader], at: new Date(BASE + 195 * 60_000 + i * 59_011 + 789) };
  });

  const preview = name === "ashAsBree" ? accounts.bree : name === "ashAsParty" ? PREVIEW_PARTY : null;
  const account = name === "none" ? null : name === "ashAsBree" || name === "ashAsParty" ? accounts.ash : accounts[name];
  const reader: Reader = preview === null ? account : { dm: accounts.ash, campaign: campaigns.c, as: preview === PREVIEW_PARTY ? null : preview };
  const device = (): Device => {
    if (account === null) return { session: null, ip: freshIp() };
    const session = { id: randomUUID(), token: randomBytes(32).toString("base64url") };
    world.sessions.push({ ...session, account });
    return { session, ip: freshIp(), ...(preview === null ? {} : { preview }) };
  };
  const reads = device();
  const writes = Array.from({ length: WRITE_DEVICES }, device);
  return {
    world,
    viewer: { name, label: VIEWER_LABELS[name], account, reader, reads, writes },
    campaign: campaigns.c,
    other: campaigns.c2,
    pages,
    accounts,
    images,
    uploads: { hidden: hiddenPng.toString("base64"), fresh },
  };
}

// The model: section 2's R, O and the link rows' filter, and the viewer functions of a preview.

/**
 * The role the content policies read for: an account's own, or a preview's
 * viewer role, `player` while its Player is one and `viewer` for the party,
 * in the preview's campaign while its DM is a DM there, and none anywhere
 * else, as `hoard_viewer_role()` reads it.
 */
export function roleOf(w: SeedWorld, reader: Reader, campaign: string): Role | null {
  const own = (account: string | null) => w.members.find((m) => m.campaign === campaign && m.account === account)?.role ?? null;
  if (!isPreview(reader)) return own(reader);
  if (campaign !== reader.campaign || own(reader.dm) !== "dm") return null;
  if (reader.as === null) return "viewer";
  return own(reader.as) === "player" ? "player" : null;
}

/** R. A preview reads no only-me page, its own Player's included. */
export function readsPage(w: SeedWorld, reader: Reader, p: SeedPage): boolean {
  const role = roleOf(w, reader, p.campaign);
  if (role === null) return false;
  if (p.owner !== null) return !isPreview(reader) && p.owner === reader;
  if (role === "dm") return true;
  if (p.trashedAt !== null) return false;
  return p.audience === "party" || (p.audience === "chosen" && role === "player" && p.readers.includes(accountOf(reader)!));
}

/** O: who writes a page by role, whatever the archive. A preview writes nothing. */
function writesByRole(w: SeedWorld, reader: Reader, p: SeedPage): boolean {
  if (isPreview(reader)) return false;
  const role = roleOf(w, reader, p.campaign);
  return role !== null && ((p.owner === null && role === "dm") || p.owner === reader);
}

type SeedLink = SeedWorld["links"][number];
type SeedField = SeedWorld["fields"][number];
type SeedReveal = SeedWorld["reveals"][number];

/** A link row: its source's R, and for a reader who is not O of the source, a target that is no page or one they read (D-261206-7). */
export function readsLink(w: SeedWorld, reader: Reader, l: SeedLink): boolean {
  const source = w.pages.find((p) => p.id === l.source);
  if (!source || !readsPage(w, reader, source)) return false;
  // A link inside a secret reads only to that secret's readers (docs/design/m4-audiences.md, section 2), and one of a
  // value only some read to that value's (M4C3-OPUS-9).
  if (l.secret !== undefined && !readsSecretId(w, reader, l.secret)) return false;
  if (l.value !== undefined && !readsTrueValueId(w, reader, l.value)) return false;
  if (writesByRole(w, reader, source) || l.target === null) return true;
  const target = w.pages.find((p) => p.id === l.target);
  return target !== undefined && readsPage(w, reader, target);
}

const readsField = (w: SeedWorld, reader: Reader, f: SeedField) => {
  const page = w.pages.find((p) => p.id === f.page);
  return page !== undefined && readsPage(w, reader, page);
};
const readsReveal = (w: SeedWorld, reader: Reader, r: SeedReveal) => roleOf(w, reader, r.campaign) === "dm";

type SeedUse = NonNullable<SeedWorld["uses"]>[number];
type SeedOrder = NonNullable<SeedWorld["orders"]>[number];

/**
 * A secret: its page's R, then its own audience read as R reads a page's,
 * through the viewer functions in a preview (docs/design/m4-audiences.md,
 * section 2).
 */
export function readsSecret(w: SeedWorld, reader: Reader, sc: SeedSecret): boolean {
  return readsNarrower(w, reader, sc);
}

/** A part of a page with an audience of its own, a secret or a true value: its page's R, then that audience as R reads a page's. */
function readsNarrower(w: SeedWorld, reader: Reader, item: Pick<SeedSecret, "campaign" | "page" | "audience" | "readers">): boolean {
  const page = w.pages.find((p) => p.id === item.page);
  if (!page || !readsPage(w, reader, page)) return false;
  const role = roleOf(w, reader, item.campaign);
  return role === "dm" || (item.audience === "party" && (role === "player" || role === "viewer")) || (item.audience === "chosen" && role === "player" && item.readers.includes(accountOf(reader)!));
}

/**
 * A real name or a value only some of a page's readers read: its page's
 * R, then its own audience, as a secret's (docs/design/m4-audiences.md,
 * section 2, `true_values_read`).
 */
export function readsTrueValue(w: SeedWorld, reader: Reader, tv: SeedTrueValue): boolean {
  return readsNarrower(w, reader, tv);
}

function readsTrueValueId(w: SeedWorld, reader: Reader, id: string): boolean {
  const tv = (w.trueValues ?? []).find((x) => x.id === id);
  return tv !== undefined && readsTrueValue(w, reader, tv);
}

function readsSecretId(w: SeedWorld, reader: Reader, id: string): boolean {
  const sc = (w.secrets ?? []).find((x) => x.id === id);
  return sc !== undefined && readsSecret(w, reader, sc);
}

type SeedStamp = NonNullable<SeedWorld["stamps"]>[number];

/**
 * A deleted secret's stamp: its page's R, then the DMs' row and every
 * Player's to a DM by the viewer role, and a Player's own to that Player,
 * as a preview reads as the Player it names (M4C2-SEC-05).
 */
export function readsStamp(w: SeedWorld, reader: Reader, t: SeedStamp): boolean {
  const page = w.pages.find((p) => p.id === t.page);
  if (!page || !readsPage(w, reader, page)) return false;
  const role = roleOf(w, reader, t.campaign);
  return role === "dm" || (t.reader !== null && role === "player" && accountOf(reader) === t.reader);
}

/** An order change reads only to a reader of both its secrets (M4-SEC-12). */
const readsOrder = (w: SeedWorld, reader: Reader, o: SeedOrder) => readsSecretId(w, reader, o.first) && readsSecretId(w, reader, o.second);

/**
 * I (docs/design/m4b-images.md, section 2): a writer of the image's budget,
 * the DMs for theirs by the viewer role and a member for their own outside
 * a preview, or a reader of a page that uses it.
 */
export function readsImage(w: SeedWorld, reader: Reader, image: SeedImage): boolean {
  const role = roleOf(w, reader, image.campaign);
  if (role === null) return false;
  if (image.owner === null && role === "dm") return true;
  if (!isPreview(reader) && image.owner === reader) return true;
  // A cover is a use of its page, so I's third clause reads it as it reads a body's (docs/design/m4b-covers.md, section 2).
  return (w.uses ?? []).some((u) => u.image === image.id && readsUse(w, reader, u)) || (w.covers ?? []).some((cv) => cv.image === image.id && readsUse(w, reader, cv));
}

/** A use, a body's or a cover's, read under its page's R, and one inside a secret under that secret's audience too. */
function readsUse(w: SeedWorld, reader: Reader, u: Pick<SeedUse, "page"> & { secret?: string; part?: "true_cover" }): boolean {
  const page = w.pages.find((p) => p.id === u.page);
  if (page === undefined || !readsPage(w, reader, page) || (u.secret !== undefined && !readsSecretId(w, reader, u.secret))) return false;
  // A true cover reads only to a reader of the real name it goes with (docs/design/m4-audiences.md, section 5.10).
  return u.part !== "true_cover" || (w.trueValues ?? []).some((tv) => tv.page === u.page && tv.part === "title" && readsTrueValue(w, reader, tv));
}

/** What an account reads of a world by the model. */
export type Visible = {
  campaigns: SeedWorld["campaigns"];
  members: SeedWorld["members"];
  departures: SeedWorld["departures"];
  pages: SeedPage[];
  fields: SeedField[];
  links: SeedLink[];
  reveals: SeedReveal[];
  bytes: Array<[string, number]>;
  images: SeedImage[];
  uses: SeedUse[];
  covers: SeedCover[];
  imageBytes: Array<[string, number]>;
  secrets: SeedSecret[];
  orders: SeedOrder[];
  trueValues: SeedTrueValue[];
  stamps: SeedStamp[];
};

/** Every row of a world the account reads by the model, each table in a fixed order, with the budgets' rows it reads. */
export function visibleTo(w: SeedWorld, reader: Reader): Visible {
  // The campaign, its members, departures and budgets read as the account asking does, a preview's DM included.
  const account = actorOf(reader);
  const member = (campaign: string) => roleOf(w, account, campaign) !== null;
  const byId = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => (a.id < b.id ? -1 : 1));
  const bytes = new Map<string, number>();
  for (const p of w.pages) {
    const role = roleOf(w, account, p.campaign);
    if ((p.owner === null && role === "dm") || (p.owner !== null && p.owner === account && role !== null)) bytes.set(`${p.campaign} ${p.owner}`, (bytes.get(`${p.campaign} ${p.owner}`) ?? 0) + p.textBytes);
  }
  // An image budget reads to its writers, by the account's own role.
  const imageBytes = new Map<string, number>();
  for (const i of w.images ?? []) {
    const role = roleOf(w, account, i.campaign);
    if ((i.owner === null && role === "dm") || (i.owner !== null && i.owner === account && role !== null)) imageBytes.set(`${i.campaign} ${i.owner}`, (imageBytes.get(`${i.campaign} ${i.owner}`) ?? 0) + i.bytes);
  }
  return {
    campaigns: byId(w.campaigns.filter((c) => member(c.id))),
    members: w.members.filter((m) => member(m.campaign)),
    departures: w.departures.filter((d) => d.account === account),
    pages: byId(w.pages.filter((p) => readsPage(w, reader, p))),
    fields: w.fields.filter((f) => readsField(w, reader, f)),
    links: byId(w.links.filter((l) => readsLink(w, reader, l))),
    reveals: byId(w.reveals.filter((r) => readsReveal(w, reader, r))),
    // Only a write reads a budget, and every write meets the hook's `400 previewing` before it runs, so a preview's twins
    // may differ in the DM's budgets, as in the DM pages they hold past its cap.
    bytes: isPreview(reader) ? [] : [...bytes.entries()].sort(),
    images: byId((w.images ?? []).filter((i) => readsImage(w, reader, i))),
    uses: (w.uses ?? []).filter((u) => readsUse(w, reader, u)).sort((x, y) => (`${x.page} ${x.image} ${x.secret ?? ""}` < `${y.page} ${y.image} ${y.secret ?? ""}` ? -1 : 1)),
    covers: (w.covers ?? []).filter((cv) => readsUse(w, reader, cv)).sort((x, y) => (x.page < y.page ? -1 : 1)),
    imageBytes: isPreview(reader) ? [] : [...imageBytes.entries()].sort(),
    secrets: byId((w.secrets ?? []).filter((sc) => readsSecret(w, reader, sc))),
    orders: (w.orders ?? []).filter((o) => readsOrder(w, reader, o)).sort((x, y) => (`${x.first} ${x.second}` < `${y.first} ${y.second}` ? -1 : 1)),
    trueValues: (w.trueValues ?? []).filter((tv) => readsTrueValue(w, reader, tv)).sort((x, y) => (`${x.page} ${x.part}` < `${y.page} ${y.part}` ? -1 : 1)),
    stamps: (w.stamps ?? []).filter((t) => readsStamp(w, reader, t)).sort((x, y) => (`${x.page} ${x.reader ?? ""}` < `${y.page} ${y.reader ?? ""}` ? -1 : 1)),
  };
}

// The twin.

/**
 * The world with every row its viewer cannot read changed, checked against
 * the model before it is returned. Spares the viewer cannot read are left
 * out, pages are added past the DMs' cap and other Players' caps when the
 * viewer is not one of those writers, and a page the viewer cannot read
 * links to pages they read. Reader lists keep to current Players of each
 * page's campaign (D-261207-2).
 */
export function hiddenTwin(c: TwinCase, rand: Rand): SeedWorld {
  const a = c.world;
  const v = c.viewer.reader;
  const me = accountOf(v);
  const b = structuredClone(a);
  const hidden = (p: SeedPage) => !readsPage(a, v, p);
  const players = (campaign: string) => a.members.filter((m) => m.campaign === campaign && m.role === "player").map((m) => m.account);

  const gone = new Set([...SPARES].map((n) => c.pages[n]!).filter((id) => hidden(a.pages.find((p) => p.id === id)!)));
  assert.ok(!a.links.some((l) => l.target !== null && gone.has(l.target)), "nothing links to a spare");
  b.pages = b.pages.filter((p) => !gone.has(p.id));
  b.fields = b.fields.filter((f) => !gone.has(f.page));
  b.links = b.links.filter((l) => !gone.has(l.source));
  b.reveals = b.reveals.filter((r) => !gone.has(r.page));
  b.stamps = (b.stamps ?? []).filter((t) => !gone.has(t.page));

  for (const [i, p] of b.pages.entries()) {
    if (!hidden(p)) continue;
    p.title = `${pick(rand, WORDS)} ${tag()}`;
    p.body = doc(paragraph(text(`Hidden body ${tag()}`)));
    p.updatedAt = minute(700 + i);
    p.bodyRev += 1 + Math.floor(rand() * 5);
    p.textBytes = 2 * MIB;
    const stays = (q: Partial<SeedPage>) => !readsPage(b, v, { ...p, ...q });
    if (rand() < 0.5) {
      const flipped = p.trashedAt === null ? { trashedAt: minute(800 + i), trashedBy: p.owner ?? c.accounts.wren } : { trashedAt: null, trashedBy: null };
      if (stays(flipped)) Object.assign(p, flipped);
    }
    if (p.owner === null && rand() < 0.7) {
      const ps = players(p.campaign);
      const options: Array<Pick<SeedPage, "audience" | "readers">> = [{ audience: "dms", readers: [] }, { audience: "party", readers: [] }];
      for (let mask = 1; mask < 1 << ps.length; mask++) options.push({ audience: "chosen", readers: ps.filter((_, k) => mask & (1 << k)) });
      const kept = options.filter(stays);
      if (kept.length > 0) Object.assign(p, pick(rand, kept));
    }
  }
  /** The new text of each place entry of a page the viewer cannot read, by handle, which its row's label follows. */
  const relabeled = new Map<string, string>();
  for (const f of b.fields) {
    const page = a.pages.find((p) => p.id === f.page)!;
    if (!hidden(page)) continue;
    f.updatedAt = minute(900);
    if (f.key === "other_names") {
      const names = [`Alias ${tag()}`, `${pick(rand, WORDS)} ${tag()}`, `Another ${tag()}`];
      f.value = names;
      f.matchKeys = [...new Set(names.flatMap((n) => nameKeys(n)))];
    } else if (f.key === "status") {
      f.value = pick(rand, statuses(page.type as PageType).filter((s) => s !== f.value));
    } else if (typeof f.value === "string") {
      f.value = `Hidden ${tag()}`;
    } else if (Array.isArray(f.value)) {
      f.value = (f.value as Array<{ link: string; text: string }>).map((e) => {
        relabeled.set(e.link, `Hidden place ${tag()}`);
        return { link: e.link, text: relabeled.get(e.link)! };
      });
    }
  }
  for (const l of b.links) {
    if (readsLink(a, v, l)) continue;
    l.sentence = `Hidden sentence ${tag()}`;
    l.at = 0;
    l.len = 6;
    l.marks = null;
    // A label in a part the viewer reads stays, as that part shows it: one of a page, a secret or a value they cannot read
    // changes with its words, and a value's entry follows its row's label.
    const from = a.pages.find((p) => p.id === l.source)!;
    if (l.value !== undefined && !readsTrueValueId(a, v, l.value)) relabeled.set(l.id, `Hidden place ${tag()}`);
    if (l.label != null && (hidden(from) || (l.secret !== undefined && !readsSecretId(a, v, l.secret)) || (l.value !== undefined && !readsTrueValueId(a, v, l.value)))) {
      l.label = relabeled.get(l.id) ?? `Hidden label ${tag()}`;
    }
    if (rand() < 0.5) l.detachedAt = l.detachedAt === null ? minute(950) : null;
    const source = b.pages.find((p) => p.id === l.source)!;
    const targets = b.pages.filter((p) => p.campaign === source.campaign && !readsLink(b, v, { ...l, target: p.id }));
    if (targets.length > 0 && rand() < 0.6) l.target = pick(rand, targets).id;
  }

  // Pages only the twin holds.
  const add = (campaign: string, q: Partial<SeedPage> & Pick<SeedPage, "type">): SeedPage => {
    const page: SeedPage = {
      id: randomUUID(),
      campaign,
      title: `${pick(rand, WORDS)} ${tag()}`,
      audience: q.owner ? "author" : "dms",
      owner: null,
      readers: [],
      createdBy: q.owner ?? c.accounts.ash,
      createdAt: minute(20),
      updatedAt: minute(1000 + b.pages.length),
      body: doc(paragraph(text(`Added body ${tag()}`))),
      bodyRev: 1,
      textBytes: 2 * MIB,
      trashedAt: null,
      trashedBy: null,
      ...q,
    };
    assert.ok(!readsPage(b, v, page), "a page only the twin holds is one its viewer cannot read");
    b.pages.push(page);
    return page;
  };
  const role = roleOf(a, v, c.campaign);
  // A page the viewer cannot read that links to pages they read, so Linked from would show it if it leaked.
  const linker =
    role === "dm"
      ? add(c.campaign, { type: "person", owner: c.accounts.bree, audience: "author", createdBy: c.accounts.bree })
      : role === "viewer"
        ? add(c.campaign, { type: "person", audience: "chosen", readers: [c.accounts.bree] })
        : add(c.campaign, { type: "person", audience: role === "player" ? "dms" : "party" });
  // A place the viewer cannot read that only the twin holds, so a pages field naming it meets one that is missing in the other twin.
  add(c.campaign, { ...linker, id: randomUUID(), type: "place", title: `${pick(rand, WORDS)} ${tag()}`, body: doc(paragraph(text(`Added body ${tag()}`))) });
  const seen = a.pages.filter((p) => p.campaign === c.campaign && readsPage(a, v, p) && p.trashedAt === null);
  const place = seen.find((p) => p.type === "place");
  for (const target of seen.slice(0, 3)) b.links.push({ campaign: c.campaign, source: linker.id, id: randomUUID(), part: "body", target: target.id, sentence: `Hidden sentence ${tag()}`, at: 0, len: 6, detachedAt: null, label: `Hidden label ${tag()}`, marks: [] });
  const names = [`Alias ${tag()}`];
  b.fields.push({ campaign: c.campaign, page: linker.id, key: "other_names", value: names, matchKeys: names.flatMap((n) => nameKeys(n)), updatedAt: minute(990) });
  if (place) {
    const entry = { link: randomUUID(), text: `Hidden place ${tag()}` };
    b.links.push({ campaign: c.campaign, source: linker.id, id: entry.link, part: "location", target: place.id, sentence: `Location: ${entry.text}`, at: 10, len: entry.text.length, detachedAt: null, label: entry.text, marks: [] });
    b.fields.push({ campaign: c.campaign, page: linker.id, key: "location", value: [entry], matchKeys: null, updatedAt: minute(990) });
  }
  // A row from a page the viewer reads to one they cannot, which only its writers read (D-261206-7).
  const source = seen.find((p) => !writesByRole(a, v, p));
  if (source) b.links.push({ campaign: c.campaign, source: source.id, id: randomUUID(), part: "body", target: linker.id, sentence: `Hidden sentence ${tag()}`, at: 0, len: 6, detachedAt: null, label: `Hidden label ${tag()}`, marks: [] });
  // Past the DMs' cap, and past each other Player's, so a count of pages the viewer cannot read would refuse their own new page.
  if (role !== "dm") {
    const dmPages = b.pages.filter((p) => p.campaign === c.campaign && p.owner === null).length;
    const others = players(c.campaign).filter((q) => q !== me);
    for (let n = dmPages; n <= TWIN_CAPS.PAGES_PER_CAMPAIGN; n++) {
      const readers = rand() < 0.5 ? others.filter(() => rand() < 0.6) : [];
      add(c.campaign, { type: pick(rand, ["person", "place", "lore"] as const), ...(readers.length > 0 ? { audience: "chosen", readers } : {}) });
    }
  }
  for (const player of players(c.campaign)) {
    if (player === me) continue;
    const own = b.pages.filter((p) => p.campaign === c.campaign && p.owner === player).length;
    for (let n = own; n <= TWIN_CAPS.PAGES_PER_PLAYER; n++) add(c.campaign, { type: "lore", owner: player, audience: "author", createdBy: player });
  }

  // Images (docs/design/m4b-images.md, section 12, Twins): each one the viewer cannot read left out or changed, its bytes,
  // sizes, digest, times and files, its uses on pages the viewer cannot read moved, and images only the twin holds,
  // among them a DMs' one past the DMs' whole limit where the viewer is no DM, so an upload that counted the DMs'
  // budget for a Player, or a reuse that looked past its own budget, answers otherwise in this twin alone.
  const imageHidden = (i: SeedImage) => !readsImage(a, v, i);
  const left = new Set((a.images ?? []).filter((i) => imageHidden(i) && rand() < 0.3).map((i) => i.id));
  b.images = (b.images ?? []).filter((i) => !left.has(i.id));
  b.uses = (b.uses ?? []).filter((u) => !left.has(u.image) && !gone.has(u.page));
  b.covers = (b.covers ?? []).filter((cv) => !left.has(cv.image) && !gone.has(cv.page));
  const hiddenImage = (i: SeedImage) => {
    i.sha256 = randomBytes(32).toString("hex");
    i.width = 1 + Math.floor(rand() * 2_048);
    i.height = 1 + Math.floor(rand() * 2_048);
    i.phone = !i.phone;
    i.still = !i.still;
    // Nine digits, so a canary of its counted bytes cannot match by chance.
    i.bytes = 100_000_000 + Math.floor(rand() * 900_000_000);
    i.createdAt = minute(1_200);
    i.unusedSince = minute(1_201);
    i.file = randomBytes(64 + Math.floor(rand() * 512)).toString("base64");
  };
  for (const i of b.images) if (imageHidden(i)) hiddenImage(i);
  const pagesOfBudget = (campaign: string, owner: string | null) => b.pages.filter((p) => p.campaign === campaign && p.owner === owner && !readsPage(b, v, p));
  for (const i of b.images) {
    if (!imageHidden(i) || rand() < 0.5) continue;
    const page = pick(rand, [...pagesOfBudget(i.campaign, i.owner), null]);
    if (page) {
      b.uses = b.uses.filter((u) => u.image !== i.id);
      b.uses.push({ campaign: i.campaign, page: page.id, image: i.id });
    }
  }
  const only = (owner: string | null, page: SeedPage | null, part: "body" | "cover" = "body"): void => {
    const image: SeedImage = { id: randomUUID(), campaign: c.campaign, owner, sha256: "", width: 1, height: 1, phone: false, still: false, bytes: 1, createdBy: owner ?? c.accounts.wren, createdAt: minute(1_210), unusedSince: minute(1_211), file: "" };
    hiddenImage(image);
    b.images!.push(image);
    if (page && part === "body") b.uses!.push({ campaign: c.campaign, page: page.id, image: image.id });
    if (page && part === "cover") b.covers!.push({ campaign: c.campaign, page: page.id, image: image.id, x: seededPoint(rand), y: seededPoint(rand), description: `Hidden cover ${tag()}` });
    assert.ok(!readsImage(b, v, image), "an image only the twin holds is one its viewer cannot read");
  };
  only(linker.owner, linker);
  // An image only the twin holds that only a hidden page's cover uses (docs/design/m4b-covers.md, section 12, Twins).
  only(linker.owner, linker, "cover");
  if (role !== "dm") {
    only(null, null);
    b.images.at(-1)!.bytes = 400 * MIB;
  }
  for (const player of players(c.campaign)) if (player !== me) only(player, null);

  // Covers (docs/design/m4b-covers.md, section 12, Twins): every cover of a page the viewer cannot read moved and
  // described anew, one of an image the viewer cannot read swapped for another such image of its page's budget or
  // removed, and covers added to hidden pages that had none, each only with images the viewer cannot read. A cover of
  // an image the viewer reads keeps its image, since the image's count of uses, which its row shows them, would move.
  const hiddenOfBudget = (page: SeedPage) => b.images!.filter((i) => i.campaign === page.campaign && i.owner === page.owner && !readsImage(b, v, i));
  for (const cv of [...b.covers]) {
    const page = b.pages.find((p) => p.id === cv.page)!;
    // A true cover of a page the viewer reads is a cover they cannot read when they read no real name (M4C3-OPUS-5).
    if (readsUse(b, v, cv)) continue;
    cv.x = seededPoint(rand);
    cv.y = seededPoint(rand);
    cv.description = `Hidden cover ${tag()}`;
    if (readsImage(b, v, b.images!.find((i) => i.id === cv.image)!)) continue;
    const roll = rand();
    if (roll < 0.25) b.covers = b.covers.filter((x) => x !== cv);
    else if (roll < 0.6) cv.image = pick(rand, hiddenOfBudget(page)).id;
  }
  for (const page of b.pages) {
    if (readsPage(b, v, page) || b.covers.some((cv) => cv.page === page.id) || rand() < 0.5) continue;
    const images = hiddenOfBudget(page);
    if (images.length > 0) b.covers.push({ campaign: page.campaign, page: page.id, image: pick(rand, images).id, x: seededPoint(rand), y: seededPoint(rand), description: `Hidden cover ${tag()}` });
  }

  // Secrets (docs/design/m4-audiences.md, section 5.9): each one the viewer cannot read rewritten, its time, its index
  // and its place moved, its audience changed where it stays hidden, or dropped with its links, uses and order changes, and secrets
  // only the twin holds, on pages the viewer reads and on pages they cannot, with order changes no viewer reads both
  // sides of. A secret the viewer reads, and its order among the others they read, stays as it is.
  b.secrets ??= [];
  b.orders ??= [];
  const secretHidden = (sc: SeedSecret) => !readsSecret(a, v, sc);
  const dropped = new Set(b.secrets.filter((sc) => secretHidden(sc) && rand() < 0.3).map((sc) => sc.id));
  b.secrets = b.secrets.filter((sc) => !dropped.has(sc.id));
  b.links = b.links.filter((l) => l.secret === undefined || !dropped.has(l.secret));
  b.uses = b.uses!.filter((u) => u.secret === undefined || !dropped.has(u.secret));
  b.orders = b.orders.filter((o) => !dropped.has(o.first) && !dropped.has(o.second));
  for (const [i, sc] of b.secrets.entries()) {
    if (!secretHidden(sc)) continue;
    sc.body = doc(paragraph(text(`Hidden secret ${tag()}`)));
    sc.updatedAt = minute(1_300 + i);
    // Every seeded secret stands at index 0 or 1, and every page's body holds a block, so either index is in it.
    sc.at = sc.at === 0 ? 1 : 0;
    sc.place += 7;
    const ps = players(sc.campaign);
    const options: Array<Pick<SeedSecret, "audience" | "readers">> = [{ audience: "dms", readers: [] }, { audience: "party", readers: [] }, ...ps.map((r) => ({ audience: "chosen" as const, readers: [r] }))];
    const kept = options.filter((o) => !readsSecret(b, v, { ...sc, ...o }));
    if (kept.length > 0 && rand() < 0.6) Object.assign(sc, pick(rand, kept));
  }
  // A secret's inside uses with it: a use of a hidden secret moves to its page's body only when the viewer cannot read
  // that body either, so the image stays as the viewer reads it.
  const addSecret = (page: SeedPage, q: Pick<SeedSecret, "audience" | "readers">, at: number) => {
    const sc: SeedSecret = { campaign: page.campaign, page: page.id, id: randomUUID(), ...q, body: doc(paragraph(text(`Added secret ${tag()}`))), at, place: 20 + b.secrets!.length, createdAt: minute(1_350), updatedAt: minute(1_360 + b.secrets!.length) };
    if (readsSecret(b, v, sc)) return null;
    b.secrets!.push(sc);
    return sc;
  };
  for (const page of b.pages.filter((p) => p.owner === null)) {
    if (rand() < 0.5) continue;
    const ps = players(page.campaign).filter((r) => r !== me);
    const added = addSecret(page, rand() < 0.5 || ps.length === 0 ? { audience: "dms", readers: [] } : { audience: "chosen", readers: [pick(rand, ps)] }, Math.floor(rand() * 2));
    if (added && rand() < 0.5) {
      const targets = b.pages.filter((p) => p.campaign === page.campaign && readsPage(b, v, p));
      if (targets.length > 0) b.links.push({ campaign: page.campaign, source: page.id, id: randomUUID(), part: "body", target: pick(rand, targets).id, sentence: `Hidden secret sentence ${tag()}`, at: 0, len: 6, detachedAt: null, secret: added.id, label: `Hidden label ${tag()}`, marks: [] });
    }
  }
  // A secret only the twin holds on each page of the viewer's own, written as the owner, for the DMs or for another
  // Player, which no route puts there. The viewer writes the page, so their stale save of it meets 409 page_changed,
  // whose IDs only the policies keep it from: the canary for the ID of a secret they cannot read guards that answer
  // (M4C2-SEC-10).
  for (const page of b.pages.filter((p) => p.owner === me && readsPage(b, v, p))) {
    const others = players(page.campaign).filter((r) => r !== me);
    addSecret(page, others.length > 0 && rand() < 0.5 ? { audience: "chosen", readers: [pick(rand, others)] } : { audience: "dms", readers: [] }, Math.floor(rand() * 2));
  }
  // Order changes between pairs at one index the viewer does not read both of: those a hidden secret's move parted
  // dropped, as a save drops them, then the rest restamped, dropped or added.
  const atOf = new Map(b.secrets.map((sc) => [sc.id, sc.at]));
  b.orders = b.orders.filter((o) => atOf.get(o.first) === atOf.get(o.second));
  const pairs = b.secrets.flatMap((x) => b.secrets!.filter((y) => y.page === x.page && y.at === x.at && x.id < y.id).map((y) => [x, y] as const));
  for (const [x, y] of pairs) {
    if (readsSecret(b, v, x) && readsSecret(b, v, y)) continue;
    const at = b.orders.findIndex((o) => o.first === x.id && o.second === y.id);
    const roll = rand();
    if (at >= 0 && roll < 0.3) b.orders.splice(at, 1);
    else if (at >= 0) b.orders[at]!.changedAt = minute(1_400 + at);
    else if (roll < 0.5) b.orders.push({ campaign: x.campaign, page: x.page, first: x.id, second: y.id, changedAt: minute(1_450 + b.orders.length) });
  }

  // Values only some of a page's readers read (docs/design/m4-audiences.md, section 5.10): each one the viewer cannot
  // read given a new value, keys and time, its audience changed where it stays hidden, or dropped, and values only the
  // twin holds on the world's DM pages, those the viewer reads among them, so a real name behind the alias they read, a
  // Status only the DMs read and a hidden true Other names list each stand in one twin alone. A value the viewer reads
  // stays as it is.
  b.trueValues ??= [];
  const truthHidden = (tv: SeedTrueValue) => !readsTrueValue(a, v, tv);
  // A real name with a true cover stays, as no write leaves a true cover without one.
  const faced = (tv: SeedTrueValue) => tv.part === "title" && (b.covers ?? []).some((cv) => cv.part === "true_cover" && cv.page === tv.page);
  const truthsDropped = new Set(b.trueValues.filter((tv) => truthHidden(tv) && !faced(tv) && rand() < 0.25).map((tv) => tv.id));
  // A field value's history goes with it, as its foreign key takes it, while a real name's stays.
  const fieldsDropped = new Set(b.trueValues.filter((tv) => truthsDropped.has(tv.id) && tv.part !== "title").map((tv) => `${tv.page} ${tv.part}`));
  b.trueValues = b.trueValues.filter((tv) => !truthsDropped.has(tv.id));
  // A value's rows go with it, as the foreign key takes them.
  b.links = b.links.filter((l) => l.value === undefined || !truthsDropped.has(l.value));
  b.reveals = b.reveals.filter((r) => r.item !== "field" || !fieldsDropped.has(`${r.page} ${r.key}`));
  for (const [i, tv] of b.trueValues.entries()) {
    if (!truthHidden(tv)) continue;
    const page = b.pages.find((p) => p.id === tv.page)!;
    // A pages field's entries are its rows', each with the text its row's label took above.
    const next = Array.isArray(tv.value) && tv.value.some((e) => typeof e === "object")
      ? { value: (tv.value as Array<{ link: string; text: string }>).map((e) => ({ link: e.link, text: relabeled.get(e.link) ?? e.text })) }
      : truthOf(rand, page.type as PageType, tv.part, tv.value, true);
    Object.assign(tv, next, { updatedAt: minute(1_700 + i) });
    const ps = players(tv.campaign);
    const options: Array<Pick<SeedTrueValue, "audience" | "readers">> = [{ audience: "dms", readers: [] }, { audience: "party", readers: [] }, ...ps.map((r) => ({ audience: "chosen" as const, readers: [r] }))];
    const kept = options.filter((o) => !readsTrueValue(b, v, { ...tv, ...o }));
    if (kept.length > 0 && rand() < 0.6) Object.assign(tv, pick(rand, kept));
  }
  for (const page of b.pages.filter((p) => p.owner === null && a.pages.some((q) => q.id === p.id))) {
    for (const part of truthParts(page.type as PageType)) {
      if (b.trueValues.some((tv) => tv.page === page.id && tv.part === part) || rand() < 0.6) continue;
      const others = players(page.campaign).filter((r) => r !== me);
      const old = b.fields.find((f) => f.page === page.id && f.key === part)?.value;
      const tv: SeedTrueValue = {
        campaign: page.campaign,
        page: page.id,
        id: randomUUID(),
        part,
        ...truthOf(rand, page.type as PageType, part, old, true),
        ...(rand() < 0.5 || others.length === 0 ? { audience: "dms" as const, readers: [] } : { audience: "chosen" as const, readers: [pick(rand, others)] }),
        updatedAt: minute(1_750 + b.trueValues.length),
      };
      if (!readsTrueValue(b, v, tv)) b.trueValues.push(tv);
    }
  }
  // At least one on a DM page the viewer reads, where one has a part free, so no seed leaves a run without one.
  const readable = b.pages.filter((p) => p.owner === null && readsPage(b, v, p) && a.pages.some((q) => q.id === p.id));
  const added = (tv: SeedTrueValue) => !(a.trueValues ?? []).some((x) => x.id === tv.id);
  const truths = b.trueValues;
  if (roleOf(a, v, c.campaign) !== "dm" && !truths.some((tv) => added(tv) && readable.some((p) => p.id === tv.page))) {
    for (const page of readable) {
      const part = truthParts(page.type as PageType).find((x) => !truths.some((tv) => tv.page === page.id && tv.part === x));
      if (part === undefined) continue;
      const old = b.fields.find((f) => f.page === page.id && f.key === part)?.value;
      truths.push({ campaign: page.campaign, page: page.id, id: randomUUID(), part, ...truthOf(rand, page.type as PageType, part, old, true), audience: "dms", readers: [], updatedAt: minute(1_790) });
      break;
    }
  }

  // Deleted secrets' stamps (M4C2-SEC-05): each one the viewer cannot read moved past every time they read, or dropped,
  // and stamps only the twin holds, the DMs' and other Players', on DM pages, those the viewer reads among them, so a
  // stamp that moved a viewer's page time would part the twins' answers. A stamp the viewer reads stays as it is.
  const stampHidden = (t: SeedStamp) => !readsStamp(a, v, t);
  b.stamps = b.stamps.filter((t) => !stampHidden(t) || rand() >= 0.25);
  for (const [i, t] of b.stamps.entries()) if (stampHidden(t)) t.at = new Date(BASE + 1_380 * 60_000 + i * 1_019 + 3);
  for (const page of b.pages.filter((p) => p.owner === null && (readsPage(b, v, p) || rand() < 0.5))) {
    for (const reader of [null, ...players(page.campaign).filter((r) => r !== me)]) {
      const stamp = { campaign: page.campaign, page: page.id, reader, at: new Date(BASE + 1_390 * 60_000 + b.stamps.length * 1_021 + 5) };
      if (b.stamps.some((t) => t.page === page.id && t.reader === reader) || readsStamp(b, v, stamp) || rand() < 0.4) continue;
      b.stamps.push(stamp);
    }
  }

  // History, which only a campaign's DMs read: a secret's changes go with it, as the foreign key takes them, and each
  // campaign whose DMs the viewer is not one of gains a page's changes and an item's, a secret's and a real name's.
  const secretsLeft = new Set(b.secrets.map((sc) => sc.id));
  b.reveals = b.reveals.filter((r) => r.secret === undefined || secretsLeft.has(r.secret));
  for (const campaign of [c.campaign, c.other]) {
    if (roleOf(a, v, campaign) === "dm") continue;
    const rows = b.reveals.filter((r) => r.campaign === campaign);
    const dropped = rows.length > 0 ? pick(rand, rows) : null;
    b.reveals = b.reveals.filter((r) => r !== dropped);
    for (const r of b.reveals) if (r.campaign === campaign) r.at = new Date(r.at.getTime() + 7_000 + Math.floor(rand() * 1_000));
    const ps = players(campaign);
    const seqOf = (page: string) => Math.max(0, ...b.reveals.filter((r) => r.page === page).map((r) => r.seq)) + 1;
    for (const page of shuffled(rand, b.pages.filter((p) => p.campaign === campaign && p.owner === null)).slice(0, 2)) {
      b.reveals.push({ campaign, page: page.id, id: randomUUID(), from: "dms", fromReaders: [], to: "chosen", toReaders: ps.slice(0, 1), by: c.accounts.wren, seq: seqOf(page.id), at: new Date(BASE + 90 * 60_000 + b.reveals.length * 1_009 + 7) });
    }
    const sc = shuffled(rand, b.secrets.filter((x) => x.campaign === campaign))[0];
    if (sc !== undefined) {
      b.reveals.push({ campaign, page: sc.page, id: randomUUID(), item: "secret", secret: sc.id, from: "dms", fromReaders: [], to: "party", toReaders: [], by: c.accounts.wren, seq: seqOf(sc.page), at: new Date(BASE + 92 * 60_000 + b.reveals.length * 1_013 + 9) });
    }
    const page = shuffled(rand, b.pages.filter((p) => p.campaign === campaign && p.owner === null))[0];
    if (page !== undefined) {
      b.reveals.push({ campaign, page: page.id, id: randomUUID(), item: "title", from: "party", fromReaders: [], to: "dms", toReaders: [], by: c.accounts.wren, seq: seqOf(page.id), at: new Date(BASE + 94 * 60_000 + b.reveals.length * 1_017 + 13) });
    }
  }
  // A campaign's name reads as the account asking reads it, a preview's DM included.
  for (const campaign of b.campaigns) if (roleOf(a, actorOf(v), campaign.id) === null) campaign.name = `Hidden campaign ${tag()}`;

  assertTwins(a, b, v);
  return b;
}

/**
 * That the twins differ only in rows the account cannot read, by the
 * model, and that every reader list holds only current Players of its
 * campaign, each once (D-261207-2), as the database will check again.
 */
export function assertTwins(a: SeedWorld, b: SeedWorld, reader: Reader): void {
  assert.deepStrictEqual(visibleTo(b, reader), visibleTo(a, reader), "the twins differ only in rows the viewer cannot read");
  for (const w of [a, b]) {
    for (const p of w.pages) {
      assert.equal(new Set(p.readers).size, p.readers.length, "a reader is listed once");
      for (const r of p.readers) assert.equal(roleOf(w, r, p.campaign), "player", "a reader is a current Player");
      assert.equal(p.audience === "chosen", p.readers.length > 0, "chosen pages, and only they, list readers");
    }
  }
}

/**
 * One change to a row the viewer cannot read, made in twin B alone as the
 * owner between two steps, as RaccoonVTT's random twin test runs a
 * player's unseen operations between frames (Appendix F, commit 2's As
 * built): a hidden page retitled, its body rewritten, moved to the trash
 * or out, or for a page with no owner its audience and readers changed
 * with a history row beside it, each only where the page stays one the
 * viewer cannot read, or a value only some read that the viewer cannot,
 * on any DM page. `b` follows the database. Answers what it planted,
 * for the canaries, or null when no page the viewer cannot read is left.
 */
export async function hiddenChange(c: TwinCase, b: SeedWorld, owner: pg.Pool, rand: Rand): Promise<HiddenChange | null> {
  const v = c.viewer.reader;
  const hidden = b.pages.filter((p) => !readsPage(b, v, p));
  if (hidden.length === 0) return null;
  const page = pick(rand, hidden);
  const stays = (q: Partial<SeedPage>) => !readsPage(b, v, { ...page, ...q });
  const kinds = ["title", "body", "trash", "cover", "secret", "truth", "reveal", "stamp", ...(page.owner === null ? ["audience"] : [])] as const;
  const kind = pick(rand, kinds);
  if (kind === "truth") return hiddenTruth(c, b, owner, rand);
  if (kind === "reveal") return hiddenReveal(c, b, owner, rand);
  if (kind === "stamp") return hiddenStamp(c, b, owner, rand);
  if (kind === "secret") return hiddenSecret(c, b, owner, rand, page);
  if (kind === "cover") {
    // The page's cover moved and described anew, or a cover of an image the viewer cannot read put on a page with none
    // (docs/design/m4b-covers.md, section 12, Twins), so its point and words are canaries from here on.
    const covers = b.covers ?? (b.covers = []);
    let cv = covers.find((x) => x.page === page.id);
    if (cv) {
      Object.assign(cv, { x: seededPoint(rand), y: seededPoint(rand), description: `Changed cover ${tag()}` });
      await owner.query("update asset_uses set focus_x = $2, focus_y = $3, description = $4 where page_id = $1 and part = 'cover'", [page.id, cv.x, cv.y, cv.description]);
    } else {
      const images = (b.images ?? []).filter((i) => i.campaign === page.campaign && i.owner === page.owner && !readsImage(b, v, i));
      if (images.length === 0) return { campaign: page.campaign, text: [], ids: [], readers: [] };
      cv = { campaign: page.campaign, page: page.id, image: pick(rand, images).id, x: seededPoint(rand), y: seededPoint(rand), description: `Added cover ${tag()}` };
      covers.push(cv);
      await owner.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'cover', $3, $4, $5, $6)", [cv.campaign, cv.page, cv.image, cv.x, cv.y, cv.description]);
    }
    return { campaign: page.campaign, text: [cv.description, pointText(cv)], ids: [], readers: [] };
  }
  if (kind === "title") {
    page.title = `${pick(rand, WORDS)} ${tag()}`;
    await owner.query("update pages set title = $2, title_keys = $3 where id = $1", [page.id, page.title, nameKeys(page.title)]);
    return { campaign: page.campaign, text: [page.title], ids: [], readers: [] };
  }
  if (kind === "body") {
    const words = `Changed body ${tag()}`;
    page.body = doc(paragraph(text(words)));
    page.bodyRev += 1;
    // A write of the JSON outside a store drops the state, its history and counts with it (docs/design/m5-coediting.md, section 1).
    await owner.query("update pages set body = $2, body_rev = $3, body_ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null where id = $1", [page.id, JSON.stringify(page.body), page.bodyRev]);
    return { campaign: page.campaign, text: [words], ids: [], readers: [] };
  }
  if (kind === "trash") {
    const moved = page.trashedAt === null ? { trashedAt: minute(1_100), trashedBy: page.owner ?? c.accounts.wren } : { trashedAt: null, trashedBy: null };
    if (!stays(moved)) return { campaign: page.campaign, text: [], ids: [], readers: [] };
    Object.assign(page, moved);
    await owner.query("update pages set trashed_at = $2, trashed_by = $3 where id = $1", [page.id, page.trashedAt, page.trashedBy]);
    return { campaign: page.campaign, text: [], ids: [], readers: [] };
  }
  const ps = b.members.filter((m) => m.campaign === page.campaign && m.role === "player").map((m) => m.account);
  const options: Array<Pick<SeedPage, "audience" | "readers">> = [{ audience: "dms", readers: [] }, { audience: "party", readers: [] }];
  for (let mask = 1; mask < 1 << ps.length; mask++) options.push({ audience: "chosen", readers: ps.filter((_, k) => mask & (1 << k)).sort() });
  const kept = options.filter((o) => stays(o) && (o.audience !== page.audience || o.readers.join() !== page.readers.join()));
  if (kept.length === 0) return { campaign: page.campaign, text: [], ids: [], readers: [] };
  const to = pick(rand, kept);
  const seq = Math.max(0, ...b.reveals.filter((r) => r.page === page.id).map((r) => r.seq)) + 1;
  // A time apart from every seeded one, and from any a run's step can hold, since it sits in 2025.
  const row = { campaign: page.campaign, page: page.id, id: randomUUID(), from: page.audience, fromReaders: page.readers, to: to.audience, toReaders: to.readers, by: c.accounts.wren, seq, at: new Date(BASE + 120 * 60_000 + b.reveals.length * 1_013 + 11) };
  Object.assign(page, to);
  await owner.query("update pages set audience = $2, readers = $3 where id = $1", [page.id, page.audience, page.readers]);
  await owner.query(
    `insert into reveals (campaign_id, page_id, id, item, from_audience, from_readers, to_audience, to_readers, by_id, seq, at)
     values ($1, $2, $3, 'page', $4, $5, $6, $7, $8, $9, $10)`,
    [row.campaign, row.page, row.id, row.from, row.fromReaders, row.to, row.toReaders, row.by, row.seq, row.at],
  );
  b.reveals.push(row);
  // History reads only to the campaign's DMs, and a DM reads every page with no owner, so this row is one the viewer cannot read.
  return { campaign: page.campaign, text: [], ids: [row.id, row.at.toISOString()], readers: to.readers.filter((r) => r !== accountOf(v)) };
}

/**
 * A value the viewer cannot read given a new one with its time moved, or
 * one added to a DM page, more often one they read, as a real name behind
 * the alias they read, a Status only the DMs read or a hidden true Other
 * names list (docs/design/m4-audiences.md, section 5.10), made in twin B
 * alone as the owner, so its names are canaries from here on. A DM reads
 * every such value, so nothing changes for one.
 */
async function hiddenTruth(c: TwinCase, b: SeedWorld, owner: pg.Pool, rand: Rand, on?: ReadonlySet<string>): Promise<HiddenChange> {
  const v = c.viewer.reader;
  const truths = (b.trueValues ??= []);
  const unread = truths.filter((tv) => !readsTrueValue(b, v, tv) && (on?.has(tv.page) ?? true));
  const nothing = { campaign: c.campaign, text: [], ids: [], readers: [] };
  let tv: SeedTrueValue;
  if (unread.length > 0 && rand() < 0.5) {
    tv = pick(rand, unread);
    const page = b.pages.find((p) => p.id === tv.page)!;
    // A pages field's entries are its rows', so its time alone moves.
    Object.assign(tv, tv.part === "location" ? {} : truthOf(rand, page.type as PageType, tv.part, tv.value, true), { updatedAt: minute(1_800 + Math.floor(rand() * 100)) });
    await owner.query("update page_true_values set value = $3, keys = $4, updated_at = $5 where page_id = $1 and part = $2", [tv.page, tv.part, JSON.stringify(tv.value), tv.keys, tv.updatedAt]);
  } else {
    const dmPages = b.pages.filter((p) => p.owner === null && (on ? on.has(p.id) : rand() < 0.4 || readsPage(b, v, p)));
    const open = dmPages.flatMap((p) => truthParts(p.type as PageType).flatMap((part) => (truths.some((x) => x.page === p.id && x.part === part) ? [] : [[p, part] as const])));
    if (open.length === 0) return nothing;
    const [page, part] = pick(rand, open);
    const others = b.members.filter((m) => m.campaign === page.campaign && m.role === "player" && m.account !== accountOf(v)).map((m) => m.account);
    const old = b.fields.find((f) => f.page === page.id && f.key === part)?.value;
    tv = {
      campaign: page.campaign,
      page: page.id,
      id: randomUUID(),
      part,
      ...truthOf(rand, page.type as PageType, part, old, true),
      ...(rand() < 0.5 || others.length === 0 ? { audience: "dms" as const, readers: [] } : { audience: "chosen" as const, readers: [pick(rand, others)] }),
      updatedAt: minute(1_900 + truths.length),
    };
    if (readsTrueValue(b, v, tv)) return nothing;
    truths.push(tv);
    await owner.query("insert into page_true_values (campaign_id, page_id, id, part, value, keys, audience, readers, updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [
      tv.campaign,
      tv.page,
      tv.id,
      tv.part,
      JSON.stringify(tv.value),
      tv.keys,
      tv.audience,
      tv.readers,
      tv.updatedAt,
    ]);
  }
  return { campaign: tv.campaign, text: tv.part === "status" ? [] : truthTexts(tv.value), ids: [tv.id], readers: tv.readers.filter((r) => r !== accountOf(v)) };
}

/**
 * A secret or a value only some read that the viewer cannot read, given
 * another audience they cannot read either, with its history row beside
 * it, as the audience route writes both (docs/design/m4-audiences.md,
 * section 5.12), made in twin B alone as the owner. History reads only to
 * a campaign's DMs, and a DM reads every item, so the row is one the
 * viewer cannot read, and its ID, its time and the readers it names are
 * canaries from here on.
 */
async function hiddenReveal(c: TwinCase, b: SeedWorld, owner: pg.Pool, rand: Rand, on?: ReadonlySet<string>): Promise<HiddenChange> {
  const v = c.viewer.reader;
  const nothing = { campaign: c.campaign, text: [], ids: [], readers: [] };
  type Item = { kind: "secret"; row: SeedSecret } | { kind: "value"; row: SeedTrueValue };
  const items: Item[] = [
    ...(b.secrets ?? []).filter((sc) => !readsSecret(b, v, sc)).map((row) => ({ kind: "secret" as const, row })),
    ...(b.trueValues ?? []).filter((tv) => !readsTrueValue(b, v, tv)).map((row) => ({ kind: "value" as const, row })),
  ].filter((item) => on?.has(item.row.page) ?? true);
  if (items.length === 0) return nothing;
  const item = pick(rand, items);
  const row = item.row;
  const ps = b.members.filter((m) => m.campaign === row.campaign && m.role === "player").map((m) => m.account);
  const options: Array<Pick<SeedSecret, "audience" | "readers">> = [{ audience: "dms", readers: [] }, { audience: "party", readers: [] }, ...ps.map((r) => ({ audience: "chosen" as const, readers: [r] }))];
  const reads = (o: Pick<SeedSecret, "audience" | "readers">) => (item.kind === "secret" ? readsSecret(b, v, { ...item.row, ...o }) : readsTrueValue(b, v, { ...item.row, ...o }));
  const kept = options.filter((o) => !reads(o) && (o.audience !== row.audience || o.readers.join() !== row.readers.join()));
  if (kept.length === 0) return nothing;
  const to = pick(rand, kept);
  const seq = Math.max(0, ...b.reveals.filter((r) => r.page === row.page).map((r) => r.seq)) + 1;
  const what = item.kind === "secret" ? { item: "secret" as const, secret: item.row.id } : item.row.part === "title" ? { item: "title" as const } : { item: "field" as const, key: item.row.part };
  // A time apart from every seeded one, and from any a run's step can hold, since it sits in 2025.
  const entry = { campaign: row.campaign, page: row.page, id: randomUUID(), ...what, from: row.audience, fromReaders: row.readers, to: to.audience, toReaders: to.readers, by: c.accounts.wren, seq, at: new Date(BASE + 130 * 60_000 + b.reveals.length * 1_031 + 17) };
  Object.assign(row, to);
  if (item.kind === "secret") await owner.query("update page_secrets set audience = $3, readers = $4 where page_id = $1 and id = $2", [row.page, item.row.id, to.audience, to.readers]);
  else await owner.query("update page_true_values set audience = $3, readers = $4 where page_id = $1 and part = $2", [row.page, item.row.part, to.audience, to.readers]);
  await owner.query(
    `insert into reveals (campaign_id, page_id, id, item, secret_id, field_key, value_id, from_audience, from_readers, to_audience, to_readers, by_id, seq, at)
     select $1, $2, $3, $4, $5, $6, (select v.id from page_true_values v where v.page_id = $2 and v.part = $6 and $4 = 'field'), $7, $8, $9, $10, $11, $12, $13`,
    [entry.campaign, entry.page, entry.id, entry.item, entry.secret ?? null, entry.key ?? null, entry.from, entry.fromReaders, entry.to, entry.toReaders, entry.by, entry.seq, entry.at],
  );
  b.reveals.push(entry);
  return { campaign: row.campaign, text: [], ids: [entry.id, entry.at.toISOString()], readers: [...entry.fromReaders, ...to.readers].filter((r) => r !== accountOf(v)) };
}

/**
 * A deleted secret's stamp the viewer cannot read moved to a new time, as
 * another deletion moves it (M4C2-SEC-05), made in twin B alone as the
 * owner, so a page time that took it would part the twins' answers and its
 * time is a canary from here on.
 */
async function hiddenStamp(c: TwinCase, b: SeedWorld, owner: pg.Pool, rand: Rand, on?: ReadonlySet<string>): Promise<HiddenChange> {
  const v = c.viewer.reader;
  const hidden = (b.stamps ?? []).filter((t) => !readsStamp(b, v, t) && (on?.has(t.page) ?? true));
  if (hidden.length === 0) return { campaign: c.campaign, text: [], ids: [], readers: [] };
  const t = pick(rand, hidden);
  t.at = new Date(BASE + 1_395 * 60_000 + Math.floor(rand() * 50_000) * 2 + 1);
  await owner.query("update secret_stamps set stamped_at = $3 where page_id = $1 and reader is not distinct from $2", [t.page, t.reader, t.at]);
  return { campaign: t.campaign, text: [], ids: [t.at.toISOString()], readers: [] };
}

/**
 * A secret the viewer cannot read rewritten with its time moved, or one
 * only the DMs read added to `page`, a DM page, where the viewer is no DM
 * (docs/design/m4-audiences.md, section 5.9), so its text is a canary
 * from here on. With `on` only the secrets of those pages are rewritten.
 */
async function hiddenSecret(c: TwinCase, b: SeedWorld, owner: pg.Pool, rand: Rand, page: SeedPage, on?: ReadonlySet<string>): Promise<HiddenChange> {
  const v = c.viewer.reader;
  const unread = (b.secrets ?? []).filter((sc) => !readsSecret(b, v, sc) && (on?.has(sc.page) ?? true));
  const words = `Changed secret ${tag()}`;
  if (unread.length > 0 && rand() < 0.6) {
    const sc = pick(rand, unread);
    sc.body = doc(paragraph(text(words)));
    sc.updatedAt = minute(1_500 + Math.floor(rand() * 100));
    await owner.query("update page_secrets set body = $3, updated_at = $4, ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null where page_id = $1 and id = $2", [
      sc.page,
      sc.id,
      JSON.stringify(sc.body),
      sc.updatedAt,
    ]);
    return { campaign: sc.campaign, text: [words], ids: [sc.id], readers: [] };
  }
  const sc: SeedSecret = { campaign: page.campaign, page: page.id, id: randomUUID(), audience: "dms", readers: [], body: doc(paragraph(text(words))), at: 0, place: 50, createdAt: minute(1_600), updatedAt: minute(1_601) };
  // A DM reads a DM page's every secret, so on a page it reads nothing is added for one.
  if (page.owner !== null || readsSecret(b, v, sc)) return { campaign: page.campaign, text: [], ids: [], readers: [] };
  (b.secrets ??= []).push(sc);
  await owner.query("insert into page_secrets (campaign_id, page_id, id, audience, readers, body, anchor, at, place, created_at, updated_at) values ($1, $2, $3, 'dms', '{}', $4, '\\x01', 0, 50, $5, $6)", [
    sc.campaign,
    sc.page,
    sc.id,
    JSON.stringify(sc.body),
    sc.createdAt,
    sc.updatedAt,
  ]);
  return { campaign: sc.campaign, text: [words], ids: [sc.id], readers: [] };
}

/**
 * One change to a row the viewer cannot read on a page it reads and holds
 * open, among `pages`, in twin B alone as the owner: a secret, a value, a
 * deleted secret's stamp or an item's audience with its history row, as
 * `hiddenChange()` makes them. Each kind is tried in an order `rand`
 * picks, and `wrote()` tells the caller whether the kind wrote a row, so
 * the next is tried when none did. Answers what it planted, or null when
 * no kind wrote.
 */
export async function hiddenChangeOn(c: TwinCase, b: SeedWorld, owner: pg.Pool, rand: Rand, pages: readonly string[], wrote: () => number): Promise<HiddenChange | null> {
  const on = new Set(pages);
  const shown = b.pages.filter((p) => on.has(p.id) && readsPage(b, c.viewer.reader, p));
  if (shown.length === 0) return null;
  const order = ["secret", "truth", "reveal", "stamp"] as Array<"secret" | "truth" | "reveal" | "stamp">;
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  for (const kind of order) {
    const before = wrote();
    const change =
      kind === "secret"
        ? await hiddenSecret(c, b, owner, rand, pick(rand, shown.filter((p) => p.owner === null).concat(shown)), on)
        : kind === "truth"
          ? await hiddenTruth(c, b, owner, rand, on)
          : kind === "reveal"
            ? await hiddenReveal(c, b, owner, rand, on)
            : await hiddenStamp(c, b, owner, rand, on);
    if (wrote() > before) return change;
  }
  return null;
}

/** A true value's words as a canary holds them: a name, each name of a list, a field's text, or each pages field entry's text. */
function truthTexts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.map((x) => (typeof x === "string" ? x : (x as { text?: unknown } | null)?.text)).filter((x): x is string => typeof x === "string") : [];
}

/** What a hidden change planted: text and IDs no answer may hold, and reader IDs no answer of its campaign may hold. */
export type HiddenChange = { campaign: string; text: string[]; ids: string[]; readers: string[] };

/** Adds what a hidden change planted to the canaries a run checks. */
export function plant(canaries: Canaries, change: HiddenChange): void {
  for (const t of change.text) canaries.text.set(t, "text a change between steps wrote to a row the viewer cannot read");
  for (const id of change.ids) canaries.ids.set(id, "a history row a change between steps wrote");
  const own = canaries.readers.get(change.campaign) ?? new Map<string, string>();
  canaries.readers.set(change.campaign, own);
  for (const r of change.readers) own.set(r, "a reader's account ID a change between steps wrote");
}

// What a viewer must never receive.

/**
 * A canary's kind: text a page carries, or an ID or time that points at a
 * row, and by campaign the account IDs in reader lists the viewer may not
 * read there. Routes that carry no page content are checked for text
 * alone, since they name members by ID. A reader's ID is a canary only in
 * the answers of its own campaign's routes, since a member may read
 * another's ID as a fellow member of another campaign, as a DM reads a
 * Player's in an audience, and no answer of one campaign's scope can read
 * another's reader lists.
 */
export type Canaries = { text: Map<string, string>; ids: Map<string, string>; readers: Map<string, Map<string, string>> };

function bodyTexts(body: unknown): string[] {
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (typeof node !== "object" || node === null) return;
    const n = node as { type?: unknown; text?: unknown; content?: unknown };
    if (n.type === "text" && typeof n.text === "string" && n.text.trim().length > 8) out.push(n.text.trim());
    if (Array.isArray(n.content)) n.content.forEach(walk);
  };
  walk(body);
  return out;
}

/**
 * Everything planted in rows the account cannot read in either twin:
 * titles, body text, field values and sentences, the names of campaigns
 * it is no member of, the IDs of pages it cannot read, and for a viewer
 * who is no DM there, every other account's ID in a reader list, and each
 * history row's ID and time (section 12, Canaries).
 */
export function canariesFor(worlds: readonly SeedWorld[], reader: Reader): Canaries {
  const account = accountOf(reader);
  const text = new Map<string, string>();
  const ids = new Map<string, string>();
  const readers = new Map<string, Map<string, string>>();
  for (const w of worlds) {
    for (const p of w.pages) {
      if (roleOf(w, reader, p.campaign) !== "dm") {
        const own = readers.get(p.campaign) ?? new Map<string, string>();
        readers.set(p.campaign, own);
        for (const r of p.readers) if (r !== account) own.set(r, "a reader's account ID");
      }
      if (readsPage(w, reader, p)) continue;
      text.set(p.title, "the title of a page it cannot read");
      ids.set(p.id, "the ID of a page it cannot read");
      for (const t of bodyTexts(p.body)) text.set(t, "body text of a page it cannot read");
    }
    for (const f of w.fields) {
      if (readsField(w, reader, f) || f.key === "status") continue;
      const values = Array.isArray(f.value) ? f.value.map((e) => (typeof e === "string" ? e : (e as { text: string }).text)) : [String(f.value)];
      for (const v of values) text.set(v, `a ${f.key} value of a page it cannot read`);
    }
    for (const l of w.links) if (!readsLink(w, reader, l)) text.set(l.sentence, "the sentence of a link it cannot read");
    for (const r of w.reveals) {
      if (readsReveal(w, reader, r)) continue;
      ids.set(r.id, "a history row's ID");
      ids.set(r.at.toISOString(), "a history row's time");
    }
    // A deleted secret's stamp shows only as its page's time, so its time is the canary (M4C2-SEC-05).
    for (const t of w.stamps ?? []) if (!readsStamp(w, reader, t)) ids.set(t.at.toISOString(), "a deleted secret's stamp time");
    for (const c of w.campaigns) if (roleOf(w, actorOf(reader), c.id) === null) text.set(c.name, "the name of a campaign it is no member of");
    for (const i of w.images ?? []) {
      if (readsImage(w, reader, i)) continue;
      ids.set(i.id, IMAGE_CANARY);
      if (i.bytes >= 100_000_000) text.set(String(i.bytes), "the counted bytes of an image it cannot read");
    }
  }
  // A secret the viewer cannot read: its text, its ID, and for a viewer who is no DM there the other accounts it names.
  for (const w of worlds) {
    for (const sc of w.secrets ?? []) {
      if (roleOf(w, reader, sc.campaign) !== "dm") {
        const own = readers.get(sc.campaign) ?? new Map<string, string>();
        readers.set(sc.campaign, own);
        for (const r of sc.readers) if (r !== account) own.set(r, "a reader's account ID");
      }
      if (readsSecret(w, reader, sc)) continue;
      ids.set(sc.id, "the ID of a secret it cannot read");
      for (const t of bodyTexts(sc.body)) text.set(t, "text of a secret it cannot read");
    }
  }
  // A value the viewer cannot read (docs/design/m4-audiences.md, section 5.10): a real name, each true Other name and a
  // field's words, its ID, and for a viewer who is no DM there the other accounts it names. A Status is no canary, as
  // its words are its type's choices, but the twins hold different ones where the viewer cannot read them, which the
  // comparison of their answers finds.
  for (const w of worlds) {
    for (const tv of w.trueValues ?? []) {
      if (roleOf(w, reader, tv.campaign) !== "dm") {
        const own = readers.get(tv.campaign) ?? new Map<string, string>();
        readers.set(tv.campaign, own);
        for (const r of tv.readers) if (r !== account) own.set(r, "a reader's account ID");
      }
      if (readsTrueValue(w, reader, tv)) continue;
      ids.set(tv.id, "the ID of a true value it cannot read");
      if (tv.part === "status") continue;
      for (const t of truthTexts(tv.value)) text.set(t, tv.part === "title" ? "a real name it cannot read" : `a true ${tv.part} value it cannot read`);
    }
  }
  // The label of a mention in a page or a secret the viewer cannot read (section 5.11), which no part they read holds.
  for (const w of worlds) {
    for (const l of w.links) {
      if (l.label == null || readsLink(w, reader, l)) continue;
      const source = w.pages.find((p) => p.id === l.source);
      if (source === undefined || !readsPage(w, reader, source) || (l.secret !== undefined && !readsSecretId(w, reader, l.secret)) || (l.value !== undefined && !readsTrueValueId(w, reader, l.value))) {
        text.set(l.label, "the label of a link it cannot read");
      }
      // A row of a value it cannot read has a handle only that value names.
      if (l.value !== undefined && !readsTrueValueId(w, reader, l.value)) ids.set(l.id, "the handle of an entry of a value it cannot read");
    }
  }
  // A cover of a page the viewer cannot read: its words and its point, unless a cover they read holds the same point
  // (docs/design/m4b-covers.md, section 12, Canaries). Its image's ID is one of the images above when they read it no
  // other way.
  const seenPoints = new Set(worlds.flatMap((w) => (w.covers ?? []).filter((cv) => readsUse(w, reader, cv)).map(pointText)));
  for (const w of worlds) {
    for (const cv of w.covers ?? []) {
      if (readsUse(w, reader, cv)) continue;
      if (cv.description !== "") text.set(cv.description, "the description of a cover it cannot read");
      if (!seenPoints.has(pointText(cv))) text.set(pointText(cv), "the point of a cover it cannot read");
    }
  }
  return { text, ids, readers };
}

// The twins' databases and apps.

/**
 * The one clock both twins' apps read for the limits they keep in memory.
 * Those count in windows of a minute, and a run may last longer than one
 * on a slow machine. A window that ends while a drain counts would start
 * the count again, and one that ends in twin A a request before twin B
 * would leave them apart by one. So the clock stands still for each step
 * and each whole drain, and no window opens or ends in one twin alone.
 * Between them it is the system's. The databases keep their own clocks.
 */
class TwinClock {
  #source: () => number = Date.now;
  #held: number | null = null;

  /** Makes it `Date.now`, which `PageWrites` and others keep from when an app is built, so before either twin's is. */
  install(): void {
    Date.now = this.#read;
  }

  readonly #read = (): number => this.#held ?? this.#source();

  /** Runs `work` in one moment. */
  async hold<T>(work: () => Promise<T>): Promise<T> {
    this.#held = this.#source();
    try {
      return await work();
    } finally {
      this.#held = null;
    }
  }

  /** Runs `work` with `source` for the system's clock, for the harness's own tests. */
  async from<T>(source: () => number, work: () => Promise<T>): Promise<T> {
    const system = this.#source;
    this.#source = source;
    try {
      return await work();
    } finally {
      this.#source = system;
    }
  }
}

export const twinClock = new TwinClock();

/** One twin: its scratch database, an owner's pool to seed it, the app's own pool, and an app that logs to a capture. */
export type Twin = { url: string; owner: pg.Pool; pool: pg.Pool; app: FastifyInstance; log: LogCapture; imageDir: string; egress: Egress | null; drop: () => Promise<void> };

/** Where a twin's ways out go: the proxies of a stand-in for squid and the internet, and the certificate it shows (server/fixtures/egressStub.ts). */
export type TwinEgress = { strictProxy: string; publicProxy: string; ca: string };

/**
 * A twin, or none: a setup that fails ends what it opened and drops its
 * database, so no failed run leaves one behind. With `egress`, its fetches
 * by address go out through the real ways to that stand-in, the same for
 * both twins, so both fetch the same bytes.
 */
export async function openTwin(opts: { egress?: TwinEgress } = {}): Promise<Twin> {
  twinClock.install();
  const db = await scratchDatabase();
  const imageDir = mkdtempSync(join(tmpdir(), "hoard-twin-images-"));
  let owner: pg.Pool | undefined;
  let pool: pg.Pool | undefined;
  try {
    await prepareTestDatabase(db.url);
    owner = ownerPool(db.url);
    pool = testPool({ connectionString: db.url });
    const log = new LogCapture();
    const caps = Object.fromEntries(Object.entries(TWIN_CAPS).map(([k, v]) => [k, String(v)]));
    const config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, IMAGE_DIR: imageDir, ...caps });
    const egress = opts.egress ? createEgress({ production: false, EGRESS_STRICT_PROXY: opts.egress.strictProxy, EGRESS_PUBLIC_PROXY: opts.egress.publicProxy }, { tls: { ca: opts.egress.ca } }) : null;
    const app = await buildApp({ config, pool, log, dist: null, ...(egress ? { strict: egress.strict, publicWay: egress.public } : {}) });
    return { url: db.url, owner, pool, app, log, imageDir, egress, drop: db.drop };
  } catch (err) {
    await pool?.end();
    await owner?.end();
    await db.drop();
    rmSync(imageDir, { recursive: true, force: true });
    throw err;
  }
}

export async function closeTwin(t: Twin | undefined): Promise<void> {
  if (!t) return;
  await t.app.close();
  await t.egress?.close();
  await t.pool.end();
  await t.owner.end();
  await t.drop();
  rmSync(t.imageDir, { recursive: true, force: true });
}

/**
 * Each seeded image's files under a twin's IMAGE_DIR: the full file as
 * seeded, a phone file of its first half, and a small file of its last
 * quarter, which every image has (docs/design/m4b-covers.md, section 1).
 */
export function writeImageFiles(t: Twin, w: SeedWorld): void {
  for (const i of w.images ?? []) {
    const paths = storedImagePaths(t.imageDir, { campaignId: i.campaign, id: i.id, pipeline: PIPELINE, phone: i.phone });
    const full = Buffer.from(i.file, "base64");
    mkdirSync(dirname(paths.full), { recursive: true });
    writeFileSync(paths.full, full);
    if (paths.phone) writeFileSync(paths.phone, full.subarray(0, Math.ceil(full.length / 2)));
    writeFileSync(paths.small, full.subarray(Math.floor((3 * full.length) / 4)));
  }
}

// The run.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The campaign a request's path names, for the reader IDs that are canaries there. */
const CAMPAIGN_PATH = /^\/api\/campaigns\/([0-9a-f-]{36})(?:[/?]|$)/i;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Which value a true value's row holds, its own time in seconds (`VALUE_AT`, server/pages/time.ts). */
const VALUE_TIME = /^\d{1,12}\.\d{6}$/;

/** The time a text of an answer is, in whole milliseconds as an answer's dates keep it, or null for any other text. */
function timeOf(text: string): number | null {
  if (ISO_TIME.test(text)) return Date.parse(text);
  return VALUE_TIME.test(text) ? Number(text.slice(0, -3).replace(".", "")) : null;
}
const PURGE_MS = PURGE_DAYS * 86_400_000;

/** The DB's clock now, in milliseconds with their fraction, which a step's own times follow. */
async function clock(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ ms: number }>("select (extract(epoch from clock_timestamp()) * 1000)::float8 as ms");
  return rows[0]!.ms;
}

/** Every slow limit's count, by key (`rate_events`), which the twins must spend alike. */
async function slowSpend(pool: pg.Pool): Promise<unknown> {
  return (await pool.query("select key, count(*)::int as n from rate_events group by key order by key")).rows;
}

function uuidsIn(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    if (UUID.test(value)) out.add(value.toLowerCase());
  } else if (value instanceof Date || value === null || typeof value !== "object") {
    return;
  } else {
    for (const v of Array.isArray(value) ? value : Object.values(value)) uuidsIn(v, out);
  }
}

type Res = LightMyRequestResponse;
/** What the comparison reads of an answer: an image's bytes too, which its text, read as UTF-8, would blur. */
export type Answer = Pick<Res, "statusCode" | "headers" | "body"> & Partial<Pick<Res, "rawPayload">>;

/**
 * One viewer's run over a pair of twins. Each call goes to both apps at
 * once, as the same request from the same device, and the two answers
 * must be the same, but for what each database makes fresh: an ID a route
 * makes compares by the order it first appeared in that twin's answers,
 * and a time a route writes by the step that wrote it and its order among
 * that step's times in the answer. Each step's window is read off each
 * twin's own clock before its request and after both answers, so a time
 * outside every window, a purge time not exactly 30 days on from one, a
 * time that moved in one twin alone or to another step, and two times of
 * one step in another order all fail. Both apps read one clock, held still
 * for the step (`TwinClock`), but a slow limit's Retry-After counts seconds
 * left of a window in each twin's own database, so it may differ by one.
 */
export class TwinRun {
  readonly covered = new Set<TwinRoute>();
  /** Answers by route, and how many were a success, for the run's own checks. */
  readonly outcomes = new Map<TwinRoute, number[]>();
  readonly #a: Twin;
  readonly #b: Twin;
  readonly #label: string;
  readonly #known = new Set<string>();
  readonly #fresh: [string[], string[]] = [[], []];
  /** Each step's window on each twin's clock, `[start, end]` in milliseconds with their fraction. */
  readonly #windows: [Array<[number, number]>, Array<[number, number]>] = [[], []];
  /** Every device a step used, and those that sent a page write, which the drains spend to the end. */
  readonly #used = new Set<Device>();
  readonly #canaries: Canaries;
  #step = 0;

  constructor(a: Twin, b: Twin, label: string, worlds: readonly SeedWorld[], canaries: Canaries) {
    this.#a = a;
    this.#b = b;
    this.#label = label;
    this.#canaries = canaries;
    for (const w of worlds) uuidsIn(w, this.#known);
  }

  /** A UUID the run sends, such as a save's ID, which both twins then hold alike. */
  known(id: string): string {
    this.#known.add(id.toLowerCase());
    return id;
  }

  /** Twin B's form of text that names A's fresh IDs. */
  #toB(text: string): string {
    let out = text;
    this.#fresh[0].forEach((id, i) => {
      const other = this.#fresh[1][i];
      if (other !== undefined) out = out.replaceAll(id, other);
    });
    return out;
  }

  async call(route: TwinRoute, path: string, device: Device, body?: unknown): Promise<{ a: Res; b: Res }> {
    const method = route.split(" ")[0] as InjectOptions["method"];
    const starts = await Promise.all([this.#start(0), this.#start(1)]);
    const step = this.#step++;
    // An upload's body is the image's own bytes, the same to both twins.
    const raw = body instanceof Upload ? body : null;
    const payload = body === undefined || raw ? undefined : JSON.stringify(body instanceof OwnTimes ? body.a : body);
    const payloadB = body instanceof OwnTimes ? JSON.stringify(body.b) : payload && this.#toB(payload);
    this.#used.add(device);
    const [a, b] = await twinClock.hold(() =>
      Promise.all([
        this.#a.app.inject(raw ? upload(path, device, raw) : request(method, path, device, payload)),
        this.#b.app.inject(raw ? upload(this.#toB(path), device, raw) : request(method, this.#toB(path), device, payloadB)),
      ]),
    );
    const ends = await Promise.all([clock(this.#a.owner), clock(this.#b.owner)]);
    this.#windows[0].push([starts[0], ends[0]]);
    this.#windows[1].push([starts[1], ends[1]]);
    const where = `${this.#label}, step ${step}: ${route} ${path}`;
    // No catalog route may fail as a server error for any viewer, whatever the rows it meets (commit 2's report, "Leaks found").
    assert.ok(a.statusCode !== 500 && b.statusCode !== 500, `${where}: no answer is a server error (${a.body} / ${b.body})`);
    this.#same(where, a, b);
    const campaign = CAMPAIGN_PATH.exec(path)?.[1]?.toLowerCase() ?? null;
    const echoed = refusedCover(route, body, a, where);
    this.#clean(where, a, "ids", campaign, echoed);
    this.#clean(where, b, "ids", campaign, echoed);
    assert.deepStrictEqual(await slowSpend(this.#b.owner), await slowSpend(this.#a.owner), `${where}: the twins' slow limits spent alike`);
    this.covered.add(route);
    this.outcomes.set(route, [...(this.outcomes.get(route) ?? []), a.statusCode]);
    return { a, b };
  }

  /**
   * A GET of a route that carries no page content, to check that claim:
   * neither twin's answer holds a canary's text. The answers are not
   * compared, since such a route may show what differs by design, such as
   * a session's last use.
   */
  async outside(path: string, device: Device): Promise<void> {
    this.#used.add(device);
    const [a, b] = await twinClock.hold(() => Promise.all([this.#a.app.inject(request("GET", path, device)), this.#b.app.inject(request("GET", path, device))]));
    this.#clean(`${this.#label}: GET ${path}`, a, "text");
    this.#clean(`${this.#label}: GET ${path}`, b, "text");
  }

  /**
   * That an answer holds no canary: text alone, or text and IDs, with the
   * reader IDs of the campaign the request names. `echoed` is an ID the
   * request sent that its refusal names back, the one thing a refusal may
   * name (docs/design/m4b-covers.md, section 5.2), which is taken out first.
   */
  #clean(where: string, res: Res, kinds: "text" | "ids", campaign: string | null = null, echoed: string | null = null): void {
    const all = `${res.body}\n${JSON.stringify(res.headers)}`;
    const seen = echoed === null ? all : all.replaceAll(echoed, "");
    const maps = kinds === "ids" ? [this.#canaries.text, this.#canaries.ids, ...(campaign === null ? [] : [this.#canaries.readers.get(campaign) ?? new Map<string, string>()])] : [this.#canaries.text];
    for (const map of maps) {
      for (const [canary, what] of map) assert.ok(!seen.includes(canary), `${where}: the answer holds ${what} (${canary})`);
    }
  }

  /**
   * A step's start on one twin's clock, at least a millisecond after the
   * last step's end, so no millisecond an answer's time keeps falls in two
   * windows. The work between steps nearly always takes longer, so this
   * rarely reads the clock twice.
   */
  async #start(side: 0 | 1): Promise<number> {
    const pool = side === 0 ? this.#a.owner : this.#b.owner;
    const last = this.#windows[side].at(-1);
    let t = await clock(pool);
    while (last !== undefined && t < last[1] + 1) t = await clock(pool);
    return t;
  }

  /** A step's window on one twin's clock, for the harness's own tests. */
  window(side: 0 | 1, step: number): readonly [number, number] {
    const w = this.#windows[side][step];
    if (!w) throw new Error(`no step ${step}`);
    return w;
  }

  /**
   * Steps' windows set by hand, `[start, end]` on each twin's clock, for
   * the harness's own tests of the comparison, which then need no request
   * to last any length of time (M4B-SOL-03).
   */
  craftWindows(windows: readonly [ReadonlyArray<readonly [number, number]>, ReadonlyArray<readonly [number, number]>]): void {
    this.#windows[0].splice(0, Infinity, ...windows[0].map(([x, y]): [number, number] => [x, y]));
    this.#windows[1].splice(0, Infinity, ...windows[1].map(([x, y]): [number, number] => [x, y]));
  }

  /** Two answers compared as two of a step's, for the harness's own tests of what the comparison allows. */
  compare(where: string, a: Answer, b: Answer): void {
    this.#same(where, a, b);
  }

  #same(where: string, a: Answer, b: Answer): void {
    assert.equal(b.statusCode, a.statusCode, `${where}: the same status (${a.body} / ${b.body})`);
    const headers = (res: Answer) => {
      const rest = Object.fromEntries(Object.entries(res.headers).filter(([k]) => k !== "date" && k !== "retry-after"));
      const retry = res.headers["retry-after"];
      return { rest, retry: retry === undefined ? undefined : Number(retry) };
    };
    const [ha, hb] = [headers(a), headers(b)];
    assert.deepStrictEqual(hb.rest, ha.rest, `${where}: the same headers but Date`);
    assert.equal(hb.retry === undefined, ha.retry === undefined, `${where}: Retry-After in both or neither`);
    if (ha.retry !== undefined) assert.ok(Math.abs(ha.retry - hb.retry!) <= 1, `${where}: Retry-After within a second`);
    // Bytes that are not UTF-8 all read as U+FFFD, so two images' texts can match where their bytes differ (M4B2-ASTRA-02).
    if (String(a.headers["content-type"] ?? "").startsWith("image/")) {
      assert.ok(a.rawPayload && b.rawPayload, `${where}: an image answer carries its bytes`);
      assert.ok(b.rawPayload.equals(a.rawPayload), `${where}: the same bytes`);
      return;
    }
    let ja: unknown;
    let jb: unknown;
    try {
      ja = JSON.parse(a.body);
      jb = JSON.parse(b.body);
    } catch {
      assert.equal(b.body, a.body, `${where}: the same body`);
      return;
    }
    assert.deepStrictEqual(this.#canon(1, jb, this.#times(1, jb)), this.#canon(0, ja, this.#times(0, ja)), `${where}: the same body`);
  }

  /**
   * How each time in an answer compares: as written when no step's window
   * holds it, or by its step and its order among the distinct times of that
   * step in the answer, a purge time by the step that holds it less 30 days.
   */
  #times(side: 0 | 1, value: unknown): Map<string, string> {
    const texts = new Set<string>();
    const collect = (v: unknown): void => {
      if (typeof v === "string" && timeOf(v) !== null) texts.add(v);
      else if (Array.isArray(v)) v.forEach(collect);
      else if (typeof v === "object" && v !== null) Object.values(v).forEach(collect);
    };
    collect(value);
    const located = [...texts].map((text) => ({ text, at: this.#locate(side, timeOf(text)!) }));
    const tags = new Map<string, string>();
    for (const { text, at } of located) {
      if (at === null) {
        tags.set(text, `time ${text}`);
        continue;
      }
      const same = [...new Set(located.flatMap((o) => (o.at?.step === at.step ? [o.at.base] : [])))].sort((x, y) => x - y);
      tags.set(text, `step ${at.step}, rank ${same.indexOf(at.base)}${at.purge ? " and 30 days" : ""}`);
    }
    return tags;
  }

  /**
   * The step whose window on this twin's clock holds a time, itself or 30
   * days before as a purge time, or null. An answer's time keeps only its
   * milliseconds, so a time `t` of the window `[start, end]` reads as
   * `start - 1 < t < end`, and windows a millisecond apart never share one.
   */
  #locate(side: 0 | 1, t: number): { step: number; base: number; purge: boolean } | null {
    for (const purge of [false, true]) {
      const base = purge ? t - PURGE_MS : t;
      const step = this.#windows[side].findIndex(([start, end]) => start - 1 < base && base < end);
      if (step >= 0) return { step, base, purge };
    }
    return null;
  }

  #canon(side: 0 | 1, value: unknown, times: ReadonlyMap<string, string>): unknown {
    if (typeof value === "string") {
      if (UUID.test(value)) {
        const id = value.toLowerCase();
        if (this.#known.has(id)) return `id ${id}`;
        const fresh = this.#fresh[side];
        if (!fresh.includes(id)) fresh.push(id);
        return `fresh ID ${fresh.indexOf(id)}`;
      }
      return times.get(value) ?? value;
    }
    if (Array.isArray(value)) return value.map((v) => this.#canon(side, v, times));
    // A link map is keyed by handle, so keys are read as values are. An answer names a fresh handle in its fields before its link map,
    // so a handle is numbered where both twins order it alike. Object keys compare in any order.
    if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [String(this.#canon(side, k, times)), this.#canon(side, v, times)]));
    return value;
  }

  /**
   * Spends what is left of a device's limit in both twins, a request at a
   * time, until each answers 429, and checks that both took as many: the
   * request limiter for `requests`, `page:writes` for `writes`, through a
   * type change of a page that does not exist, which takes a write before
   * it reads anything.
   */
  async drain(device: Device, kind: "requests" | "writes", campaign: string): Promise<number> {
    const [method, path, body] = kind === "writes" ? (["POST", `/api/campaigns/${campaign}/pages/${randomUUID()}/type`, JSON.stringify({ type: "person" })] as const) : (["GET", "/api/config", undefined] as const);
    const most = kind === "writes" ? 121 : device.session ? 601 : 121;
    // A previewing device's writes met `400 previewing` before they could spend `page:writes`, so its drains go without
    // the header, and both twins must then have the same left.
    const bare: Device = { session: device.session, ip: device.ip };
    // The most there can be is one window's worth, since no window ends while the clock is held.
    return twinClock.hold(async () => {
      for (let n = 0; n <= most; n++) {
        const [a, b] = await Promise.all([this.#a.app.inject(request(method, path, bare, body)), this.#b.app.inject(request(method, path, bare, body))]);
        const where = `${this.#label}: ${kind} left on a device, request ${n}`;
        assert.ok(a.statusCode !== 500 && b.statusCode !== 500, `${where}: no answer is a server error`);
        this.#same(where, a, b);
        if (a.statusCode === 429) return n;
      }
      assert.fail(`${this.#label}: ${kind} never ran out`);
    });
  }

  /**
   * Spends every device the run used to the end: `page:writes` on each
   * signed-in device, then the request limiter on each, signed in or not,
   * since each session, and each address with no session, has a counter of
   * its own.
   */
  async drainAll(campaign: string): Promise<void> {
    for (const device of this.#used) if (device.session) await this.drain(device, "writes", campaign);
    for (const device of this.#used) await this.drain(device, "requests", campaign);
  }

  /**
   * That no log line of either twin holds a canary's text (section 9), nor
   * the ID of an image the viewer cannot read, a hidden cover's among them,
   * since a line names only images its asker's own requests used
   * (docs/design/m4b-covers.md, section 9).
   */
  logsClean(): void {
    for (const twin of [this.#a, this.#b]) {
      const text = twin.log.text;
      for (const [canary, what] of this.#canaries.text) assert.ok(!text.includes(canary), `${this.#label}: a log line holds ${what} (${canary})`);
      for (const [canary, what] of this.#canaries.ids) if (what === IMAGE_CANARY) assert.ok(!text.includes(canary), `${this.#label}: a log line holds ${what} (${canary})`);
      twin.log.lines.length = 0;
    }
  }
}

/** What an image the viewer cannot read is planted as, which the log check reads too. */
export const IMAGE_CANARY = "the ID of an image it cannot read";

/**
 * The image a cover write sent, when both twins refused it as `400
 * image_refused`, which must name it alone, so the canary check may take
 * that one ID out of the answer and nothing else (docs/design/m4b-covers.md,
 * sections 5.1 and 5.2). Null for any other answer.
 */
function refusedCover(route: TwinRoute, body: unknown, a: Res, where: string): string | null {
  if (route !== "POST /api/campaigns/:id/pages/:pageId/cover" || a.statusCode !== 400) return null;
  const answer = a.json<{ error?: unknown; ids?: unknown }>();
  if (answer.error !== "image_refused") return null;
  const sent = (body as { cover?: { image?: unknown } } | undefined)?.cover?.image;
  assert.ok(typeof sent === "string", `${where}: a refused cover sent an image`);
  assert.deepStrictEqual(answer.ids, [sent], `${where}: image_refused names the image sent and nothing else`);
  return sent;
}

/**
 * Fails when a names write sent with the base the run itself read was refused as `names_changed`. The twins compare each answer with
 * its twin's, so a base that is always wrong (`[]` over stored names) agrees in both and passes unless it is asserted here.
 */
function namesBaseHeld(where: string, { a, b }: { a: Res; b: Res }): void {
  for (const res of [a, b]) {
    assert.ok(!(res.statusCode === 409 && res.json<{ error?: unknown }>().error === "names_changed"), `${where} (${res.body})`);
  }
}

/** A body that names a time of a twin's own row, which the two never share, so each twin gets its own. */
class OwnTimes {
  readonly a: object;
  readonly b: object;
  constructor(a: object, b: object) {
    this.a = a;
    this.b = b;
  }
}

/** An upload's body: an image's bytes and the type it is sent as. */
export class Upload {
  readonly bytes: Buffer;
  readonly type: string;
  constructor(bytes: Buffer, type = "image/png") {
    this.bytes = bytes;
    this.type = type;
  }
}

/** An upload's request, as `request()` makes the rest, with the image's bytes and type. */
function upload(path: string, device: Device, body: Upload): InjectOptions {
  const options = request("POST", path, device);
  return { ...options, headers: { ...options.headers, "content-type": body.type }, payload: body.bytes };
}

function request(method: InjectOptions["method"], path: string, device: Device, payload?: string): InjectOptions {
  const headers: Record<string, string> = { "sec-fetch-site": "same-origin" };
  if (payload !== undefined) headers["content-type"] = "application/json";
  if (device.session) {
    headers.cookie = `hoard=${device.session.token}`;
    headers[PAGE_SESSION_HEADER] = device.session.id;
  }
  if (device.preview !== undefined) headers[PREVIEW_HEADER] = device.preview;
  return { method, url: path, remoteAddress: device.ip, headers, ...(payload === undefined ? {} : { payload }) };
}

// The sweep.

/** The types the world's lists are read by, an empty one among them. */
const LIST_TYPES: readonly PageType[] = ["person", "place", "character", "lore", "item", "map"];

/** The page menu's questions: empty, each title word in any case, Other names, a word no page has, and pages fields' types. */
const QUERIES: ReadonlyArray<{ q: string; types?: PageType[] }> = [
  { q: "" },
  ...WORDS.map((w, i) => ({ q: i % 2 === 0 ? w.toLowerCase() : w.toUpperCase() })),
  { q: "alias" },
  { q: "zz" },
  { q: "", types: ["place"] },
  { q: "m", types: ["person", "character"] },
];

/** A page writes leave in its writers' budget, so a run stays well inside it. */
const WRITES_PER_DEVICE = 110;

/**
 * Every catalog route for the run's viewer (section 12, Twins): the reads
 * over every page of both twins, a made-up one, one that is no ID and
 * another campaign's, the writes on each, with links and places the viewer
 * reads and ones they cannot, in a seeded order, and the reads again. Then
 * GETs of routes that carry no page content, each device's limits spent
 * to the end, the logs, and that every catalog route was called. With no
 * session, every route is called over a few pages, since one address's
 * 120 requests a minute must cover the run.
 */
export async function sweep(
  run: TwinRun,
  c: TwinCase,
  b: SeedWorld,
  rand: Rand,
  opts: {
    between?: (phase: "reads" | "writes") => Promise<void>;
    /** The address a stand-in host serves `bytes` at, the same for both twins, for the fetch route. Unset, the run fetches nothing. */
    address?: (bytes: Buffer) => string;
  } = {},
): Promise<void> {
  const v = c.viewer;
  const a = c.world;
  const C = c.campaign;
  const C2 = c.other;
  const madeUp = run.known(randomUUID());
  const madeUpCampaign = run.known(randomUUID());
  const narrow = v.account === null;
  const inA = new Set(a.pages.map((p) => p.id));
  const onlyB = b.pages.filter((p) => !inA.has(p.id) && p.campaign === C);
  const pageOf = (id: string) => a.pages.find((p) => p.id === id) ?? b.pages.find((p) => p.id === id);
  const ofC = a.pages.filter((p) => p.campaign === C).map((p) => p.id);
  const ofC2 = a.pages.filter((p) => p.campaign === C2).map((p) => p.id);
  const targets = narrow ? [c.pages.party1!, c.pages.dms1!, onlyB[0]!.id, madeUp] : [...ofC, ...onlyB.slice(0, 4).map((p) => p.id), ...ofC2.slice(0, 2), madeUp, "not-a-page"];
  const readsBoth = (p: SeedPage | undefined) => p !== undefined && readsPage(a, v.reader, p) && b.pages.some((q) => q.id === p.id && readsPage(b, v.reader, q));
  const hiddenBoth = (id: string) => {
    const [pa, pb] = [a.pages.find((p) => p.id === id), b.pages.find((p) => p.id === id)];
    return (pa === undefined || !readsPage(a, v.reader, pa)) && (pb === undefined || !readsPage(b, v.reader, pb));
  };
  const seen = a.pages.filter((p) => p.campaign === C && p.trashedAt === null && readsBoth(p));
  const linkTo = seen[0]?.id ?? c.pages.party1!;
  const hiddenLinks = [...a.pages, ...b.pages].filter((p) => p.campaign === C && hiddenBoth(p.id)).map((p) => p.id);
  const placeSeen = seen.find((p) => p.type === "place")?.id ?? c.pages.partyPlace!;
  // Places the viewer cannot read in both twins, one only the twin holds, and one that is nowhere, taken in turn as body saves take hiddenLinks.
  const placesHidden = [
    ...a.pages.filter((p) => p.campaign === C && p.type === "place" && hiddenBoth(p.id)).map((p) => p.id),
    ...onlyB.filter((p) => p.type === "place").slice(0, 1).map((p) => p.id),
    madeUp,
  ];

  const placesSent = new Set<string>();
  /** The campaign's Players, and a Viewer, whom no reader list may name, for the audience route. */
  const players = [c.accounts.bree, c.accounts.corin];
  /**
   * The audience route on a page (docs/design/m4-audiences.md, section
   * 5.2): the party, chosen Players, a list naming a Viewer, the same
   * audience twice, back to the page's own, and each with the audience its
   * asker read, current or stale, which for anyone but a DM
   * of the page are each refused alike, and for a DM each change and its
   * history row land alike in both twins. With no session, one request.
   */
  const share = async (id: string, page: SeedPage | undefined) => {
    const path = `/api/campaigns/${C}/pages/${id}/audience`;
    if (narrow) {
      await run.call("POST /api/campaigns/:id/pages/:pageId/audience", path, writer(), { audience: "party" });
      return;
    }
    const chosen = shuffled(rand, players).slice(0, 1 + Math.floor(rand() * players.length));
    for (const body of [{ audience: "party" }, { audience: "chosen", readers: chosen }, { audience: "chosen", readers: chosen }, { audience: "chosen", readers: [...chosen, c.accounts.vale] }]) {
      await run.call("POST /api/campaigns/:id/pages/:pageId/audience", path, writer(), body);
    }
    const back = page && page.audience !== "author" ? (page.audience === "chosen" ? { audience: "chosen", readers: page.readers } : { audience: page.audience }) : { audience: "dms" };
    await run.call("POST /api/campaigns/:id/pages/:pageId/audience", path, writer(), back);
    // The audience its asker read, as Who knows what sends it (D-261207-7): the page's own, then one no page can have.
    await run.call("POST /api/campaigns/:id/pages/:pageId/audience", path, writer(), { ...back, from: { kind: back.audience, readers: back.readers ?? [] } });
    await run.call("POST /api/campaigns/:id/pages/:pageId/audience", path, writer(), { audience: "party", from: { kind: "chosen", readers: [c.accounts.vale] } });
    // Its items (section 5.12): its first secret, its real name and a value of a field, each revealed to the party,
    // narrowed to chosen Players on the audience its asker read, back to its own on the one before, and the first once
    // more on a stale read, so for a DM each change and its history row land alike in both twins and for anyone else
    // each is refused alike. A value's change names it by the time each twin's own page answers, or by a made-up one
    // where the asker reads none. The page's first secret may be one only twin A holds, or one a save above deleted, which
    // answers alike too, and on the first page a secret no page holds and a real name it may not hold.
    const sc = (a.secrets ?? []).find((x) => x.page === id);
    const truth = (a.trueValues ?? []).find((x) => x.page === id && x.part !== "title");
    // A page the world gives no item reveals only on the first, so the run's writes stay within its devices.
    if (!sc && !(a.trueValues ?? []).some((x) => x.page === id) && !firstReveal) return;
    const items: Array<{ item: RevealItem; own: { audience: string; readers?: string[] } }> = [
      ...(sc ? [{ item: { kind: "secret" as const, id: sc.id }, own: ownOf(sc) }] : []),
      { item: { kind: "title" as const }, own: ownOf((a.trueValues ?? []).find((x) => x.page === id && x.part === "title")) },
      ...(truth ? [{ item: { kind: "field" as const, key: truth.part }, own: ownOf(truth) }] : []),
      ...(firstReveal ? [{ item: { kind: "secret" as const, id: madeUp }, own: { audience: "dms" } }] : []),
    ];
    firstReveal = false;
    const read = await run.call("GET /api/campaigns/:id/pages/:pageId", `/api/campaigns/${C}/pages/${id}`, v.reads);
    const [pageA, pageB] = [read.a, read.b].map((res) => (res.statusCode === 200 ? res.json<{ page: Page }>().page : null)) as [Page | null, Page | null];
    for (const [k, { item, own }] of items.entries()) {
      const steps = [
        { audience: "party", item },
        { audience: "chosen", readers: chosen, item, from: { kind: "party", readers: [] } },
        { ...own, item, from: { kind: "chosen", readers: chosen } },
        ...(k === 0 ? [{ audience: "party", item, from: { kind: "chosen", readers: [c.accounts.vale] } }] : []),
      ];
      const guess = item.kind === "secret" ? {} : { from: { kind: "dms", readers: [] }, valueAt: "1.000000" };
      const send = async (body: object) => (await run.call("POST /api/campaigns/:id/pages/:pageId/audience", path, writer(), new OwnTimes({ ...guess, ...asShown(pageA, body) }, { ...guess, ...asShown(pageB, body) }))).a.statusCode;
      for (const body of steps) itemOutcomes.push(await send(body));
    }
  };
  const itemOutcomes: number[] = [];
  /** An item's audience as the route takes it back, or only you for one the world does not hold. */
  const ownOf = (x: Pick<SeedSecret, "audience" | "readers"> | undefined) => (x === undefined ? { audience: "dms" } : x.audience === "chosen" ? { audience: "chosen", readers: x.readers } : { audience: x.audience });
  let firstReveal = true;

  let device = 0;
  let writes = 0;
  const writer = (): Device => {
    if (writes >= WRITES_PER_DEVICE) {
      device++;
      writes = 0;
    }
    writes++;
    const d = v.writes[device];
    if (!d) throw new Error("the run needs more write devices");
    return d;
  };

  const between = opts.between ?? (async () => {});

  // Images (docs/design/m4b-images.md, section 12, Twins): every image either twin holds, of both campaigns, a made-up
  // one and one that is no ID, in each size, by the campaign's path and by the other's, and the images the run uploaded.
  // An image's read takes a preview by its query, since an <img> sends no header, and the header there answers 400.
  const imageReader: Device = v.reads.preview === undefined ? v.reads : { session: v.reads.session, ip: v.reads.ip };
  const previewQuery = v.reads.preview === undefined ? "" : `?preview=${v.reads.preview}`;
  const uploaded: string[] = [];
  const imagesBoth = [...new Map([...(a.images ?? []), ...(b.images ?? [])].map((i) => [i.id, i])).values()];
  const imageReads = async () => {
    const read = (route: "GET" | "HEAD", campaign: string, id: string, size: string) =>
      run.call(`${route} /api/campaigns/:id/images/:imageId/:size`, `/api/campaigns/${campaign}/images/${id}/${size}${previewQuery}`, imageReader);
    if (v.reads.preview !== undefined) await run.call("GET /api/campaigns/:id/images/:imageId/:size", `/api/campaigns/${C}/images/${c.images.dmParty}/full`, v.reads);
    if (narrow) {
      for (const id of [c.images.dmParty!, c.images.dmHidden!, madeUp]) await read("GET", C, id, "full");
      await read("GET", C, c.images.dmParty!, "small");
      await read("HEAD", C, c.images.dmParty!, "full");
      return;
    }
    // The small file too, which every image has and lists draw (docs/design/m4b-covers.md, section 4).
    for (const image of imagesBoth) {
      for (const size of ["full", "phone", "small"]) await read("GET", C, image.id, size);
      if (image.campaign === C2) await read("GET", C2, image.id, "small");
    }
    for (const id of [...uploaded, madeUp, "not-an-id"]) for (const size of ["full", "phone", "small"]) await read("GET", C, id, size);
    await read("GET", C, c.images.dmParty!, "thumb");
    for (const id of [c.images.dmParty!, c.images.breeOwn!, c.images.dmHidden!, ...uploaded.slice(0, 1)]) await read("HEAD", C, id, "phone");
    for (const id of [c.images.dmCover!, c.images.dmHiddenCover!, c.images.breeCover!]) await read("HEAD", C, id, "small");
  };
  // Uploads to a page: the bytes of the DMs' image only a DM page uses, which a writer of the DMs' budget reuses and
  // anyone else adds anew in their own, whatever the twin holds, and a picture no world holds.
  const hiddenPng = new Upload(Buffer.from(c.uploads.hidden, "base64"));
  let freshUsed = 0;
  /**
   * Fetches by address for a page (docs/design/m4b-images.md, section 12,
   * Twins): the bytes of the DMs' image only a DM page uses, which a
   * writer of the DMs' budget reuses and anyone else adds anew in their
   * own, whatever the twin holds, and a picture no world holds. Only the
   * first two pages take them, and up to two more that took the viewer's
   * upload until a fetch is added, since the shuffle may put pages the
   * viewer cannot write first. So a viewer's fetches stay within the
   * hour's, and a writer's reach a page they write.
   */
  let fetched = 0;
  let fetchAdded = false;
  const fetches = async (id: string, took: boolean): Promise<void> => {
    if (opts.address === undefined || (fetched >= 2 && (fetchAdded || !took || fetched >= 4))) return;
    fetched++;
    const path = `/api/campaigns/${C}/pages/${id}/images/fetch`;
    await run.call("POST /api/campaigns/:id/pages/:pageId/images/fetch", path, writer(), { url: opts.address(hiddenPng.bytes) });
    const fresh = c.uploads.fresh[(freshUsed + fetched) % c.uploads.fresh.length]!;
    const { a: res } = await run.call("POST /api/campaigns/:id/pages/:pageId/images/fetch", path, writer(), { url: opts.address(Buffer.from(fresh, "base64")) });
    if (res.statusCode !== 200) return;
    fetchAdded = true;
    uploaded.push(res.json<{ image: { id: string } }>().image.id);
  };
  /** Uploads to a page, answering the new picture's ID when it was added, which the page's cover may then take. */
  const uploads = async (id: string): Promise<string | null> => {
    const path = `/api/campaigns/${C}/pages/${id}/images`;
    await run.call("POST /api/campaigns/:id/pages/:pageId/images", path, writer(), hiddenPng);
    const fresh = c.uploads.fresh[freshUsed++ % c.uploads.fresh.length]!;
    const { a: res } = await run.call("POST /api/campaigns/:id/pages/:pageId/images", path, writer(), new Upload(Buffer.from(fresh, "base64")));
    await fetches(id, res.statusCode === 200);
    if (res.statusCode !== 200) return null;
    const image = res.json<{ image: { id: string } }>().image.id;
    uploaded.push(image);
    return image;
  };

  // Covers (docs/design/m4b-covers.md, section 12, Twins): on each page, set from the picture just uploaded for it or
  // an image of the page's own budget, the same again, moved and made decorative, then one image the page cannot
  // take, in turn another budget's, a hidden page's cover's, a made-up one, the other campaign's and the party's, and
  // every other page's cover removed, so the reads after hold covers the run set beside the seeded ones.
  const coverRoute = "POST /api/campaigns/:id/pages/:pageId/cover" as const;
  const budgetImage = (page: SeedPage | undefined): string => {
    const own = (a.images ?? []).filter((i) => page !== undefined && i.campaign === page.campaign && i.owner === page.owner && (b.images ?? []).some((j) => j.id === i.id));
    return (own.find((i) => readsImage(a, v.reader, i)) ?? own[0])?.id ?? c.images.dmUnused!;
  };
  const refusedImages = [c.images.breeOwn!, c.images.dmHiddenCover!, madeUp, c.images.c2Party!, c.images.dmParty!];
  const covers = async (id: string, page: SeedPage | undefined, i: number, upload: string | null) => {
    const path = `/api/campaigns/${C}/pages/${id}/cover`;
    if (narrow) {
      await run.call(coverRoute, path, writer(), { cover: null });
      return;
    }
    const image = upload ?? budgetImage(page);
    const [[x1, y1], [x2, y2]] = RUN_POINTS;
    // A point outside 0 to 1 is refused before the write is counted, as any body the schema refuses.
    if (i === 0) await run.call(coverRoute, path, writer(), { cover: { image, x: 2, y: y1, description: "" } });
    const set = { cover: { image, x: x1, y: y1, description: `Run cover ${tag()}` } };
    await run.call(coverRoute, path, writer(), set);
    await run.call(coverRoute, path, writer(), set);
    await run.call(coverRoute, path, writer(), { cover: { image, x: x2, y: y2, description: "" } });
    await run.call(coverRoute, path, writer(), { cover: { image: refusedImages[i % refusedImages.length]!, x: 0.5, y: 0.5, description: "" } });
    if (i % 2 === 0) await run.call(coverRoute, path, writer(), { cover: null });
  };

  const reads = async (ids: readonly string[], first: boolean) => {
    const r = v.reads;
    for (const id of narrow ? [C] : [C, C2, madeUpCampaign]) await run.call("GET /api/campaigns/:id", `/api/campaigns/${id}`, r);
    await run.call("HEAD /api/campaigns/:id", `/api/campaigns/${C}`, r);
    for (const type of [...(narrow ? ["person"] : LIST_TYPES).map((t) => `type=${t}&`), ""]) for (const sort of ["name", "changed"]) await run.call("GET /api/campaigns/:id/pages", `/api/campaigns/${C}/pages?${type}sort=${sort}`, r);
    await run.call("HEAD /api/campaigns/:id/pages", `/api/campaigns/${C}/pages?type=person`, r);
    for (const [i, id] of ids.entries()) await run.call("GET /api/campaigns/:id/pages", `/api/campaigns/${C}/pages?type=${pageOf(id)?.type ?? "person"}&sort=${i % 2 ? "changed" : "name"}&after=${id}`, r);
    if (!narrow) await run.call("GET /api/campaigns/:id/pages", `/api/campaigns/${C2}/pages?type=place`, r);
    for (const q of narrow ? QUERIES.slice(0, 2) : QUERIES) await run.call("POST /api/campaigns/:id/pages/match", `/api/campaigns/${C}/pages/match`, r, q);
    for (const id of ids) {
      await run.call("GET /api/campaigns/:id/pages/:pageId", `/api/campaigns/${C}/pages/${id}`, r);
      await run.call("GET /api/campaigns/:id/pages/:pageId/preview", `/api/campaigns/${C}/pages/${id}/preview`, r);
      await run.call("GET /api/campaigns/:id/pages/:pageId/linked-from", `/api/campaigns/${C}/pages/${id}/linked-from`, r);
      await run.call("GET /api/campaigns/:id/pages/:pageId/history", `/api/campaigns/${C}/pages/${id}/history`, r);
      // Before any route has written, a change to rows the viewer cannot read lands in twin B alone between steps.
      if (first) await between("reads");
    }
    for (const id of ids.slice(0, narrow ? 1 : 4)) {
      await run.call("HEAD /api/campaigns/:id/pages/:pageId", `/api/campaigns/${C}/pages/${id}`, r);
      await run.call("HEAD /api/campaigns/:id/pages/:pageId/preview", `/api/campaigns/${C}/pages/${id}/preview`, r);
      await run.call("HEAD /api/campaigns/:id/pages/:pageId/linked-from", `/api/campaigns/${C}/pages/${id}/linked-from`, r);
      await run.call("HEAD /api/campaigns/:id/pages/:pageId/history", `/api/campaigns/${C}/pages/${id}/history`, r);
    }
    // Who knows what (section 5.5): the members of each campaign, then each list, of every kind of member and of
    // none, and a page past the first entry, all decided on rows only a DM reads.
    const knows = (id: string, query: string) => run.call("GET /api/campaigns/:id/who-knows-what", `/api/campaigns/${id}/who-knows-what${query}`, r);
    for (const id of narrow ? [C] : [C, C2, madeUpCampaign]) await knows(id, "");
    const lists = narrow ? ["party"] : ["party", c.accounts.bree, c.accounts.corin, c.accounts.vale, c.accounts.wren, c.accounts.lee, madeUp, "not-an-id"];
    for (const member of lists) {
      const { a: res } = await knows(C, `?member=${member}`);
      const next = res.statusCode === 200 ? res.json<{ entries: Array<{ pageId: string }> }>().entries[0]?.pageId : undefined;
      if (next !== undefined) await knows(C, `?member=${member}&after=${next}`);
    }
    await knows(C, `?member=party&after=${madeUp}`);
    if (!narrow) await knows(C2, `?member=${c.accounts.ash}`);
    await run.call("HEAD /api/campaigns/:id/who-knows-what", `/api/campaigns/${C}/who-knows-what?member=party`, r);
    for (const id of narrow ? [C] : [C, C2, madeUpCampaign]) await run.call("GET /api/campaigns/:id/trash", `/api/campaigns/${id}/trash`, r);
    await run.call("HEAD /api/campaigns/:id/trash", `/api/campaigns/${C}/trash`, r);
    if (!narrow) for (const id of ofC2) await run.call("GET /api/campaigns/:id/pages/:pageId", `/api/campaigns/${C2}/pages/${id}`, r);
    await imageReads();
  };

  await reads(targets, true);

  // **Duplicate** of every page (docs/design/m4-audiences.md, section 5.6), before the new pages below fill a Player's
  // cap: a writer's copy keeps only the targets they read, and a reader's, a Viewer's and a stranger's copy is refused
  // alike. Then the other campaign's pages by its own path, where the viewer's role differs.
  const copies: string[] = [];
  const duplicate = async (campaign: string, id: string) => {
    const { a: res } = await run.call("POST /api/campaigns/:id/pages/:pageId/duplicate", `/api/campaigns/${campaign}/pages/${id}/duplicate`, writer());
    if (res.statusCode === 201 && campaign === C) copies.push(res.json<{ page: { id: string } }>().page.id);
  };
  for (const id of narrow ? targets.slice(0, 2) : targets) await duplicate(C, id);
  if (!narrow) for (const id of ofC2) await duplicate(C2, id);
  // A copy saves and takes its pages field's kept links as any page does, every handle in it having a row (OPUS-35).
  for (const id of copies) {
    const { a: read } = await run.call("GET /api/campaigns/:id/pages/:pageId", `/api/campaigns/${C}/pages/${id}`, v.reads);
    const copy = read.json<{ page: { type: PageType; body: unknown; bodyRev: number; fields: Record<string, unknown> } }>().page;
    await run.call("POST /api/campaigns/:id/pages/:pageId/body", `/api/campaigns/${C}/pages/${id}/body`, writer(), { baseRev: copy.bodyRev, saveId: run.known(randomUUID()), doc: copy.body, newLinks: {} });
    const key = placeField(copy.type);
    const kept = key ? copy.fields[key] : undefined;
    if (key && Array.isArray(kept)) await run.call("POST /api/campaigns/:id/pages/:pageId/properties", `/api/campaigns/${C}/pages/${id}/properties`, writer(), { fields: { [key]: (kept as Array<{ link: string }>).map((e) => ({ link: e.link })) } });
  }

  // New pages: two where the viewer may be at their cap, one in the other campaign and one in none.
  const made: string[] = [];
  for (const id of narrow ? [C] : [C, C, C2, madeUpCampaign]) {
    const { a: res } = await run.call("POST /api/campaigns/:id/pages", `/api/campaigns/${id}/pages`, v.reads, { type: "person", title: `New page ${tag()}` });
    if (res.statusCode === 201 && id === C) made.push(res.json<{ page: { id: string } }>().page.id);
  }

  /** The answers to the run's alias writes and writes of values only the DMs see, which a DM stores and no one else ever does. */
  const aliasOutcomes: number[] = [];
  const unaliasOutcomes: number[] = [];
  const truthOutcomes: number[] = [];
  for (const [i, id] of shuffled(rand, narrow ? targets.slice(0, 2) : targets).entries()) {
    const page = pageOf(id);
    const type = (page?.type ?? "person") as PageType;
    const { a: read } = await run.call("GET /api/campaigns/:id/pages/:pageId", `/api/campaigns/${C}/pages/${id}`, v.reads);
    // A reader receives no revision (D-261206-15), so a save from one starts from none.
    const baseRev = read.statusCode === 200 ? (read.json<{ page: { bodyRev: number | null } }>().page.bodyRev ?? 0) : 0;
    // A names write carries the list stored before it as its base (docs/design/m4-audiences.md, section 5.8): the list read
    // here, then the first write's once it stored one. Where a true Other names list stands, a DM reads it among the
    // fields and the page-wide list beside it (section 5.10), and each write takes its own list's base.
    const readPage = read.statusCode === 200 ? read.json<{ page: { fields: Record<string, unknown>; values?: { fields: Record<string, unknown>; parts: Array<{ part: string }> } } }>().page : null;
    const trueListed = readPage?.values?.parts.some((p) => p.part === "other_names") ?? false;
    const readNames = readPage === null ? [] : namesIn(trueListed ? readPage.values!.fields : readPage.fields);
    const readTrueNames = trueListed ? namesIn(readPage!.fields) : [];
    const save = (target: string) => {
      const handle = run.known(randomUUID());
      return { baseRev, saveId: run.known(randomUUID()), doc: doc(paragraph(text(`Saved ${tag()} `), mention(handle), text("."))), newLinks: { [handle]: target } };
    };
    const hidden = hiddenLinks[i % hiddenLinks.length] ?? madeUp;
    await run.call("POST /api/campaigns/:id/pages/:pageId/body", `/api/campaigns/${C}/pages/${id}/body`, writer(), save(hidden));
    await run.call("POST /api/campaigns/:id/pages/:pageId/body", `/api/campaigns/${C}/pages/${id}/body`, writer(), save(linkTo));
    // Once more from the revision read before those two, as a tab that missed them sends: a writer whose save stored
    // meets 409 page_changed, with the IDs of the secrets they read at the page's revision (docs/design/m4-audiences.md,
    // section 5.9), alike in both twins, and anyone else the refusal they met before.
    await run.call("POST /api/campaigns/:id/pages/:pageId/body", `/api/campaigns/${C}/pages/${id}/body`, writer(), save(linkTo));
    // A save with a new secret of its own that names in `deleted` every secret either twin holds, those the viewer cannot
    // read included (docs/design/m4-audiences.md, section 5.9): a page's save reads only its own secrets, so the answer is
    // the same whatever the twin holds. Every eighth page alone, from the revision read again, so it is no conflict.
    if (i % 8 === 0) {
      const { a: again } = await run.call("GET /api/campaigns/:id/pages/:pageId", `/api/campaigns/${C}/pages/${id}`, v.reads);
      const rev = again.statusCode === 200 ? (again.json<{ page: { bodyRev: number | null } }>().page.bodyRev ?? 0) : 0;
      const everySecret = [...new Set([...(a.secrets ?? []), ...(b.secrets ?? [])].map((sc) => sc.id))].slice(0, 100);
      const secret = { type: "secret", attrs: { id: run.known(randomUUID()) }, content: [paragraph(text(`Run secret ${tag()}`))] };
      await run.call("POST /api/campaigns/:id/pages/:pageId/body", `/api/campaigns/${C}/pages/${id}/body`, writer(), { baseRev: rev, saveId: run.known(randomUUID()), doc: doc(paragraph(text(`Saved ${tag()}`)), secret), newLinks: {}, deleted: everySecret });
    }
    const key = placeField(type);
    const placeHidden = placesHidden[i % placesHidden.length]!;
    if (key) placesSent.add(placeHidden);
    const named = [`Name ${tag()}`];
    const firstWrite = await run.call("POST /api/campaigns/:id/pages/:pageId/properties", `/api/campaigns/${C}/pages/${id}/properties`, writer(), key ? { fields: { [key]: [{ pageId: placeHidden }] } } : { otherNames: named, otherNamesBase: readNames });
    const { a: first } = firstWrite;
    namesBaseHeld(`${v.label}: the run's own names base was refused on the first write to ${id}`, firstWrite);
    const secondWrite = await run.call("POST /api/campaigns/:id/pages/:pageId/properties", `/api/campaigns/${C}/pages/${id}/properties`, writer(), {
      title: `${pick(rand, WORDS)} renamed ${tag()}`,
      otherNames: [`Renamed ${tag()}`],
      otherNamesBase: !key && first.statusCode === 200 ? named : readNames,
      ...(key ? { fields: { [key]: [{ pageId: placeSeen }] } } : {}),
    });
    namesBaseHeld(`${v.label}: the run's own names base was refused on the second write to ${id}`, secondWrite);
    // Writes that hide a name or set a value only the DMs see (docs/design/m4-audiences.md, sections 5.10 and 5.11), on
    // every third page: an alias, which counts against names:hide for any writer before the page is read and for a DM
    // rewrites every label that links to the page, then a Status only the DMs see where the type has one, else a true
    // Other names list on the base the run read, which hides names too, and on every sixth page the alias removed again.
    // A Player's own page takes neither, and a page they read or cannot read refuses both, after the spend.
    if (i % 3 === 0) {
      const path = `/api/campaigns/${C}/pages/${id}/properties`;
      const aliased = await run.call("POST /api/campaigns/:id/pages/:pageId/properties", path, writer(), { alias: `${pick(rand, WORDS)} alias ${tag()}` });
      aliasOutcomes.push(aliased.a.statusCode);
      const choices = statuses(type);
      const truth = choices.length > 0 ? { trueValues: { status: pick(rand, choices) } } : { trueValues: { other_names: [`${pick(rand, WORDS)} true ${tag()}`] }, trueNamesBase: readTrueNames };
      const trueWrite = await run.call("POST /api/campaigns/:id/pages/:pageId/properties", path, writer(), truth);
      namesBaseHeld(`${v.label}: the run's own true names base was refused on ${id}`, trueWrite);
      truthOutcomes.push(trueWrite.a.statusCode);
      if (i % 6 === 0) {
        // Each world's own real name, as its DM's screen shows it, and a guess where the viewer reads none.
        const [goneA, goneB] = [aliased.a, aliased.b].map((res) => ({ valueAt: "1.000000", ...asShown(res.statusCode === 200 ? res.json<{ properties: Pick<Page, "values"> }>().properties : null, { alias: null }) })) as [object, object];
        unaliasOutcomes.push((await run.call("POST /api/campaigns/:id/pages/:pageId/properties", path, writer(), new OwnTimes(goneA, goneB))).a.statusCode);
      }
    }
    await run.call("POST /api/campaigns/:id/pages/:pageId/type", `/api/campaigns/${C}/pages/${id}/type`, writer(), { type: type === "person" ? "character" : type === "character" ? "person" : type === "lore" ? "handout" : "lore" });
    await covers(id, page, i, await uploads(id));
    await run.call("DELETE /api/campaigns/:id/trash/:pageId", `/api/campaigns/${C}/trash/${id}`, writer());
    await run.call("DELETE /api/campaigns/:id/pages/:pageId", `/api/campaigns/${C}/pages/${id}`, writer());
    await run.call("POST /api/campaigns/:id/pages/:pageId/restore", `/api/campaigns/${C}/pages/${id}/restore`, writer());
    await share(id, page);
    await between("writes");
  }
  // Every place the viewer cannot read reaches the properties route, on a page with a place field the viewer writes where there is one, so
  // each kind of hidden place is answered for (OPUS-8).
  if (!narrow) {
    const placeTarget = [...a.pages].find((p) => p.campaign === C && placeField(p.type as PageType) !== null && p.trashedAt === null && writesByRole(a, v.reader, p) && readsBoth(p)) ?? a.pages.find((p) => p.campaign === C && placeField(p.type as PageType) !== null)!;
    const key = placeField(placeTarget.type as PageType)!;
    for (const place of placesHidden) {
      if (placesSent.has(place)) continue;
      placesSent.add(place);
      await run.call("POST /api/campaigns/:id/pages/:pageId/properties", `/api/campaigns/${C}/pages/${placeTarget.id}/properties`, writer(), { fields: { [key]: [{ pageId: place }] } });
    }
    assert.deepEqual([...placesSent].sort(), [...placesHidden].sort(), `${v.label}: every hidden place reached the properties route`);
  }
  for (const id of made) {
    const write = await run.call("POST /api/campaigns/:id/pages/:pageId/properties", `/api/campaigns/${C}/pages/${id}/properties`, writer(), { otherNames: [`Made ${tag()}`], otherNamesBase: [], fields: { location: [{ pageId: placeSeen }] } });
    namesBaseHeld(`${v.label}: the run's own names base was refused on the new page ${id}`, write);
  }

  // A DM's reveals changed items, met stale reads and items no page holds, and no one else's changed any (section 5.12).
  if (!narrow && v.reads.preview === undefined && roleOf(a, v.reader, C) === "dm") for (const status of [200, 404, 409]) assert.ok(itemOutcomes.includes(status), `${v.label}: a DM's reveals met ${status} (${[...new Set(itemOutcomes)].join(", ")})`);
  else assert.ok(!itemOutcomes.includes(200), `${v.label}: no one but a DM revealed an item`);
  for (const [what, outcomes] of [["an alias", aliasOutcomes], ["an alias taken away", unaliasOutcomes], ["a value only the DMs see", truthOutcomes]] as const) {
    if (v.reads.preview === undefined && roleOf(a, v.reader, C) === "dm") assert.ok(outcomes.includes(200), `${v.label}: a DM stored ${what} (${outcomes.join(", ")})`);
    else assert.ok(outcomes.length > 0 && !outcomes.includes(200), `${v.label}: no one but a DM stored ${what} (${outcomes.join(", ")})`);
  }

  await reads(narrow ? targets : [...targets, ...made, ...copies], false);

  for (const path of ["/healthz", "/api/config", "/api/account", "/api/sessions", "/api/campaigns", `/api/campaigns/${C}/members`, `/api/campaigns/${C}/invites`, `/api/campaigns/${C2}/members`]) await run.outside(path, v.reads);

  await run.drainAll(C);
  run.logsClean();

  for (const route of TWIN_ROUTES) assert.ok(run.covered.has(route), `${v.label}: ${route} was called`);
}
