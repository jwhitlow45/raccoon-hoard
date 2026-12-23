import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * `hoard_forget_account()` takes an account's name off a campaign's history
 * and deletes its only-me pages and images there. Its guard asks for the
 * deletion's mark, `users.deleting`, which commits only in a transaction
 * that deleted the account, so the database holds that it acts only inside
 * a deletion (docs/design/m4-audiences.md, D-261223-45, CSL-OPUS-13). This
 * scan holds the server to that path: the function only in
 * `leaveEachCampaign()`, which only `deleteAccount()` calls, after the mark
 * and before `delete from users` in the same transaction. The tests are
 * left out, since they call it on purpose.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DELETE_ACCOUNT = path.join("server", "accounts", "deleteAccount.ts");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.ts$/.test(entry.name) && !/\.(?:test|itest)\.ts$/.test(entry.name) ? [full] : [];
  });
}

/** Each file of the server and its scripts that holds `pattern`, by its path from the repository's root. */
function holding(pattern: RegExp): string[] {
  return [...sources(path.join(ROOT, "server")), ...sources(path.join(ROOT, "scripts"))]
    .filter((file) => pattern.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(ROOT, file))
    .sort();
}

/** A function's text, from its declaration to the closing brace at the start of a line. */
function body(text: string, declaration: string): string {
  const start = text.indexOf(declaration);
  assert.ok(start >= 0, `${declaration} is in the file`);
  return text.slice(start, text.indexOf("\n}\n", start));
}

test("hoard_forget_account() is called only by leaveEachCampaign(), and that only by deleteAccount(), after the mark and before the account's own delete in the same transaction", () => {
  assert.deepEqual(holding(/hoard_forget_account\(/), [DELETE_ACCOUNT]);
  assert.deepEqual(holding(/(?<!function )\bleaveEachCampaign\(tx/), [DELETE_ACCOUNT]);
  const text = readFileSync(path.join(ROOT, DELETE_ACCOUNT), "utf8");
  assert.equal([...text.matchAll(/select hoard_forget_account\(\)/g)].length, 1, "one call of the function");
  assert.ok(body(text, "async function leaveEachCampaign(").includes('"select hoard_forget_account()"'), "the call is leaveEachCampaign()'s");
  assert.equal([...text.matchAll(/(?<!function )\bleaveEachCampaign\(tx/g)].length, 1, "one call of leaveEachCampaign()");
  const deletion = body(text, "export async function deleteAccount(");
  const mark = deletion.indexOf('await tx.query("update users set deleting = true where id = $1", [accountId]);');
  const leave = deletion.indexOf("await leaveEachCampaign(tx, accountId);");
  const own = deletion.indexOf('await tx.query("delete from users where id = $1", [accountId]);');
  assert.ok(mark > 0 && leave > mark, "deleteAccount() marks the account before it leaves each campaign");
  assert.ok(own > leave, "deleteAccount() leaves each campaign before its own delete, on the same transaction");
});

test("the scan finds a call outside deleteAccount.ts", () => {
  const found = (text: string) => /hoard_forget_account\(/.test(text);
  assert.ok(found('await tx.query("select hoard_forget_account()");'));
  assert.equal(/(?<!function )\bleaveEachCampaign\(tx/.test("async function leaveEachCampaign(tx: Queryable"), false, "a definition is no call");
});
