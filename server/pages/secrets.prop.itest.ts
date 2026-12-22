import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import { yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import * as Y from "yjs";
import { runSettings } from "#core/testing/property.ts";
import { checkDocument, type BodyJson } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { spliceDocument, splitDocument } from "#shared/editor/secrets.ts";
import { HttpError } from "../auth/http.ts";
import type { SlowLimits } from "../auth/ratelimit.ts";
import { withScope } from "../campaigns/scope.ts";
import { FreeDisk } from "../disk.ts";
import { insertAccount, insertImage, insertPage, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { saveBody } from "./body.ts";
import type { PageDeps } from "./pages.ts";
import { projectPage } from "./project.ts";
import { anchorIndex, BODY_FRAGMENT } from "./secrets.ts";

/**
 * Saves with secrets over random sequences (docs/design/m4-audiences.md,
 * sections 5.9 and 6, section 12's Secrets and Saves rows): two DMs' tabs
 * each hold a document and a base revision, edit it, reload it from their
 * own read, and save it through `saveBody()` as the app's role, one after
 * the other or at once on two connections, so stale saves, conflicts and
 * saves that leave stored secrets out all happen, while the owner changes
 * secrets' audiences as the audience route does. A tab also copies a link's
 * handle between the public body and a secret, as a client that keeps it
 * may, and puts the page's image in public blocks, on both sides of
 * secrets. After every step:
 *
 * - **A secret goes only through `deleted` or its page**: the stored secrets are the model's, whose only removal is a stored save that names one.
 * - **Every anchor resolves to its `at`** in the page's Yjs state, which decodes to the stored public body.
 * - **A DM's read is the stored state**: the public body with every secret spliced back by `at` and `place`, each place unique at its index, and a document `checkDocument()` passes, so the DM's next save is not refused for it.
 * - **Links and uses follow their source**: each attached link row's secret, and each use's, is the source that holds its handle or image in that state, a handle the public body holds being the public body's however early a secret holding it too stands, and otherwise the one secret's that holds it, since no state a save leaves holds one handle in two secrets (a document that does is refused, and a kept secret's is renewed).
 * - **Order changes only between secrets at one index**, and every counted byte as `hoard_page_bytes()` gives it.
 */

const { seed, runs } = runSettings(process.env);

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;
let dms: string[];
let player: string;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  app = testPool({ connectionString: db.url, max: 4 });
  dms = [await insertAccount(owner, { displayName: "DM one" }), await insertAccount(owner, { displayName: "DM two" })];
  player = await insertAccount(owner, { displayName: "Player" });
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
type Tab = { doc: Node[]; rev: number; deleted: Set<string>; newLinks: Record<string, string> };

const paragraph = (text: string): Node => ({ type: "paragraph", content: [{ type: "text", text }] });
const tag = () => randomUUID().slice(0, 8);

const stepShape = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constant("add" as const), tab: fc.nat({ max: 1 }), at: fc.nat(), withLink: fc.boolean(), withImage: fc.boolean() }), weight: 2 },
  fc.record({ kind: fc.constant("delete" as const), tab: fc.nat({ max: 1 }), pick: fc.nat() }),
  fc.record({ kind: fc.constant("move" as const), tab: fc.nat({ max: 1 }), from: fc.nat(), to: fc.nat() }),
  fc.record({ kind: fc.constant("edit" as const), tab: fc.nat({ max: 1 }), pick: fc.nat() }),
  fc.record({ kind: fc.constant("block" as const), tab: fc.nat({ max: 1 }), at: fc.nat(), drop: fc.boolean() }),
  fc.record({ kind: fc.constant("drift" as const), tab: fc.nat({ max: 1 }), pick: fc.nat() }),
  { arbitrary: fc.record({ kind: fc.constant("image" as const), tab: fc.nat({ max: 1 }), at: fc.nat(), again: fc.nat() }), weight: 2 },
  // Weighted, so a copy of a handle between the public body and a secret meets a save in most runs.
  { arbitrary: fc.record({ kind: fc.constant("copy" as const), tab: fc.nat({ max: 1 }), pick: fc.nat(), to: fc.nat(), into: fc.boolean() }), weight: 3 },
  fc.record({ kind: fc.constant("reload" as const), tab: fc.nat({ max: 1 }) }),
  fc.record({ kind: fc.constant("save" as const), tab: fc.nat({ max: 1 }) }),
  fc.record({ kind: fc.constant("both" as const) }),
  fc.record({ kind: fc.constant("audience" as const), pick: fc.nat(), to: fc.constantFrom("dms", "party", "chosen") }),
);

