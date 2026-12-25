import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import {
  COVER_POINT_STEPS,
  LINKED_FROM_PAGES,
  LINKED_FROM_SENTENCES,
  MATCH_MAX,
  matchKey,
  nameKeys,
  PAGE_LIST_SIZE,
  PREVIEW_EXCERPT_MAX,
  PropertiesBody,
  PURGE_DAYS,
  type FieldValue,
  type LinkedFromAnswer,
  type ListCover,
  type LinkMap,
  type MatchAnswer,
  type MatchRow,
  type Page as PageAnswer,
  type PageAudience,
  type PageCounts,
  type PageCover,
  type PageListRow,
  type PagePreview,
  type PageSort,
  type PageValues,
  type RevealItem,
  type TrashRow,
} from "#shared/pages.ts";
import { PAGE_TYPE_KEYS, type PageType } from "#shared/pageTypes.ts";
import { HttpError } from "../auth/http.ts";
import type { SlowLimits } from "../auth/ratelimit.ts";
import { setPreview, withReadOnlyScope, withScope } from "../campaigns/scope.ts";
import { FreeDisk } from "../disk.ts";
import { EMPTY_BODY, insertAccount, insertImage, insertUse, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { PIPELINE } from "../images/budget.ts";
import { setProperties, type PageDeps } from "./pages.ts";
import { projectAudience, projectCounts, projectImage, projectItemAudience, projectLinkedFrom, projectList, projectMatches, projectPage, projectPreview, projectProperties, projectTrash, type ListAnswer } from "./project.ts";

/**
 * The projection against an independent visibility model
 * (docs/design/m3-pages.md, section 12, Projection, M3-ASTRA-06, SEC-05,
 * OPUS-6, grown to audiences by docs/design/m4-audiences.md, section 12's
 * Projection row, from its commit 1), as commits 2, 5 and 6 build it: the page answer with its
 * fields, link map and trash, the properties answer, the counts, the lists
 * with their cursors, the page menu's matches, previews, Linked from and
 * the trash with who moved each page there, by name while they are still a
 * member, and when it goes for good. Random
 * campaigns, members of every role or none, archives,
 * DM pages only the DMs read, shared with the party or with chosen
 * Players, and only-me pages owned by members, former members and members
 * whose role changed since, all seeded as the owner, in the trash or not, with Status and Other
 * names, and links from readable sources to unreadable, trashed, deleted
 * and detached targets. Every output of project.ts, run as the app's role,
 * must equal the model's for every account in every campaign scope, and a
 * change confined to rows an account cannot read must change none of its
 * answers, a change of a hidden page's audience or readers among them. Writers then change Location fields through the properties
 * write, keeping entries by handle and adding pages (D-261202-38): each
 * keep or refusal must be the model's, a kept link whatever its target,
 * and every answer must still equal the model's. The model reads nothing
 * from the database but the handles a write makes: it is written from
 * section 2's R, section 4's answers and section 5.3's field rules alone,
 * with milestone 4's R and W (docs/design/m4-audiences.md, section 2).
 * A DM of each campaign also previews each Player and the party there, in
 * the read-only transaction a previewed route runs (section 5.4): every
 * output must equal the model's for that Player, or for a Viewer who owns
 * nothing, with every only-me page as if it were gone, their own included
 * (D-261206-13, D-261206-36). Grown to images by docs/design/m4b-images.md,
 * section 12's Projection row, from its commit 1: images of both budgets
 * and their uses, seeded as the owner, each scope's and each preview's
 * images and uses equal I's and R's in the model, and a new image or use
 * the account cannot read changes none of its answers. From its commit 2,
 * the image route's read, `projectImage()`, for every image of both
 * campaigns and a made-up one, and each page answer's `images`
 * (`projectImages()`), each image with a size and phone flag of its own.
 * Grown to covers by docs/design/m4b-covers.md, section 12's Projection
 * row: random covers, uses of part `cover` with a point and a
 * description, each of its page's own budget and at most one a page, some
 * of an image the body also uses, and the cover each answer carries, the
 * page's, its properties' for a DM while an alias stands, every list's, the matches', the link maps', the previews',
 * Linked from's and the trash's, must be the model's, a page's `images`
 * its body's alone, and a cover set, moved, described or removed on a page
 * the account cannot read changes none of its answers. Grown to secrets by
 * docs/design/m4-audiences.md's milestone 4c, commit 2: secrets of every
 * audience on DM pages, at either index of an empty body and in any order,
 * with links and image uses inside them and order changes between pairs,
 * seeded as the owner. Each page answer's `secrets`, in each one's shape
 * for its reader, the viewer's `updatedAt` from readable secrets and
 * readable order changes in every answer and in the lists' and the menu's
 * "changed" order, the excerpt from the viewer's spliced document, the
 * link maps, Linked from, uses and image reads of what is inside a secret,
 * must be the model's, and a secret added, rewritten or given an image, or
 * an order change stamped, where the account cannot read it changes none
 * of its answers. Grown to true values, aliases and names in text by
 * milestone 4c's commit 3 (docs/design/m4-audiences.md, sections 5.10 and
 * 5.11): real names standing apart from the page row's title, its alias,
 * and Status, Class and Other names only some read, of every audience on
 * DM pages, seeded as the owner, and every link row with a label, null for
 * a page link's, and a sentence with marks or, as stored before 4c, none,
 * each mention in a body or a secret carrying its row's label. Every
 * title, Status mark, Other name and field value in every answer is the
 * viewer's, the menu matches by the keys the viewer reads and gives the
 * text a mention picked from a row stores, `updatedAt` takes readable true
 * values, a DM alone receives `values`, and every mention's, pages field
 * entry's, excerpt's and sentence's words name each target the viewer
 * reads by the viewer's title and any other by its stored label, all as
 * the model says. A true value added, rewritten or stamped, or an alias
 * changed, where the account cannot read it changes none of its answers.
 */

const { seed, runs } = runSettings(process.env);
const ACCOUNTS = 5;
const ROLES = ["dm", "player", "viewer"] as const;
type Role = (typeof ROLES)[number];
/** Few types and two-letter titles, so lists hold ties and pages of other types, and the database's collation and the model's order agree. */
const TYPES = ["person", "place", "character"] as const satisfies readonly PageType[];
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
/** An image ID no world holds, which the image route's read must answer as one the viewer cannot read. */
const MADE_UP_IMAGE = "00000000-0000-4000-8000-0000000000aa";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;
let accounts: string[];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  app = testPool({ connectionString: db.url });
  accounts = [];
  for (let i = 0; i < ACCOUNTS; i++) accounts.push(await insertAccount(owner, { displayName: nameOf(i) }));
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

/** Each account's display name, which a trash row and a page in the trash name while the account who moved it there is a member. */
function nameOf(account: number): string {
  return `Account ${account}`;
}

type Audience = "dms" | "party" | "chosen" | "author";
type PageModel = {
  id: string;
  campaign: number;
  type: PageType;
  title: string;
  owner: number | null;
  /** `author` exactly when `owner` is set, as the checks hold it. */
  audience: Audience;
  /** The chosen Players of `chosen`, by account. */
  readers: number[];
  trashed: boolean;
  /** When it went to the trash, and who moved it there, or null for an account since deleted. Read only while `trashed`. */
  trashedAt: number;
  trashedBy: number | null;
  updatedAt: number;
  fields: Record<string, FieldValue>;
};
/** A piece of a link row's sentence: words as stored, the link's own words, or another mention its marks place, by handle, with the label stored there. */
type Piece = string | { own: true } | { mark: string; text: string };
const OWN: Piece = { own: true };
/**
 * A link row, and for one inside a secret that secret's ID (docs/design/m4-audiences.md, section 1, Links). `label` is
 * the server's text for a mention's or a pages field entry's row, null for a page link's, whose words were typed, and
 * for a detached row (section 5.11). `words` are the link's own words as stored, its label where it has one. Its
 * sentence is `pieces`, held with marks for the other mentions it names unless `marked` is false, as a row stored
 * before milestone 4c is. A row of a pages field's value only some read names that value by `value` (M4C3-OPUS-9).
 */
type LinkModel = { source: number; handle: string; target: number | null; part: string; detached: boolean; label: string | null; words: string; pieces: Piece[]; marked: boolean; secret?: string; value?: string };
/** An image of a campaign, in the DMs' budget or an account's own, and the pages of that budget that use it, by place (docs/design/m4b-images.md, section 1). */
type ImageModel = { id: string; campaign: number; owner: number | null; uses: number[]; width?: number; height?: number; phone?: boolean };
/** A page's cover (docs/design/m4b-covers.md, section 1): an image of its page's own budget by its place in the world's images, its point in ten-thousandths and its description. */
type CoverModel = { image: number; x: number; y: number; description: string };
/**
 * A secret of a DM page (docs/design/m4-audiences.md, Appendix K): its page by place, its index into the page's one
 * block and its order there, its audience with its chosen Players, its time, its text, and the images it uses by place.
 */
type SecretModel = { page: number; id: string; at: number; place: number; audience: "dms" | "party" | "chosen"; readers: number[]; updatedAt: number; text: string; images: number[] };
/** An order change between two secrets of one page at one index, first by ID, and when (section 5.9). */
type OrderModel = { page: number; first: string; second: string; changedAt: number };
/**
 * The parts a value only some read may stand for here: the real name, and a field of a type that has it (m3-pages.md,
 * Appendix B), a pages field among them, whose entries are link rows of the value's own (M4C3-OPUS-9).
 */
type TruthPart = "title" | "status" | "class" | "other_names" | "location";
/**
 * A value of a DM page only some of its readers read (docs/design/m4-audiences.md, section 5.10): its ID, its page by
 * place, its part, its value as stored, a real name as a string, its audience with its chosen Players, and its time.
 */
type TruthModel = { id: string; page: number; part: TruthPart; value: FieldValue; audience: "dms" | "party" | "chosen"; readers: number[]; updatedAt: number };
/**
 * A deleted secret's stamp (M4C2-SEC-05): its DM page by place, its reader, a Player of the page's campaign or null
 * for the DMs, and its time.
 */
type StampModel = { page: number; reader: number | null; at: number };
type World = {
  campaigns: Array<{ id: string; roles: Array<Role | null>; archived: boolean }>;
  pages: PageModel[];
  links: LinkModel[];
  images: ImageModel[];
  covers: Map<number, CoverModel>;
  secrets: SecretModel[];
  orders: OrderModel[];
  truths: TruthModel[];
  stamps: StampModel[];
};
/** How a link's own words came to be: its target's title, an Other name of it, a title it had before a retitle, or typed, a page link's. */
type LabelKind = "title" | "name" | "stale" | "typed";

const titleShape = fc.array(fc.constantFrom("a", "b"), { minLength: 1, maxLength: 2 }).map((t) => t.join(""));
/** A real name or a true Other name, which may hold a letter no page row title or page-wide name holds, so a query can find a page by it alone. */
const realNameShape = fc.array(fc.constantFrom("a", "b", "c"), { minLength: 1, maxLength: 2 }).map((t) => t.join(""));
const pageShape = fc.record({
  campaign: fc.nat({ max: 1 }),
  type: fc.constantFrom(...TYPES),
  title: titleShape,
  owner: fc.option(fc.nat({ max: ACCOUNTS - 1 }), { nil: null }),
  // A DM page's audience, and the accounts a chosen one names, kept to the campaign's Players as the route keeps them.
  audience: fc.constantFrom<Exclude<Audience, "author">>("dms", "party", "chosen"),
  readers: fc.array(fc.boolean(), { minLength: ACCOUNTS, maxLength: ACCOUNTS }),
  trashed: fc.boolean(),
  // Few times, so the trash holds ties its ID order settles.
  trashedAt: fc.nat({ max: 3 }),
  trashedBy: fc.option(fc.nat({ max: ACCOUNTS - 1 }), { nil: null }),
  updatedAt: fc.nat({ max: 20 }),
  status: fc.option(fc.constantFrom("alive", "dead", "missing"), { nil: null }),
  otherNames: fc.option(fc.array(titleShape, { minLength: 1, maxLength: 2 }), { nil: null }),
});
const worldShape = fc.record({
  campaigns: fc.array(
    fc.record({ roles: fc.array(fc.option(fc.constantFrom(...ROLES), { nil: null }), { minLength: ACCOUNTS, maxLength: ACCOUNTS }), archived: fc.boolean() }),
    { minLength: 2, maxLength: 2 },
  ),
  pages: fc.array(pageShape, { minLength: 1, maxLength: 12 }),
  links: fc.array(fc.record({ source: fc.nat(), target: fc.option(fc.nat(), { nil: null }), part: fc.constantFrom("body", "location"), detached: fc.boolean() }), { maxLength: 8 }),
  // Each two or three attached mentions in one page's public body, by place, so their sentences mark one another.
  mentions: fc.array(fc.record({ source: fc.nat(), targets: fc.array(fc.option(fc.nat(), { nil: null }), { minLength: 2, maxLength: 3 }) }), { maxLength: 2 }),
  images: fc.array(fc.record({ campaign: fc.nat({ max: 1 }), owner: fc.option(fc.nat({ max: ACCOUNTS - 1 }), { nil: null }), uses: fc.array(fc.nat(), { maxLength: 3 }) }), { maxLength: 5 }),
  // Each a page by place and an image by place, kept only where the image is of the page's own budget, the first for a page winning.
  covers: fc.array(fc.record({ page: fc.nat(), image: fc.nat(), x: fc.nat({ max: COVER_POINT_STEPS }), y: fc.nat({ max: COVER_POINT_STEPS }), described: fc.boolean() }), { maxLength: 5 }),
  // Each on a DM page by place, kept only where one is, at either index of its one block, with a link or an image of the DMs' inside.
  secrets: fc.array(
    fc.record({
      page: fc.nat(),
      audience: fc.constantFrom<SecretModel["audience"]>("dms", "party", "chosen"),
      readers: fc.array(fc.boolean(), { minLength: ACCOUNTS, maxLength: ACCOUNTS }),
      at: fc.nat({ max: 1 }),
      updatedAt: fc.nat({ max: 30 }),
      link: fc.option(fc.nat(), { nil: null }),
      image: fc.option(fc.nat(), { nil: null }),
    }),
    { maxLength: 4 },
  ),
  // Each a pair of secrets by place, kept only where both are of one page at one index.
  orders: fc.array(fc.record({ secret: fc.nat(), other: fc.nat(), changedAt: fc.nat({ max: 30 }) }), { maxLength: 2 }),
  // Each on a DM page by place, kept only where one is, once a page and part, and only for a field its type has. A
  // Location's one entry is a page of the campaign by its time, or none past the campaign's last.
  truths: fc.array(
    fc.record({
      page: fc.nat(),
      part: fc.constantFrom<TruthPart>("title", "status", "class", "other_names", "location"),
      name: realNameShape,
      names: fc.array(realNameShape, { minLength: 1, maxLength: 2 }),
      status: fc.constantFrom("alive", "dead", "missing"),
      audience: fc.constantFrom<TruthModel["audience"]>("dms", "party", "chosen"),
      readers: fc.array(fc.boolean(), { minLength: ACCOUNTS, maxLength: ACCOUNTS }),
      updatedAt: fc.nat({ max: 30 }),
    }),
    { maxLength: 6 },
  ),
  // Each link's words by its place among the links made, `links` first, then `mentions`, then those inside secrets: how
  // its label came to be, whether its sentence holds marks, and how many other mentions of its block the sentence
  // names. One for each link a world can make, 8, 6 and one in each of 4 secrets. An example may hold fewer, and a link
  // past its list is labeled with its target's title and names no other.
  words: fc.array(fc.record({ label: fc.constantFrom<LabelKind>("title", "name", "stale", "typed"), marked: fc.boolean(), marks: fc.nat({ max: 2 }) }), { minLength: 18, maxLength: 18 }),
  // Each on a DM page by place, kept only where one is, once a page and reader, for the DMs or a Player of the campaign.
  stamps: fc.array(fc.record({ page: fc.nat(), reader: fc.option(fc.nat({ max: ACCOUNTS - 1 }), { nil: null }), at: fc.nat({ max: 30 }) }), { maxLength: 3 }),
});

type Shape<A> = A extends fc.Arbitrary<infer T> ? T : never;

/** A Location field write by one account: which page by place, which of its entries it keeps, and a page it adds by place. */
const writeShape = fc.record({ account: fc.nat({ max: ACCOUNTS - 1 }), page: fc.nat(), keep: fc.array(fc.boolean(), { maxLength: 3 }), add: fc.option(fc.nat(), { nil: null }) });

/** A change to rows one account cannot read: which page by place, and what. */
const changeShape = fc.record({
  account: fc.nat({ max: ACCOUNTS - 1 }),
  campaign: fc.nat({ max: 1 }),
  pick: fc.nat(),
  what: fc.constantFrom("retitle", "trash", "untrash", "retype", "field", "delete", "add", "link", "share", "readers", "image", "use", "cover", "secret", "secretText", "secretImage", "order", "truth", "truthValue", "alias", "stamp"),
});

/** Seeds a world as the owner, in two new campaigns, and returns its model. */
async function seedWorld(shape: Shape<typeof worldShape>): Promise<World> {
  const campaigns = shape.campaigns.map((c) => ({ id: randomUUID(), roles: c.roles, archived: c.archived }));
  for (const c of campaigns) {
    await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, 'Projection', $2, case when $3 then now() end)", [c.id, accounts[0], c.archived]);
    for (const [i, role] of c.roles.entries()) if (role) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [c.id, accounts[i], role]);
  }
  const pages: PageModel[] = [];
  for (const p of shape.pages) {
    const fields: Record<string, FieldValue> = {};
    if (p.status !== null && p.type !== "place") fields.status = p.status;
    if (p.otherNames !== null) fields.other_names = p.otherNames;
    const roles = campaigns[p.campaign]!.roles;
    const readers = p.owner === null && p.audience === "chosen" ? p.readers.flatMap((on, i) => (on && roles[i] === "player" ? [i] : [])) : [];
    const audience: Audience = p.owner !== null ? "author" : p.audience === "chosen" && readers.length === 0 ? "dms" : p.audience;
    const page: PageModel = { id: randomUUID(), campaign: p.campaign, type: p.type, title: p.title, owner: p.owner, audience, readers, trashed: p.trashed, trashedAt: BASE + p.trashedAt * 1_000, trashedBy: p.trashedBy, updatedAt: BASE + p.updatedAt * 1_000, fields };
    await insertModelPage(campaigns, page);
    pages.push(page);
  }
  // Every link row is made first and stored once all are known, since a sentence holds the labels of the mentions around it.
  const links: LinkModel[] = [];
  const wordsOf = (n: number) => shape.words[n] ?? { label: "title" as const, marked: false, marks: 0 };
  for (const l of shape.links) {
    const source = l.source % pages.length;
    // A link's target is in its source's campaign, as the foreign key holds it. Another campaign's page is named only by the reads below.
    const sameCampaign = pages.flatMap((p, i) => (p.campaign === pages[source]!.campaign ? [i] : []));
    const target = l.target === null ? null : (sameCampaign[l.target % sameCampaign.length] ?? null);
    links.push(labelled(pages, { source, handle: randomUUID(), target, part: l.part, detached: l.detached }, wordsOf(links.length).label));
  }
  for (const m of shape.mentions) {
    const source = m.source % pages.length;
    const sameCampaign = pages.flatMap((p, i) => (p.campaign === pages[source]!.campaign ? [i] : []));
    for (const t of m.targets) {
      const target = t === null ? null : (sameCampaign[t % sameCampaign.length] ?? null);
      links.push(labelled(pages, { source, handle: randomUUID(), target, part: "body", detached: false }, wordsOf(links.length).label));
    }
  }
  // A Location row of a page whose type has the field is one of its entries, detached or not, its text the row's label, or a text of its own for a detached row, which keeps none.
  for (const [i, page] of pages.entries()) {
    if (!LOCATED.includes(page.type)) continue;
    const entries = links.filter((l) => l.source === i && l.part === "location").map((l, n) => ({ link: l.handle, text: l.label ?? `T${n}` }));
    if (entries.length === 0) continue;
    page.fields.location = entries;
    await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'location', $3)", [campaigns[page.campaign]!.id, page.id, JSON.stringify(entries)]);
  }
  // Images seeded as the owner, each used only by pages of its own budget in its campaign, as the policy keeps them (D-261208-110).
  const images: ImageModel[] = [];
  for (const i of shape.images) {
    const image: ImageModel = { id: "", campaign: i.campaign, owner: i.owner, uses: [] };
    const budget = pages.flatMap((p, n) => (p.campaign === i.campaign && p.owner === i.owner ? [n] : []));
    for (const u of i.uses) {
      const n = budget[u % Math.max(1, budget.length)];
      if (n !== undefined && !image.uses.includes(n)) image.uses.push(n);
    }
    await insertModelImage(campaigns, pages, image);
    images.push(image);
  }
  // Covers seeded as the owner, each an image of its page's own budget, as uses_make keeps them (docs/design/m4b-covers.md, section 2).
  const covers = new Map<number, CoverModel>();
  for (const c of shape.covers) {
    const page = c.page % pages.length;
    const p = pages[page]!;
    const ofBudget = images.flatMap((m, n) => (m.campaign === p.campaign && m.owner === p.owner ? [n] : []));
    const image = ofBudget[c.image % Math.max(1, ofBudget.length)];
    if (image === undefined || covers.has(page)) continue;
    const cover: CoverModel = { image, x: c.x, y: c.y, description: c.described ? `Cover ${randomUUID().slice(0, 8)} étude` : "" };
    await insertModelCover(campaigns, pages, images, page, cover);
    covers.set(page, cover);
  }
  // Secrets seeded as the owner on DM pages, each read under its page's R and its own audience (section 2).
  const secrets: SecretModel[] = [];
  for (const sh of shape.secrets) {
    const dmPages = pages.flatMap((p, n) => (p.owner === null ? [n] : []));
    const page = dmPages[sh.page % Math.max(1, dmPages.length)];
    if (page === undefined) continue;
    const roles = campaigns[pages[page]!.campaign]!.roles;
    const readers = sh.audience === "chosen" ? sh.readers.flatMap((on, i) => (on && roles[i] === "player" ? [i] : [])) : [];
    const audience = sh.audience === "chosen" && readers.length === 0 ? "dms" : sh.audience;
    const ofDms = images.flatMap((m, n) => (m.campaign === pages[page]!.campaign && m.owner === null ? [n] : []));
    const image = sh.image === null ? undefined : ofDms[sh.image % Math.max(1, ofDms.length)];
    const secret: SecretModel = {
      page,
      id: randomUUID(),
      at: sh.at,
      place: secrets.filter((x) => x.page === page && x.at === sh.at).length,
      audience,
      readers,
      updatedAt: BASE + sh.updatedAt * 1_000,
      text: `Secret ${randomUUID().slice(0, 8)}`,
      images: image === undefined ? [] : [image],
    };
    secrets.push(secret);
    if (sh.link !== null) {
      const sameCampaign = pages.flatMap((p, i) => (p.campaign === pages[page]!.campaign ? [i] : []));
      const target = sameCampaign[sh.link % sameCampaign.length] ?? null;
      links.push(labelled(pages, { source: page, handle: randomUUID(), target, part: "body", detached: false, secret: secret.id }, wordsOf(links.length).label));
    }
  }
  for (const [n, link] of links.entries()) setSentence(links, link, wordsOf(n));
  for (const secret of secrets) await insertModelSecret(campaigns, pages, { links, images }, secret);
  for (const link of links) await insertModelLink(campaigns, pages, link);
  for (const i of pages.keys()) await writeBody(campaigns, pages, links, i);
  // True values seeded as the owner on DM pages, each read under its page's R and its own audience (section 2). The
  // page row's title is the alias wherever a real name stands apart from it.
  const truths: TruthModel[] = [];
  for (const t of shape.truths) {
    const dmPages = pages.flatMap((p, n) => (p.owner === null ? [n] : []));
    const page = dmPages[t.page % Math.max(1, dmPages.length)];
    if (page === undefined) continue;
    const p = pages[page]!;
    if (truths.some((v) => v.page === page && v.part === t.part) || !partFits(p, t.part)) continue;
    const roles = campaigns[p.campaign]!.roles;
    const readers = t.audience === "chosen" ? t.readers.flatMap((on, i) => (on && roles[i] === "player" ? [i] : [])) : [];
    const audience = t.audience === "chosen" && readers.length === 0 ? "dms" : t.audience;
    if (t.part === "location") {
      // Its entry's row names the value, so the value is stored first, its entry the row's label.
      const sameCampaign = pages.flatMap((q, i) => (q.campaign === p.campaign ? [i] : []));
      const target = sameCampaign[t.updatedAt % (sameCampaign.length + 1)] ?? null;
      const truth: TruthModel = { id: randomUUID(), page, part: "location", value: [], audience, readers, updatedAt: BASE + t.updatedAt * 1_000 };
      const link = locationOf(pages, { source: page, target, value: truth.id }, wordsOf(links.length).label);
      truth.value = [{ link: link.handle, text: link.label! }];
      await insertModelTruth(campaigns, pages, truth);
      await insertModelLink(campaigns, pages, link);
      links.push(link);
      truths.push(truth);
      continue;
    }
    const value = t.part === "title" ? t.name : t.part === "status" ? t.status : t.part === "class" ? `Class ${t.name}` : t.names;
    const truth: TruthModel = { id: randomUUID(), page, part: t.part, value, audience, readers, updatedAt: BASE + t.updatedAt * 1_000 };
    await insertModelTruth(campaigns, pages, truth);
    truths.push(truth);
  }
  const orders: OrderModel[] = [];
  for (const o of shape.orders) {
    const [a, b] = [secrets[o.secret % Math.max(1, secrets.length)], secrets[o.other % Math.max(1, secrets.length)]];
    if (!a || !b || a === b || a.page !== b.page || a.at !== b.at) continue;
    const [first, second] = a.id < b.id ? [a.id, b.id] : [b.id, a.id];
    if (orders.some((x) => x.first === first && x.second === second)) continue;
    const order: OrderModel = { page: a.page, first, second, changedAt: BASE + o.changedAt * 1_000 };
    await insertModelOrder(campaigns, pages, order);
    orders.push(order);
  }
  const stamps: StampModel[] = [];
  for (const t of shape.stamps) {
    const page = t.page % pages.length;
    const p = pages[page]!;
    if (p.owner !== null || (t.reader !== null && campaigns[p.campaign]!.roles[t.reader] !== "player") || stamps.some((x) => x.page === page && x.reader === t.reader)) continue;
    const stamp: StampModel = { page, reader: t.reader, at: BASE + t.at * 1_000 };
    await insertModelStamp(campaigns, pages, stamp);
    stamps.push(stamp);
  }
  return { campaigns, pages, links, images, covers, secrets, orders, truths, stamps };
}

