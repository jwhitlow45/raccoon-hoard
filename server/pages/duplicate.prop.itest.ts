import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { checkBody } from "#shared/editor/check.ts";
import type { SlowLimits } from "../auth/ratelimit.ts";
import { withScope } from "../campaigns/scope.ts";
import { FreeDisk } from "../disk.ts";
import { insertAccount, insertPage, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { saveBody } from "./body.ts";
import { duplicatePage } from "./duplicate.ts";
import type { PageDeps } from "./pages.ts";

/**
 * **Duplicate** against a model over random pages, bodies and fields
 * (docs/design/m4-audiences.md, section 5.6 and section 12's Duplicate
 * row, D-261206-48, OPUS-35). Each case makes a campaign with a DM, a DM
 * who was a Player and kept only-me pages, two Players and a Viewer, and
 * pages of every audience, owner and trash state. The page copied holds a
 * random body of text, mentions and page links over one or two text
 * nodes, with handles that repeat, whose rows name a page of any kind, a
 * page deleted for good, or nothing, and pages fields whose rows do the
 * same, and a body handle may be a field's. One of its writers copies it
 * through `duplicatePage()` as the app's role. Its invariants:
 *
 * - **Every handle in the copy has a row**, one for each handle and part, its body's and each pages field's, and no other row, none detached.
 * - **No handle is the source's**, and the copy's body and fields are the source's with each handle mapped one to one.
 * - **No row names a target the copier cannot read**: a row keeps its source row's target exactly when the model says the copier reads it, in the trash or not, and is dead otherwise, so a target deleted for good and one hidden read alike.
 * - **The copy starts narrow**: the DMs' for a DM page, the same owner's for an only-me page, with no readers and no history.
 * - **Its bytes and sentences are a save's**: it counts what `hoard_page_bytes()` gives it, and a save of its body as it stands changes no row and no count.
 */

const { seed, runs } = runSettings(process.env);

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;
/** A DM, a DM who was a Player, two Players and a Viewer, by place. */
let accounts: string[];
const ROLES = ["dm", "dm", "player", "player", "viewer"] as const;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  app = testPool({ connectionString: db.url });
  accounts = [];
  for (let i = 0; i < ROLES.length; i++) accounts.push(await insertAccount(owner, { displayName: `Account ${i}` }));
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

/** A disk with room, budgets past what a case writes, and a daily budget that always has a slot. */
const DEPS: PageDeps = {
  limits: { reserve: async () => null } as unknown as SlowLimits,
  config: { PAGES_PER_CAMPAIGN: 5_000, PAGES_PER_PLAYER: 100, NEW_PAGES_PER_DAY: 500, PAGE_BYTES_DMS: 268_435_456, PAGE_BYTES_PER_PLAYER: 2_097_152 },
  disk: new FreeDisk(undefined, async () => ({ bavail: 1n << 40n, bsize: 1n })),
};

/** A page of the campaign: no owner and an audience, or an only-me page of the DM who was a Player or a Player. */
const pageShape = fc.record({
  owner: fc.constantFrom<number | null>(null, null, 1, 2, 3),
  audience: fc.constantFrom("dms", "party", "chosen"),
  readers: fc.subarray([2, 3], { minLength: 1 }),
  trashed: fc.boolean(),
});

/** Where a link row points: a page by place, a page deleted for good, or no row at all. */
const rowShape = fc.oneof(fc.nat({ max: 5 }), fc.constant("gone" as const), fc.constant("none" as const));

const HANDLES = 6;
// The first half of the handles are mentions' and the rest page links', as no handle is both (M4C3-ASTRA-11).
const itemShape = fc.oneof(
  fc.record({ kind: fc.constant("text" as const), words: fc.constantFrom("Met", "the keeper.", "Then", "by the docks", "Dr. Vell said so!", "and") }),
  fc.record({ kind: fc.constant("mention" as const), handle: fc.nat({ max: HANDLES / 2 - 1 }), label: fc.constantFrom("Mira", "The Docks", "Saltmere") }),
  fc.record({ kind: fc.constant("link" as const), handle: fc.nat({ max: HANDLES / 2 - 1 }).map((h) => h + HANDLES / 2), bold: fc.boolean() }),
);

const caseShape = fc.record({
  pages: fc.array(pageShape, { minLength: 6, maxLength: 6 }),
  source: fc.record({ owner: fc.constantFrom<number | null>(null, null, 1, 2), audience: fc.constantFrom("dms", "party", "chosen"), readers: fc.subarray([2, 3], { minLength: 1 }) }),
  /** Which DM copies a DM page. */
  dm: fc.constantFrom(0, 1),
  body: fc.array(fc.array(itemShape, { maxLength: 7 }), { minLength: 1, maxLength: 4 }),
  rows: fc.array(rowShape, { minLength: HANDLES, maxLength: HANDLES }),
  location: fc.option(rowShape, { nil: undefined }),
  factions: fc.array(rowShape, { maxLength: 5 }),
  status: fc.option(fc.constantFrom("alive", "dead", "missing"), { nil: undefined }),
  /** Whether the body mentions the Location's handle, a field's dead link in the body. */
  fieldInBody: fc.boolean(),
});
type Case = typeof caseShape extends fc.Arbitrary<infer C> ? C : never;
type ModelPage = { id: string; owner: number | null; audience: string; readers: number[]; trashed: boolean };

/** R for a copier by place, with no preview (section 2). */
function reads(copier: number, p: ModelPage): boolean {
  if (p.owner !== null) return p.owner === copier;
  const role = ROLES[copier];
  if (role === "dm") return true;
  if (p.trashed) return false;
  return p.audience === "party" || (p.audience === "chosen" && role === "player" && p.readers.includes(copier));
}

/** A body with every mention of a handle under the first text a mention of it holds, in document order. */
function firstTexts(body: unknown): unknown {
  const first = new Map<string, string>();
  const find = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(find);
    if (typeof node !== "object" || node === null) return;
    const n = node as { type?: string; attrs?: { link?: string; text?: string }; content?: unknown };
    if (n.type === "pageMention" && n.attrs?.link !== undefined && !first.has(n.attrs.link)) first.set(n.attrs.link, n.attrs.text ?? "");
    find(n.content);
  };
  find(body);
  const set = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(set);
    if (typeof node !== "object" || node === null) return node;
    const n = node as { type?: string; attrs?: { link?: string; text?: string }; content?: unknown };
    if (n.type === "pageMention" && n.attrs?.link !== undefined) return { ...n, attrs: { ...n.attrs, text: first.get(n.attrs.link) } };
    return n.content === undefined ? n : { ...n, content: set(n.content) };
  };
  return set(body);
}

