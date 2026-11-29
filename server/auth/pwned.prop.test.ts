import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import { MockAgent } from "undici";
import { runSettings } from "#core/testing/property.ts";
import { breachedPassword } from "./pwned.ts";

/*
 * The breached-password lookup over generated passwords
 * (docs/design/m1-accounts.md, sections 6 and 11, Password rules): what
 * leaves the server is the first 5 hex characters of the SHA-1 of the
 * password's NFC form and nothing more, whatever the password, and the
 * answer is `breached` exactly when the range counts that hash's suffix.
 * The alphabet mixes letters NFC composes with their combining marks, so
 * typings that differ only in normalization meet.
 */

const { seed, runs } = runSettings(process.env);

const PIECES = ["a", "e", "Z", "7", " ", "-", ":", "\n", "é", "é", "Å", "Å", "가", "\u{1f99d}"];
const password = fc.array(fc.constantFrom(...PIECES), { minLength: 1, maxLength: 60 }).map((p) => p.join(""));

function sha1(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex").toUpperCase();
}

let api: MockAgent;
const sent: Array<{ path: string; headers: string }> = [];
/** The suffixes the range API counts, and how many times, for the run in hand. */
let counted = new Map<string, number>();

before(() => {
  api = new MockAgent();
  api.disableNetConnect();
  api
    .get("https://api.pwnedpasswords.com")
    .intercept({ path: (p) => p.startsWith("/range/"), method: "GET" })
    .reply((opts) => {
      sent.push({ path: opts.path, headers: JSON.stringify(opts.headers) });
      const lines = [...counted].map(([suffix, n]) => `${suffix}:${n}`);
      return { statusCode: 200, data: lines.join("\r\n") };
    })
    .persist();
});

after(async () => {
  await api.close();
});

test("only the prefix of the NFC form's SHA-1 leaves the server, and the answer follows the range's count", async () => {
  await fc.assert(
    fc.asyncProperty(password, fc.constantFrom("absent", "padding", "counted"), fc.boolean(), async (p, listed, decomposed) => {
      const key = sha1(p.normalize("NFC"));
      counted = new Map([[sha1(`pad-${p}`).slice(5), 0]]);
      if (listed === "padding") counted.set(key.slice(5), 0);
      if (listed === "counted") counted.set(key.slice(5), 7);
      const from = sent.length;
      const result = await breachedPassword(api, decomposed ? p.normalize("NFD") : p);
      assert.equal(result, listed === "counted" ? "breached" : "clear");
      const calls = sent.slice(from);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.path, `/range/${key.slice(0, 5)}`);
      // The path is the prefix alone, so only the headers could carry more. A
      // short password could match a header's own text, so those are left out.
      const leaks = [key.slice(5), key.slice(5).toLowerCase(), ...(p.length >= 12 ? [p, p.normalize("NFC")] : [])];
      for (const leak of leaks) assert.ok(!calls[0]?.headers.includes(leak), "nothing more of the password or its hash");
    }),
    { seed, numRuns: runs ?? 300 },
  );
});
