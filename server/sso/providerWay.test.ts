import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import fc from "fast-check";
import { runSettings } from "#core/testing/property.ts";
import { createEgress, type Egress } from "../egress.ts";
import { startEgressStub, type EgressStub } from "../fixtures/egressStub.ts";
import type { ProviderFetch } from "./oidc.ts";
import { ANSWER_MAX_BYTES, providerWay, REQUESTS_AT_ONCE } from "./providerWay.ts";

/** The server's way to the provider, through the stand-in for squid's strict port (docs/design/sso.md, section 6). */

const { seed, runs } = runSettings(process.env);
const HOST = "auth.example.com";
const OTHER = "keys.example.com";
const SSO = { issuer: `https://${HOST}/realms/table`, hosts: [HOST, OTHER] };
const GET = { method: "GET", headers: { accept: "application/json" } } as const;

let stub: EgressStub;
let egress: Egress;

before(async () => {
  stub = await startEgressStub();
  egress = createEgress({ production: false, EGRESS_STRICT_PROXY: stub.strictProxy }, { tls: { ca: stub.ca } });
});

beforeEach(() => {
  stub.strictHosts.clear();
  for (const host of [HOST, OTHER, "elsewhere.example.com"]) stub.strictHosts.add(host);
  stub.tunnels.length = 0;
  stub.requests.length = 0;
  stub.pictures.clear();
});

after(async () => {
  await egress?.close();
  await stub?.close();
});