async function insertModelStamp(campaigns: World["campaigns"], pages: PageModel[], stamp: StampModel): Promise<void> {
  const p = pages[stamp.page]!;
  await owner.query(
    "insert into secret_stamps (campaign_id, page_id, reader, stamped_at) values ($1, $2, $3, $4) on conflict on constraint secret_stamps_key do update set stamped_at = excluded.stamped_at",
    [campaigns[p.campaign]!.id, p.id, stamp.reader === null ? null : accounts[stamp.reader], new Date(stamp.at)],
  );
}

/**
 * A link row's label and own words as a save of milestone 4c stores them (docs/design/m4-audiences.md, section 5.11).
 * A mention's or a pages field entry's label is a page-wide name of its target: its title, one of its Other names, or
 * a title it had before a retitle, which no retitle rewrites. A dead row keeps the name it had before its target went.
 * A page link's words were typed, and a detached row keeps no label (M4C1-OPUS-1). Its sentence is set once its
 * block's rows are all made.
 */
function labelled(pages: PageModel[], link: Omit<LinkModel, "label" | "words" | "pieces" | "marked">, kind: LabelKind): LinkModel {
  const tag = link.handle.slice(0, 4);
  const target = link.target === null ? null : pages[link.target]!;
  const names = target !== null && Array.isArray(target.fields.other_names) ? (target.fields.other_names as string[]) : [];
  const label = link.detached || (kind === "typed" && link.part === "body") ? null : target === null || kind === "stale" ? `Was ${tag}` : kind === "name" && names.length > 0 ? names.at(-1)! : target.title;
  return { ...link, label, words: label ?? `typed ${tag}`, pieces: [`S${tag} `, OWN], marked: false };
}

/** The attached row of a Location value only some read: its one entry, labeled as a page-wide entry is, its sentence the field's. */
function locationOf(pages: PageModel[], link: { source: number; target: number | null; value: string }, kind: LabelKind): LinkModel {
  const row = labelled(pages, { source: link.source, handle: randomUUID(), target: link.target, part: "location", detached: false, value: link.value }, kind);
  setSentence([], row, { marked: true, marks: 0 });
  return row;
}

/**
 * Sets a link row's sentence. A pages field entry's is the field's label and its text, as the properties write stores
 * it. A body's or a secret's holds its own words and up to two other mentions of its block, one before them and one
 * after, so a title read in place of the first moves where the link's own words start.
 */
function setSentence(links: readonly LinkModel[], link: LinkModel, words: { marked: boolean; marks: number }): void {
  if (link.part !== "body") {
    Object.assign(link, { pieces: ["Location: ", OWN], marked: true });
    return;
  }
  const others = blockLinks(links, link.source, link.secret).filter((o) => o !== link && o.label !== null).slice(0, words.marks);
  const mark = (o: LinkModel): Piece => ({ mark: o.handle, text: o.label! });
  const before = others.filter((_, i) => i % 2 === 1).flatMap((o) => [mark(o), " met "]);
  const after = others.filter((_, i) => i % 2 === 0).flatMap((o) => [" near ", mark(o)]);
  Object.assign(link, { pieces: [...before, `S${link.handle.slice(0, 4)} `, OWN, ...after], marked: words.marked });
}

/** The attached links of the page's public body, or of one of its secrets, which its document holds as mentions and page links, in the order they were made. */
function blockLinks(links: readonly LinkModel[], source: number, secret: string | undefined): LinkModel[] {
  return links.filter((l) => l.source === source && l.secret === secret && l.part === "body" && !l.detached);
}

/**
 * A link row's sentence with its own words as `own` and each other mention its marks place as `mark` reads it, and where
 * its own words start in the result and how long they are, in UTF-16 units. Its stored form reads each as stored.
 */
