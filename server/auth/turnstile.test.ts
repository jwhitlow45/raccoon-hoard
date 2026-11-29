import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { MockAgent } from "undici";
import { HttpError } from "./http.ts";
import { requireSolvedCheck, turnstileEnabled, turnstileRemoteIp, verifyTurnstile } from "./turnstile.ts";

/**
 * Turnstile's siteverify call (docs/design/m1-accounts.md, sections 6 and
 * 11, Turnstile) against a stub dispatcher standing in for Cloudflare:
 * solved, refused, a 5xx, a timeout and a network error, which fail
 * closed, a token solved on another host in production, and an overlong
 * token, which never leaves the server.
 */

const TOKEN_MAX = 2_048;

type Seen = { secret: string | null; response: string | null; remoteip: string | null };

/** Cloudflare as each token asks it to answer, recording what each call sent. */
function cloudflare(): { agent: MockAgent; seen: Seen[] } {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const seen: Seen[] = [];
  // First, since the first interceptor that matches answers.
  agent
    .get("https://challenges.cloudflare.com")
    .intercept({ path: "/turnstile/v0/siteverify", method: "POST", body: (body) => new URLSearchParams(body).get("response") === "slow" })
    .reply(200, { success: true, hostname: "hoard.example.com" })
    .delay(2_000)
    .persist();
  agent
    .get("https://challenges.cloudflare.com")
    .intercept({ path: "/turnstile/v0/siteverify", method: "POST" })
    .reply((opts) => {
      const form = new URLSearchParams(String(opts.body));
      const token = form.get("response");
      seen.push({ secret: form.get("secret"), response: token, remoteip: form.get("remoteip") });
      const json = (statusCode: number, data: object) => ({ statusCode, data: JSON.stringify(data), responseOptions: { headers: { "content-type": "application/json" } } });
      // A 5xx whose body says solved, so only its status can make it unavailable.
      if (token === "server-error") return json(502, { success: true, hostname: "hoard.example.com" });
      if (token === "not-json") return { statusCode: 200, data: "<html>" };
      // Only a JSON true is solved, never a value that is merely truthy.
      if (token === "truthy") return json(200, { success: "true", hostname: "hoard.example.com" });
      return json(200, { success: token !== "refused", hostname: token === "elsewhere" ? "elsewhere.example.com" : "hoard.example.com" });
    })
    .persist();
  return { agent, seen };
}

/** `secret` null is a server without Turnstile. */
const config = (production: boolean, secret: string | null = "test-secret") => ({ TURNSTILE_SECRET: secret ?? undefined, production, publicOrigin: "https://hoard.example.com" });

describe("verifyTurnstile", () => {
  let cf: ReturnType<typeof cloudflare>;
  before(() => {
    cf = cloudflare();
  });
  after(async () => {
    await cf.agent.close();
  });

  test("a solved token counts, and the call carries the secret, the token and the visitor's own address", async () => {
    const before = cf.seen.length;
    assert.equal(await verifyTurnstile(config(true), cf.agent, "solved", "2001:db8::7"), "ok");
    assert.deepEqual(cf.seen.slice(before), [{ secret: "test-secret", response: "solved", remoteip: "2001:db8::7" }]);
  });

  test("with no visitor's address known, the call carries no remoteip at all", async () => {
    const before = cf.seen.length;
    assert.equal(await verifyTurnstile(config(true), cf.agent, "solved", null), "ok");
    assert.deepEqual(cf.seen.slice(before), [{ secret: "test-secret", response: "solved", remoteip: null }]);
  });

  test("a token Cloudflare refuses fails, and so does an answer whose success is anything but true", async () => {
    assert.equal(await verifyTurnstile(config(false), cf.agent, "refused", "203.0.113.5"), "failed");
    assert.equal(await verifyTurnstile(config(false), cf.agent, "truthy", "203.0.113.5"), "failed");
  });

  test("in production, a token solved on another hostname does not count", async () => {
    assert.equal(await verifyTurnstile(config(true), cf.agent, "elsewhere", "203.0.113.5"), "failed");
  });

  test("outside production the hostname is not checked, since test keys report a placeholder", async () => {
    assert.equal(await verifyTurnstile(config(false), cf.agent, "elsewhere", "203.0.113.5"), "ok");
  });

  test("a 5xx, an answer that is not JSON, a timeout and a network error are unavailable, so the check fails closed", async () => {
    assert.equal(await verifyTurnstile(config(false), cf.agent, "server-error", "203.0.113.5"), "unavailable");
    assert.equal(await verifyTurnstile(config(false), cf.agent, "not-json", "203.0.113.5"), "unavailable");
    const started = Date.now();
    assert.equal(await verifyTurnstile(config(false), cf.agent, "slow", "203.0.113.5", 200), "unavailable");
    assert.ok(Date.now() - started < 1_500, "the timeout ends the wait");

    const down = new MockAgent();
    down.disableNetConnect();
    down.get("https://challenges.cloudflare.com").intercept({ path: "/turnstile/v0/siteverify", method: "POST" }).replyWithError(new Error("connect ECONNREFUSED"));
    try {
      assert.equal(await verifyTurnstile(config(false), down, "solved", "203.0.113.5"), "unavailable");
    } finally {
      await down.close();
    }
  });

  test("a missing or overlong token fails without a call", async () => {
    const before = cf.seen.length;
    assert.equal(await verifyTurnstile(config(false), cf.agent, undefined, "203.0.113.5"), "failed");
    assert.equal(await verifyTurnstile(config(false), cf.agent, "", "203.0.113.5"), "failed");
    assert.equal(await verifyTurnstile(config(false), cf.agent, "x".repeat(TOKEN_MAX + 1), "203.0.113.5"), "failed");
    assert.equal(cf.seen.length, before);
    // The longest token the body takes still goes out.
    assert.equal(await verifyTurnstile(config(false), cf.agent, "x".repeat(TOKEN_MAX), "203.0.113.5"), "ok");
  });

  test("without a secret there is no check and no call", async () => {
    const before = cf.seen.length;
    assert.equal(turnstileEnabled({ TURNSTILE_SECRET: undefined }), false);
    assert.equal(await verifyTurnstile(config(false, null), cf.agent, undefined, "203.0.113.5"), "ok");
    assert.equal(cf.seen.length, before);
  });
});