type Step = typeof stepShape extends fc.Arbitrary<infer T> ? T : never;

/** What a save's answer meant for the model: stored, or refused before anything was written. */
type Outcome = "stored" | "page_changed" | "refused";

test("random saves of two tabs with secrets keep every stored secret until deleted names it, every anchor at its index, and every row with its source", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(stepShape, { minLength: 4, maxLength: 24 }), async (steps) => {
      const campaign = randomUUID();
      await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Secrets', $2)", [campaign, dms[0]]);
      for (const dm of dms) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [campaign, dm]);
      await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, player]);
      const page = await insertPage(owner, { campaign, audience: "party", body: { type: "doc", content: [paragraph("Start.")] } });
      const target = await insertPage(owner, { campaign, audience: "party", title: "Target" });
      const image = await insertImage(owner, { campaign });
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where campaign_id = $1", [campaign]);
      const scopeOf = (n: number) => ({ account: dms[n]!, campaign });
      /** The stored secrets by the model: what a stored save leaves, and nothing else removes. */
      let model = new Set<string>();
      const tabs: Tab[] = [await reload(scopeOf(0), page), await reload(scopeOf(1), page)];
      const save = async (n: number): Promise<Outcome> => {
        const tab = tabs[n]!;
        const checked = checkDocument({ type: "doc", content: tab.doc });
        if (!checked.ok) return "refused";
        const sent = new Set(checked.secrets.map((s) => s.id));
        try {
          const rev = await withScope(app, scopeOf(n), (tx) =>
            saveBody(tx, DEPS, scopeOf(n), page, { baseRev: tab.rev, saveId: randomUUID(), body: checked.body, secrets: checked.secrets, newLinks: tab.newLinks, deleted: [...tab.deleted].filter((id) => !sent.has(id)) }),
          );
          tab.rev = rev;
          return "stored";
        } catch (err) {
          if (err instanceof HttpError && err.code === "page_changed") return "page_changed";
          if (err instanceof HttpError && err.status === 400) return "refused";
          throw err;
        }
      };
      const stored = (n: number) => {
        const tab = tabs[n]!;
        const sent = new Set(tab.doc.filter((b) => b.type === "secret").map((b) => b.attrs!.id as string));
        model = new Set([...sent, ...[...model].filter((id) => !sent.has(id) && !tab.deleted.has(id))]);
        tab.deleted.clear();
        tab.newLinks = {};
      };
      for (const step of steps) {
        if (step.kind === "audience") {
          // As the audience route changes it: no time, place or anchor moves.
          const ids = [...model].sort();
          const id = ids[step.pick % Math.max(1, ids.length)];
          if (id !== undefined) await owner.query("update page_secrets set audience = $2, readers = $3 where page_id = $1 and id = $4", [page, step.to, step.to === "chosen" ? [player] : [], id]);
        } else if (step.kind === "save") {
          if ((await save(step.tab)) === "stored") stored(step.tab);
        } else if (step.kind === "both") {
          // Two saves at once on two connections: the compare-and-set lets one through at most from one base.
          const sameBase = tabs[0]!.rev === tabs[1]!.rev;
          const [x, y] = await Promise.all([save(0), save(1)]);
          if (x === "stored") stored(0);
          if (y === "stored") stored(1);
          if (sameBase) assert.ok(!(x === "stored" && y === "stored"), "two saves from one base both stored");
        } else if (step.kind === "reload") {
          tabs[step.tab] = await reload(scopeOf(step.tab), page);
        } else {
          edit(tabs[step.tab]!, step, target, image);
        }
        await invariants(campaign, page, model);
      }
    }),
    { seed, numRuns: runs ?? 40 },
  );
});

/** A DM's tab read afresh: the page as the projection gives it, its secrets spliced in. */
async function reload(scope: { account: string; campaign: string }, page: string): Promise<Tab> {
  const answer = await withScope(app, scope, (tx) => projectPage(tx, scope.campaign, page));
  assert.ok(answer && answer.bodyRev !== null);
  const doc = JSON.parse(JSON.stringify(spliceDocument(answer.body, answer.secrets))) as { content: Node[] };
  return { doc: doc.content, rev: answer.bodyRev, deleted: new Set(), newLinks: {} };
}