/** The body a case writes, in `checkBody()`'s canonical form, as a stored body is. */
function bodyOf(c: Case, handles: readonly string[], fieldHandle: string | null): unknown {
  const paragraphs = c.body.map((items) => {
    const content: unknown[] = [];
    for (const item of items) {
      if (item.kind === "text") content.push({ type: "text", text: `${item.words} ` });
      else if (item.kind === "mention") content.push({ type: "pageMention", attrs: { link: handles[item.handle]!, text: item.label } });
      else {
        // A page link over two text nodes, the second bold, which stays one link.
        const mark = { type: "pageLink", attrs: { link: handles[item.handle]! } };
        content.push({ type: "text", text: "the ", marks: [mark] });
        if (item.bold) content.push({ type: "text", text: "keeper", marks: [{ type: "bold" }, mark] });
        content.push({ type: "text", text: " " });
      }
    }
    return content.length === 0 ? { type: "paragraph" } : { type: "paragraph", content };
  });
  if (fieldHandle !== null) paragraphs.push({ type: "paragraph", content: [{ type: "pageMention", attrs: { link: fieldHandle, text: "A field's" } }] });
  const checked = checkBody({ type: "doc", content: paragraphs });
  assert.ok(checked.ok, "a case's body passes the check");
  return checked.doc;
}

/** Every handle a body holds, mentions and page links, each once, in the order the walk meets it. */
function handlesOf(body: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === "object" && v !== null) {
      const o = v as { attrs?: { link?: unknown } };
      if (typeof o.attrs?.link === "string" && !out.includes(o.attrs.link)) out.push(o.attrs.link);
      for (const [k, x] of Object.entries(o)) if (k !== "attrs") walk(x);
    }
  };
  walk(body);
  return out;
}

const renamed = (value: unknown, map: ReadonlyMap<string, string>) => JSON.parse(JSON.stringify(value), (key, v: unknown) => (key === "link" && typeof v === "string" ? (map.get(v) ?? `unmapped ${v}`) : v));

