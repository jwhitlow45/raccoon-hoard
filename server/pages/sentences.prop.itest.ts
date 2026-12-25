import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { checkDocument } from "#shared/editor/check.ts";
import { SENTENCE_MAX, SENTENCE_MAX_BYTES } from "#shared/pages.ts";
import { PAGE_TYPES, type PageType } from "#shared/pageTypes.ts";
import { changeAudience } from "../audiences/audiences.ts";
import { HttpError } from "../auth/http.ts";
import type { SlowLimits } from "../auth/ratelimit.ts";
import { withScope } from "../campaigns/scope.ts";
import { FreeDisk } from "../disk.ts";
import { asShown } from "../fixtures/asShown.ts";
import { insertAccount, insertPage, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { saveBody } from "./body.ts";
import { setProperties, type PageDeps } from "./pages.ts";
import { projectProperties } from "./project.ts";
import { bodySentences, fieldSentences, marksText } from "./sentences.ts";

/**
 * A page's link sentences over random writes (docs/design/m4-audiences.md,
 * As built of milestone 4c's commit 4's review fixes, M4C4-ASTRA-02,
 * M4C4-OPUS-4): a page with a public body, secrets and pages fields, both
 * page-wide and only the DMs', each holding mentions in long sentences,
 * takes saves that change one source's text, reveals and hides of its
 * secrets and values to the party, to Bree, to Corin and back, field
 * writes and deletions, and an alias on a page it links, each through its
 * own server function as the app's role. After every step:
 *
 * - **A row's stored sentence is its own source's**: each attached row's sentence, place and marks equal what its own source's stored text alone gives, the public body, the secret its row names, or the value its row names, never another part's and never cut for another row.
 * - **Each mark places a whole mention**: every mark of a row, its sentence cut or not, places the whole stored text of the mention it names, clear of the row's own words (M4C4-SOL-05).
 * - **Nothing else moves it**: a row whose own source's text the step left as it was keeps its sentence, whatever other rows' text or any audience did.
 * - **Each fits its own bounds**: 300 code points and 256 bytes, and the page counts its rows as `hoard_page_bytes()` does.
 */

const { seed, runs } = runSettings(process.env);

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;
let dm: string;
let bree: string;
let corin: string;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  app = testPool({ connectionString: db.url, max: 2 });
  dm = await insertAccount(owner, { displayName: "DM" });
  bree = await insertAccount(owner, { displayName: "Bree" });
  corin = await insertAccount(owner, { displayName: "Corin" });
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

const DEPS: PageDeps = {
  limits: null as unknown as SlowLimits,
  config: { PAGES_PER_CAMPAIGN: 100, PAGES_PER_PLAYER: 100, NEW_PAGES_PER_DAY: 500, PAGE_BYTES_DMS: 268_435_456, PAGE_BYTES_PER_PLAYER: 2_097_152 },
  disk: new FreeDisk(undefined, async () => ({ bavail: 1n << 40n, bsize: 1n })),
};

type Node = { type: string; attrs?: Record<string, unknown>; content?: Node[]; text?: string };

/** Words around a mention: some short, some long enough that the sentence is cut, some in four-byte characters. */
const WORDS = ["Met", "the keeper at the docks.", "word ".repeat(40), "\u{10400}".repeat(50), "東京の港で", "Then Dr. Vell said so!"] as const;
const AUDIENCES = ["dms", "party", "bree", "corin"] as const;

const stepShape = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("text" as const), source: fc.nat({ max: 2 }), before: fc.nat({ max: WORDS.length - 1 }), after: fc.nat({ max: WORDS.length - 1 }), mention: fc.nat({ max: 3 }) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("audience" as const), item: fc.constantFrom("secret 0", "secret 1", "location", "factions"), to: fc.constantFrom(...AUDIENCES) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("field" as const), key: fc.constantFrom("location", "factions"), narrow: fc.boolean(), to: fc.option(fc.nat({ max: 3 }), { nil: null }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("alias" as const), target: fc.nat({ max: 3 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("save" as const) }) },
);
type Step = typeof stepShape extends fc.Arbitrary<infer S> ? S : never;

/** A row as stored, with its own source's key: `body`, `body <secret>`, `<part>` or `<part> <value>`. */
type StoredRow = { id: string; source: string; stored: string };