function sentenceOf(link: LinkModel, own: string, mark: (handle: string, stored: string) => string): { sentence: string; at: number; length: number } {
  let sentence = "";
  let at = 0;
  for (const piece of link.pieces) {
    if (typeof piece === "string") sentence += piece;
    else if ("own" in piece) {
      at = sentence.length;
      sentence += own;
    } else sentence += mark(piece.mark, piece.text);
  }
  return { sentence, at, length: own.length };
}

/** What `sentence_marks` holds for a row: each other mention's handle, where its stored label starts and how long it is, or null for a row stored before marks. */
function storedMarks(link: LinkModel): Array<[string, number, number]> | null {
  if (!link.marked) return null;
  const marks: Array<[string, number, number]> = [];
  let at = 0;
  for (const piece of link.pieces) {
    const text = typeof piece === "string" ? piece : "own" in piece ? link.words : piece.text;
    if (typeof piece !== "string" && "mark" in piece) marks.push([piece.mark, at, text.length]);
    at += text.length;
  }
  return marks;
}

/** The titles a viewer reads for a document's handles. A handle missing reads as its row's label, which every stored document holds. */
type Titles = ReadonlyMap<string, string>;
const STORED: Titles = new Map();

/** A link as its document holds it: a mention with its label, or the title `titles` gives its handle, or a page link's typed words, plain here since no answer reads its mark. */
function linkNode(link: LinkModel, titles: Titles): unknown {
  return link.label === null ? { type: "text", text: link.words } : { type: "pageMention", attrs: { link: link.handle, text: titles.get(link.handle) ?? link.label } };
}

/** A page's public body: one paragraph of its mentions and page links, or an empty one, so a secret stands at either index. */
function bodyOf(links: readonly LinkModel[], index: number, titles: Titles): unknown {
  const nodes = blockLinks(links, index, undefined).flatMap((l, n) => [...(n === 0 ? [] : [{ type: "text", text: " and " }]), linkNode(l, titles)]);
  return nodes.length === 0 ? EMPTY_BODY : { type: "doc", content: [{ type: "paragraph", content: nodes }] };
}

/** Stores a page's public body as the model holds it, for one whose body holds a link. */
async function writeBody(campaigns: World["campaigns"], pages: PageModel[], links: readonly LinkModel[], index: number): Promise<void> {
  if (blockLinks(links, index, undefined).length === 0) return;
  const p = pages[index]!;
  await owner.query("update pages set body = $3 where campaign_id = $1 and id = $2", [campaigns[p.campaign]!.id, p.id, JSON.stringify(bodyOf(links, index, STORED))]);
}

/** A secret as the owner, its body a paragraph of its text and its links, and the images it uses, with each use a row of the secret. */
async function insertModelSecret(campaigns: World["campaigns"], pages: PageModel[], w: Pick<World, "links" | "images">, secret: SecretModel): Promise<void> {
  const p = pages[secret.page]!;
  const campaign = campaigns[p.campaign]!.id;
  await owner.query(
    "insert into page_secrets (campaign_id, page_id, id, audience, readers, body, anchor, at, place, updated_at) values ($1, $2, $3, $4, $5, $6, '\\x01', $7, $8, $9)",
    [campaign, p.id, secret.id, secret.audience, secret.readers.map((r) => accounts[r]!).sort(), JSON.stringify(secretBody(w, secret, STORED)), secret.at, secret.place, new Date(secret.updatedAt)],
  );
  for (const n of secret.images) await insertUse(owner, campaign, p.id, w.images[n]!.id, secret.id);
}

/** A secret's body as seeded, and with a viewer's `titles` as its reader receives it. */
function secretBody(w: Pick<World, "links" | "images">, secret: SecretModel, titles: Titles): unknown {
  const links = blockLinks(w.links, secret.page, secret.id).flatMap((l) => [{ type: "text", text: " " }, linkNode(l, titles)]);
  return {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: secret.text }, ...links] }, ...secret.images.map((n) => ({ type: "image", attrs: { alt: "", asset: w.images[n]!.id } }))],
  };
}

/** Whether a page's type has the field a true value stands for, as the properties route keeps them. Every page has a title and Other names. */
function partFits(p: PageModel, part: TruthPart): boolean {
  return part === "status" ? p.type !== "place" : part === "class" ? p.type === "character" : part === "location" ? LOCATED.includes(p.type) : true;
}

/** A true value as the owner, with the keys a write stores beside a real name and true Other names. */
async function insertModelTruth(campaigns: World["campaigns"], pages: PageModel[], truth: TruthModel): Promise<void> {
  const p = pages[truth.page]!;
  await owner.query("insert into page_true_values (campaign_id, page_id, id, part, value, keys, audience, readers, updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [
    campaigns[p.campaign]!.id,
    p.id,
    truth.id,
    truth.part,
    JSON.stringify(truth.value),
    truthKeys(truth),
    truth.audience,
    truth.readers.map((r) => accounts[r]!).sort(),
    new Date(truth.updatedAt),
  ]);
}

function truthKeys(truth: TruthModel): string[] | null {
  return truth.part === "title" ? nameKeys(truth.value as string) : namesKeys(truth.part, truth.value);
}

async function insertModelOrder(campaigns: World["campaigns"], pages: PageModel[], order: OrderModel): Promise<void> {
  const p = pages[order.page]!;
  await owner.query(
    "insert into secret_order_changes (campaign_id, page_id, first_id, second_id, changed_at) values ($1, $2, $3, $4, $5) on conflict (page_id, first_id, second_id) do update set changed_at = excluded.changed_at",
    [campaigns[p.campaign]!.id, p.id, order.first, order.second, new Date(order.changedAt)],
  );
}

/** The types with a Location field of one place (Appendix B). */
const LOCATED: readonly PageType[] = ["person", "character"];

async function insertModelPage(campaigns: World["campaigns"], page: PageModel): Promise<void> {
  await owner.query(
    `insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body, updated_at, trashed_at, trashed_by, readers)
     values ($1, $2, $3, $4, $10, $5, $6, $6, $7, $8, case when $9 then $11::timestamptz end, case when $9 then $12::uuid end, $13)`,
    [
      page.id,
      campaigns[page.campaign]!.id,
      page.type,
      page.title,
      page.audience,
      page.owner === null ? null : accounts[page.owner],
      JSON.stringify(EMPTY_BODY),
      new Date(page.updatedAt),
      page.trashed,
      nameKeys(page.title),
      new Date(page.trashedAt),
      page.trashedBy === null ? null : accounts[page.trashedBy],
      page.readers.map((r) => accounts[r]!).sort(),
    ],
  );
  for (const [key, value] of Object.entries(page.fields)) {
    await owner.query("insert into page_fields (campaign_id, page_id, key, value, match_keys) values ($1, $2, $3, $4, $5)", [campaigns[page.campaign]!.id, page.id, key, JSON.stringify(value), namesKeys(key, value)]);
  }
}

/** The keys an Other names row matches by, as the properties route stores them, or null for any other field. */
function namesKeys(key: string, value: FieldValue): string[] | null {
  return key === "other_names" && Array.isArray(value) ? [...new Set((value as string[]).flatMap((n) => nameKeys(n)))] : null;
}

async function insertModelLink(campaigns: World["campaigns"], pages: PageModel[], link: LinkModel): Promise<void> {
  const source = pages[link.source]!;
  const stored = sentenceOf(link, link.words, (_, text) => text);
  const marks = storedMarks(link);
  await owner.query(
    `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at, source_secret, sentence_marks, label, source_value)
     values ($1, $2, $3, $4, $5, $7, $8, $9, case when $6 then now() end, $10, $11, $12, $13)`,
    [
      source.id,
      link.handle,
      campaigns[source.campaign]!.id,
      link.part,
      link.target === null ? null : pages[link.target]!.id,
      link.detached,
      stored.sentence,
      stored.at,
      stored.length,
      link.secret ?? null,
      marks === null ? null : JSON.stringify(marks),
      link.label,
      link.value ?? null,
    ],
  );
}

let imagesMade = 0;

/** An image and its uses, as the owner, its ID set from the row. */
async function insertModelImage(campaigns: World["campaigns"], pages: PageModel[], image: ImageModel): Promise<void> {
  const campaign = campaigns[image.campaign]!.id;
  // Each image a size and phone flag of its own, so an answer that gave one image's facts for another fails.
  const n = ++imagesMade;
  image.width = 1 + ((n * 389) % 2048);
  image.height = 1 + ((n * 733) % 2048);
  image.phone = n % 2 === 0;
  image.id = await insertImage(owner, { campaign, owner: image.owner === null ? undefined : accounts[image.owner], createdBy: accounts[0], width: image.width, height: image.height, phone: image.phone });
  for (const n of image.uses) await insertUse(owner, campaign, pages[n]!.id, image.id);
}

/** A page's cover as the owner, as a use of part `cover` with its point and description. */
async function insertModelCover(campaigns: World["campaigns"], pages: PageModel[], images: ImageModel[], page: number, cover: CoverModel): Promise<void> {
  const p = pages[page]!;
  await owner.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'cover', $3, $4, $5, $6)", [
    campaigns[p.campaign]!.id,
    p.id,
    images[cover.image]!.id,
    cover.x,
    cover.y,
    cover.description,
  ]);
}

// The model: milestone 4's R and W (docs/design/m4-audiences.md, section 2), and section 4's answers built from them.

function roleOf(w: World, account: number, campaign: number): Role | null {
  return w.campaigns[campaign]!.roles[account] ?? null;
}

function readable(w: World, account: number, campaign: number, p: PageModel): boolean {
  if (p.campaign !== campaign) return false;
  const role = roleOf(w, account, campaign);
  if (p.owner !== null) return p.owner === account && role !== null;
  if (role === "dm") return true;
  if (p.trashed) return false;
  return (p.audience === "party" && (role === "player" || role === "viewer")) || (p.audience === "chosen" && role === "player" && p.readers.includes(account));
}

/**
 * A secret or a true value its page's R and its own audience let the account read (docs/design/m4-audiences.md,
 * section 2): every one for a DM, the party's for a Player or a Viewer, and a chosen one for a Player it names.
 */
function readsPart(w: World, account: number, campaign: number, part: { page: number; audience: "dms" | "party" | "chosen"; readers: number[] }): boolean {
  if (!readable(w, account, campaign, w.pages[part.page]!)) return false;
  const role = roleOf(w, account, campaign);
  return role === "dm" || (part.audience === "party" && (role === "player" || role === "viewer")) || (part.audience === "chosen" && role === "player" && part.readers.includes(account));
}

function readsSecret(w: World, account: number, campaign: number, s: SecretModel): boolean {
  return readsPart(w, account, campaign, s);
}

function readsTruth(w: World, account: number, campaign: number, v: TruthModel): boolean {
  return readsPart(w, account, campaign, v);
}

/** A link row the account reads, its page's and, for one inside a secret or a value only some read, that secret's or value's. */
function linkReadable(w: World, account: number, campaign: number, l: LinkModel): boolean {
  if (l.value !== undefined) {
    const v = w.truths.find((x) => x.id === l.value);
    return v !== undefined && readsTruth(w, account, campaign, v);
  }
  if (l.secret === undefined) return true;
  const s = w.secrets.find((x) => x.id === l.secret);
  return s !== undefined && readsSecret(w, account, campaign, s);
}

/** The true value of a part of a readable page that the account reads, if any. */
function truthRead(w: World, account: number, campaign: number, page: PageModel, part: TruthPart): TruthModel | undefined {
  const index = w.pages.indexOf(page);
  return w.truths.find((v) => v.page === index && v.part === part && readsTruth(w, account, campaign, v));
}

/** The title the account reads of a readable page (section 5.10): its real name where it reads it, else the page row's title, the alias where one stands. */
function titleOf(w: World, account: number, campaign: number, page: PageModel): string {
  return (truthRead(w, account, campaign, page, "title")?.value as string | undefined) ?? page.title;
}

/** A field's value as the account reads it: its true value where it reads one, else its page-wide value, else none. */
function valueOf(w: World, account: number, campaign: number, page: PageModel, key: "status" | "other_names"): FieldValue | undefined {
  return truthRead(w, account, campaign, page, key)?.value ?? page.fields[key];
}

/** The Status mark the account reads of a readable page, so a death only the DMs read marks nothing for anyone else. */
function statusOf(w: World, account: number, campaign: number, page: PageModel): string | null {
  const status = valueOf(w, account, campaign, page, "status");
  return typeof status === "string" ? status : null;
}

/** The Other names the account reads of a readable page. */
function namesOf(w: World, account: number, campaign: number, page: PageModel): string[] {
  const names = valueOf(w, account, campaign, page, "other_names");
  return Array.isArray(names) ? (names as string[]) : [];
}

/**
 * The title the account reads for each attached handle of a page whose target it reads outside the trash, by the link
 * map's rule (section 5.11, D-261206-35), which each excerpt and sentence mark shows in place of the stored label. A
 * target it cannot read, one in the trash or one deleted for good has none, so its words stay the label. A document and
 * a pages field hold their stored labels whoever reads them, and the map draws a live target's name.
 */
function titlesOf(w: World, account: number, campaign: number, source: number): Map<string, string> {
  const titles = new Map<string, string>();
  for (const l of w.links) {
    if (l.source !== source || l.detached || l.target === null || !linkReadable(w, account, campaign, l)) continue;
    const target = w.pages[l.target]!;
    if (readable(w, account, campaign, target) && !target.trashed) titles.set(l.handle, titleOf(w, account, campaign, target));
  }
  return titles;
}

/**
 * The stored label of each link row of a page that has one and the account reads, a mention's and a pages field
 * entry's, a value's only some read among them, which a writer's answer carries (section 5.11, M4C3-OPUS-8,
 * M4C3-SOL-07).
 */
function labelsOf(w: World, account: number, campaign: number, source: number): Record<string, string> {
  return Object.fromEntries(w.links.filter((l) => l.source === source && l.label !== null && linkReadable(w, account, campaign, l)).map((l) => [l.handle, l.label!]));
}

/**
 * A readable page's fields as the account reads them (section 5.10): each true value it reads in place of the
 * page-wide value, a field only some read none at all to anyone else, and each pages field entry's text the title
 * `titles` gives its handle, else its stored text.
 */
