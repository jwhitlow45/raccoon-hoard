import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { MockAgent } from "undici";
import { HttpError } from "./http.ts";
import { breachCheckEnabled, breachedPassword, requireNewPassword } from "./pwned.ts";

/**
 * The breached-password check (docs/design/m1-accounts.md, sections 6 and
 * 11, Password rules) against a stub dispatcher standing in for the Pwned
 * Passwords range API: only the SHA-1's first 5 hex characters leave the
 * server, with `Add-Padding: true`, a suffix the answer counts is
 * breached and a padding line counted 0 is not, and an API that does not
 * answer takes the password, with one line that says so.
 */

const BREACHED = "harbor-kettle-otter-lantern-maple-leaked";
const CLEAR = "harbor-kettle-otter-lantern-maple-fresh";
const PADDED = "harbor-kettle-otter-lantern-maple-padded";
const DOWN = "harbor-kettle-otter-lantern-maple-down";
const SLOW = "harbor-kettle-otter-lantern-maple-slow";
const HUGE = "harbor-kettle-otter-lantern-maple-huge";
const LOWER = "harbor-kettle-otter-lantern-maple-lower";
const HTML = "harbor-kettle-otter-lantern-maple-html";
const EMPTY = "harbor-kettle-otter-lantern-maple-empty";
const MANGLED = "harbor-kettle-otter-lantern-maple-mangled";

function sha1(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex").toUpperCase();
}

const prefix = (password: string) => sha1(password).slice(0, 5);
const suffix = (password: string) => sha1(password).slice(5);

/** A padded answer: 800 lines the API has never seen, counted 0, beside `lines`. */
function padded(lines: string[]): string {
  const pad = Array.from({ length: 800 }, (_, i) => `${sha1(`pad-${i}`).slice(5)}:0`);
  return [...lines, ...pad].sort().join("\r\n");
}

type Seen = { path: string; padding: string | undefined; body: unknown };

function rangeApi(): { agent: MockAgent; seen: Seen[] } {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const seen: Seen[] = [];
  const api = agent.get("https://api.pwnedpasswords.com");
  api.intercept({ path: `/range/${prefix(SLOW)}`, method: "GET" }).reply(200, padded([])).delay(2_000).persist();
  api
    .intercept({ path: (p) => p.startsWith("/range/"), method: "GET" })
    .reply((opts) => {
      const headers = opts.headers as Record<string, string>;
      seen.push({ path: opts.path, padding: headers["add-padding"] ?? headers["Add-Padding"], body: opts.body });
      const asked = opts.path.slice("/range/".length);
      if (asked === prefix(DOWN)) return { statusCode: 503, data: padded([`${suffix(DOWN)}:9`]) };
      if (asked === prefix(HUGE)) return { statusCode: 200, data: `${"0".repeat(300 * 1024)}\r\n${suffix(HUGE)}:1` };
      if (asked === prefix(BREACHED)) return { statusCode: 200, data: padded([`${suffix(BREACHED)}:3861493`]) };
      if (asked === prefix(PADDED)) return { statusCode: 200, data: padded([`${suffix(PADDED)}:0`]) };
      if (asked === prefix(LOWER)) return { statusCode: 200, data: padded([`${suffix(LOWER).toLowerCase()}:2`]) };
      if (asked === prefix(HTML)) return { statusCode: 200, data: "<!doctype html><title>Down for maintenance</title>" };
      if (asked === prefix(EMPTY)) return { statusCode: 200, data: "" };
      // Rows of the right shape around one that is cut short, as a proxy might leave an answer.
      if (asked === prefix(MANGLED)) return { statusCode: 200, data: padded([suffix(MANGLED).slice(0, 20)]) };
      return { statusCode: 200, data: padded([]) };
    })
    .persist();
  return { agent, seen };
}