test("remoteip is the visitor's address from CF-Connecting-IP when that is trusted, and nothing otherwise", () => {
  const req = { socket: { remoteAddress: "172.18.0.4" }, headers: { "cf-connecting-ip": "203.0.113.5" } } as unknown as Parameters<typeof turnstileRemoteIp>[0];
  assert.equal(turnstileRemoteIp(req, { TRUST_CF_CONNECTING_IP: "1" }), "203.0.113.5");
  assert.equal(turnstileRemoteIp(req, { TRUST_CF_CONNECTING_IP: "0" }), null, "never the front end's own address");
});

describe("requireSolvedCheck", () => {
  let cf: ReturnType<typeof cloudflare>;
  before(() => {
    cf = cloudflare();
  });
  after(async () => {
    await cf.agent.close();
  });

  /** The refusal a token earns, and every line the check wrote. */
  async function refusal(token: string | undefined, secret: string | null = "test-secret"): Promise<{ code: string | null; status: number | null; lines: unknown[][] }> {
    const lines: unknown[][] = [];
    const log = { warn: (...args: unknown[]) => void lines.push(args) };
    try {
      await requireSolvedCheck(config(false, secret), cf.agent, token, "203.0.113.5", log);
      return { code: null, status: null, lines };
    } catch (err) {
      assert.ok(err instanceof HttpError);
      return { code: err.code, status: err.status, lines };
    }
  }

  test("passes a solved token and asks nothing without a secret", async () => {
    assert.deepEqual(await refusal("solved"), { code: null, status: null, lines: [] });
    assert.deepEqual(await refusal(undefined, null), { code: null, status: null, lines: [] });
  });

  test("answers 403 turnstile_required without a token, before any call", async () => {
    const before = cf.seen.length;
    assert.deepEqual(await refusal(undefined), { code: "turnstile_required", status: 403, lines: [] });
    assert.deepEqual(await refusal(""), { code: "turnstile_required", status: 403, lines: [] });
    assert.equal(cf.seen.length, before);
  });

  test("answers 403 turnstile_failed for a refused or overlong token", async () => {
    assert.deepEqual(await refusal("refused"), { code: "turnstile_failed", status: 403, lines: [] });
    assert.deepEqual(await refusal("x".repeat(TOKEN_MAX + 1)), { code: "turnstile_failed", status: 403, lines: [] });
  });

  test("answers 503 turnstile_unavailable when Cloudflare does not answer, with one warn line that holds nothing else", async () => {
    assert.deepEqual(await refusal("server-error"), { code: "turnstile_unavailable", status: 503, lines: [["turnstile unavailable"]] });
  });
});