function fieldsOf(w: World, account: number, campaign: number, index: number, titles: Titles): Record<string, FieldValue> {
  const page = w.pages[index]!;
  const fields: Record<string, FieldValue> = {};
  const entries = (key: string, value: FieldValue) => (key === "location" ? (value as Array<{ link: string; text: string }>).map((e) => ({ link: e.link, text: titles.get(e.link) ?? e.text })) : value);
  for (const [key, value] of Object.entries(page.fields)) fields[key] = entries(key, value);
  for (const v of w.truths) if (v.page === index && v.part !== "title" && readsTruth(w, account, campaign, v)) fields[v.part] = entries(v.part, v.value);
  return Object.fromEntries(Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * What a DM reads beside a page's own values (section 5.10): the alias while a real name stands apart, the page-wide
 * value of each field with a narrower one, and every narrower value's part and audience with its chosen Players by
 * name, and its own time, which says which value it is. Nothing for anyone else, the previewed Player and the party included, nor on a page with an owner.
 */
function valuesOf(w: World, account: number, campaign: number, index: number): PageValues | undefined {
  const page = w.pages[index]!;
  // A page with an owner holds no value only some read, so a promoted DM's own page carries none (B3-FABLE-2).
  if (roleOf(w, account, campaign) !== "dm" || page.owner !== null) return undefined;
  const truths = w.truths.filter((v) => v.page === index).sort((a, b) => (a.part < b.part ? -1 : 1));
  // The other DM pages that will show an alias: each outside the trash with an attached link to this page that has a
  // label (B3-FABLE-7, M4C3-SOL-05).
  const sources = new Set(w.links.filter((l) => l.target === index && l.label !== null && !l.detached && l.source !== index && w.pages[l.source]!.campaign >= 0 && w.pages[l.source]!.owner === null && !w.pages[l.source]!.trashed).map((l) => l.source));
  return {
    alias: truths.some((v) => v.part === "title") ? page.title : null,
    fields: Object.fromEntries(truths.flatMap((v) => (v.part !== "title" && page.fields[v.part] !== undefined ? [[v.part, page.fields[v.part]!]] : []))),
    parts: truths.map((v) => ({ part: v.part, audience: v.audience, readers: byName(v.readers).map((r) => ({ id: accounts[r]!, displayName: nameOf(r) })), valueAt: (v.updatedAt / 1_000).toFixed(6) })),
    linkedFrom: sources.size,
  };
}

/** A deleted secret's stamp: its page's R, then every stamp for a DM and a Player's own for that Player (M4C2-SEC-05). */
function readsStamp(w: World, account: number, campaign: number, t: StampModel): boolean {
  if (!readable(w, account, campaign, w.pages[t.page]!)) return false;
  const role = roleOf(w, account, campaign);
  return role === "dm" || (t.reader === account && role === "player");
}

/**
 * A page's last change for the account (section 5.3, M4-SEC-12): the newest of its own, its readable secrets', the
 * order changes between two secrets it reads, its readable true values' and its readable deleted secrets' stamps.
 */
function viewerUpdatedAt(w: World, account: number, campaign: number, page: PageModel): number {
  const index = w.pages.indexOf(page);
  const reads = (id: string) => w.secrets.some((s) => s.id === id && readsSecret(w, account, campaign, s));
  const secrets = w.secrets.filter((s) => s.page === index && readsSecret(w, account, campaign, s)).map((s) => s.updatedAt);
  const orders = w.orders.filter((o) => o.page === index && reads(o.first) && reads(o.second)).map((o) => o.changedAt);
  const truths = w.truths.filter((v) => v.page === index && readsTruth(w, account, campaign, v)).map((v) => v.updatedAt);
  const stamps = w.stamps.filter((t) => t.page === index && readsStamp(w, account, campaign, t)).map((t) => t.at);
  return Math.max(page.updatedAt, ...secrets, ...orders, ...truths, ...stamps);
}

/** The secrets of a page the account reads, by index and order there. */
function secretsOf(w: World, account: number, campaign: number, index: number): SecretModel[] {
  return w.secrets.filter((s) => s.page === index && readsSecret(w, account, campaign, s)).sort((a, b) => a.at - b.at || a.place - b.place);
}

/**
 * I (docs/design/m4b-images.md, section 2): an image of the campaign whose budget the account writes by role, the
 * DMs' for a DM and its own for a member, or one a page the account reads uses, its body, its cover or a secret the
 * account reads, as `projectImage()` reads it.
 */
function readsImage(w: World, account: number, campaign: number, image: ImageModel): boolean {
  if (image.campaign !== campaign) return false;
  const role = roleOf(w, account, campaign);
  if (image.owner === null ? role === "dm" : image.owner === account && role !== null) return true;
  // A cover is a use too, read under its page's R (docs/design/m4b-covers.md, section 2).
  const index = w.images.indexOf(image);
  return (
    image.uses.some((n) => readable(w, account, campaign, w.pages[n]!)) ||
    [...w.covers].some(([n, c]) => c.image === index && readable(w, account, campaign, w.pages[n]!)) ||
    w.secrets.some((s) => s.images.includes(index) && readsSecret(w, account, campaign, s))
  );
}

/** The uses the account's scope reads, each under its page's R and a secret's under its own audience too, as `page part image`. */
function usesOf(w: World, account: number, campaign: number): string[] {
  const body = w.images.flatMap((i) => i.uses.filter((n) => readable(w, account, campaign, w.pages[n]!)).map((n) => `${w.pages[n]!.id} body ${i.id}`));
  const covers = [...w.covers].filter(([n]) => readable(w, account, campaign, w.pages[n]!)).map(([n, c]) => `${w.pages[n]!.id} cover ${w.images[c.image]!.id}`);
  const secrets = w.secrets.filter((s) => readsSecret(w, account, campaign, s)).flatMap((s) => s.images.map((n) => `${w.pages[s.page]!.id} body ${w.images[n]!.id}`));
  return [...body, ...covers, ...secrets].sort();
}

/** A page's cover as every list carries it, for a page the caller found readable. */
function listCoverOf(w: World, page: PageModel): ListCover | null {
  const cover = w.covers.get(w.pages.indexOf(page));
  if (!cover) return null;
  const image = w.images[cover.image]!;
  return { id: image.id, width: image.width!, height: image.height!, x: cover.x / COVER_POINT_STEPS, y: cover.y / COVER_POINT_STEPS };
}

/** A page's cover as the page answer carries it, for a page the caller found readable. */
function pageCoverOf(w: World, page: PageModel): PageCover | null {
  const cover = w.covers.get(w.pages.indexOf(page));
  if (!cover) return null;
  const image = w.images[cover.image]!;
  return { id: image.id, width: image.width!, height: image.height!, phone: image.phone!, x: cover.x / COVER_POINT_STEPS, y: cover.y / COVER_POINT_STEPS, description: cover.description };
}

/**
 * The page's cover beside its properties: a DM's answer has it while an alias stands, since the step that takes the alias
 * away shows it with the real name (D-261225-16). No Player's and no Viewer's has it, whoever of them reads the real
 * name, and no preview's, which answers as one of them.
 */
function aliasedCoverOf(w: World, account: number, campaign: number, id: string): { cover?: PageCover | null } {
  const p = w.pages.find((page, i) => page.id === id && page.owner === null && w.truths.some((v) => v.page === i && v.part === "title"));
  return p !== undefined && roleOf(w, account, campaign) === "dm" ? { cover: pageCoverOf(w, p) } : {};
}

function writable(w: World, account: number, campaign: number, p: PageModel): boolean {
  const role = roleOf(w, account, campaign);
  if (p.campaign !== campaign || w.campaigns[campaign]!.archived || (role !== "dm" && role !== "player")) return false;
  return p.owner === null ? role === "dm" : p.owner === account;
}

function linkMapOf(w: World, account: number, campaign: number, source: number): LinkMap {
  const map: LinkMap = {};
  const shown = w.links.filter((l) => l.source === source && !l.detached && l.target !== null && linkReadable(w, account, campaign, l)).sort((a, b) => (a.handle < b.handle ? -1 : 1));
  for (const l of shown) {
    const t = w.pages[l.target!]!;
    if (!readable(w, account, campaign, t) || t.trashed) continue;
    map[l.handle] = { pageId: t.id, title: titleOf(w, account, campaign, t), type: t.type, status: statusOf(w, account, campaign, t), part: l.part, cover: listCoverOf(w, t) };
  }
  return map;
}

function pageOf(w: World, account: number, campaign: number, id: string): PageAnswer | null {
  const i = w.pages.findIndex((p) => p.id === id);
  const p = w.pages[i];
  if (!p || !readable(w, account, campaign, p)) return null;
  const values = valuesOf(w, account, campaign, i);
  return {
    id: p.id,
    type: p.type,
    title: titleOf(w, account, campaign, p),
    audience: audienceOf(w, account, campaign, p),
    fields: fieldsOf(w, account, campaign, i, STORED),
    body: bodyOf(w.links, i, STORED),
    // Every seeded body is at its first revision, which goes only to a writer (D-261206-15).
    bodyRev: writable(w, account, campaign, p) ? 0 : null,
    links: linkMapOf(w, account, campaign, i),
    updatedAt: new Date(viewerUpdatedAt(w, account, campaign, p)).toISOString(),
    canEdit: writable(w, account, campaign, p),
    trashed: p.trashed,
    trash: p.trashed && writesByRole(w, account, campaign, p) ? { by: trasherOf(w, p), purgeAt: new Date(p.trashedAt + PURGE_DAYS * DAY).toISOString() } : null,
    // A readable page's uses are read under its R, and each image through its use (docs/design/m4b-images.md, section 5.3).
    // The images of its body and of the secrets the account reads, each once (docs/design/m4-audiences.md, section 5.9).
    images: w.images
      .filter((m, n) => m.uses.includes(i) || secretsOf(w, account, campaign, i).some((s) => s.images.includes(n)))
      .map((m) => ({ id: m.id, width: m.width!, height: m.height!, phone: m.phone! }))
      .sort((x, y) => (x.id < y.id ? -1 : 1)),
    // Its cover's image is never among its body's `images`, unless the body uses it too (docs/design/m4b-covers.md, section 5.5).
    cover: pageCoverOf(w, p),
    secrets: secretsOf(w, account, campaign, i).map((s) => {
      const base = { id: s.id, at: s.at, body: secretBody(w, s, STORED), updatedAt: new Date(s.updatedAt).toISOString() };
      if (roleOf(w, account, campaign) === "dm") return { ...base, audience: s.audience, readers: byName(s.readers).map((r) => ({ id: accounts[r]!, displayName: nameOf(r) })) };
      if (s.audience === "chosen" && s.readers.includes(account)) return { ...base, you: true as const };
      return base;
    }),
    ...(values === undefined ? {} : { values }),
    ...(writable(w, account, campaign, p) ? { labels: labelsOf(w, account, campaign, i) } : {}),
  };
}

/**
 * An item's audience as the audience route answers it (section 5.12): a secret's or a true value's the account reads,
 * in the shape the page's answer gives a secret's, or null for one it cannot read or no page holds.
 */
function itemAudienceOf(w: World, account: number, campaign: number, pageId: string, item: RevealItem): PageAudience | null {
  const index = w.pages.findIndex((p) => p.id === pageId);
  const part =
    item.kind === "secret"
      ? w.secrets.find((x) => x.page === index && x.id === item.id && readsSecret(w, account, campaign, x))
      : w.truths.find((v) => v.page === index && v.part === (item.kind === "title" ? "title" : item.kind === "field" ? item.key : "") && readsTruth(w, account, campaign, v));
  if (part === undefined) return null;
  if (roleOf(w, account, campaign) === "dm") return { kind: part.audience, readers: byName(part.readers).map((r) => ({ id: accounts[r]!, displayName: nameOf(r) })) };
  if (part.audience === "chosen" && part.readers.includes(account)) return { kind: "chosen", you: true };
  return { kind: "party" };
}

/** Who sees the Status of a list's row, as a DM is told where that is not everyone who sees the page. */
function statusAudienceOf(w: World, account: number, campaign: number, p: PageModel): { statusAudience?: PageAudience } {
  const seenBy = roleOf(w, account, campaign) === "dm" ? itemAudienceOf(w, account, campaign, p.id, { kind: "field", key: "status" }) : null;
  return seenBy === null || seenBy.kind === "party" ? {} : { statusAudience: seenBy };
}

/** Accounts by display name, then by ID, as a DM reads chosen Players. */
function byName(readers: readonly number[]): number[] {
  return [...readers].sort((a, b) => (nameOf(a) < nameOf(b) ? -1 : nameOf(a) > nameOf(b) ? 1 : accounts[a]! < accounts[b]! ? -1 : 1));
}

/** O: who writes a page by role, whatever the archive (docs/design/m4-audiences.md, section 2). */
function writesByRole(w: World, account: number, campaign: number, p: PageModel): boolean {
  const role = roleOf(w, account, campaign);
  return p.campaign === campaign && role !== null && ((p.owner === null && role === "dm") || p.owner === account);
}

/**
 * A page's audience as its reader receives it (docs/design/m4-audiences.md, section 5.3): a DM reads the chosen
 * Players by name, in name order, a chosen Player only that it is shared with them, and anyone else its kind.
 */
function audienceOf(w: World, account: number, campaign: number, p: PageModel): PageAnswer["audience"] {
  const role = roleOf(w, account, campaign);
  if (role === "dm") {
    const readers = [...p.readers].sort((a, b) => (nameOf(a) < nameOf(b) ? -1 : nameOf(a) > nameOf(b) ? 1 : accounts[a]! < accounts[b]! ? -1 : 1));
    return { kind: p.audience, readers: readers.map((r) => ({ id: accounts[r]!, displayName: nameOf(r) })) };
  }
  if (p.audience === "chosen" && role === "player" && p.readers.includes(account)) return { kind: "chosen", you: true };
  return { kind: p.audience };
}

const DAY = 86_400_000;

/** Who moved a page to the trash, by name while they are a member of its campaign in any role, else null for a former member. */
function trasherOf(w: World, p: PageModel): string | null {
  return p.trashedBy !== null && roleOf(w, p.trashedBy, p.campaign) !== null ? nameOf(p.trashedBy) : null;
}

/** The trash (section 5.10): the reader's readable pages in the trash, newest first, then by ID, newest too. */
function trashOf(w: World, account: number, campaign: number): TrashRow[] {
  return w.pages
    .filter((p) => readable(w, account, campaign, p) && p.trashed && writesByRole(w, account, campaign, p))
    .sort((a, b) => b.trashedAt - a.trashedAt || (a.id < b.id ? 1 : -1))
    .map((p) => ({
      id: p.id,
      title: titleOf(w, account, campaign, p),
      type: p.type,
      trashedAt: new Date(p.trashedAt).toISOString(),
      trashedBy: trasherOf(w, p),
      purgeAt: new Date(p.trashedAt + PURGE_DAYS * DAY).toISOString(),
      cover: listCoverOf(w, p),
    }));
}

function countsOf(w: World, account: number, campaign: number): PageCounts {
  const counts = Object.fromEntries(PAGE_TYPE_KEYS.map((t) => [t, 0])) as PageCounts;
  for (const p of w.pages) if (readable(w, account, campaign, p) && !p.trashed) counts[p.type] += 1;
  return counts;
}

function listOf(w: World, account: number, campaign: number, type: PageType | undefined, sort: PageSort, after: string | undefined): ListAnswer {
  const at = (p: PageModel) => viewerUpdatedAt(w, account, campaign, p);
  // By the title the account reads, the cursor's included, so no page is placed by a name its reader does not see (section 5.10).
  const title = (p: PageModel) => titleOf(w, account, campaign, p);
  const before = (a: PageModel, b: PageModel): boolean => (sort === "name" ? title(a) < title(b) || (title(a) === title(b) && a.id < b.id) : at(a) > at(b) || (at(a) === at(b) && a.id > b.id));
  let rows = w.pages.filter((p) => readable(w, account, campaign, p) && !p.trashed && (type === undefined || p.type === type)).sort((a, b) => (before(a, b) ? -1 : 1));
  if (after !== undefined) {
    const cursor = w.pages.find((p) => p.id === after && readable(w, account, campaign, p));
    if (!cursor) return "no_cursor";
    rows = rows.filter((p) => before(cursor, p));
  }
  const pages: PageListRow[] = rows.slice(0, PAGE_LIST_SIZE).map((p) => ({
    id: p.id,
    title: title(p),
    type: p.type,
    status: statusOf(w, account, campaign, p),
    otherName: namesOf(w, account, campaign, p)[0] ?? null,
    updatedAt: new Date(at(p)).toISOString(),
    cover: listCoverOf(w, p),
    // A DM's alone: who sees a page that is not the party's, and who sees a Status that only some do (docs/design/m4-audiences.md, section 5.3).
    ...(roleOf(w, account, campaign) === "dm" && p.audience !== "party" ? { audience: audienceOf(w, account, campaign, p) } : {}),
    ...statusAudienceOf(w, account, campaign, p),
  }));
  return { pages, after: rows.length > PAGE_LIST_SIZE ? (pages.at(-1)?.id ?? null) : null };
}

/**
 * What the page menu answers (section 5.7): matches by key in the model's order, or the pages changed last for an
 * empty key, and whether any match's key is the text's. A page matches by the names the account reads (section
 * 5.10): its page row's title and page-wide Other names, which every reader of it reads, and its real name and true
 * Other names only where the account reads them, so a hidden name never matches. A row shows the title and Other names
 * the account reads, and `text` is what a mention picked from it stores (section 5.11, D-261206-49): the page row's
 * title when that matched, else the first page-wide Other name that matched, else again the page row's title, so a
 * row found by a real name or a true Other name stores a page-wide name all the same.
 */
function matchesOf(w: World, account: number, campaign: number, q: string, types: PageType[] | undefined): MatchAnswer {
  const key = matchKey(q);
  const pool = w.pages.filter((p) => readable(w, account, campaign, p) && !p.trashed && (types === undefined || types.includes(p.type)));
  const title = (p: PageModel) => titleOf(w, account, campaign, p);
  if (key === "") {
    const at = (p: PageModel) => viewerUpdatedAt(w, account, campaign, p);
    const pages = pool
      .sort((a, b) => at(b) - at(a) || (a.id < b.id ? 1 : -1))
      .slice(0, MATCH_MAX)
      .map((p) => ({ id: p.id, title: title(p), type: p.type, status: statusOf(w, account, campaign, p), name: null, text: p.title, cover: listCoverOf(w, p) }));
    return { pages, exact: false };
  }
  const starts = (names: readonly string[]) => names.find((n) => nameKeys(n).some((k) => k.startsWith(key)));
  const ranked = pool.flatMap((p) => {
    const wideNames = Array.isArray(p.fields.other_names) ? (p.fields.other_names as string[]) : [];
    const realName = truthRead(w, account, campaign, p, "title")?.value as string | undefined;
    const trueNames = truthRead(w, account, campaign, p, "other_names")?.value as string[] | undefined;
    const titleKeys = [...nameKeys(p.title), ...(realName === undefined ? [] : nameKeys(realName))];
    const nameKeyList = [...wideNames, ...(trueNames ?? [])].flatMap((n) => nameKeys(n));
    const byTitle = titleKeys.some((k) => k.startsWith(key));
    const byName = nameKeyList.some((k) => k.startsWith(key));
    if (!byTitle && !byName) return [];
    const exact = titleKeys.includes(key) || nameKeyList.includes(key);
    const rank = nameKeys(title(p))[0]?.startsWith(key) ? 0 : byTitle ? 1 : 2;
    const name = byTitle ? null : (starts(namesOf(w, account, campaign, p)) ?? null);
    const text = nameKeys(p.title).some((k) => k.startsWith(key)) ? p.title : (starts(wideNames) ?? p.title);
    return [{ p, exact, rank, name, text }];
  });
  ranked.sort((a, b) => {
    const [x, y] = [title(a.p), title(b.p)];
    return Number(b.exact) - Number(a.exact) || a.rank - b.rank || [...x].length - [...y].length || (x < y ? -1 : x > y ? 1 : 0) || (a.p.id < b.p.id ? -1 : 1);
  });
  const pages: MatchRow[] = ranked.slice(0, MATCH_MAX).map(({ p, name, text }) => ({ id: p.id, title: title(p), type: p.type, status: statusOf(w, account, campaign, p), name, text, cover: listCoverOf(w, p) }));
  return { pages, exact: ranked.some((r) => r.exact) };
}

/**
 * A hover preview (section 5.8): a readable page outside the trash, with the title, Status and Other names the account
 * reads. Its excerpt is the account's own document as plain text (docs/design/m4-audiences.md, sections 5.9 and 5.11):
 * the secrets it reads before the public body's one block, that block, then those after it, each block's words joined
 * by a space, each mention as the title the account reads for its target, else its label, cut to the excerpt's length.
 */
function previewOf(w: World, account: number, campaign: number, id: string): PagePreview | null {
  const index = w.pages.findIndex((page) => page.id === id);
  const p = w.pages[index];
  if (!p || !readable(w, account, campaign, p) || p.trashed) return null;
  const titles = titlesOf(w, account, campaign, index);
  const words = (l: LinkModel) => (l.label === null ? l.words : (titles.get(l.handle) ?? l.label));
  const secretText = (s: SecretModel) => [s.text, ...blockLinks(w.links, index, s.id).map(words)].join(" ");
  const secrets = secretsOf(w, account, campaign, index);
  const blocks = [...secrets.filter((s) => s.at === 0).map(secretText), blockLinks(w.links, index, undefined).map(words).join(" and "), ...secrets.filter((s) => s.at > 0).map(secretText)];
  const plain = blocks.join(" ").replace(/\s+/g, " ").trim();
  const points = [...plain];
  return {
    title: titleOf(w, account, campaign, p),
    type: p.type,
    status: statusOf(w, account, campaign, p),
    otherNames: namesOf(w, account, campaign, p),
    excerpt: points.length > PREVIEW_EXCERPT_MAX ? `${points.slice(0, PREVIEW_EXCERPT_MAX).join("").trimEnd()}…` : plain,
    cover: listCoverOf(w, p),
  };
}

/**
 * Linked from (section 5.8): readable sources outside the trash, not the page itself, through attached links, by the
 * title the account reads, 3 sentences each, the public body's first, then its secrets'. Each sentence reads as the
 * account reads it (docs/design/m4-audiences.md, section 5.11, OPUS-28): a label's own words the title it reads for
 * this page, typed words as typed, and each other mention its marks place the title it reads for that mention's
 * target, else its stored label, so a row with no marks keeps every other mention's label.
 */
function linkedFromOf(w: World, account: number, campaign: number, id: string): LinkedFromAnswer | null {
  const index = w.pages.findIndex((p) => p.id === id);
  const target = w.pages[index];
  if (!target || !readable(w, account, campaign, target)) return null;
  const bySource = new Map<number, LinkModel[]>();
  for (const l of w.links) {
    const source = w.pages[l.source]!;
    if (l.target !== index || l.detached || l.source === index || !readable(w, account, campaign, source) || source.trashed || !linkReadable(w, account, campaign, l)) continue;
    bySource.set(l.source, [...(bySource.get(l.source) ?? []), l]);
  }
  const title = (p: PageModel) => titleOf(w, account, campaign, p);
  const sources = [...bySource.keys()].sort((a, b) => {
    const [x, y] = [w.pages[a]!, w.pages[b]!];
    return title(x) < title(y) ? -1 : title(x) > title(y) ? 1 : x.id < y.id ? -1 : 1;
  });
  const links = sources.slice(0, LINKED_FROM_PAGES).flatMap((i) => {
    const p = w.pages[i]!;
    const titles = titlesOf(w, account, campaign, i);
    const own = bySource.get(i)!.sort((a, b) => Number(a.part !== "body") - Number(b.part !== "body") || Number(a.secret !== undefined) - Number(b.secret !== undefined) || (a.handle < b.handle ? -1 : 1));
    return own.slice(0, LINKED_FROM_SENTENCES).map((l) => {
      // The link's own words are the title the account reads for this page by the map's rule, its label while it is in the trash.
      const read = sentenceOf(l, l.label === null ? l.words : target.trashed ? l.label : title(target), (handle, stored) => (l.marked ? (titles.get(handle) ?? stored) : stored));
      return { pageId: p.id, title: title(p), type: p.type, status: statusOf(w, account, campaign, p), sentence: read.sentence, at: read.at, length: read.length, cover: listCoverOf(w, p) };
    });
  });
  return { links, more: Math.max(0, sources.length - LINKED_FROM_PAGES) };
}

/**
 * The page menu's questions each account asks: empty, by each letter and pair, in another case, with no match, for a
 * pages field's types, and by a letter only real names and true Other names hold, which no hidden one may answer.
 */
const QUERIES: Array<[string, PageType[] | undefined]> = [
  ["", undefined],
  ["a", undefined],
  ["B", undefined],
  ["ab", undefined],
  ["b a", undefined],
  ["zz", undefined],
  ["", ["place"]],
  ["a", ["place", "character"]],
  ["c", undefined],
  ["C a", ["person"]],
];

/**
 * The world a DM's preview reads by the model (docs/design/m4-audiences.md,
 * section 5.4): every only-me page unreadable, as if it were gone, so no
 * link reaches one and no list holds one, and for the party an account
 * past the others, a Viewer of the campaign who owns nothing.
 */
function previewed(w: World, campaign: number): World {
  return {
    campaigns: w.campaigns.map((c, i) => (i === campaign ? { ...c, roles: [...c.roles, "viewer"] } : c)),
    pages: w.pages.map((p) => (p.owner === null ? p : { ...p, campaign: -1 })),
    links: w.links,
    // No preview reads an image by its budget: the Player's or party's own role is no DM's, and a member's own images are
    // read by their owner only with no preview (D-261206-13), so the budget's owner is no one here.
    images: w.images.map((i) => (i.owner === null ? i : { ...i, owner: -1 })),
    // An only-me page's cover goes with its page, which the preview reads as gone.
    covers: w.covers,
    // Secrets and true values are on DM pages alone, read by the viewer functions as the Player or a Viewer reads them.
    secrets: w.secrets,
    orders: w.orders,
    truths: w.truths,
    stamps: w.stamps,
  };
}

/** Whom a preview reads as: a Player by account, or the party. */
type PreviewAs = number | "party";

/**
 * Every answer of the projection one account receives in one campaign's
 * scope, as the projection and as the model give it, or with `preview` the
 * answers of a DM's preview of that Player or the party, in the
 * read-only transaction a previewed route runs, against the model's for
 * the Player or a Viewer in the world the preview reads.
 */
async function answers(w: World, account: number, campaign: number, cursors: string[], ids: string[], preview?: PreviewAs): Promise<{ got: unknown; want: unknown }> {
  const lists: Array<[PageType | undefined, PageSort, string | undefined]> = [];
  for (const type of [...TYPES, undefined]) for (const sort of ["name", "changed"] as const) for (const after of [undefined, ...cursors]) lists.push([type, sort, after]);
  const scope = { account: accounts[account]!, campaign: w.campaigns[campaign]!.id };
  // One statement at a time, as a route runs them on its transaction's one connection.
  const read = preview === undefined
    ? <T>(fn: (tx: pg.PoolClient) => Promise<T>) => withScope(app, scope, fn)
    : <T>(fn: (tx: pg.PoolClient) => Promise<T>) =>
        withReadOnlyScope(app, scope, async (tx) => {
          await setPreview(tx, preview === "party" ? "party" : accounts[preview]!);
          return fn(tx);
        });
  // Every item of the pages asked for, a secret by its ID or a true value by its part, and a secret no page holds (section 5.12).
  const items = ids.flatMap((pageId): Array<[string, RevealItem]> => {
    const index = w.pages.findIndex((p) => p.id === pageId);
    return [
      ...w.secrets.filter((x) => x.page === index).map((x): [string, RevealItem] => [pageId, { kind: "secret", id: x.id }]),
      ...w.truths.filter((v) => v.page === index).map((v): [string, RevealItem] => [pageId, v.part === "title" ? { kind: "title" } : { kind: "field", key: v.part }]),
      [pageId, { kind: "secret", id: MADE_UP_IMAGE }],
    ];
  });
  const got = await read(async (tx) => {
    const id = w.campaigns[campaign]!.id;
    const pages: unknown[] = [];
    for (const pageId of ids) pages.push([await projectPage(tx, id, pageId), await projectProperties(tx, id, pageId), await projectAudience(tx, id, pageId)]);
    // Only the items the account reads are listed, so an item added where it cannot read it leaves the list as it was.
    const itemAudiences: Array<[string, PageAudience]> = [];
    for (const [pageId, item] of items) {
      const audience = await projectItemAudience(tx, id, pageId, item);
      if (audience !== null) itemAudiences.push([`${pageId} ${JSON.stringify(item)}`, audience]);
    }
    const counts = await projectCounts(tx, id);
    const listed: ListAnswer[] = [];
    for (const [type, sort, after] of lists) listed.push(await projectList(tx, id, { type, sort, after }));
    const matches: MatchAnswer[] = [];
    for (const [q, types] of QUERIES) matches.push(await projectMatches(tx, id, q, types));
    const around: unknown[] = [];
    for (const pageId of ids) around.push([await projectPreview(tx, id, pageId), await projectLinkedFrom(tx, id, pageId)]);
    // The image route's read, for every image of both campaigns and a made-up one (docs/design/m4b-images.md, section 5.3).
    const images: string[] = [];
    for (const imageId of [...w.images.map((m) => m.id), MADE_UP_IMAGE]) {
      const image = await projectImage(tx, id, imageId);
      if (image) images.push(`${image.id} ${image.campaignId} ${image.pipeline} ${image.phone}`);
    }
    images.sort();
    const uses = (await tx.query<{ u: string }>("select page_id || ' ' || part || ' ' || asset_id as u from asset_uses")).rows.map((r) => r.u).sort();
    return { pages, itemAudiences, counts, lists: listed, matches, around, trash: await projectTrash(tx, id), images, uses };
  });
  if (preview !== undefined) {
    w = previewed(w, campaign);
    account = preview === "party" ? ACCOUNTS : preview;
  }
  const want = {
    pages: ids.map((id) => {
      const page = pageOf(w, account, campaign, id);
      const cover = aliasedCoverOf(w, account, campaign, id);
      const properties = page && { id: page.id, type: page.type, title: page.title, fields: page.fields, updatedAt: page.updatedAt, ...(page.values === undefined ? {} : { values: page.values }), ...cover };
      // A writer's properties answer carries the labels with its map, as a read does (M4C3-OPUS-13).
      return [page, page && { properties, links: page.links, ...(page.labels === undefined ? {} : { labels: page.labels }) }, page && page.audience];
    }),
    itemAudiences: items.flatMap(([pageId, item]) => {
      const audience = itemAudienceOf(w, account, campaign, pageId, item);
      return audience === null ? [] : [[`${pageId} ${JSON.stringify(item)}`, audience]];
    }),
    counts: countsOf(w, account, campaign),
    lists: lists.map(([type, sort, after]) => listOf(w, account, campaign, type, sort, after)),
    matches: QUERIES.map(([q, types]) => matchesOf(w, account, campaign, q, types)),
    around: ids.map((id) => [previewOf(w, account, campaign, id), linkedFromOf(w, account, campaign, id)]),
    trash: trashOf(w, account, campaign),
    images: w.images
      .filter((i) => readsImage(w, account, campaign, i))
      .map((i) => `${i.id} ${w.campaigns[i.campaign]!.id} ${PIPELINE} ${i.phone}`)
      .sort(),
    uses: usesOf(w, account, campaign),
  };
  return { got, want };
}

/** The properties write's own needs, a disk with room and caps past what a test writes. Its rate limits are a route's, never reached here. */
const DEPS: PageDeps = {
  limits: null as unknown as SlowLimits,
  config: { PAGES_PER_CAMPAIGN: 5_000, PAGES_PER_PLAYER: 100, NEW_PAGES_PER_DAY: 500, PAGE_BYTES_DMS: 268_435_456, PAGE_BYTES_PER_PLAYER: 2_097_152 },
  disk: new FreeDisk(undefined, async () => ({ bavail: 1n << 40n, bsize: 1n })),
};

/**
 * One Location write through the properties write as `write.account`
 * (section 5.3, D-261202-38): the entries it keeps by handle and the page
 * it adds, or null when it keeps and adds nothing. The model says first
 * whether it is refused, and how: past the field's one page, a handle that
 * is no attached Location row of the page, or a page the writer cannot
 * read in this campaign or of another type. A kept link stays whatever its
 * target, unread. Skipped when the account cannot write the page.
 */
async function writeLocation(w: World, write: Shape<typeof writeShape>, n: number): Promise<void> {
  const index = write.page % w.pages.length;
  const page = w.pages[index]!;
  if (page.campaign < 0 || !LOCATED.includes(page.type) || page.trashed || !writable(w, write.account, page.campaign, page)) return;
  const entries = (Array.isArray(page.fields.location) ? page.fields.location : []) as Array<{ link: string; text: string }>;
  const kept = entries.filter((_, i) => write.keep[i] ?? true);
  const added = write.add === null ? null : w.pages[write.add % w.pages.length]!;
  if (kept.length === 0 && added === null && entries.length === 0) return;
  const request = [...kept.map((e) => ({ link: e.link })), ...(added === null ? [] : [{ pageId: added.id }])];
  // The write is of the page-wide value, and a Location only the DMs read keeps its own rows (M4C3-OPUS-9).
  const wide = (l: LinkModel) => l.source === index && l.part === "location" && l.value === undefined;
  const rowOf = (handle: string) => w.links.find((l) => wide(l) && l.handle === handle);
  const refusal =
    request.length > 1
      ? "invalid_body"
      : kept.some((e) => rowOf(e.link) === undefined || rowOf(e.link)!.detached) ||
          (added !== null && (added.campaign !== page.campaign || !readable(w, write.account, page.campaign, added) || added.type !== "place"))
        ? "link_refused"
        : null;
  const scope = { account: accounts[write.account]!, campaign: w.campaigns[page.campaign]!.id };
  const input = PropertiesBody.parse({ fields: { location: request.length === 0 ? null : request } });
  const outcome = await withScope(app, scope, (tx) => setProperties(tx, DEPS, scope, page.id, input)).then(
    () => null,
    (err: unknown) => {
      if (err instanceof HttpError) return err.code;
      throw err;
    },
  );
  assert.equal(outcome, refusal, `a Location write by account ${write.account} keeping ${kept.length} and adding ${added === null ? "none" : added.title}`);
  if (refusal !== null) return;
  const keptHandles = new Set(kept.map((e) => e.link));
  // A page the field names already through an attached row it does not keep keeps that row and its label (B5-OPUS-16).
  const addedIndex = added === null ? -1 : w.pages.indexOf(added);
  const reused = w.links.filter((l) => wide(l) && !l.detached && l.target === addedIndex && !keptHandles.has(l.handle)).sort((a, b) => (a.handle < b.handle ? -1 : 1))[0];
  w.links = w.links.filter((l) => !(wide(l) && !keptHandles.has(l.handle)));
  // One entry at most, so its sentence is the field's label and its text whole, a kept entry's its row's label.
  for (const e of kept) setSentence(w.links, rowOf(e.link)!, { marked: true, marks: 0 });
  if (added === null) {
    if (kept.length === 0) delete page.fields.location;
    else page.fields.location = kept;
  } else {
    // The handle a new page gets is the write's own, so it is the one thing the model reads back.
    const { rows } = await owner.query<{ id: string }>("select id from page_links where source_page_id = $1 and source_part = 'location' and source_value is null", [page.id]);
    assert.equal(rows.length, 1);
    const handle = rows[0]!.id;
    // A new entry's label is its target's page row title, the alias where one stands, never a real name (section 5.11).
    const label = reused?.label ?? added.title;
    w.links.push({ source: index, handle, target: addedIndex, part: "location", detached: false, label, words: label, pieces: ["Location: ", OWN], marked: true });
    page.fields.location = [{ link: handle, text: label }];
  }
  // The write's own time, set apart from every other page's so the lists sort as the model does.
  page.updatedAt = BASE + 40_000 + n * 1_000;
  await owner.query("update pages set updated_at = $2 where id = $1", [page.id, new Date(page.updatedAt)]);
}

/** A page ID no page has, which every scope reads as missing. */
const randomUUIDFixed = "00000000-0000-4000-8000-000000000000";

/** Applies a change confined to rows `account` cannot read in `campaign`'s scope, to the database and the model. False when it found none to make. */
async function changeUnreadable(w: World, change: Shape<typeof changeShape>): Promise<boolean> {
  // A deleted page has no row left to change. Its ID stays in the model, so the reads still ask for it and must find nothing.
  const hidden = w.pages.map((p, i) => [p, i] as const).filter(([p]) => p.campaign >= 0 && !readable(w, change.account, change.campaign, p));
  const c = w.campaigns;
  /** The campaign's Players other than the account, any of whom a page the account cannot read may name. */
  const othersIn = (campaign: number) => c[campaign]!.roles.flatMap((r, i) => (r === "player" && i !== change.account ? [i] : []));
  if (change.what === "add") {
    // A page in an audience the account cannot read: another account's only-me page, or for an account that is no DM there a DM page
    // only the DMs read, one shared with another Player, or a party page in the trash.
    const role = roleOf(w, change.account, change.campaign);
    const ownerOf = role === "dm" ? (change.account + 1 + (change.pick % (ACCOUNTS - 1))) % ACCOUNTS : null;
    const others = othersIn(change.campaign);
    const kind = ownerOf !== null ? "author" : (["dms", "chosen", "party"] as const)[change.pick % 3]!;
    const audience: Audience = kind === "chosen" && others.length === 0 ? "dms" : kind;
    const trashed = audience === "party";
    const page: PageModel = {
      id: randomUUID(),
      campaign: change.campaign,
      type: TYPES[change.pick % TYPES.length]!,
      title: "ab",
      owner: ownerOf,
      audience,
      readers: audience === "chosen" ? [others[change.pick % others.length]!] : [],
      trashed,
      trashedAt: BASE,
      trashedBy: null,
      updatedAt: BASE + 5_000,
      fields: { status: "dead" },
    };
    if (readable(w, change.account, change.campaign, page)) return false;
    await insertModelPage(c, page);
    w.pages.push(page);
    return true;
  }
  if (change.what === "image") {
    // An image of a budget the account does not write, another account's own, or for an account that is no DM the DMs',
    // used by one of that budget's pages the account cannot read, or by none.
    const role = roleOf(w, change.account, change.campaign);
    const budget = role !== "dm" && change.pick % 2 === 0 ? null : (change.account + 1 + (change.pick % (ACCOUNTS - 1))) % ACCOUNTS;
    const pages = hidden.filter(([p]) => p.campaign === change.campaign && p.owner === budget).map(([, n]) => n);
    const image: ImageModel = { id: "", campaign: change.campaign, owner: budget, uses: pages.length === 0 || change.pick % 3 === 0 ? [] : [pages[change.pick % pages.length]!] };
    if (readsImage(w, change.account, change.campaign, image)) return false;
    await insertModelImage(c, w.pages, image);
    w.images.push(image);
    return true;
  }
  if (change.what === "use") {
    // A use on a page the account cannot read, of an image of that page's own budget, whether the account reads the image or not.
    const pairs = hidden.flatMap(([p, n]) => w.images.filter((i) => i.campaign === p.campaign && i.owner === p.owner && !i.uses.includes(n)).map((i) => [i, n] as const));
    const pair = pairs[change.pick % Math.max(1, pairs.length)];
    if (!pair) return false;
    const [image, n] = pair;
    await insertUse(owner, c[image.campaign]!.id, w.pages[n]!.id, image.id);
    image.uses.push(n);
    return true;
  }
  if (change.what === "secret") {
    // A secret the account cannot read: of an audience it is not in on a DM page it reads, or any on a DM page it cannot.
    const dmPages = w.pages.flatMap((p, n) => (p.campaign === change.campaign && p.owner === null ? [n] : []));
    const page = dmPages[change.pick % Math.max(1, dmPages.length)];
    if (page === undefined) return false;
    const others = othersIn(change.campaign);
    const kinds: Array<Pick<SecretModel, "audience" | "readers">> = [{ audience: "dms", readers: [] }, { audience: "party", readers: [] }, ...others.map((r) => ({ audience: "chosen" as const, readers: [r] }))];
    const kind = kinds[change.pick % kinds.length]!;
    const at = change.pick % 2;
    const secret: SecretModel = { page, id: randomUUID(), at, place: w.secrets.filter((x) => x.page === page && x.at === at).length, ...kind, updatedAt: BASE + 50_000, text: `Hidden ${randomUUID().slice(0, 8)}`, images: [] };
    if (readsSecret(w, change.account, change.campaign, secret)) return false;
    await insertModelSecret(c, w.pages, w, secret);
    w.secrets.push(secret);
    return true;
  }
  if (change.what === "secretText" || change.what === "secretImage") {
    // A secret's body rewritten and its time moved, or given an image of the DMs', where the account cannot read it.
    const unread = w.secrets.filter((x) => w.pages[x.page]!.campaign >= 0 && !readsSecret(w, change.account, change.campaign, x));
    const secret = unread[change.pick % Math.max(1, unread.length)];
    if (!secret) return false;
    const p = w.pages[secret.page]!;
    if (change.what === "secretImage") {
      const ofDms = w.images.flatMap((m, n) => (m.campaign === p.campaign && m.owner === null && !secret.images.includes(n) ? [n] : []));
      const image = ofDms[change.pick % Math.max(1, ofDms.length)];
      if (image === undefined) return false;
      secret.images.push(image);
      await insertUse(owner, c[p.campaign]!.id, p.id, w.images[image]!.id, secret.id);
    } else {
      secret.text = `Rewritten ${randomUUID().slice(0, 8)}`;
    }
    secret.updatedAt = BASE + 60_000 + change.pick;
    await owner.query("update page_secrets set body = $2, updated_at = $3 where id = $1 and page_id = $4", [secret.id, JSON.stringify(secretBody(w, secret, STORED)), new Date(secret.updatedAt), p.id]);
    return true;
  }
  if (change.what === "order") {
    // An order change stamped between two secrets at one index the account does not both read.
    const pairs = w.secrets.flatMap((a) => w.secrets.filter((b) => b.page === a.page && b.at === a.at && a.id < b.id && w.pages[a.page]!.campaign >= 0).map((b) => [a, b] as const));
    const hiddenPairs = pairs.filter(([a, b]) => !(readsSecret(w, change.account, change.campaign, a) && readsSecret(w, change.account, change.campaign, b)));
    const pair = hiddenPairs[change.pick % Math.max(1, hiddenPairs.length)];
    if (!pair) return false;
    const [a, b] = pair;
    const order: OrderModel = { page: a.page, first: a.id, second: b.id, changedAt: BASE + 70_000 + change.pick };
    w.orders = [...w.orders.filter((o) => !(o.first === a.id && o.second === b.id)), order];
    await insertModelOrder(c, w.pages, order);
    return true;
  }
  if (change.what === "truth") {
    // A true value the account cannot read: of an audience it is not in on a DM page it reads, or any on a DM page it
    // cannot. A real name added there leaves the page row's title as the alias every other reader reads.
    const dmPages = w.pages.flatMap((p, n) => (p.campaign === change.campaign && p.owner === null ? [n] : []));
    const page = dmPages[change.pick % Math.max(1, dmPages.length)];
    if (page === undefined) return false;
    const p = w.pages[page]!;
    const parts = (["title", "status", "class", "other_names", "location"] as const).filter((part) => partFits(p, part) && !w.truths.some((v) => v.page === page && v.part === part));
    const part = parts[change.pick % Math.max(1, parts.length)];
    if (part === undefined) return false;
    const others = othersIn(change.campaign);
    const kinds: Array<Pick<TruthModel, "audience" | "readers">> = [{ audience: "dms", readers: [] }, { audience: "party", readers: [] }, ...others.map((r) => ({ audience: "chosen" as const, readers: [r] }))];
    const truth: TruthModel = { id: randomUUID(), page, part, value: [], ...kinds[change.pick % kinds.length]!, updatedAt: BASE + 80_000 + change.pick };
    if (readsTruth(w, change.account, change.campaign, truth)) return false;
    if (part === "location") {
      // A Location only some read, naming a page the account reads or not, whose row is the value's and as hidden as it.
      const sameCampaign = w.pages.flatMap((q, i) => (q.campaign === p.campaign ? [i] : []));
      const link = locationOf(w.pages, { source: page, target: sameCampaign[change.pick % sameCampaign.length] ?? null, value: truth.id }, "title");
      truth.value = [{ link: link.handle, text: link.label! }];
      await insertModelTruth(c, w.pages, truth);
      await insertModelLink(c, w.pages, link);
      w.links.push(link);
    } else {
      truth.value = hiddenValue(part, change.pick);
      await insertModelTruth(c, w.pages, truth);
    }
    w.truths.push(truth);
    return true;
  }
  if (change.what === "stamp") {
    // A deleted secret's stamp the account cannot read moved past every other time, as a later deletion moves it, or one
    // added for the DMs or another Player on a DM page, so a page time that took it would part from the model's.
    const at = BASE + 100_000 + change.pick;
    const unread = w.stamps.filter((t) => w.pages[t.page]!.campaign >= 0 && !readsStamp(w, change.account, change.campaign, t));
    const dmPages = w.pages.flatMap((p, n) => (p.campaign === change.campaign && p.owner === null ? [n] : []));
    const readers = [null, ...othersIn(change.campaign)];
    const added = dmPages.flatMap((page) => readers.map((reader) => ({ page, reader, at }))).filter((t) => !w.stamps.some((x) => x.page === t.page && x.reader === t.reader) && !readsStamp(w, change.account, change.campaign, t));
    const options = [...unread.map((t) => ({ ...t, at })), ...added];
    const stamp = options[change.pick % Math.max(1, options.length)];
    if (!stamp) return false;
    w.stamps = [...w.stamps.filter((t) => !(t.page === stamp.page && t.reader === stamp.reader)), stamp];
    await insertModelStamp(c, w.pages, stamp);
    return true;
  }
  if (change.what === "truthValue") {
    // A true value the account cannot read rewritten with its time raised, or its time alone raised, as a write of it raises its own time and never the page's.
    const unread = w.truths.filter((v) => w.pages[v.page]!.campaign >= 0 && !readsTruth(w, change.account, change.campaign, v));
    const truth = unread[change.pick % Math.max(1, unread.length)];
    if (!truth) return false;
    // A Location's entries are its rows', so its time alone is raised.
    if (change.pick % 3 !== 0 && truth.part !== "location") truth.value = hiddenValue(truth.part, change.pick + 1);
    truth.updatedAt = BASE + 90_000 + change.pick;
    await owner.query("update page_true_values set value = $3, keys = $4, updated_at = $5 where page_id = $1 and part = $2", [w.pages[truth.page]!.id, truth.part, JSON.stringify(truth.value), truthKeys(truth), new Date(truth.updatedAt)]);
    return true;
  }
  if (change.what === "cover") {
    // A cover set, moved, described or removed on a page the account cannot read, with an image of that page's own
    // budget, whether the account reads the image or not (docs/design/m4b-covers.md, section 12's Projection row).
    const hiddenPick = hidden[change.pick % Math.max(1, hidden.length)];
    if (!hiddenPick) return false;
    const [page, index] = hiddenPick;
    const stored = w.covers.get(index);
    const ofBudget = w.images.flatMap((m, n) => (m.campaign === page.campaign && m.owner === page.owner ? [n] : []));
    if (stored && change.pick % 4 === 0) {
      await owner.query("delete from asset_uses where page_id = $1 and part = 'cover'", [page.id]);
      w.covers.delete(index);
      return true;
    }
    const image = stored && change.pick % 4 === 1 ? stored.image : ofBudget[change.pick % Math.max(1, ofBudget.length)];
    if (image === undefined) return false;
    const next: CoverModel = { image, x: (change.pick * 37) % (COVER_POINT_STEPS + 1), y: (change.pick * 91) % (COVER_POINT_STEPS + 1), description: `Hidden cover ${randomUUID().slice(0, 8)}` };
    if (stored) await owner.query("delete from asset_uses where page_id = $1 and part = 'cover'", [page.id]);
    await insertModelCover(c, w.pages, w.images, index, next);
    w.covers.set(index, next);
    return true;
  }
  const picked = hidden[change.pick % Math.max(1, hidden.length)];
  if (!picked) return false;
  const [page, index] = picked;
  const campaignId = c[page.campaign]!.id;
  /** Whether the page stays one the account cannot read once `next` applies, so the change is confined to rows it cannot read. */
  const staysHidden = (next: Partial<PageModel>) => !readable(w, change.account, change.campaign, { ...page, ...next });
  switch (change.what) {
    case "retitle":
      page.title = page.title === "a" ? "b" : "a";
      page.updatedAt += 1_000;
      await owner.query("update pages set title = $2, title_keys = $4, updated_at = $3 where id = $1", [page.id, page.title, new Date(page.updatedAt), nameKeys(page.title)]);
      return true;
    case "trash":
    case "untrash":
      // Moved there by any account, a member who reads it or not, and back out, as Restore clears who moved it. A shared page out of the
      // trash is one its readers read, so it is not a change this account cannot see.
      if (!staysHidden({ trashed: change.what === "trash" })) return false;
      page.trashed = change.what === "trash";
      page.trashedAt = BASE + 9_000;
      page.trashedBy = page.trashed ? change.pick % ACCOUNTS : null;
      await owner.query("update pages set trashed_at = case when $2 then $3::timestamptz end, trashed_by = $4 where id = $1", [
        page.id,
        page.trashed,
        new Date(page.trashedAt),
        page.trashedBy === null ? null : accounts[page.trashedBy],
      ]);
      return true;
    case "retype":
      page.type = TYPES[(TYPES.indexOf(page.type as (typeof TYPES)[number]) + 1) % TYPES.length]!;
      await owner.query("update pages set type = $2 where id = $1", [page.id, page.type]);
      return true;
    case "field":
      page.fields.other_names = ["b"];
      await owner.query("insert into page_fields (campaign_id, page_id, key, value, match_keys) values ($1, $2, 'other_names', '[\"b\"]', '{b}') on conflict (page_id, key) do update set value = excluded.value, match_keys = excluded.match_keys", [campaignId, page.id]);
      return true;
    case "delete":
      await owner.query("delete from pages where id = $1", [page.id]);
      // The cascade takes its own fields and links, and a link to it keeps its row with no target.
      w.links = w.links.filter((l) => l.source !== index).map((l) => (l.target === index ? { ...l, target: null } : l));
      // Its images' uses go with it, its cover's among them, and its secrets with their links, uses and order changes.
      for (const i of w.images) i.uses = i.uses.filter((n) => n !== index);
      w.covers.delete(index);
      w.secrets = w.secrets.filter((x) => x.page !== index);
      w.orders = w.orders.filter((o) => o.page !== index);
      w.truths = w.truths.filter((v) => v.page !== index);
      w.stamps = w.stamps.filter((t) => t.page !== index);
      page.campaign = -1;
      return true;
    case "share":
    case "readers": {
      // Another audience, or other readers, for a DM page the account still cannot read after it: as a DM's share or hide would leave it.
      if (page.owner !== null) return false;
      const others = othersIn(page.campaign);
      const options: Array<Pick<PageModel, "audience" | "readers">> =
        change.what === "share"
          ? [{ audience: "dms", readers: [] }, { audience: "party", readers: [] }, ...others.map((r) => ({ audience: "chosen" as const, readers: [r] }))]
          : others.length === 0 ? [] : [{ audience: "chosen", readers: others.filter((_, i) => ((change.pick >> i) & 1) === 1 || i === change.pick % others.length) }];
      const next = options[change.pick % Math.max(1, options.length)];
      if (!next || !staysHidden(next) || (next.audience === page.audience && next.readers.join() === page.readers.join())) return false;
      Object.assign(page, next);
      await owner.query("update pages set audience = $2, readers = $3 where id = $1", [page.id, page.audience, page.readers.map((r) => accounts[r]!).sort()]);
      return true;
    }
    case "link": {
      // A mention in the hidden page's body, its sentence marking the mention before it there, if any.
      const target = w.pages.findIndex((p) => p.campaign === page.campaign && p.id !== page.id);
      const link = labelled(w.pages, { source: index, handle: randomUUID(), target: target < 0 ? null : target, part: "body", detached: false }, "title");
      w.links.push(link);
      setSentence(w.links, link, { marked: true, marks: 1 });
      await insertModelLink(c, w.pages, link);
      await writeBody(c, w.pages, w.links, index);
      return true;
    }
    case "alias": {
      // A new alias for a page whose real name stands apart, where the account cannot read the page. The labels that name
      // it are rows of other pages, which a write that sets an alias rewrites (section 5.11) and this change leaves.
      if (!w.truths.some((v) => v.page === index && v.part === "title")) return false;
      page.title = page.title === "ab" ? "ba" : "ab";
      await owner.query("update pages set title = $2, title_keys = $3 where id = $1", [page.id, page.title, nameKeys(page.title)]);
      return true;
    }
  }
  return false;
}

/** A true value a change writes where the account cannot read it, one of a few for each part, so most rewrites change what it holds. */
function hiddenValue(part: Exclude<TruthPart, "location">, pick: number): FieldValue {
  if (part === "title") return ["c", "ca", "cb"][pick % 3]!;
  if (part === "status") return ["alive", "dead", "missing"][pick % 3]!;
  if (part === "class") return `Hidden class ${pick}`;
  return [["c"], ["ac", "b"]][pick % 2]!;
}

/** No account picked as a reader, for the examples' pages. */
const NONE = [false, false, false, false, false];

/** Two DM pages that account 0 cannot read: delete the first, then add a field and a link by the pick that found it. */
type Example = [Shape<typeof worldShape>, number[], Array<Shape<typeof changeShape>>, Array<Shape<typeof writeShape>>];

const DELETE_THEN_CHANGE: Example = [
  {
    campaigns: [
      { roles: [null, "dm", "player", null, null], archived: false },
      { roles: ["dm", null, null, null, null], archived: false },
    ],
    pages: [
      { campaign: 0, type: "person", title: "a", owner: null, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 1, status: "dead", otherNames: null },
      { campaign: 0, type: "person", title: "b", owner: null, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 2, status: null, otherNames: ["ab"] },
    ],
    links: [{ source: 1, target: 0, part: "body", detached: false }],
    images: [],
    covers: [],
    secrets: [],
    orders: [],
    stamps: [],
    truths: [],
    mentions: [],
    words: [],
  },
  [0],
  [
    { account: 0, campaign: 0, pick: 0, what: "delete" },
    { account: 0, campaign: 0, pick: 0, what: "field" },
    { account: 0, campaign: 0, pick: 0, what: "link" },
  ],
  [],
];

/** A DM page linked from a trashed DM page, from itself, by a detached link and from a Player's page, each of which Linked from leaves out, and by Other names the menu finds. */
const LINKED_FROM_EXAMPLE: Example = [
  {
    campaigns: [
      { roles: ["dm", "player", null, null, null], archived: false },
      { roles: [null, null, null, null, null], archived: false },
    ],
    pages: [
      { campaign: 0, type: "person", title: "a", owner: null, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 1, status: "dead", otherNames: ["ba"] },
      { campaign: 0, type: "person", title: "b", owner: null, audience: "dms", readers: NONE, trashed: true, trashedAt: 0, trashedBy: 0, updatedAt: 2, status: null, otherNames: null },
      { campaign: 0, type: "place", title: "ab", owner: null, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 3, status: null, otherNames: null },
      { campaign: 0, type: "person", title: "bb", owner: 1, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 4, status: null, otherNames: null },
    ],
    links: [
      { source: 1, target: 0, part: "body", detached: false },
      { source: 0, target: 0, part: "body", detached: false },
      { source: 2, target: 0, part: "body", detached: true },
      { source: 2, target: 0, part: "location", detached: false },
      { source: 3, target: 0, part: "body", detached: false },
    ],
    images: [],
    covers: [],
    secrets: [],
    orders: [],
    stamps: [],
    truths: [],
    mentions: [],
    words: [],
  },
  [],
  [{ account: 0, campaign: 0, pick: 0, what: "link" }],
  [],
];

/**
 * Location links its writer cannot read: a DM page's to a Player's place,
 * a Player's page's to a DM place and a dead one, each kept by its handle,
 * then a place in the trash put in the DM page's Location in place of its
 * link, and a detached entry and a place the Player cannot read refused.
 */
const KEPT_EXAMPLE: Example = [
  {
    campaigns: [
      { roles: ["dm", "player", null, null, null], archived: false },
      { roles: [null, null, null, null, null], archived: false },
    ],
    pages: [
      { campaign: 0, type: "person", title: "a", owner: null, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 1, status: null, otherNames: null },
      { campaign: 0, type: "place", title: "b", owner: 1, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 2, status: null, otherNames: null },
      { campaign: 0, type: "place", title: "ab", owner: null, audience: "dms", readers: NONE, trashed: true, trashedAt: 0, trashedBy: 0, updatedAt: 3, status: null, otherNames: null },
      { campaign: 0, type: "character", title: "bb", owner: 1, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 4, status: null, otherNames: null },
      { campaign: 0, type: "person", title: "ba", owner: 1, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 5, status: null, otherNames: null },
      { campaign: 0, type: "character", title: "aa", owner: null, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 6, status: null, otherNames: null },
    ],
    links: [
      { source: 0, target: 1, part: "location", detached: false },
      { source: 3, target: 2, part: "location", detached: false },
      { source: 4, target: null, part: "location", detached: false },
      { source: 5, target: 2, part: "location", detached: true },
    ],
    images: [],
    covers: [],
    secrets: [],
    orders: [],
    stamps: [],
    truths: [],
    mentions: [],
    words: [],
  },
  [],
  [{ account: 0, campaign: 0, pick: 1, what: "retitle" }],
  [
    { account: 0, page: 0, keep: [true], add: null },
    { account: 1, page: 3, keep: [true], add: null },
    { account: 1, page: 4, keep: [true], add: null },
    { account: 0, page: 5, keep: [true], add: null },
    { account: 1, page: 4, keep: [false], add: 2 },
    { account: 0, page: 0, keep: [false], add: 2 },
  ],
];

/**
 * The trash: two DM pages moved there at one time, by a DM and by an account
 * that is no member, and a Player's own page, by the Player, with a change
 * that moves the other campaign's page in and out of it.
 */
const TRASH_EXAMPLE: Example = [
  {
    campaigns: [
      { roles: ["dm", "player", null, "dm", null], archived: false },
      { roles: ["dm", null, null, null, null], archived: true },
    ],
    pages: [
      { campaign: 0, type: "person", title: "a", owner: null, audience: "dms", readers: NONE, trashed: true, trashedAt: 1, trashedBy: 3, updatedAt: 1, status: null, otherNames: null },
      { campaign: 0, type: "place", title: "b", owner: null, audience: "dms", readers: NONE, trashed: true, trashedAt: 1, trashedBy: 2, updatedAt: 2, status: null, otherNames: null },
      { campaign: 0, type: "person", title: "ab", owner: 1, audience: "dms", readers: NONE, trashed: true, trashedAt: 2, trashedBy: 1, updatedAt: 3, status: "dead", otherNames: null },
      { campaign: 1, type: "person", title: "ba", owner: null, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 4, status: null, otherNames: null },
    ],
    links: [{ source: 0, target: 1, part: "body", detached: false }],
    images: [],
    covers: [],
    secrets: [],
    orders: [],
    stamps: [],
    truths: [],
    mentions: [],
    words: [],
  },
  [2],
  [
    { account: 1, campaign: 1, pick: 3, what: "trash" },
    { account: 1, campaign: 1, pick: 0, what: "untrash" },
  ],
  [],
];

/**
 * Pages shared with the party, with Player 1 alone and with the party in the trash, linking each other, a page only the DMs read and
 * Player 2's own page, read by every role, then shared, given readers and taken out of the trash where Player 2 or the Viewer cannot see.
 * Images of both budgets, used by a shared page, the DMs' page and Player 2's own, one unused, and one of the other campaign, then an
 * image and a use where Player 2, Player 1 and the DM cannot see them.
 */
const SHARED_EXAMPLE: Example = [
  {
    campaigns: [
      { roles: ["dm", "player", "player", "viewer", null], archived: false },
      { roles: ["dm", null, "player", null, null], archived: false },
    ],
    pages: [
      { campaign: 0, type: "place", title: "a", owner: null, audience: "party", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 1, status: null, otherNames: ["b"] },
      { campaign: 0, type: "person", title: "b", owner: null, audience: "chosen", readers: [false, true, false, false, false], trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 2, status: "dead", otherNames: null },
      { campaign: 0, type: "person", title: "ab", owner: null, audience: "party", readers: NONE, trashed: true, trashedAt: 1, trashedBy: 0, updatedAt: 3, status: null, otherNames: null },
      { campaign: 0, type: "character", title: "ba", owner: null, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 4, status: null, otherNames: null },
      { campaign: 0, type: "person", title: "aa", owner: 2, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 5, status: null, otherNames: null },
      { campaign: 1, type: "place", title: "bb", owner: null, audience: "party", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 6, status: null, otherNames: null },
    ],
    links: [
      { source: 0, target: 1, part: "body", detached: false },
      { source: 0, target: 3, part: "body", detached: false },
      { source: 0, target: 4, part: "body", detached: false },
      { source: 1, target: 0, part: "location", detached: false },
      { source: 2, target: 0, part: "body", detached: false },
    ],
    images: [
      { campaign: 0, owner: null, uses: [0, 1] },
      { campaign: 0, owner: 2, uses: [0] },
      { campaign: 0, owner: null, uses: [] },
      { campaign: 1, owner: null, uses: [0] },
    ],
    covers: [],
    secrets: [],
    orders: [],
    stamps: [],
    truths: [],
    mentions: [],
    words: [],
  },
  [1],
  [
    { account: 2, campaign: 0, pick: 0, what: "share" },
    { account: 2, campaign: 0, pick: 1, what: "readers" },
    { account: 2, campaign: 0, pick: 2, what: "untrash" },
    { account: 3, campaign: 0, pick: 1, what: "share" },
    { account: 2, campaign: 0, pick: 1, what: "image" },
    { account: 1, campaign: 0, pick: 0, what: "use" },
    { account: 0, campaign: 0, pick: 3, what: "image" },
  ],
  [{ account: 1, page: 1, keep: [true], add: null }],
];

/**
 * Covers (docs/design/m4b-covers.md, sections 1 and 5.2): the party page's
 * cover of an image its body also uses, the chosen page's of an image only
 * its cover uses, the DMs' page's, the trashed party page's and Player 2's
 * own page's, decorative, and the other campaign's, all linked from the
 * party page, so the link map, Linked from and every list carry them to
 * exactly the page's readers. Then covers set, moved, described and removed
 * where Player 2, Player 1 and the Viewer cannot see them.
 */
const COVER_EXAMPLE: Example = [
  {
    campaigns: [
      { roles: ["dm", "player", "player", "viewer", null], archived: false },
      { roles: ["dm", null, "player", null, null], archived: false },
    ],
    pages: [
      { campaign: 0, type: "place", title: "a", owner: null, audience: "party", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 1, status: null, otherNames: ["b"] },
      { campaign: 0, type: "person", title: "b", owner: null, audience: "chosen", readers: [false, true, false, false, false], trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 2, status: "dead", otherNames: null },
      { campaign: 0, type: "person", title: "ab", owner: null, audience: "party", readers: NONE, trashed: true, trashedAt: 1, trashedBy: 0, updatedAt: 3, status: null, otherNames: null },
      { campaign: 0, type: "character", title: "ba", owner: null, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 4, status: null, otherNames: null },
      { campaign: 0, type: "person", title: "aa", owner: 2, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 5, status: null, otherNames: null },
      { campaign: 1, type: "place", title: "bb", owner: null, audience: "party", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 6, status: null, otherNames: null },
      { campaign: 0, type: "place", title: "b", owner: null, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 7, status: null, otherNames: null },
    ],
    links: [
      { source: 0, target: 1, part: "body", detached: false },
      { source: 0, target: 3, part: "body", detached: false },
      { source: 0, target: 4, part: "body", detached: false },
      { source: 1, target: 0, part: "location", detached: false },
      { source: 2, target: 0, part: "body", detached: false },
      { source: 3, target: 0, part: "body", detached: false },
    ],
    images: [
      { campaign: 0, owner: null, uses: [0] },
      { campaign: 0, owner: null, uses: [] },
      { campaign: 0, owner: 2, uses: [] },
      { campaign: 1, owner: null, uses: [] },
      { campaign: 0, owner: null, uses: [] },
    ],
    covers: [
      { page: 0, image: 0, x: 1_000, y: 9_000, described: true },
      { page: 1, image: 1, x: 0, y: 10_000, described: true },
      { page: 2, image: 0, x: 5_000, y: 5_000, described: false },
      { page: 3, image: 2, x: 1, y: 2, described: true },
      { page: 4, image: 0, x: 7_777, y: 3_333, described: false },
      { page: 5, image: 0, x: 2_500, y: 7_500, described: true },
    ],
    secrets: [],
    orders: [],
    stamps: [],
    truths: [
      // Two covered pages under an alias, one whose real name Player 1 reads.
      { page: 0, part: "title", name: "c", names: ["c"], status: "alive", audience: "dms", readers: NONE, updatedAt: 8 },
      { page: 1, part: "title", name: "cb", names: ["c"], status: "alive", audience: "chosen", readers: [false, true, false, false, false], updatedAt: 9 },
    ],
    mentions: [],
    words: [],
  },
  [0, 3],
  [
    { account: 2, campaign: 0, pick: 4, what: "cover" },
    { account: 2, campaign: 0, pick: 1, what: "cover" },
    { account: 1, campaign: 0, pick: 5, what: "cover" },
    { account: 3, campaign: 0, pick: 2, what: "cover" },
    { account: 2, campaign: 0, pick: 3, what: "delete" },
  ],
  [],
];

/**
 * Secrets (docs/design/m4-audiences.md, section 5.9): on the party page, one only the DMs read, one the party reads and
 * one chosen for Player 1, at one index, with an order change between the party's and Player 1's and a link and an
 * image inside Player 1's, and one on the DMs' page, the newest of all. Every role reads its own, and its page time
 * moves only for what it reads, the party page's by deleted secrets' stamps too: the DMs' and Player 1's, newer than
 * every secret there. Then a secret, a rewrite, an image, an order change and a stamp where Player 2 or the Viewer
 * cannot read them (M4C2-SEC-05).
 */
const SECRETS_EXAMPLE: Example = [
  {
    campaigns: [
      { roles: ["dm", "player", "player", "viewer", null], archived: false },
      { roles: ["dm", null, null, null, null], archived: false },
    ],
    pages: [
      { campaign: 0, type: "person", title: "a", owner: null, audience: "party", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 1, status: null, otherNames: null },
      { campaign: 0, type: "person", title: "b", owner: null, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 2, status: null, otherNames: null },
      { campaign: 0, type: "place", title: "ab", owner: null, audience: "party", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 3, status: null, otherNames: null },
    ],
    links: [],
    images: [{ campaign: 0, owner: null, uses: [] }],
    covers: [],
    secrets: [
      { page: 0, audience: "dms", readers: NONE, at: 1, updatedAt: 20, link: null, image: null },
      { page: 0, audience: "party", readers: NONE, at: 1, updatedAt: 5, link: null, image: null },
      { page: 0, audience: "chosen", readers: [false, true, false, false, false], at: 1, updatedAt: 6, link: 2, image: 0 },
      { page: 1, audience: "dms", readers: NONE, at: 0, updatedAt: 30, link: 0, image: null },
    ],
    orders: [{ secret: 1, other: 2, changedAt: 9 }],
    truths: [],
    mentions: [],
    words: [],
    stamps: [
      { page: 0, reader: null, at: 24 },
      { page: 0, reader: 1, at: 22 },
    ],
  },
  [0],
  [
    { account: 2, campaign: 0, pick: 0, what: "secret" },
    { account: 2, campaign: 0, pick: 1, what: "secretText" },
    { account: 3, campaign: 0, pick: 0, what: "secretImage" },
    { account: 2, campaign: 0, pick: 0, what: "order" },
    { account: 2, campaign: 0, pick: 0, what: "stamp" },
    { account: 3, campaign: 0, pick: 1, what: "stamp" },
  ],
  [],
];

/**
 * Names (docs/design/m4-audiences.md, sections 5.10 and 5.11): a party page whose real name only Player 1 reads, its
 * death only the DMs and a true Other name only Player 2, a place whose real name only Player 2 reads, a DM page with a
 * real name and a Class the party would read but cannot read the page, a party character whose real name everyone
 * reads and whose Class only Player 1 does, and a party page in the trash whose real name only the DMs read. The place
 * names the others in its body, by their titles, by a title from before a retitle and by a typed page link, with
 * marked and unmarked sentences, and in two secrets, and Player 2's page names the first in its Location by its Other
 * name. A DM then puts the place in that Location, by its alias, and a true value is added, stamped, rewritten, an
 * alias changed and a link made where Player 1, Player 2 or the Viewer cannot read them.
 */
const NAMES_EXAMPLE: Example = [
  {
    campaigns: [
      { roles: ["dm", "player", "player", "viewer", null], archived: false },
      { roles: ["dm", null, null, null, null], archived: false },
    ],
    pages: [
      { campaign: 0, type: "person", title: "ab", owner: null, audience: "party", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 1, status: "alive", otherNames: ["ba"] },
      { campaign: 0, type: "place", title: "b", owner: null, audience: "party", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 2, status: null, otherNames: null },
      { campaign: 0, type: "character", title: "bb", owner: null, audience: "dms", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 3, status: null, otherNames: null },
      { campaign: 0, type: "person", title: "ba", owner: null, audience: "chosen", readers: [false, false, true, false, false], trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 4, status: null, otherNames: null },
      { campaign: 0, type: "character", title: "a", owner: null, audience: "party", readers: NONE, trashed: false, trashedAt: 0, trashedBy: null, updatedAt: 5, status: null, otherNames: null },
      { campaign: 0, type: "person", title: "aa", owner: null, audience: "party", readers: NONE, trashed: true, trashedAt: 1, trashedBy: 0, updatedAt: 6, status: null, otherNames: null },
    ],
    links: [
      { source: 1, target: 0, part: "body", detached: false },
      { source: 1, target: 2, part: "body", detached: false },
      { source: 1, target: 4, part: "body", detached: false },
      { source: 3, target: 0, part: "location", detached: false },
      { source: 3, target: 2, part: "body", detached: false },
      { source: 1, target: 5, part: "body", detached: false },
      { source: 4, target: 0, part: "body", detached: false },
    ],
    images: [],
    covers: [],
    secrets: [
      { page: 1, audience: "party", readers: NONE, at: 1, updatedAt: 10, link: 0, image: null },
      { page: 1, audience: "chosen", readers: [false, true, false, false, false], at: 0, updatedAt: 11, link: 2, image: null },
    ],
    orders: [],
    stamps: [],
    mentions: [],
    truths: [
      { page: 0, part: "title", name: "ca", names: ["c"], status: "alive", audience: "chosen", readers: [false, true, false, false, false], updatedAt: 25 },
      { page: 0, part: "status", name: "c", names: ["c"], status: "dead", audience: "dms", readers: NONE, updatedAt: 3 },
      { page: 0, part: "other_names", name: "c", names: ["cb"], status: "alive", audience: "chosen", readers: [false, false, true, false, false], updatedAt: 4 },
      { page: 1, part: "title", name: "cb", names: ["c"], status: "alive", audience: "chosen", readers: [false, false, true, false, false], updatedAt: 7 },
      { page: 2, part: "title", name: "c", names: ["c"], status: "alive", audience: "dms", readers: NONE, updatedAt: 5 },
      { page: 2, part: "class", name: "b", names: ["c"], status: "alive", audience: "party", readers: NONE, updatedAt: 6 },
      { page: 4, part: "title", name: "cc", names: ["c"], status: "alive", audience: "party", readers: NONE, updatedAt: 26 },
      { page: 4, part: "class", name: "a", names: ["c"], status: "alive", audience: "chosen", readers: [false, true, false, false, false], updatedAt: 8 },
      { page: 5, part: "title", name: "ac", names: ["c"], status: "alive", audience: "dms", readers: NONE, updatedAt: 9 },
      // A Location only the DMs read beside the page-wide one the write below replaces, both naming the place, and one
      // a chosen Player reads, each with a row of its own (M4C3-OPUS-9).
      { page: 3, part: "location", name: "c", names: ["c"], status: "alive", audience: "dms", readers: NONE, updatedAt: 8 },
      { page: 4, part: "location", name: "c", names: ["c"], status: "alive", audience: "chosen", readers: [false, true, false, false, false], updatedAt: 15 },
    ],
    words: [
      { label: "title", marked: true, marks: 2 },
      { label: "stale", marked: true, marks: 1 },
      { label: "typed", marked: true, marks: 2 },
      { label: "name", marked: false, marks: 0 },
      { label: "title", marked: true, marks: 0 },
      { label: "title", marked: false, marks: 1 },
    ],
  },
  [0, 4],
  [
    { account: 3, campaign: 0, pick: 2, what: "truth" },
    { account: 2, campaign: 0, pick: 0, what: "truthValue" },
    { account: 1, campaign: 0, pick: 1, what: "truthValue" },
    { account: 3, campaign: 0, pick: 0, what: "alias" },
    { account: 1, campaign: 0, pick: 0, what: "link" },
  ],
  [{ account: 0, page: 3, keep: [false], add: 1 }],
];

test("every output of the projection equals the model's for every account in every scope, after Location writes that keep links by handle, and changes to rows an account cannot read change none of its answers", async () => {
  await fc.assert(
    fc.asyncProperty(worldShape, fc.array(fc.nat(), { maxLength: 2 }), fc.array(changeShape, { minLength: 1, maxLength: 3 }), fc.array(writeShape, { maxLength: 3 }), async (shape, cursorPicks, changes, writes) => {
      const w = await seedWorld(shape);
      // Cursors from any page, readable or not, the other campaign's included, and one that is no page's.
      const cursors = [...cursorPicks.map((n) => w.pages[n % w.pages.length]!.id), randomUUIDFixed];
      const ids = () => [...w.pages.map((p) => p.id), randomUUIDFixed];
      for (let account = 0; account < ACCOUNTS; account++) {
        for (let campaign = 0; campaign < 2; campaign++) {
          const { got, want } = await answers(w, account, campaign, cursors, ids());
          assert.deepEqual(got, want, `account ${account} in campaign ${campaign}`);
        }
      }
      // A DM of each campaign previews each Player there and the party. One DM is enough: the viewer functions read only that the actor is one.
      for (let campaign = 0; campaign < 2; campaign++) {
        const roles = w.campaigns[campaign]!.roles;
        const dm = roles.indexOf("dm");
        if (dm < 0) continue;
        for (const as of [...roles.flatMap((r, i) => (r === "player" ? [i] : [])), "party" as const]) {
          const { got, want } = await answers(w, dm, campaign, cursors, ids(), as);
          assert.deepEqual(got, want, `account ${dm} in campaign ${campaign} previewing ${as}`);
        }
      }
      for (const [n, write] of writes.entries()) await writeLocation(w, write, n);
      if (writes.length > 0) {
        for (let account = 0; account < ACCOUNTS; account++) {
          for (let campaign = 0; campaign < 2; campaign++) {
            const { got, want } = await answers(w, account, campaign, cursors, ids());
            assert.deepEqual(got, want, `account ${account} in campaign ${campaign} after the Location writes`);
          }
        }
      }
      for (const change of changes) {
        const asked = ids();
        const before = await answers(w, change.account, change.campaign, cursors, asked);
        if (!(await changeUnreadable(w, change))) continue;
        const after = await answers(w, change.account, change.campaign, cursors, asked);
        assert.deepEqual(after.got, before.got, `a ${change.what} hidden from account ${change.account} changed its answers`);
        const now = await answers(w, change.account, change.campaign, cursors, ids());
        assert.deepEqual(now.got, now.want, `account ${change.account} after a ${change.what}`);
      }
    }),
    { seed, numRuns: runs ?? 25, examples: [DELETE_THEN_CHANGE, LINKED_FROM_EXAMPLE, KEPT_EXAMPLE, TRASH_EXAMPLE, SHARED_EXAMPLE, COVER_EXAMPLE, SECRETS_EXAMPLE, NAMES_EXAMPLE] },
  );
});