describe("breachedPassword", () => {
  let api: ReturnType<typeof rangeApi>;
  before(() => {
    api = rangeApi();
  });
  after(async () => {
    await api.agent.close();
  });

  test("sends the SHA-1's first 5 hex characters alone, asking for padding, with no body", async () => {
    const before = api.seen.length;
    assert.equal(await breachedPassword(api.agent, CLEAR), "clear");
    const [call] = api.seen.slice(before);
    assert.deepEqual(call, { path: `/range/${prefix(CLEAR)}`, padding: "true", body: null });
    assert.match(prefix(CLEAR), /^[0-9A-F]{5}$/);
    assert.ok(!call?.path.includes(suffix(CLEAR)) && !call?.path.includes(CLEAR));
  });

  test("a suffix the answer counts is breached, in either case, and one it counts 0 is padding", async () => {
    assert.equal(await breachedPassword(api.agent, BREACHED), "breached");
    assert.equal(await breachedPassword(api.agent, LOWER), "breached");
    assert.equal(await breachedPassword(api.agent, PADDED), "clear");
  });

  test("looks the NFC form up, so a decomposed and a composed typing are one password", async () => {
    const before = api.seen.length;
    await breachedPassword(api.agent, "café-harbor-kettle-otter-lantern");
    await breachedPassword(api.agent, "café-harbor-kettle-otter-lantern");
    const [a, b] = api.seen.slice(before);
    assert.equal(a?.path, `/range/${prefix("café-harbor-kettle-otter-lantern")}`);
    assert.equal(a?.path, b?.path);
  });

  test("a 200 that is not range rows is unavailable, never clear: a page, an empty answer and a row cut short", async () => {
    for (const password of [HTML, EMPTY, MANGLED]) assert.equal(await breachedPassword(api.agent, password), "unavailable", password);
  });

  test("an error status, a timeout, an answer far too long for a range and a network error are unavailable", async () => {
    assert.equal(await breachedPassword(api.agent, DOWN), "unavailable");
    const started = Date.now();
    assert.equal(await breachedPassword(api.agent, SLOW, 200), "unavailable");
    assert.ok(Date.now() - started < 1_500, "the timeout ends the wait");
    assert.equal(await breachedPassword(api.agent, HUGE), "unavailable");
    const down = new MockAgent();
    down.disableNetConnect();
    down.get("https://api.pwnedpasswords.com").intercept({ path: (p) => p.startsWith("/range/"), method: "GET" }).replyWithError(new Error("connect ECONNREFUSED"));
    try {
      assert.equal(await breachedPassword(down, CLEAR), "unavailable");
    } finally {
      await down.close();
    }
  });
});

describe("requireNewPassword", () => {
  let api: ReturnType<typeof rangeApi>;
  before(() => {
    api = rangeApi();
  });
  after(async () => {
    await api.agent.close();
  });

  const context = { email: "bree@example.com", displayName: "Bree" };
  const on = { PWNED_PASSWORDS: "1" as const };
  const off = { PWNED_PASSWORDS: "0" as const };

  async function refusal(password: string, config: { PWNED_PASSWORDS: "0" | "1" }): Promise<{ reason: unknown; lines: unknown[][] }> {
    const lines: unknown[][] = [];
    const log = { warn: (...args: unknown[]) => void lines.push(args) };
    try {
      await requireNewPassword({ config, strict: api.agent }, password, context, log);
      return { reason: null, lines };
    } catch (err) {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 400);
      assert.equal(err.code, "password_rejected");
      return { reason: err.extra?.reason, lines };
    }
  }

  test("is off unless PWNED_PASSWORDS is 1, and then asks nothing", async () => {
    assert.equal(breachCheckEnabled(off), false);
    assert.equal(breachCheckEnabled(on), true);
    const before = api.seen.length;
    assert.deepEqual(await refusal(BREACHED, off), { reason: null, lines: [] });
    assert.equal(api.seen.length, before);
  });

  test("refuses a breached password as breached", async () => {
    assert.deepEqual(await refusal(BREACHED, on), { reason: "breached", lines: [] });
    assert.deepEqual(await refusal(CLEAR, on), { reason: null, lines: [] });
  });

  test("checks the length, list and context rules first, and asks the API nothing for a password they refuse", async () => {
    const before = api.seen.length;
    assert.deepEqual(await refusal("short", on), { reason: "too_short", lines: [] });
    assert.deepEqual(await refusal("bree@example.com", on), { reason: "too_personal", lines: [] });
    assert.deepEqual(await refusal("aaaaaaaaaaaaaaaaaaaa", on), { reason: "too_common", lines: [] });
    assert.equal(api.seen.length, before);
  });

  test("takes the password when the API does not answer, with one warn line that holds nothing else", async () => {
    assert.deepEqual(await refusal(DOWN, on), { reason: null, lines: [["breach check unavailable"]] });
  });
});
