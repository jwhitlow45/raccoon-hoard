import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Every change of an audience goes through server/audiences/
 * (docs/design/m4-audiences.md, sections 2, 5.2 and 5.12, D-261206-11),
 * which writes the history row in the same transaction, so no other file
 * of the server names `audience` or `readers` in an update of a page, a
 * secret or a true value, or writes a history row, and none deletes one,
 * which only the trim trigger does. A page's, a secret's and a true
 * value's audience is set when it is made, which an insert names, and the
 * policies' column grants keep a page's a DM's or its owner's. The tests
 * and the files the image leaves out, which seed rows as the owner on
 * purpose, are left out.
 */

const SERVER = fileURLToPath(new URL("..", import.meta.url));
const AUDIENCES = path.join(SERVER, "audiences");
/** Files the image leaves out (.dockerignore), which seed and change rows as the owner for the tests. */
const TEST_ONLY = [path.join(SERVER, "testing.ts"), path.join(SERVER, "itesting.ts"), path.join(SERVER, "fixtures")];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (TEST_ONLY.some((t) => full === t || full.startsWith(`${t}${path.sep}`))) return [];
    if (entry.isDirectory()) return sources(full);
    return entry.name.endsWith(".ts") && !/\.(?:test|itest)\.ts$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [full] : [];
  });
}

/**
 * The SQL a file holds, read as server/pages/projectSource.test.ts reads
 * it: each string or template literal that reads like a statement, in
 * lower case. Importing that file would run its tests here again.
 */
function statements(text: string): string[] {
  const literals = [...text.matchAll(/`([^`]*)`|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g)].map((m) => (m[1] ?? m[2] ?? m[3] ?? "").toLowerCase());
  return literals.filter((s) => /\b(select|insert|update|delete|with)\b/.test(s));
}

/** Why a statement may run only in server/audiences/, or null when it may run anywhere. */
export function audienceOnly(sql: string): string | null {
  const update = /\bupdate\s+(?:only\s+)?(?:public\.)?(?:pages|page_secrets|page_true_values)\b([\s\S]*)$/.exec(sql);
  if (update) {
    // The set clause, up to a from, a where or a returning, is where a column is written. Any naming of either column there
    // counts, the row form `set (audience, readers) = (...)` included (OPUS-2). A qualified name such as `p.audience` only
    // reads, since a target column in a set clause takes no table name.
    const set = /\bset\b([\s\S]*?)(?:\bfrom\b|\bwhere\b|\breturning\b|$)/.exec(update[1] ?? "");
    const written = (set?.[1] ?? "").replace(/\w+\s*\.\s*(?:audience|readers)\b/g, "");
    if (/\b(audience|readers)\b/.test(written)) return "writes the audience or readers of a page, a secret or a true value";
  }
  if (/\binsert\s+into\s+(?:public\.)?reveals\b/.test(sql)) return "writes a history row";
  if (/\bdelete\s+from\s+(?:public\.)?reveals\b/.test(sql)) return "deletes a history row";
  if (/\bupdate\s+(?:only\s+)?(?:public\.)?reveals\b/.test(sql)) return "changes a history row";
  return null;
}

describe("the audience's one writer", () => {
  test("no file of the server but server/audiences/ writes the audience or readers of a page, a secret or a true value, or a history row", () => {
    const files = sources(SERVER);
    assert.ok(files.some((f) => f.startsWith(AUDIENCES)), "the scan reaches server/audiences/");
    assert.ok(files.some((f) => f.endsWith(`${path.sep}pages${path.sep}pages.ts`)), "the scan reaches the page writes");
    let own = 0;
    for (const file of files) {
      for (const sql of statements(readFileSync(file, "utf8"))) {
        const why = audienceOnly(sql);
        if (file.startsWith(`${AUDIENCES}${path.sep}`)) {
          if (why !== null) own++;
          continue;
        }
        assert.equal(why, null, `${path.relative(SERVER, file)}: ${sql}`);
      }
    }
    assert.ok(own >= 4, "server/audiences/ writes a page's, a secret's and a true value's audience and the history row, which the rule catches");
  });

  test("the rule catches every way to write them, and leaves the other writes of a page alone", () => {
    for (const sql of [
      "update pages set audience = $3, readers = $4 where id = $1",
      "update public.pages set readers = '{}' where id = $1",
      "update pages p set title = $2, audience = 'party' where p.id = $1",
      "update only pages set audience='dms' where id = $1",
      "update pages set (audience, readers) = ($3, $4) where id = $1",
      "update page_secrets set audience = $4, readers = $5 where page_id = $2 and id = $3",
      "update public.page_true_values v set readers = '{}' where v.part = 'title'",
      "update only page_secrets set (body, audience) = ($3, 'party') where id = $1",
      "update pages set (title, readers) = (select $2, array[$3::uuid]) where id = $1",
      'update pages set "readers" = $2 where id = $1',
      "insert into reveals (campaign_id, page_id) values ($1, $2)",
      "insert into public.reveals select * from reveals",
      "delete from reveals where id = $1",
      "update reveals set at = now()",
    ]) {
      assert.notEqual(audienceOnly(sql), null, sql);
    }
    for (const sql of [
      "update pages set title = $3, title_keys = $4 where campaign_id = $1 and id = $2 and title is distinct from $3",
      "update pages set updated_at = now() where id = $1",
      "update pages set text_bytes = hoard_page_bytes(id) where id = $1 returning text_bytes",
      "insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id) values ($1, $2, $3, $4, $5, $6, $7)",
      "select p.audience from pages p where p.id = $1",
      "update page_fields set value = $2 from pages p where p.audience = 'dms'",
      "select coalesce(max(r.seq), 0) + 1 from reveals r where r.page_id = $1",
      "update pages p set updated_at = now() where p.id = $1 and p.audience = 'party'",
      "update pages p set text_bytes = case when p.readers = '{}' then 0 else p.text_bytes end where p.id = $1",
      "update page_secrets set body = $3, at = $4, place = $5, updated_at = now() where page_id = $1 and id = $2",
      "update page_true_values set value = $3, keys = $4, updated_at = now() where page_id = $1 and part = $2",
      "insert into page_secrets (campaign_id, page_id, id, audience, body) values ($1, $2, $3, 'dms', $4)",
    ]) {
      assert.equal(audienceOnly(sql), null, sql);
    }
  });
});