test("every link row's sentence is its own source's alone, through saves, reveals, hides, field writes and a hidden name's rewrite", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(stepShape, { minLength: 3, maxLength: 12 }), async (steps: Step[]) => {
      const campaign = randomUUID();
      await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Sentences', $2)", [campaign, dm]);
      for (const [who, role] of [
        [dm, "dm"],
        [bree, "player"],
        [corin, "player"],
      ] as const) {
        await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [campaign, who, role]);
      }
      const scope = { account: dm, campaign };
      const targets: Array<{ id: string; title: string }> = [];
      for (let i = 0; i < 4; i++) {
        const title = `Target ${i} ${"of the long harbor road".repeat(i % 2)}`.trim().slice(0, 80);
        targets.push({ id: await insertPage(owner, { campaign, audience: "party", type: i < 2 ? "place" : "faction", title }), title });
      }
      const page = await insertPage(owner, { campaign, audience: "party", type: "person", title: "The page", body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Start." }] }] } });
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where campaign_id = $1", [campaign]);
      // Each source holds four paragraphs of its own words, so a step can change one source's text, each with two mentions,
      // so a sentence, cut or whole, holds another mention whole or split for its marks (M4C4-SOL-05).
      const secrets = [randomUUID(), randomUUID()];
      const handles = [0, 1, 2].map(() => [0, 1, 2, 3].map(() => randomUUID()));
      const seconds = [0, 1, 2].map(() => [0, 1, 2, 3].map(() => randomUUID()));
      const words = [0, 1, 2].map(() => [0, 1, 2, 3].map((i) => [i % WORDS.length, (i + 2) % WORDS.length]));
      const paragraphs = (source: number): Node[] =>
        handles[source]!.map((h, i) => ({
          type: "paragraph",
          content: [
            { type: "text", text: `${WORDS[words[source]![i]![0]!]} ` },
            { type: "pageMention", attrs: { link: h, text: targets[i % 2]!.title } },
            { type: "text", text: ` ${WORDS[words[source]![i]![1]!]} ` },
            { type: "pageMention", attrs: { link: seconds[source]![i]!, text: targets[(i + 1) % 2]!.title } },
            { type: "text", text: ` ${WORDS[words[source]![i]![0]!]}` },
          ],
        }));
      const doc = () => ({ type: "doc", content: [...paragraphs(0), { type: "secret", attrs: { id: secrets[0] }, content: paragraphs(1) }, { type: "secret", attrs: { id: secrets[1] }, content: paragraphs(2) }] });
      let newLinks: Record<string, string> = Object.fromEntries([
        ...handles.flatMap((hs) => hs.map((h, i): [string, string] => [h, targets[i % 2]!.id])),
        ...seconds.flatMap((hs) => hs.map((h, i): [string, string] => [h, targets[(i + 1) % 2]!.id])),
      ]);
      const save = async () => {
        const checked = checkDocument(doc());
        assert.ok(checked.ok);
        const rev = (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [page])).rows[0]!.body_rev;
        await withScope(app, scope, (tx) => saveBody(tx, DEPS, scope, page, { baseRev: rev, saveId: randomUUID(), body: checked.body, secrets: checked.secrets, newLinks, deleted: [] }));
        newLinks = {};
      };
      await save();
      let last = await invariants(page);
      for (const step of steps) {
        if (step.kind === "text") {
          words[step.source]![step.mention] = [step.before, step.after];
          await save();
        } else if (step.kind === "save") {
          await save();
        } else if (step.kind === "audience") {
          const [kind, n] = step.item.split(" ");
          const item = kind === "secret" ? { kind: "secret" as const, id: secrets[Number(n)]! } : { kind: "field" as const, key: kind! };
          const audience = step.to === "bree" || step.to === "corin" ? "chosen" : step.to;
          const readers = step.to === "bree" ? [bree] : step.to === "corin" ? [corin] : [];
          try {
            await withScope(app, scope, async (tx) => changeAudience(tx, DEPS, scope, page, asShown((await projectProperties(tx, campaign, page))?.properties ?? null, { audience, readers, item })));
          } catch (err) {
            // A value the page does not hold now has no audience to change.
            if (!(err instanceof HttpError && err.status === 404)) throw err;
          }
        } else if (step.kind === "field") {
          const pick = step.to === null ? null : targets.filter((t, i) => (step.key === "location" ? i < 2 : i >= 2))[step.to % 2]!;
          const value = pick === null ? null : [{ pageId: pick.id }];
          const input = step.narrow ? { trueValues: { [step.key]: value } } : { fields: { [step.key]: value } };
          await withScope(app, scope, (tx) => setProperties(tx, DEPS, scope, page, input));
        } else {
          const target = targets[step.target]!;
          await withScope(app, scope, (tx) => setProperties(tx, DEPS, scope, target.id, { alias: `Alias ${randomUUID().slice(0, 6)}` }, { hide: true }));
        }
        const now = await invariants(page);
        // A row whose own source's text stayed keeps its sentence, whatever the step did to other rows or to audiences.
        for (const row of now.rows) {
          const was = last.rows.find((r) => r.id === row.id);
          if (was !== undefined && was.source === row.source && last.texts.get(row.source) === now.texts.get(row.source)) assert.equal(row.stored, was.stored, `${row.source}'s row kept its sentence`);
        }
        last = now;
      }
    }),
    { seed, numRuns: runs ?? 25 },
  );
});