describe("the way to the provider", () => {
  test("goes through the strict port to the issuer's host and the others the settings name, with the request's own method, headers and body", async () => {
    const { fetch } = providerWay(SSO, egress.strict);
    let seen = "";
    stub.pictures.set(`${HOST}/token`, (req, res) => {
      req.on("data", (chunk: Buffer) => (seen += chunk.toString()));
      req.on("end", () => res.writeHead(401).end("no, thé"));
    });
    stub.picture(OTHER, "/jwks", Buffer.from('{"keys":[]}'), "application/json");
    assert.deepEqual(await fetch(`https://${HOST}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic eA==" }, body: "code=a+b" }), { status: 401, text: "no, thé" });
    assert.equal(seen, "code=a+b");
    assert.equal(stub.requests[0]?.headers.authorization, "Basic eA==");
    assert.deepEqual(await fetch(`https://${OTHER}/jwks`, GET), { status: 200, text: '{"keys":[]}' });
    assert.deepEqual(stub.tunnels, [HOST, OTHER].map((host) => ({ port: "strict", target: `${host}:443`, status: 200 })));
  });

  test("refuses every other host, port, scheme and any address with credentials before a request leaves, and names the host for the log", async () => {
    const way = providerWay(SSO, egress.strict);
    assert.equal(way.refusedHost(`https://${OTHER}/jwks`), null);
    for (const [url, host] of [
      ["https://elsewhere.example.com/token", "elsewhere.example.com"],
      [`https://sub.${HOST}/token`, `sub.${HOST}`],
      [`https://${HOST}.evil.example/token`, `${HOST}.evil.example`],
      [`https://${HOST}:8443/token`, `${HOST}:8443`],
      [`http://${HOST}/token`, HOST],
      [`https://j@${HOST}/token`, HOST],
      [`https://:x@${HOST}/token`, HOST],
      ["https://192.168.1.20/token", "192.168.1.20"],
      ["http://127.0.0.1:5432/", "127.0.0.1:5432"],
    ] as const) {
      assert.equal(way.refusedHost(url), host);
      await assert.rejects(way.fetch(url, GET), { code: "host_not_allowed" }, url);
    }
    assert.deepEqual(stub.tunnels, []);
  });

  test("takes a redirect as the answer and goes nowhere", async () => {
    stub.pictures.set(`${HOST}/jwks`, (_req, res) => res.writeHead(302, { location: `https://${OTHER}/jwks` }).end());
    assert.equal((await providerWay(SSO, egress.strict).fetch(`https://${HOST}/jwks`, GET)).status, 302);
    assert.deepEqual(stub.requests.map((r) => `${r.host}${r.path}`), [`${HOST}/jwks`]);
  });

  test("reads an answer of 1 MiB, and none larger, whether or not it says its length", async () => {
    const { fetch } = providerWay(SSO, egress.strict);
    const full = Buffer.alloc(ANSWER_MAX_BYTES, "a");
    stub.picture(HOST, "/full", full);
    stub.pictures.set(`${HOST}/said`, (_req, res) => {
      res.writeHead(200, { "content-length": String(ANSWER_MAX_BYTES + 1) });
      res.write("a");
    });
    stub.pictures.set(`${HOST}/unsaid`, (_req, res) => {
      res.writeHead(200);
      res.write(full);
      res.end("a");
    });
    assert.equal((await fetch(`https://${HOST}/full`, GET)).text.length, ANSWER_MAX_BYTES);
    await assert.rejects(fetch(`https://${HOST}/said`, GET), { code: "answer_too_large" });
    await assert.rejects(fetch(`https://${HOST}/unsaid`, GET), { code: "answer_too_large" });
  });

  // What an owner sees whose settings the proxy was not started with, or whose OIDC_ADDRESS is missing.
  test("a tunnel the proxy refuses says so with the proxy's status, and a proxy that is not there with the connection's code", async () => {
    stub.strictHosts.delete(HOST);
    await assert.rejects(providerWay(SSO, egress.strict).fetch(`https://${HOST}/jwks`, GET), { code: "proxy_refused_403" });
    const gone = createEgress({ production: false, EGRESS_STRICT_PROXY: "http://127.0.0.1:1" });
    try {
      await assert.rejects(providerWay(SSO, gone.strict).fetch(`https://${HOST}/jwks`, GET), { code: "ECONNREFUSED" });
    } finally {
      await gone.close();
    }
  });

  test("gives up on a provider that never answers, and on one that stops halfway", { timeout: 10_000 }, async () => {
    const { fetch } = providerWay(SSO, egress.strict, 300);
    stub.pictures.set(`${HOST}/silent`, () => undefined);
    stub.pictures.set(`${HOST}/halfway`, (_req, res) => {
      res.writeHead(200);
      res.write("{");
    });
    await assert.rejects(fetch(`https://${HOST}/silent`, GET), { name: "TimeoutError" });
    await assert.rejects(fetch(`https://${HOST}/halfway`, GET), { name: "TimeoutError" });
  });

  test("a loopback provider, for development, is reached directly and at its own port alone", async () => {
    const server: Server = createServer((_req, res) => res.end("here"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const { fetch } = providerWay({ issuer: `http://127.0.0.1:${port}`, hosts: ["127.0.0.1"] }, egress.strict);
      assert.deepEqual(await fetch(`http://127.0.0.1:${port}/jwks`, GET), { status: 200, text: "here" });
      assert.deepEqual(stub.tunnels, []);
      for (const url of [`http://127.0.0.1:${port === 1 ? 2 : 1}/jwks`, `https://127.0.0.1:${port}/jwks`, `https://${HOST}/jwks`, "http://localhost/"]) await assert.rejects(fetch(url, GET), /the settings do not name/, url);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("requests at once", () => {
  /** Long past the limit of any request here, whatever else the machine does. */
  const ENDS_MS = 1_750;
  let tries = 0;

  /** A request that has to end. One that waits for a slot nobody gives back would otherwise take the whole test's time, and be told as a slow test. */
  function ends<T>(asked: Promise<T>): Promise<T> {
    return Promise.race([asked, sleep(ENDS_MS, undefined, { ref: false }).then(() => assert.fail("settled: a request never ended"))]);
  }

  /**
   * Random requests against a provider that answers, answers late, stops halfway, refuses or says nothing.
   *
   * - `ceiling`: the provider never holds more than 4 of them. One the server has let go of no longer counts, since the provider can hear of its closing after the next request.
   * - `settled`: every request ends, by its own limit at the latest.
   * - `right`: one that was answered in time has its own answer.
   * - `returned`: afterwards 4 fit at once again, so no way to end leaks a slot.
   */
  test("never pass 4, whatever each of them does, and every slot comes back", { timeout: 120_000 }, async () => {
    const LIMIT = 250;
    const act = fc.record({ kind: fc.constantFrom("answer", "late", "halfway", "silent", "large", "reset", "refused"), wait: fc.integer({ min: 0, max: 60 }), after: fc.integer({ min: 0, max: 80 }) });
    let round = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(act, { minLength: 1, maxLength: 14 }), async (acts) => {
        const { fetch } = providerWay(SSO, egress.strict, LIMIT);
        // Addresses of its own, so a request of the round before that arrives late is not taken for one of these.
        const at = `${HOST}/${round++}`;
        const [open, ended] = [new Set<number>(), new Set<number>()];
        let most = 0;
        acts.forEach(({ kind, wait }, i) => {
          stub.pictures.set(`${at}/${i}`, (_req, res) => {
            if (!ended.has(i)) open.add(i);
            most = Math.max(most, open.size);
            res.on("close", () => open.delete(i));
            void sleep(kind === "late" ? LIMIT * 2 : wait).then(() => {
              if (res.destroyed) return;
              if (kind === "answer" || kind === "late") res.end(String(i));
              else if (kind === "halfway") res.write("x");
              else if (kind === "large") res.writeHead(200, { "content-length": String(ANSWER_MAX_BYTES + 1) }).write("x");
              else if (kind === "reset") res.socket?.destroy();
            });
          });
        });
        const results = await Promise.all(
          acts.map(async ({ kind, after: start }, i) => {
            await sleep(start);
            const began = performance.now();
            const text = await ends(fetch(`https://${kind === "refused" ? "elsewhere.example.com/" : `${at}/`}${i}`, GET).then((r) => r.text, () => null));
            open.delete(i);
            ended.add(i);
            return { text, took: performance.now() - began };
          }),
        );
        assert.ok(most <= REQUESTS_AT_ONCE, `ceiling: ${most} at once`);
        results.forEach(({ text, took }, i) => {
          assert.ok(took < ENDS_MS, `settled: ${took} ms`);
          if (text !== null) assert.equal(`${acts[i]?.kind} ${text}`, `answer ${i}`, "right");
        });
        assert.ok(await fourAgain(fetch), "returned");
      }),
      // A failure is told as it is: fast-check's search for a smaller case would run into the test's own limit, which hides what failed.
      { seed, numRuns: runs ?? 12, endOnFailure: true },
    );
  });

  test("a request whose tunnel the proxy leaves unanswered gives its slot back at its own limit, and those that waited in vain take none", { timeout: 20_000 }, async () => {
    let swallow = true;
    let connects = 0;
    const sockets = new Set<Socket>();
    const proxy = createTcpServer((client) => {
      sockets.add(client.on("error", () => undefined));
      if (swallow) return void client.once("data", () => connects++);
      const upstream = connect(Number(new URL(stub.strictProxy).port), "127.0.0.1");
      sockets.add(upstream.on("error", () => undefined));
      client.pipe(upstream).pipe(client);
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const out = createEgress({ production: false, EGRESS_STRICT_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` }, { tls: { ca: stub.ca }, connectAnswerMs: 1_000 });
    try {
      const { fetch } = providerWay(SSO, out.strict, 300);
      const began = performance.now();
      const results = await Promise.allSettled(Array.from({ length: 9 }, () => fetch(`https://${HOST}/again`, GET)));
      assert.ok(performance.now() - began < 900, "each gave up by its own limit");
      assert.ok(results.every((r) => r.status === "rejected" && (r.reason as Error).name === "TimeoutError"));
      assert.ok(connects >= 1 && connects <= REQUESTS_AT_ONCE, `${connects} tunnels asked for`);
      swallow = false;
      assert.ok(await fourAgain(fetch), "returned");
    } finally {
      for (const socket of sockets) socket.destroy();
      await out.close();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  /**
   * Whether four fit at once: none is answered before all four are there.
   * Tried again while tunnels of requests given up on are still on their
   * way back, each time at an address of its own, or three and one left
   * over from the try before would pass for four.
   */
  async function fourAgain(fetch: ProviderFetch): Promise<boolean> {
    for (let i = 0; i < 20; i++) {
      const at = `${HOST}/again/${tries++}`;
      const here: ServerResponse[] = [];
      stub.pictures.set(at, (_req, res) => {
        if (here.push(res) === REQUESTS_AT_ONCE) for (const each of here) each.end("again");
      });
      const texts = await Promise.all(Array.from({ length: REQUESTS_AT_ONCE }, () => ends(fetch(`https://${at}`, GET).then((r) => r.text, () => ""))));
      if (texts.every((text) => text === "again")) return true;
    }
    return false;
  }
});