/** An edit to a tab's document, as the editor makes them: only **Delete secret** removes one, and it names it in `deleted`. */
function edit(tab: Tab, s: Step, target: string, image: string): void {
  const secrets = () => tab.doc.map((b, i) => [b, i] as const).filter(([b]) => b.type === "secret");
  if (s.kind === "add") {
    const blocks: Node[] = [paragraph(`Secret ${tag()}`)];
    if (s.withLink) {
      const handle = randomUUID();
      tab.newLinks[handle] = target;
      blocks.push({ type: "paragraph", content: [{ type: "pageMention", attrs: { link: handle, text: "Target" } }] });
    }
    if (s.withImage) blocks.push({ type: "image", attrs: { asset: image, alt: "" } });
    tab.doc.splice(s.at % (tab.doc.length + 1), 0, { type: "secret", attrs: { id: randomUUID() }, content: blocks });
  } else if (s.kind === "delete") {
    const all = secrets();
    const picked = all[s.pick % Math.max(1, all.length)];
    if (!picked) return;
    tab.deleted.add(picked[0].attrs!.id as string);
    tab.doc.splice(picked[1], 1);
    if (tab.doc.length === 0) tab.doc.push(paragraph("Left."));
  } else if (s.kind === "move") {
    const [node] = tab.doc.splice(s.from % tab.doc.length, 1);
    tab.doc.splice(s.to % (tab.doc.length + 1), 0, node!);
  } else if (s.kind === "edit") {
    const all = secrets();
    const picked = all[s.pick % Math.max(1, all.length)];
    if (picked) picked[0].content = [...(picked[0].content ?? []), paragraph(`More ${tag()}`)];
  } else if (s.kind === "block") {
    const publics = tab.doc.map((b, i) => [b, i] as const).filter(([b]) => b.type !== "secret");
    if (s.drop && publics.length > 1) tab.doc.splice(publics[s.at % publics.length]![1], 1);
    else tab.doc.splice(s.at % (tab.doc.length + 1), 0, paragraph(`Block ${tag()}`));
  } else if (s.kind === "drift") {
    // A stale or broken tab leaves a secret out without deleting it, as a document from before it existed would.
    const all = secrets();
    const picked = all[s.pick % Math.max(1, all.length)];
    if (picked && tab.doc.length > 1) tab.doc.splice(picked[1], 1);
  } else if (s.kind === "image") {
    // The page's one image in two public blocks, which with a secret between are two runs of the public body.
    for (const at of [s.at, s.again]) tab.doc.splice(at % (tab.doc.length + 1), 0, { type: "image", attrs: { asset: image, alt: "" } });
  } else if (s.kind === "copy") {
    // A client that copies a link keeping its handle, as an in-editor drag copy did, into a secret or a public block.
    const handles = [...new Set(tab.doc.flatMap((b) => mentionsIn(b)))];
    const handle = handles[s.pick % Math.max(1, handles.length)];
    if (handle === undefined) return;
    const copied: Node = { type: "paragraph", content: [{ type: "text", text: `Copy ${tag()} ` }, { type: "pageMention", attrs: { link: handle, text: "Target" } }] };
    const all = secrets();
    const into = all[s.to % Math.max(1, all.length)];
    if (s.into && into) into[0].content = [...(into[0].content ?? []), copied];
    else tab.doc.splice(s.to % (tab.doc.length + 1), 0, copied);
  }
}

/** The mention handles a block holds, at any depth. */
function mentionsIn(block: Node): string[] {
  const out: string[] = [];
  const stack: Node[] = [block];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.type === "pageMention") out.push(n.attrs!.link as string);
    stack.push(...(n.content ?? []));
  }
  return out;
}

