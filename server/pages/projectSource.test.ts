import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Every answer that carries page content is built in server/pages/project.ts
 * (docs/design/m3-pages.md, section 2, The projection's first part), so no
 * other file of the server reads a page's title or body, or reads
 * `page_links` at all, whose `target_page_id` reaches a device only through
 * the projection's join under the pages policies. Other files may read
 * what a write decides on, such as a page's type, its audience or a count,
 * and may delete links. The tests are left out, since they read rows as
 * the owner on purpose.
 */

const SERVER = fileURLToPath(new URL("..", import.meta.url));
const PROJECTION = path.join(SERVER, "pages", "project.ts");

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

/** A column list naming a page's title or body, or every column with `*` or `p.*` (not `count(*)`). */
const PAGE_TEXT_COLUMNS = /\b(title|body)\b|(?:^|[\s,])(?:[a-z_][a-z0-9_]*\.)?\*/;

/** Why a statement may not run outside the projection, or null when it may. */
export function projectionOnly(sql: string): string | null {
  const reads = /\bselect\b/.test(sql);
  if (reads && /\b(from|join)\s+(public\.)?page_links\b/.test(sql)) return "reads page_links";
  if (reads && /\b(from|join)\s+(public\.)?pages\b/.test(sql)) {
    // Every select of the statement, so a column list in a CTE or a subquery is read too.
    for (const select of sql.matchAll(/\bselect\b/g)) {
      const rest = sql.slice(select.index + "select".length);
      const end = rest.search(/\bfrom\b/);
      if (PAGE_TEXT_COLUMNS.test(end < 0 ? rest : rest.slice(0, end))) return "selects a page's title or body";
    }
  }
  // Any statement that names pages, written to, read from or joined, as `update page_fields ... from pages p ... returning p.title` does (M3B-SEC-06).
  if (/\b(insert\s+into|update|delete\s+from|from|join|using)\s+(public\.)?pages\b/.test(sql) || /,\s*(public\.)?pages\b/.test(sql)) {
    const returning = /\breturning\b([\s\S]*)$/.exec(sql);
    if (returning && PAGE_TEXT_COLUMNS.test(returning[1] ?? "")) return "returns a page's title or body";
  }
  return null;
}

describe("the projection's reads", () => {
  test("no file of the server but project.ts selects a page's title or body or reads page_links", () => {
    const files = sources(SERVER);
    assert.ok(files.includes(PROJECTION), "the scan reaches project.ts");
    assert.ok(files.some((f) => f.endsWith(`${path.sep}pages${path.sep}pages.ts`)), "the scan reaches the page writes");
    for (const file of files) {
      if (file === PROJECTION) continue;
      for (const sql of statements(readFileSync(file, "utf8"))) assert.equal(projectionOnly(sql), null, `${path.relative(SERVER, file)}: ${sql}`);
    }
  });

  test("the projection's own statements are what the rule catches, and the writes' are not", () => {
    const own = statements(readFileSync(PROJECTION, "utf8"));
    assert.ok(own.some((sql) => projectionOnly(sql) === "reads page_links"));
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
    ]) {
      assert.equal(projectionOnly(sql), null, sql);
    }
    for (const sql of [
      "select l.id from page_links l",
      "select p.title from pages p",
      "select p.body, p.id from public.pages p",
      "select 1 from pages p join page_links l on true",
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
    ]) {
      assert.notEqual(projectionOnly(sql), null, sql);
    }
  });

  test("single-quoted strings are read as well as double and back quotes", () => {
    const found = statements(["const a = 'select p.title from pages p';", 'const b = "select p.body from pages p";', "const c = `select * from pages`;"].join("\n"));
    assert.deepEqual(found.map(projectionOnly), ["selects a page's title or body", "selects a page's title or body", "selects a page's title or body"]);
  });
});
