import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Every answer that carries page content is built in server/pages/project.ts
 * (docs/design/m3-pages.md, section 2, The projection's first part), so no
 * other file of the server reads a page's title or body, or a link's
 * target or sentence: `target_page_id` reaches a device only through the
 * projection's join under the pages policies, and a sentence only through
 * Linked from's. Other files may read what a write decides on, such as a
 * page's type, its audience or a count, a link row's handle, part and
 * when it was detached, and the bytes its sentence counts
 * (`octet_length(sentence)`), which the link sync and the byte budgets
 * need, and may write and delete links. The tests are left out, since
 * they read rows as the owner on purpose. Grown to images
 * (docs/design/m4b-images.md, section 5.11): only project.ts reads image
 * facts for an answer, server/images/ reads what a write decides on,
 * a budget's rows for reuse and its counted bytes, and no page's uses, and
 * the save's use sync, server/pages/images.ts, reads image IDs alone: a
 * page's stored uses and which new IDs are of its budget, and of a cover
 * the bytes its description counts (`sum(128 + octet_length(description))`),
 * never its text (docs/design/m4b-covers.md, section 5.5). Grown to
 * milestone 4c's tables (docs/design/m4-audiences.md, section 5.3,
 * OPUS-14): only project.ts reads a secret's body, audience or readers, or
 * a true value, for an answer, and the save's split, server/pages/secrets.ts,
 * reads the bodies of the secrets a save keeps, which its bounds count, and
 * of a page's secrets whose link sentences the properties route charges
 * again. A
 * page's Yjs state holds its body's text, so it reads as the body does,
 * but for whether it is there and the bytes it counts. Grown to milestone
 * 5a's documents (docs/design/m5-coediting.md, sections 1 and 2): a
 * secret's state reads as its body does for the projection alone, the
 * save's split included, and the counting step, server/pages/counting.ts,
 * selects states one at a time to count them and nothing else of a page or
 * a secret. Struct counts reach no answer: no file but project.ts selects
 * or returns one, and none of shared/ or client/ names one.
 */

const SERVER = fileURLToPath(new URL("..", import.meta.url));
const PROJECTION = path.join(SERVER, "pages", "project.ts");
/** The audience's one writer, which reads a page's audience and readers, and its history's last `seq`, to write the change (docs/design/m4-audiences.md, section 5.3). */
const AUDIENCES = path.join(SERVER, "audiences");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return entry.name.endsWith(".ts") && !/\.(?:test|itest)\.ts$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [full] : [];
  });
}

/**
 * The SQL a file holds: each string or template literal, in double, single
 * or back quotes, that reads like a statement, in lower case. An apostrophe
 * in a comment can pair with another into a stray literal, which is harmless,
 * since the rule needs a whole statement to refuse anything.
 */