/** The invariants every step must leave, read as the owner. */
async function invariants(campaign: string, page: string, model: ReadonlySet<string>): Promise<void> {
  const p = (await owner.query<{ body: BodyJson; body_ydoc: Buffer | null; ok: boolean }>("select body, body_ydoc, text_bytes = hoard_page_bytes(id) as ok from pages where id = $1", [page])).rows[0]!;
  assert.equal(p.ok, true, "text_bytes counts the page");
  const secrets = (await owner.query<{ id: string; at: number; place: number; anchor: Buffer; body: BodyJson; audience: string; readers: string[] }>("select id, at, place, anchor, body, audience, readers from page_secrets where page_id = $1 order by at, place", [page])).rows;
  assert.deepEqual(new Set(secrets.map((s) => s.id)), model, "a secret goes only through deleted");
  const blocks = (p.body.content ?? []).length;
  const places = new Set(secrets.map((s) => `${s.at} ${s.place}`));
  assert.equal(places.size, secrets.length, "one secret at each place");
  for (const s of secrets) assert.ok(s.at <= blocks, "at most the body's length");
  if (secrets.length > 0) {
    assert.ok(p.body_ydoc, "a page with secrets has its Yjs state");
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, p.body_ydoc);
    assert.deepEqual(yXmlFragmentToProseMirrorRootNode(ydoc.getXmlFragment(BODY_FRAGMENT), editorSchema).toJSON(), editorSchema.nodeFromJSON(p.body).toJSON(), "the Yjs state is the stored body");
    for (const s of secrets) assert.equal(anchorIndex(p.body_ydoc, s.anchor), s.at, "each anchor resolves to its at");
  }
  // The state as a DM reads it splits back to what is stored, every secret at its place.
  const whole = spliceDocument(p.body, secrets);
  // That state is the DM's next document, so it must pass the route's check, which refuses a handle two secrets hold
  // (M4C4-ASTRA-10).
  const next = checkDocument(whole);
  assert.ok(next.ok, `the DM's next document saves: ${JSON.stringify(next.ok ? null : next)}`);
  const split = splitDocument(whole);
  assert.deepEqual(
    split.secrets.map((s) => [s.id, s.at, s.place]),
    secrets.map((s) => [s.id, s.at, s.place]),
  );
  // Links and uses follow the source that holds them: a handle the public body holds is the public body's, and one held by
  // secrets alone is the one secret's that holds it, whatever its audience, since no two secrets hold one.
  const source = new Map<string, string | null>();
  const images = new Set<string>();
  const ordered = whole.content as Node[];
  const holders = new Map<string, string>();
  for (const block of ordered.filter((b) => b.type === "secret")) {
    for (const handle of new Set(mentionsIn(block))) {
      assert.equal(holders.get(handle) ?? block.attrs!.id, block.attrs!.id, `handle ${handle} is one secret's alone`);
      holders.set(handle, block.attrs!.id as string);
    }
  }
  for (const block of [...ordered.filter((b) => b.type !== "secret"), ...ordered.filter((b) => b.type === "secret")]) {
    const own = block.type === "secret" ? (block.attrs!.id as string) : null;
    for (const handle of mentionsIn(block)) if (!source.has(handle)) source.set(handle, own);
    const stack: Node[] = [block];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (n.type === "image") images.add(`${own ?? ""} ${n.attrs!.asset as string}`);
      stack.push(...(n.content ?? []));
    }
  }
  const links = (await owner.query<{ id: string; source_secret: string | null }>("select id, source_secret from page_links where source_page_id = $1 and detached_at is null", [page])).rows;
  for (const l of links) assert.equal(l.source_secret, source.get(l.id) ?? null, `link ${l.id} is its source's`);
  // And a row whose handle the state holds, a kept secret's included, is attached.
  const detached = (await owner.query<{ id: string }>("select id from page_links where source_page_id = $1 and source_part = 'body' and detached_at is not null", [page])).rows;
  for (const l of detached) assert.equal(source.has(l.id), false, `link ${l.id}, which the state holds, is attached`);
  const uses = (await owner.query<{ k: string }>("select coalesce(source_secret::text, '') || ' ' || asset_id as k from asset_uses where page_id = $1 and part = 'body'", [page])).rows.map((r) => r.k);
  assert.deepEqual(new Set(uses), images, "each use is its source's");
  assert.equal(uses.length, images.size, "one use a source and image");
  const orders = (await owner.query<{ first_id: string; second_id: string }>("select first_id, second_id from secret_order_changes where page_id = $1", [page])).rows;
  const at = new Map(secrets.map((s) => [s.id, s.at]));
  for (const o of orders) assert.equal(at.get(o.first_id), at.get(o.second_id), "an order change only between secrets at one index");
  const budget = (await owner.query<{ ok: boolean }>("select b.bytes = coalesce((select sum(text_bytes) from pages where campaign_id = $1 and owner_id is null), 0) as ok from page_bytes b where b.campaign_id = $1 and b.owner_id is null", [campaign])).rows[0];
  assert.equal(budget?.ok ?? true, true, "the DMs' page_bytes is their pages' sum");
}