type LinkRow = { id: string; source_part: string; target_page_id: string | null; sentence: string; sentence_at: number; sentence_len: number; detached_at: Date | null };

test("every handle in a copy has a row, none is the source's, and no row names a target its copier cannot read", async () => {
  await fc.assert(
    fc.asyncProperty(caseShape, async (c) => {
      const campaign = randomUUID();
      await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Duplicate campaign', $2)", [campaign, accounts[0]]);
      for (const [i, role] of ROLES.entries()) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [campaign, accounts[i], role]);
      const model: ModelPage[] = [];
      for (const p of c.pages) {
        const page: ModelPage = { id: "", owner: p.owner, audience: p.owner === null ? p.audience : "author", readers: p.owner === null && p.audience === "chosen" ? p.readers : [], trashed: p.trashed };
        page.id = await insertPage(owner, {
          campaign,
          type: "place",
          ...(p.owner === null ? { audience: page.audience as "dms" | "party" | "chosen", ...(page.readers.length > 0 ? { readers: page.readers.map((r) => accounts[r]!) } : {}) } : { owner: accounts[p.owner] }),
          trashedAt: p.trashed ? new Date() : null,
        });
        model.push(page);
      }
      const s = c.source;
      const source = await insertPage(owner, {
        campaign,
        type: "person",
        title: "Mira Vell",
        ...(s.owner === null ? { audience: s.audience as "dms" | "party" | "chosen", ...(s.audience === "chosen" ? { readers: s.readers.map((r) => accounts[r]!) } : {}) } : { owner: accounts[s.owner] }),
      });
      const copier = s.owner ?? c.dm;
      const gone = await insertPage(owner, { campaign, type: "place" });

      // The source's rows, each pointing where its case says, and the target the copy must keep for each.
      const keeps = new Map<string, string | null>();
      const row = async (part: string, where: Case["rows"][number], handle = randomUUID()): Promise<string> => {
        if (where === "none") {
          keeps.set(`${part} ${handle}`, null);
          return handle;
        }
        const target = where === "gone" ? gone : model[where]!.id;
        await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, $4, $5, 'a stale sentence', 0, 1)", [source, handle, campaign, part, target]);
        keeps.set(`${part} ${handle}`, where !== "gone" && reads(copier, model[where]!) ? target : null);
        return handle;
      };
      const handles: string[] = [];
      for (const where of c.rows) handles.push(await row("body", where));
      const fields: Array<[string, unknown]> = [];
      let locationHandle: string | null = null;
      if (c.location !== undefined) {
        // A Location's row always exists, as a pages field's does, so "none" reads as a page deleted for good.
        locationHandle = await row("location", c.location === "none" ? "gone" : c.location);
        fields.push(["location", [{ link: locationHandle, text: "The place" }]]);
      }
      if (c.factions.length > 0) {
        const entries = [];
        for (const where of c.factions) entries.push({ link: await row("factions", where === "none" ? "gone" : where), text: "A faction" });
        fields.push(["factions", entries]);
      }
      if (c.status !== undefined) fields.push(["status", c.status]);
      for (const [key, value] of fields) await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, $3, $4)", [campaign, source, key, JSON.stringify(value)]);
      await owner.query("insert into page_fields (campaign_id, page_id, key, value, match_keys) values ($1, $2, 'other_names', '[\"Harbormaster\"]', '{harbormaster}')", [campaign, source]);
      const fieldInBody = c.fieldInBody && locationHandle !== null ? locationHandle : null;
      const body = bodyOf(c, handles, fieldInBody);
      if (fieldInBody !== null) keeps.set(`body ${fieldInBody}`, null);
      // The targets deleted for good leave their rows dead.
      await owner.query("delete from pages where id = $1", [gone]);
      await owner.query("update pages set body = $2 where id = $1", [source, JSON.stringify(body)]);
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [source]);
      const sourceHandles = new Set((await owner.query<{ id: string }>("select id from page_links where source_page_id = $1", [source])).rows.map((r) => r.id).concat(handlesOf(body)));

      const actor = { account: accounts[copier]!, campaign };
      const made = await withScope(app, actor, (tx) => duplicatePage(tx, DEPS, actor, source, { info: () => undefined }));

      const copy = (await owner.query<{ audience: string; owner_id: string | null; readers: string[]; body: unknown; text_bytes: number; counted: number }>("select audience, owner_id, readers, body, text_bytes, hoard_page_bytes(id) as counted from pages where id = $1", [made.pageId])).rows[0]!;
      assert.equal(copy.audience, s.owner === null ? "dms" : "author", "the copy starts narrow");
      assert.equal(copy.owner_id, s.owner === null ? null : accounts[s.owner]);
      assert.deepEqual(copy.readers, []);
      assert.equal((await owner.query("select 1 from reveals where page_id = $1", [made.pageId])).rowCount, 0, "no history");
      assert.equal(copy.text_bytes, copy.counted, "the copy counts its bytes");

      // The body and fields, each handle mapped one to one onto handles the source never held.
      const oldBody = handlesOf(body);
      const newBody = handlesOf(copy.body);
      assert.equal(newBody.length, oldBody.length);
      const map = new Map(oldBody.map((h, i) => [h, newBody[i]!]));
      // Each mention reads its row's label, here its handle's first stored text, as the rows were seeded with none.
      assert.deepEqual(copy.body, firstTexts(renamed(body, map)));
      const copyFields = (await owner.query<{ key: string; value: unknown; match_keys: string[] | null }>("select key, value, match_keys from page_fields where page_id = $1 order by key", [made.pageId])).rows;
      const expectedRows = new Map<string, string | null>();
      for (const [old, handle] of map) expectedRows.set(`body ${handle}`, keeps.get(`body ${old}`) ?? null);
      for (const [key, value] of [...fields, ["other_names", ["Harbormaster"]] as [string, unknown]].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        const got = copyFields.find((f) => f.key === key);
        assert.ok(got, `the field ${key}`);
        if (!Array.isArray(value) || typeof value[0] !== "object") {
          assert.deepEqual(got.value, value);
          continue;
        }
        const entries = got.value as Array<{ link: string; text: string }>;
        assert.deepEqual(
          entries.map((e) => e.text),
          (value as Array<{ text: string }>).map((e) => e.text),
        );
        (value as Array<{ link: string }>).forEach((e, i) => expectedRows.set(`${key} ${entries[i]!.link}`, keeps.get(`${key} ${e.link}`) ?? null));
      }
      assert.deepEqual(copyFields.find((f) => f.key === "other_names")?.match_keys, ["harbormaster"]);
      assert.equal(copyFields.length, fields.length + 1);
      for (const handle of [...newBody, ...[...expectedRows.keys()].map((k) => k.split(" ")[1]!)]) assert.ok(!sourceHandles.has(handle), "no handle is the source's");

      // One row for every handle and part, each target as the model keeps it, and no other row.
      const rows = (await owner.query<LinkRow>("select id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at from page_links where source_page_id = $1 order by source_part, id", [made.pageId])).rows;
      assert.deepEqual(new Map(rows.map((r) => [`${r.source_part} ${r.id}`, r.target_page_id])), expectedRows);
      assert.ok(rows.every((r) => r.detached_at === null), "no detached link");
      // Under the copier's own policies, every target a row keeps is a page they read.
      const unreadable = await withScope(app, actor, (tx) =>
        tx.query("select 1 from page_links l where l.campaign_id = $1 and l.source_page_id = $2 and l.target_page_id is not null and not exists (select 1 from pages t where t.campaign_id = l.campaign_id and t.id = l.target_page_id)", [campaign, made.pageId]),
      );
      assert.equal(unreadable.rowCount, 0, "no row names a target the copier cannot read");

      // A save of the copy's body as it stands rewrites no row, sentence or count.
      const checked = checkBody(copy.body);
      assert.ok(checked.ok);
      await withScope(app, actor, (tx) => saveBody(tx, DEPS, actor, made.pageId, { baseRev: 0, saveId: randomUUID(), body: checked.doc, secrets: [], newLinks: {}, deleted: [] }));
      const saved = (await owner.query<LinkRow>("select id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at from page_links where source_page_id = $1 order by source_part, id", [made.pageId])).rows;
      assert.deepEqual(saved, rows);
      const after = (await owner.query<{ text_bytes: number }>("select text_bytes from pages where id = $1", [made.pageId])).rows[0]!;
      assert.equal(after.text_bytes, copy.text_bytes);
    }),
    { seed, numRuns: runs ?? 60 },
  );
});