/** What each source holds as stored, by its key, and each attached row's sentence with its source, read as the owner. */
async function invariants(page: string): Promise<{ rows: StoredRow[]; texts: Map<string, string> }> {
  const p = (await owner.query<{ type: PageType; body: unknown; ok: boolean }>("select type, body, text_bytes = hoard_page_bytes(id) as ok from pages where id = $1", [page])).rows[0]!;
  assert.equal(p.ok, true, "text_bytes counts the page");
  const secrets = (await owner.query<{ id: string; body: unknown }>("select id, body from page_secrets where page_id = $1", [page])).rows;
  const fields = (await owner.query<{ key: string; value: unknown }>("select key, value from page_fields where page_id = $1", [page])).rows;
  const truths = (await owner.query<{ id: string; part: string; value: unknown }>("select id, part, value from page_true_values where page_id = $1", [page])).rows;
  const texts = new Map<string, string>([["body", JSON.stringify(p.body)], ...secrets.map((s): [string, string] => [`body ${s.id}`, JSON.stringify(s.body)])]);
  for (const f of fields) texts.set(f.key, JSON.stringify(f.value));
  for (const t of truths) texts.set(`${t.part} ${t.id}`, JSON.stringify(t.value));
  // What each source alone gives each of its links, by the source's key and the handle.
  const own = new Map<string, string>();
  const sentence = (s: { sentence: string; at: number; len: number }, marks: Parameters<typeof marksText>[0]) => JSON.stringify([s.sentence, s.at, s.len, marks.length === 0 ? "[]" : marksText(marks)]);
  for (const [key, docOf] of [["body", p.body], ...secrets.map((s): [string, unknown] => [`body ${s.id}`, s.body])] as Array<[string, unknown]>) {
    for (const l of bodySentences(docOf)) if (!own.has(`${key} ${l.handle}`)) own.set(`${key} ${l.handle}`, sentence(l.full, l.marks));
  }
  for (const field of PAGE_TYPES[p.type].fields) {
    if (field.kind !== "pages") continue;
    const lists: Array<[string, unknown]> = [[field.key, fields.find((f) => f.key === field.key)?.value], ...truths.filter((t) => t.part === field.key).map((t): [string, unknown] => [`${field.key} ${t.id}`, t.value])];
    for (const [key, value] of lists) {
      if (!Array.isArray(value)) continue;
      const entries = value as Array<{ link: string; text: string }>;
      fieldSentences(field.label, entries.map((e) => e.text), entries.map((e) => e.link)).forEach((s, i) => own.set(`${key} ${entries[i]!.link}`, sentence(s.full, s.marks)));
    }
  }
  const stored = (
    await owner.query<{ id: string; source_part: string; source_secret: string | null; source_value: string | null; sentence: string; sentence_at: number; sentence_len: number; marks: string | null }>(
      "select id, source_part, source_secret, source_value, sentence, sentence_at, sentence_len, sentence_marks::text as marks from page_links where source_page_id = $1 and detached_at is null",
      [page],
    )
  ).rows;
  // Each mention's stored texts, by handle, from the bodies and the pages fields' entries, which the marks must place.
  const mentioned = new Map<string, Set<string>>();
  const note = (handle: string, text: string) => mentioned.set(handle, (mentioned.get(handle) ?? new Set()).add(text));
  const walk = (node: unknown): void => {
    const n = node as Node | null;
    if (n === null || typeof n !== "object") return;
    if (n.type === "pageMention") note(n.attrs!.link as string, n.attrs!.text as string);
    for (const child of n.content ?? []) walk(child);
  };
  walk(p.body);
  for (const secret of secrets) walk(secret.body);
  for (const value of [...fields.map((f) => f.value), ...truths.map((t) => t.value)]) {
    if (Array.isArray(value)) for (const e of value as Array<{ link?: string; text?: string }>) if (typeof e.link === "string" && typeof e.text === "string") note(e.link, e.text);
  }
  const rows: StoredRow[] = [];
  for (const r of stored) {
    for (const [handle, at, length] of JSON.parse(r.marks ?? "[]") as Array<[string, number, number]>) {
      assert.ok(at + length <= r.sentence_at || at >= r.sentence_at + r.sentence_len, "a mark clear of the row's own words");
      assert.ok(mentioned.get(handle)?.has(r.sentence.slice(at, at + length)), `the mark of ${handle} places its whole stored text`);
    }
    const source = r.source_part === "body" ? (r.source_secret === null ? "body" : `body ${r.source_secret}`) : r.source_value === null ? r.source_part : `${r.source_part} ${r.source_value}`;
    const got = JSON.stringify([r.sentence, r.sentence_at, r.sentence_len, r.marks ?? "[]"]);
    assert.equal(got, own.get(`${source} ${r.id}`), `the row of ${source} is its own source's sentence`);
    assert.ok([...r.sentence].length <= SENTENCE_MAX && Buffer.byteLength(r.sentence) <= SENTENCE_MAX_BYTES, `${Buffer.byteLength(r.sentence)} bytes`);
    rows.push({ id: r.id, source, stored: got });
  }
  return { rows, texts };
}