export function statements(text: string): string[] {
  const literals = [...text.matchAll(/`([^`]*)`|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g)].map((m) => (m[1] ?? m[2] ?? m[3] ?? "").toLowerCase());
  return literals.filter((s) => /\b(select|insert|update|delete|with)\b/.test(s));
}

/** A column list naming a page's title, body or Yjs state, or every column with `*` or `p.*` (not `count(*)`). */
const PAGE_TEXT_COLUMNS = /\b(title|body|body_ydoc)\b|(?:^|[\s,])(?:[a-z_][a-z0-9_]*\.)?\*/;

/** A select list naming a page's title or body, or every column, which leaves its Yjs state to the rule after it. */
const PAGE_WORDS_COLUMNS = /\b(title|body)\b|(?:^|[\s,])(?:[a-z_][a-z0-9_]*\.)?\*/;

/** Whether a page has a Yjs state, and the bytes it counts, which read none of its text. */
const YDOC_FACTS = /\boctet_length\(\s*(?:[a-z_][a-z0-9_]*\.)?body_ydoc\s*\)|(?:[a-z_][a-z0-9_]*\.)?body_ydoc\s+is\s+(?:not\s+)?null/g;

/** A column list naming a link's sentence or target, or every column. The bytes a sentence counts are taken out first. */
const LINK_TEXT_COLUMNS = /\b(sentence|target_page_id)\b|(?:^|[\s,])(?:[a-z_][a-z0-9_]*\.)?\*/;

/** `octet_length(sentence)`, with or without a table's name, which counts a sentence's bytes without reading it. */
const SENTENCE_BYTES = /\boctet_length\(\s*(?:[a-z_][a-z0-9_]*\.)?sentence\s*\)/g;

/** The column list of each select in a statement, up to its `from`, so a column list in a CTE or a subquery is read too. */
function selectLists(sql: string): string[] {
  return [...sql.matchAll(/\bselect\b/g)].map((select) => {
    const rest = sql.slice(select.index + "select".length);
    const end = rest.search(/\bfrom\b/);
    return end < 0 ? rest : rest.slice(0, end);
  });
}

/** The column list of an insert into `page_links`, which names the columns it fills and reads nothing. */
const LINK_INSERT_COLUMNS = /\binsert\s+into\s+(?:public\.)?page_links\s*\([^)]*\)/g;

/** Why a statement may not run outside the projection, or null when it may. */
export function projectionOnly(sql: string): string | null {
  const reads = /\bselect\b/.test(sql);
  // Naming the target anywhere but an insert's column list, a filter, a join, a set or a returning included,
  // reads or decides which pages link where (B5-OPUS-13).
  if (/\b(from|join|using|insert\s+into|update|delete\s+from)\s+(public\.)?page_links\b/.test(sql) && /\btarget_page_id\b/.test(sql.replace(LINK_INSERT_COLUMNS, ""))) {
    return "names a link's target";
  }
  if (reads && /\b(from|join)\s+(public\.)?page_links\b/.test(sql)) {
    for (const list of selectLists(sql)) if (LINK_TEXT_COLUMNS.test(list.replace(SENTENCE_BYTES, "0"))) return "selects a link's sentence or target";
  }
  if (/\b(insert\s+into|update|delete\s+from)\s+(public\.)?page_links\b/.test(sql)) {
    const returning = /\breturning\b([\s\S]*)$/.exec(sql);
    if (returning && LINK_TEXT_COLUMNS.test(returning[1] ?? "")) return "returns a link's sentence or target";
  }
  if (reads && /\b(from|join)\s+(public\.)?pages\b/.test(sql)) {
    const lists = selectLists(sql).map((list) => list.replace(YDOC_FACTS, "0"));
    for (const list of lists) if (PAGE_WORDS_COLUMNS.test(list)) return "selects a page's title or body";
    for (const list of lists) if (/\bbody_ydoc\b/.test(list)) return "selects a page's state";
  }
  // Any statement that names pages, written to, read from or joined, as `update page_fields ... from pages p ... returning p.title` does (M3B-SEC-06).
  if (/\b(insert\s+into|update|delete\s+from|from|join|using)\s+(public\.)?pages\b/.test(sql) || /,\s*(public\.)?pages\b/.test(sql)) {
    const returning = /\breturning\b([\s\S]*)$/.exec(sql);
    if (returning && PAGE_TEXT_COLUMNS.test(returning[1] ?? "")) return "returns a page's title or body";
  }
  return null;
}

/**
 * Why a statement may run only in project.ts or server/audiences/: it
 * selects a page's reader list, or reads history, which reach a device only
 * through the projection (docs/design/m4-audiences.md, section 5.3), and
 * which the audience's writer reads to decide and record a change. Every
 * column with `*` is the rule above's.
 */
export function audienceReads(sql: string): string | null {
  if (/\b(from|join|using)\s+(public\.)?reveals\b/.test(sql) || /,\s*(public\.)?reveals\b/.test(sql)) return "reads history";
  if (/\bselect\b/.test(sql) && /\b(from|join)\s+(public\.)?pages\b/.test(sql)) {
    for (const list of selectLists(sql)) if (/\breaders\b/.test(list)) return "selects a page's readers";
  }
  if (/\b(insert\s+into|update|delete\s+from)\s+(public\.)?pages\b/.test(sql)) {
    const returning = /\breturning\b([\s\S]*)$/.exec(sql);
    if (returning && /\breaders\b/.test(returning[1] ?? "")) return "returns a page's readers";
  }
  return null;
}

/** A column list naming a secret's body, audience or readers, or every column. A body's counted bytes read none of it. */
const SECRET_COLUMNS = /\b(body|audience|readers)\b|(?:^|[\s,])(?:[a-z_][a-z0-9_]*\.)?\*/;
const SECRET_BYTES = /\boctet_length\(\s*(?:[a-z_][a-z0-9_]*\.)?body::text\s*\)/g;
/** Whether a secret has a Yjs state, and the bytes it counts, which read none of its text. */
const SECRET_STATE_FACTS = /\boctet_length\(\s*(?:[a-z_][a-z0-9_]*\.)?ydoc\s*\)|(?:[a-z_][a-z0-9_]*\.)?\bydoc\s+is\s+(?:not\s+)?null/g;
/** A column list naming a true value's value, keys, audience or readers, or every column. A value's counted bytes read none of it. */
const TRUE_VALUE_COLUMNS = /\b(value|keys|audience|readers)\b|(?:^|[\s,])(?:[a-z_][a-z0-9_]*\.)?\*/;
const TRUE_VALUE_BYTES = /\boctet_length\(\s*(?:[a-z_][a-z0-9_]*\.)?value::text\s*\)/g;

/**
 * Why a statement may run only in project.ts, or in the save's split for
 * a secret's body (docs/design/m4-audiences.md, section 5.3, OPUS-14): it
 * selects or returns a secret's body, audience or readers, or a true
 * value's value, keys, audience or readers, which reach a device only
 * through the projection. Reading a secret's ID, place or counted bytes
 * decides a write and reads none of it.
 */
export function secretReads(sql: string): "secret body" | "secret state" | "secret audience" | "true value" | null {
  const reads = /\bselect\b/.test(sql);
  const returning = /\breturning\b([\s\S]*)$/.exec(sql)?.[1] ?? "";
  if ((reads && /\b(from|join)\s+(public\.)?page_true_values\b/.test(sql)) || /\b(insert\s+into|update|delete\s+from)\s+(public\.)?page_true_values\b/.test(sql)) {
    for (const list of [...(reads ? selectLists(sql) : []), returning]) if (TRUE_VALUE_COLUMNS.test(list.replace(TRUE_VALUE_BYTES, "0"))) return "true value";
  }
  if ((reads && /\b(from|join)\s+(public\.)?page_secrets\b/.test(sql)) || /\b(insert\s+into|update|delete\s+from)\s+(public\.)?page_secrets\b/.test(sql)) {
    const lists = [...(reads && /\b(from|join)\s+(public\.)?page_secrets\b/.test(sql) ? selectLists(sql) : []), returning];
    for (const list of lists) if (/\b(audience|readers)\b/.test(list)) return "secret audience";
    for (const list of lists) if (/\bydoc\b/.test(list.replace(SECRET_STATE_FACTS, "0"))) return "secret state";
    for (const list of lists) if (SECRET_COLUMNS.test(list.replace(SECRET_BYTES, "0"))) return "secret body";
  }
  return null;
}

/** Whether a statement's select lists and returning name a true value's audience and readers and nothing else of it. */
function audienceAlone(sql: string): boolean {
  const lists = [...selectLists(sql), /\breturning\b([\s\S]*)$/.exec(sql)?.[1] ?? ""];
  return lists.every((list) => !/\b(value|keys)\b|(?:^|[\s,])(?:[a-z_][a-z0-9_]*\.)?\*/.test(list));
}

/** The save's split, which reads the bodies of the secrets a save keeps, for the bounds on the state it leaves (section 5.9). */
const SPLIT = path.join(SERVER, "pages", "secrets.ts");

/**
 * The rewrite of a hidden name (docs/design/m4-audiences.md, section 5.11,
 * D-261206-43): it finds the rows that link to the page whose name is
 * hidden, and reads the bodies, secrets, fields and pages fields' values
 * only the DMs read of their sources to write the page-wide title into
 * them (M4C3-OPUS-9), and the sizes of the old and new
 * values its write returns to move each page's counted bytes, which
 * nothing but a write reads there and nothing of it leaves for an answer.
 */
const REWRITE = path.join(SERVER, "pages", "rewrite.ts");

const REWRITE_READS: ReadonlySet<string> = new Set(["names a link's target", "selects a page's title or body", "secret body", "returns a link's sentence or target"]);

/**
 * The counting step (docs/design/m5-coediting.md, section 1, D-261225-7),
 * which selects one stored state at a time to count its structs, and
 * nothing else of a page or a secret.
 */
const COUNTING = path.join(SERVER, "pages", "counting.ts");
/** The counting step's one read of a state: the state's column alone, under the name it decodes. */
const COUNTING_READ = /^select (?:body_ydoc|ydoc) as state from public\.(?:pages|page_secrets) where /;

/** A document's struct counts, in a column's name or a field's (M5D-OPUS-63). */
const STRUCT_COUNTS = /\bydoc_(?:build_)?structs\b|\bydoc(?:Build)?Structs\b|\bbuildStructs\b/;
/** Where the shapes of every answer and message live, and the client that reads them. */
const SHARED = fileURLToPath(new URL("../../shared", import.meta.url));
const CLIENT = fileURLToPath(new URL("../../client", import.meta.url));
/** Where a struct count may be selected: the projection's metadata read and the rooms that charge it (section 3). */
const COUNT_READERS = [PROJECTION, path.join(SERVER, "live")];

/**
 * Each `returning` list of a statement, up to the parenthesis that closes
 * its CTE or the statement's end, so a later write's `set` in the same
 * statement is not read as returned.
 */
function returningLists(sql: string): string[] {
  return [...sql.matchAll(/\breturning\b/g)].map((m) => {
    const rest = sql.slice(m.index + "returning".length);
    let depth = 0;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "(") depth++;
      else if (rest[i] === ")" && --depth < 0) return rest.slice(0, i);
    }
    return rest;
  });
}

/** Why a statement may not select or return a struct count outside the projection and the rooms, or null when it may. */
export function countReads(sql: string): string | null {
  for (const list of [...selectLists(sql), ...returningLists(sql)]) if (STRUCT_COUNTS.test(list)) return "reads a struct count";
  return null;
}

/**
 * The one thing of a count the counting step's walk selects: whether a
 * stored state has none, beside whether there is a state, as `due`, read
 * straight from its scan by key (DOCSTORE-SOL-06).
 */
const COUNTING_DUE = /\b(?:body_)?ydoc is not null and ydoc_structs is null as due\b/;

/** countReads() for the counting step, which may select its flag once a statement and no other count. */
export function countingReads(sql: string): string | null {
  return countReads(sql.replace(COUNTING_DUE, "true as due"));
}

/** Where the image pipeline's writes read what they decide on: a budget's rows for reuse, its counted bytes and the IDs a save checks (docs/design/m4b-images.md, section 5.11). */
const IMAGES = path.join(SERVER, "images");
/** The body save's use sync, which reads the IDs a save checks and nothing else of an image (docs/design/m4b-images.md, section 5.7). */
const USE_SYNC = path.join(SERVER, "pages", "images.ts");
/**
 * What the use sync may select: an image's ID and the secret that uses it
 * (docs/design/m4-audiences.md, section 5.9), or the bytes a cover counts,
 * 128 for its use, by name or number, and its description's, which reads
 * no text.
 */
const USE_SYNC_COLUMNS = /^(?:(?:[a-z_]+\.)?(?:id|asset_id)(?:\s*,\s*(?:[a-z_]+\.)?(?:id|asset_id|source_secret))*|(?:[a-z_]+\.)?source_secret\s*,\s*(?:[a-z_]+\.)?asset_id|sum\(\s*(?:\d+|\$\{[a-z_]+\})\s*\+\s*octet_length\(\s*(?:[a-z_]+\.)?description\s*\)\s*\))$/;
/** Test helpers, which seed and read rows as the owner on purpose, as the tests do. */
const TEST_HELPERS = [path.join(SERVER, "itesting.ts"), path.join(SERVER, "testing.ts"), path.join(SERVER, "fixtures")];

/** The image tables a statement reads, from, joined or used, and a write's `returning` reads too. */
export function imageReads(sql: string): Set<string> {
  const read = new Set<string>();
  for (const m of sql.matchAll(/\b(?:from|join|using)\s+(?:public\.)?(assets|asset_uses|image_bytes)\b|,\s*(?:public\.)?(assets|asset_uses|image_bytes)\b/g)) read.add((m[1] ?? m[2])!);
  for (const m of sql.matchAll(/\b(?:insert\s+into|update|delete\s+from)\s+(?:public\.)?(assets|asset_uses|image_bytes)\b[\s\S]*\breturning\b/g)) read.add(m[1]!);
  return read;
}

describe("the projection's reads", () => {
  test("no file of the server but project.ts selects a page's title or body, or a link's sentence or target", () => {
    const files = sources(SERVER);
    assert.ok(files.includes(PROJECTION), "the scan reaches project.ts");
    assert.ok(files.some((f) => f.endsWith(`${path.sep}pages${path.sep}pages.ts`)), "the scan reaches the page writes");
    assert.ok(files.some((f) => f.endsWith(`${path.sep}pages${path.sep}links.ts`)), "the scan reaches the link sync");
    let rewrite = 0;
    let counting = 0;
    for (const file of files) {
      if (file === PROJECTION) continue;
      for (const sql of statements(readFileSync(file, "utf8"))) {
        const why = projectionOnly(sql);
        if (file === REWRITE && why !== null && REWRITE_READS.has(why)) {
          rewrite++;
          continue;
        }
        if (file === COUNTING && why === "selects a page's state" && COUNTING_READ.test(sql.trim())) {
          counting++;
          continue;
        }
        assert.equal(why, null, `${path.relative(SERVER, file)}: ${sql}`);
      }
    }
    assert.ok(rewrite >= 2, "the rewrite's reads of the rows that link to the page and of its sources' bodies are what the rule catches");
    assert.equal(counting, 1, "the counting step's read of a body's state is what the rule catches");
  });

  test("the projection's own statements are what the rule catches, and the writes' are not", () => {
    const own = statements(readFileSync(PROJECTION, "utf8"));
    assert.ok(own.some((sql) => projectionOnly(sql) === "names a link's target"));
    assert.ok(own.some((sql) => projectionOnly(sql) === "selects a page's title or body"));
    for (const sql of [
      "select p.id, p.type from pages p where p.id = $1 for no key update",
      "select count(*)::int as n from pages p where p.campaign_id = $1",
      "delete from page_links where source_page_id = $1",
      "update pages set title = $3 where id = $2",
      "update pages set text_bytes = hoard_page_bytes(id) where id = $1 returning text_bytes",
      "insert into pages (campaign_id, title) values ($1, $2) returning id",
      "select title from campaigns where id = $1",
      "update page_fields f set value = $3 from pages p where p.id = f.page_id and p.id = $2 returning f.key",
      "select l.id, l.source_part, l.detached_at, octet_length(l.sentence) as sentence_bytes from page_links l where l.source_page_id = $2",
      "select coalesce(sum(octet_length(l.sentence) + 256), 0) from page_links l where l.source_page_id = $2",
      "select count(*) from page_links l where l.source_page_id = $1",
      "delete from page_links where id in (select d.id from page_links d where d.detached_at is not null order by d.detached_at desc offset 500)",
      "update page_links l set sentence = v.s from (select unnest($3::text[]) as s) v where l.id = $1 returning l.id",
      "insert into page_links (source_page_id, id, target_page_id, sentence) select $1, v.id, v.t, v.s from (select unnest($2::uuid[]) as id) v",
    ]) {
      assert.equal(projectionOnly(sql), null, sql);
    }
    for (const sql of [
      "select p.title from pages p",
      "select p.body, p.id from public.pages p",
      "select p.title from pages p join page_links l on l.source_page_id = p.id",
      "select * from pages where id = $1",
      "select p.* from pages p",
      "select p.id, p.* from pages p",
      "with x as (select title from pages) select 1 from x",
      "select id from (select title, id from pages) t",
      "update pages set type = $2 where id = $1 returning title",
      "update pages set type = $2 where id = $1 returning *",
      "insert into public.pages (campaign_id) values ($1) returning id, body",
      "delete from pages where id = $1 returning p.*",
      "update page_fields f set value = f.value from pages p where p.id = f.page_id returning p.title",
      "update page_fields f set value = f.value from page_links l, pages p where p.id = f.page_id returning p.body",
      "delete from page_fields f using pages p where p.id = f.page_id returning *",
      "insert into page_fields (page_id, key, value) select p.id, 'k', '1' from pages p returning *",
      "select l.id from page_links l where l.target_page_id = $1",
      "select l.target_page_id from page_links l",
      "select l.sentence from page_links l",
      "select l.id, octet_length(l.sentence), l.sentence from page_links l",
      "select * from page_links",
      "select l.* from page_links l",
      "with x as (select sentence from page_links) select 1 from x",
      "select 1 from pages p join page_links l on l.target_page_id = p.id",
      "delete from page_links where id = $1 returning target_page_id",
      "update page_links set detached_at = now() where id = $1 returning sentence",
      "update page_links set detached_at = now() where id = $1 returning *",
      "update page_links set target_page_id = null where id = $1",
      "update page_links l set sentence = $2 where l.target_page_id = $1",
      "delete from page_links where target_page_id = $1",
      "delete from page_fields f using page_links l where l.target_page_id = $1",
      "insert into page_links (source_page_id, id, target_page_id) values ($1, $2, $3) on conflict (source_page_id, id) do update set target_page_id = excluded.target_page_id",
    ]) {
      assert.notEqual(projectionOnly(sql), null, sql);
    }
  });

  test("no file of the server but project.ts and server/audiences/ selects a page's readers or reads history", () => {
    const files = sources(SERVER);
    let caught = 0;
    for (const file of files) {
      const own = file === PROJECTION || file.startsWith(`${AUDIENCES}${path.sep}`);
      for (const sql of statements(readFileSync(file, "utf8"))) {
        const why = audienceReads(sql);
        if (own) {
          if (why !== null) caught++;
          continue;
        }
        assert.equal(why, null, `${path.relative(SERVER, file)}: ${sql}`);
      }
    }
    assert.ok(caught >= 3, "the projection's and the audience writer's own reads are what the rule catches");
    for (const sql of [
      "select p.readers from pages p",
      "select p.id, p.audience, p.readers from public.pages p where p.id = $1",
      "select 1 from pages p join campaign_members m on m.account_id = any(p.readers) where (select array_length(p.readers, 1)) > 0 and p.id in (select q.id from pages q)",
      "update pages set title = $2 where id = $1 returning readers",
      "select r.id from reveals r",
      "select count(*) from public.reveals where page_id = $1",
      "select 1 from pages p join reveals r on r.page_id = p.id",
      "delete from page_links l using reveals r where r.page_id = l.source_page_id",
    ]) {
      assert.notEqual(audienceReads(sql), null, sql);
    }
    for (const sql of ["select p.audience, p.owner_id from pages p where p.id = $1", "select 1 from pages p where p.audience = 'chosen'", "update pages set audience = $3, readers = $4 where id = $1", "select m.account_id from campaign_members m"]) {
      assert.equal(audienceReads(sql), null, sql);
    }
  });

  test("no file of the server but project.ts reads a secret's body, audience or readers, or a true value, but the save's split, which reads the bodies of the secrets a save keeps, the hide's rewrite, which reads the secrets and the pages fields' values only the DMs read that it relabels, and the audience's writer, which reads an item's audience and readers (docs/design/m4-audiences.md, sections 5.3 and 5.12, OPUS-14, M4C3-OPUS-9, M4C3-OPUS-11)", () => {
    let own = 0;
    let split = 0;
    let relabeled = 0;
    let audiences = 0;
    let counted = 0;
    for (const file of sources(SERVER)) {
      if (TEST_HELPERS.some((h) => file === h || file.startsWith(`${h}${path.sep}`))) continue;
      for (const sql of statements(readFileSync(file, "utf8"))) {
        const why = secretReads(sql);
        if (why === null) continue;
        if (file === PROJECTION) {
          own++;
          continue;
        }
        if ((file === SPLIT || file === REWRITE) && why === "secret body") {
          split++;
          continue;
        }
        if (file === COUNTING && why === "secret state" && COUNTING_READ.test(sql.trim())) {
          counted++;
          continue;
        }
        if (file === REWRITE && why === "true value") {
          relabeled++;
          continue;
        }
        // The audience's one writer reads an item's audience and readers, never its body or value, to decide and record
        // a reveal, and a deleted secret's to stamp its readers (docs/design/m4-audiences.md, sections 5.3 and 5.12).
        if (file.startsWith(`${AUDIENCES}${path.sep}`) && (why === "secret audience" || (why === "true value" && audienceAlone(sql)))) {
          audiences++;
          continue;
        }
        assert.fail(`${path.relative(SERVER, file)}: ${why}: ${sql}`);
      }
    }
    assert.ok(own >= 3, "the projection's reads of a page's secrets, their audiences and the copy's source are what the rule catches");
    assert.ok(split >= 1, "the split's read of a kept secret's body is what the rule catches");
    assert.ok(relabeled >= 1, "the rewrite's read of the values that hold a pages field's entries is what the rule catches");
    assert.ok(audiences >= 3, "the audience writer's reads of a secret's and a true value's audience are what the rule catches");
    assert.equal(counted, 1, "the counting step's read of a secret's state is what the rule catches");
    assert.equal(audienceAlone("select i.audience, i.readers from page_true_values i where i.part = $3 for no key update"), true);
    assert.equal(audienceAlone("select i.audience, i.value from page_true_values i"), false);
    assert.equal(audienceAlone("select v.keys from page_true_values v"), false);
    for (const sql of [
      "select s.body from page_secrets s",
      "select s.id, s.at, s.body from public.page_secrets s where s.page_id = $1",
      "select s.readers from page_secrets s",
      "select s.audience = 'party' as party from page_secrets s",
      "select * from page_secrets",
      "select s.* from page_secrets s",
      "select 1 from pages p join page_secrets s on s.page_id = p.id where s.audience = 'dms' and p.id in (select s2.body from page_secrets s2)",
      "update page_secrets set at = 1 returning body",
      "delete from page_secrets where id = $1 returning *",
      "select v.value from page_true_values v",
      "select v.keys from public.page_true_values v",
      "select * from page_true_values",
      "update page_true_values set audience = 'party' returning value",
    ]) {
      assert.notEqual(secretReads(sql), null, sql);
    }
    for (const sql of [
      "select s.id, s.at, s.place from page_secrets s where s.page_id = $1",
      "select s.id, octet_length(s.body::text) as stored_bytes from page_secrets s",
      "select max(s.updated_at) from page_secrets s where s.page_id = p.id",
      "update page_secrets s set body = v.b::jsonb, anchor = decode(v.a, 'hex') from unnest($1::uuid[], $2::text[], $3::text[]) as v (id, b, a) where s.id = v.id",
      "insert into page_secrets (campaign_id, page_id, id, audience, body) select $1, $2, v.id, 'dms', v.b::jsonb from unnest($3::uuid[], $4::text[]) as v (id, b)",
      "delete from page_secrets where id = any($1::uuid[])",
      "select v.part from page_true_values v",
      "select coalesce(sum(octet_length(v.value::text)), 0) from page_true_values v",
    ]) {
      assert.equal(secretReads(sql), null, sql);
    }
  });

  test("a page's Yjs state reads as its body does, but for whether it is there and the bytes it counts", () => {
    for (const sql of ["select p.body_ydoc from pages p", "select p.id, p.body_ydoc as state from public.pages p where p.id = $1"]) assert.notEqual(projectionOnly(sql), null, sql);
    for (const sql of ["select p.body_ydoc is not null as has_ydoc from pages p", "select coalesce(octet_length(p.body_ydoc), 0) from pages p"]) assert.equal(projectionOnly(sql), null, sql);
  });

  test("a secret's Yjs state reads as its body does, but for whether it is there and the bytes it counts, and only the counting step reads a state alone to count it (docs/design/m5-coediting.md, section 1)", () => {
    for (const sql of ["select s.ydoc from page_secrets s", "select s.id, s.ydoc as state from public.page_secrets s where s.page_id = $1", "update page_secrets set ydoc = null returning ydoc"]) assert.equal(secretReads(sql), "secret state", sql);
    for (const sql of ["select s.ydoc is not null as has_ydoc from page_secrets s", "select coalesce(sum(octet_length(s.ydoc)), 0) from page_secrets s", "select s.id from page_secrets s where s.ydoc is not null and s.ydoc_structs is null"]) assert.equal(secretReads(sql), null, sql);
    assert.match("select ydoc as state from public.page_secrets where page_id = $1", COUNTING_READ);
    for (const sql of ["select ydoc as state, body from public.page_secrets where page_id = $1", "select body_ydoc as state, title from public.pages where id = $1", "select body as state from public.pages where id = $1"]) assert.doesNotMatch(sql, COUNTING_READ, sql);
  });

  test("no answer carries a struct count: only the projection and the rooms select one, and no answer's or message's shape names one (docs/design/m5-coediting.md, section 1, M5D-OPUS-63)", () => {
    for (const file of sources(SERVER)) {
      if (TEST_HELPERS.some((h) => file === h || file.startsWith(`${h}${path.sep}`))) continue;
      if (COUNT_READERS.some((r) => file === r || file.startsWith(`${r}${path.sep}`))) continue;
      const reads = file === COUNTING ? countingReads : countReads;
      for (const sql of statements(readFileSync(file, "utf8"))) assert.equal(reads(sql), null, `${path.relative(SERVER, file)}: ${sql}`);
    }
    const shapes = [...sources(SHARED), ...sources(CLIENT)];
    assert.ok(shapes.length > 0, "the scan reaches shared/ and client/");
    for (const file of shapes) assert.doesNotMatch(readFileSync(file, "utf8"), STRUCT_COUNTS, path.relative(SERVER, file));
    for (const sql of ["select p.ydoc_structs from pages p", "select s.id, s.ydoc_build_structs from page_secrets s", "update pages set ydoc_structs = 3 where id = $1 returning ydoc_structs"]) assert.notEqual(countReads(sql), null, sql);
    for (const sql of [
      "update pages set ydoc_structs = $2 where id = $1",
      "select id from public.pages where ydoc_structs is null",
      "with s as (update page_secrets set ydoc = null returning page_id as id) update pages p set ydoc_structs = null from s where p.id = s.id",
    ]) {
      assert.equal(countReads(sql), null, sql);
    }
    assert.notEqual(countReads("with s as (update page_secrets set ydoc = null returning page_id, coalesce(ydoc_structs, 0) as n) select 1"), null);
    // The counting step's flag, and nothing more of a count.
    assert.equal(countingReads("select id, body_ydoc is not null and ydoc_structs is null as due from public.pages order by id limit $1"), null);
    assert.equal(countingReads("select page_id, id, ydoc is not null and ydoc_structs is null as due from public.page_secrets order by page_id, id limit $1"), null);
    assert.notEqual(countReads("select id, body_ydoc is not null and ydoc_structs is null as due from public.pages"), null, "only the counting step");
    for (const sql of [
      "select id, ydoc_structs from public.pages",
      "select id, body_ydoc is not null and ydoc_structs is null as due, ydoc_build_structs from public.pages",
      "select id, body_ydoc is not null and ydoc_structs < 0 as due from public.pages",
      "select id, body_ydoc is not null and ydoc_structs is null as due, body_ydoc is not null and ydoc_structs is null as again from public.pages",
      "update public.pages set ydoc_structs = 1 returning body_ydoc is not null and ydoc_structs is null as due, ydoc_structs",
    ]) {
      assert.notEqual(countingReads(sql), null, sql);
    }
    for (const name of ["ydocStructs", "ydocBuildStructs", "buildStructs", "ydoc_structs"]) assert.match(name, STRUCT_COUNTS, name);
  });

  test("image facts reach an answer only through project.ts, and server/images/ reads only what a write decides on (docs/design/m4b-images.md, section 5.11)", () => {
    let own = 0;
    let sync = 0;
    for (const file of sources(SERVER)) {
      if (TEST_HELPERS.some((h) => file === h || file.startsWith(`${h}${path.sep}`))) continue;
      for (const sql of statements(readFileSync(file, "utf8"))) {
        const read = imageReads(sql);
        if (read.size === 0) continue;
        const where = `${path.relative(SERVER, file)}: ${sql}`;
        if (file === PROJECTION) {
          own++;
          continue;
        }
        if (file === USE_SYNC) {
          for (const list of selectLists(sql)) assert.match(list.trim(), USE_SYNC_COLUMNS, `the use sync reads image IDs alone, and a cover's counted bytes: ${where}`);
          sync++;
          continue;
        }
        assert.ok(file.startsWith(`${IMAGES}${path.sep}`), `only project.ts and server/images/ read the image tables: ${where}`);
        assert.ok(!read.has("asset_uses"), `server/images/ reads no page's uses: ${where}`);
      }
    }
    assert.ok(own >= 2, "the projection's own image reads are what the rule catches");
    assert.ok(sync >= 2, "the use sync's reads of uses and of new IDs are what the rule catches");
    // A cover's bytes pass, its description's text does not (docs/design/m4b-covers.md, section 5.5).
    for (const list of ["u.asset_id", "id", "u.source_secret, u.asset_id", "sum(128 + octet_length(u.description))", "sum(${image_use_bytes} + octet_length(description))"]) assert.match(list, USE_SYNC_COLUMNS, list);
    for (const list of ["u.description", "u.asset_id, u.description", "u.source_secret, u.description", "u.source_secret", "u.focus_x", "sum(128 + octet_length(u.description)), u.description", "octet_length(u.description)", "a.width", "*"]) assert.doesNotMatch(list, USE_SYNC_COLUMNS, list);
    assert.deepEqual([...imageReads("select a.id from asset_uses u join assets a on a.id = u.asset_id")].sort(), ["asset_uses", "assets"]);
    assert.deepEqual([...imageReads("select b.bytes from public.image_bytes b")], ["image_bytes"]);
    assert.deepEqual([...imageReads("insert into assets (id) values ($1) returning id, width")], ["assets"]);
    assert.deepEqual([...imageReads("insert into asset_uses (campaign_id, page_id, asset_id) values ($1, $2, $3)")], []);
    assert.deepEqual([...imageReads("select hoard_keep_image($1)")], []);
    assert.deepEqual([...imageReads("select 1 from pages p, asset_uses u where u.page_id = p.id")], ["asset_uses"]);
  });

  test("single-quoted strings are read as well as double and back quotes", () => {
    const found = statements(["const a = 'select p.title from pages p';", 'const b = "select p.body from pages p";', "const c = `select * from pages`;"].join("\n"));
    assert.deepEqual(found.map(projectionOnly), ["selects a page's title or body", "selects a page's title or body", "selects a page's title or body"]);
  });
});
