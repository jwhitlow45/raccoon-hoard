import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { request, type Dispatcher } from "undici";
import { createEgress, lookupPublic, proxyAgent, TunnelCount, tunnelHop } from "../egress.ts";
import { startEgressStub, type EgressStub } from "../fixtures/egressStub.ts";
import { until } from "../fixtures/live.ts";

/**
 * The outbound counts through real CONNECTs (docs/design/m5-coediting.md,
 * section 7, Connections, section 12's Upgrade row, D-261222-45,
 * M5D-OPUS-68): the strict proxy's 8 tunnels held from before each
 * CONNECT until its socket closes, across origins, the ninth waiting and
 * opening no socket, failed CONNECTs giving their slots back, a waiter
 * that left never opening one, the lookups' share of 4, which the sign-in
 * provider's requests count in, and the public
 * way's 4 hops, and one request a tunnel when the server behind it offers
 * HTTP/2. A CONNECT proxy of the test's own stands in for squid's strict
 * port, in front of the egress stub's TLS server, and of an HTTP/2 server
 * for `h2.example.com`.
 */

let stub: EgressStub;
let proxy: http.Server;
let proxyUrl: string;
/** Each CONNECT the test's proxy saw, by its target. */
const connects: string[] = [];
/** Targets the test's proxy refuses with 403, or never answers. */
const refuse = new Set<string>();
const silent = new Set<string>();
/** Answers the test holds open, by host. */
const held = new Map<string, Array<() => void>>();
/** The proxy's tunnels, which no HTTP close reaches. */
const tunnels = new Set<net.Socket>();
/** Targets the proxy sends to a server of their own, by host, in place of the egress stub's. */
const upstreams = new Map<string, number>();
/** A server that offers HTTP/2 first and takes HTTP/1.1 too, as a host behind Cloudflare does. */
let h2: { server: http2.Http2SecureServer; ca: string; dir: string };

before(async () => {
  stub = await startEgressStub();
  h2 = await startH2();
  upstreams.set("h2.example.com", (h2.server.address() as AddressInfo).port);
  proxy = http.createServer();
  proxy.on("connect", (req: http.IncomingMessage, client: net.Socket) => {
    const target = req.url ?? "";
    connects.push(target);
    tunnels.add(client);
    client.on("close", () => tunnels.delete(client));
    client.on("error", () => undefined);
    if (silent.has(target.replace(/:443$/, ""))) return;
    if (refuse.has(target.replace(/:443$/, ""))) {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = net.connect(upstreams.get(target.replace(/:443$/, "")) ?? stub.tlsPort, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
});

after(async () => {
  for (const t of tunnels) t.destroy();
  proxy.closeAllConnections();
  await new Promise((resolve) => proxy.close(resolve));
  await stub.close();
  await new Promise((resolve) => h2.server.close(resolve));
  rmSync(h2.dir, { recursive: true, force: true });
});

/** An HTTP/2 server with a certificate of its own, for `h2.example.com`, that answers each request with its HTTP version. */
async function startH2(): Promise<{ server: http2.Http2SecureServer; ca: string; dir: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), "hoard-h2-"));
  const [key, cert] = [path.join(dir, "key.pem"), path.join(dir, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=hoard h2 stub", "-addext", "subjectAltName=DNS:h2.example.com"], { stdio: "ignore" });
  const ca = readFileSync(cert, "utf8");
  const server = http2.createSecureServer({ key: readFileSync(key, "utf8"), cert: ca, allowHTTP1: true }, (req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(req.httpVersion);
  });
  // A session a failed test left open would hold the server's close. Past the test's own 1-second wait, so an idle
  // session still shows as a held slot.
  server.on("session", (session) => session.setTimeout(5_000, () => session.close()));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, ca, dir };
}

/** A picture at `https://host/held` whose answer waits until the test lets it go. */
function holdAt(host: string): void {
  stub.pictures.set(`${host}/held`, (_req, res) => {
    const list = held.get(host) ?? [];
    list.push(() => res.writeHead(200, { "content-type": "text/plain" }).end("ok"));
    held.set(host, list);
  });
}

function letGo(host: string): void {
  for (const go of held.get(host)?.splice(0) ?? []) go();
}

function counted(): { count: TunnelCount; agent: ReturnType<typeof proxyAgent> } {
  const count = new TunnelCount(8, { lookup: 4 });
  return { count, agent: proxyAgent(proxyUrl, 1_000, { ca: stub.ca }, count) };
}

async function get(agent: Dispatcher, url: string, signal?: AbortSignal): Promise<number> {
  const res = await request(url, { dispatcher: agent, ...(signal ? { signal } : {}) });
  await res.body.text();
  return res.statusCode;
}

const quiet = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the strict proxy's count", () => {
  test("eight tunnels to eight origins stay open, the ninth waits and opens no socket, and takes the slot the first one's close gives back", async () => {
    const { count, agent } = counted();
    const hosts = "abcdefghi".split("").map((c) => `${c}.example.com`);
    hosts.forEach(holdAt);
    connects.length = 0;
    const first8 = hosts.slice(0, 8).map((h) => get(agent, `https://${h}/held`));
    await until("eight tunnels", () => connects.length === 8 && count.held === 8);
    const ninth = get(agent, `https://${hosts[8]}/held`);
    await quiet();
    assert.equal(connects.length, 8, "the ninth opened no socket");
    assert.equal(count.waiting, 1);
    letGo(hosts[0]!);
    assert.equal(await first8[0], 200);
    await until("the ninth's CONNECT", () => connects.length === 9);
    assert.ok(count.held <= 8);
    for (const h of hosts) letGo(h);
    await until("the rest held", () => held.size > 0 && [...held.values()].every((l) => l.length === 0) && count.held === 0, 5_000).catch(() => undefined);
    await Promise.all([...first8, ninth]);
    await until("every slot back", () => count.held === 0);
    await agent.close();
  });

  test("CONNECTs refused or never answered give their slots back, and a good one after them goes through", async () => {
    const { count, agent } = counted();
    refuse.add("refused.example.com");
    silent.add("silent.example.com");
    const failures = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => get(agent, `https://${i % 4 === 0 ? "silent" : "refused"}.example.com/x`)));
    assert.ok(failures.every((f) => f.status === "rejected"));
    await until("every slot back", () => count.held === 0);
    stub.pictures.set("ok.example.com/x", (_req, res) => res.writeHead(200).end("ok"));
    assert.equal(await get(agent, "https://ok.example.com/x"), 200);
    await until("its slot back", () => count.held === 0);
    await agent.close();
  });

  test("a waiter whose request ends first leaves the queue, leaks no slot and never opens a socket", async () => {
    const { count, agent } = counted();
    const hosts = "jklmnopq".split("").map((c) => `${c}.example.com`);
    hosts.forEach(holdAt);
    connects.length = 0;
    const first8 = hosts.map((h) => get(agent, `https://${h}/held`));
    await until("eight tunnels", () => count.held === 8);
    await assert.rejects(get(agent, "https://late.example.com/x", AbortSignal.timeout(200)));
    await until("the waiter left", () => count.waiting === 0, 6_000);
    for (const h of hosts) letGo(h);
    await Promise.all(first8);
    await quiet();
    assert.ok(!connects.some((t) => t.startsWith("late.example.com")), "no CONNECT for the waiter that left");
    await until("every slot back", () => count.held === 0);
    await agent.close();
  });

  test("lookups hold at most 4 of the 8, so a sign-in check never waits behind image fetches (M5D-OPUS-68)", async () => {
    const { count, agent } = counted();
    const answers: Array<() => void> = [];
    for (let i = 0; i < 5; i++) {
      stub.dns.set(`look${i}.example.com`, (res) => {
        answers.push(() => {
          res.writeHead(200, { "content-type": "application/dns-json" });
          res.end(JSON.stringify({ Status: 0, Answer: [{ name: "x", type: 1, TTL: 60, data: "93.184.215.14" }] }));
        });
      });
    }
    const lookups = Array.from({ length: 5 }, (_, i) => lookupPublic(`look${i}.example.com`, agent, AbortSignal.timeout(10_000)));
    await until("four lookups' tunnels", () => count.heldBy("lookup") === 4);
    await quiet();
    assert.equal(count.heldBy("lookup"), 4, "the fifth lookup waits");
    stub.pictures.set("turnstile.example.com/check", (_req, res) => res.writeHead(200).end("{}"));
    assert.equal(await get(agent, "https://turnstile.example.com/check"), 200, "the check took a free slot past the waiting lookup");
    for (let i = 0; i < 5; i++) {
      await until("a lookup's answer to give", () => answers.length > 0);
      answers.shift()!();
    }
    await Promise.all(lookups);
    await until("every slot back", () => count.held === 0);
    await agent.close();
  });

  test("the sign-in provider's requests count in the lookups' 4, so a provider that hangs leaves the checks 4 beside the lookups (D-261223-133)", async () => {
    const egress = createEgress({ production: false, EGRESS_STRICT_PROXY: proxyUrl, EGRESS_PUBLIC_PROXY: proxyUrl, sso: { hosts: ["id.example.com"] } }, { tls: { ca: stub.ca }, connectAnswerMs: 1_000 });
    const count = egress.counts.strict;
    holdAt("id.example.com");
    holdAt("turnstile.example.com");
    const provider = Array.from({ length: 4 }, () => get(egress.strict, "https://id.example.com/held"));
    await until("the provider's four tunnels", () => count.heldBy("lookup") === 4);
    stub.dns.set("look9.example.com", (res) => {
      res.writeHead(200, { "content-type": "application/dns-json" });
      res.end(JSON.stringify({ Status: 0, Answer: [{ name: "x", type: 1, TTL: 60, data: "93.184.215.14" }] }));
    });
    const before = connects.length;
    const lookup = lookupPublic("look9.example.com", egress.strict, AbortSignal.timeout(10_000));
    const checks = Array.from({ length: 4 }, () => get(egress.strict, "https://turnstile.example.com/held"));
    await until("the checks' four tunnels beside the provider's", () => count.held === 8);
    await quiet();
    assert.equal(count.heldBy("lookup"), 4, "the lookup waits behind the provider");
    assert.equal(connects.slice(before).filter((t) => t.startsWith("cloudflare-dns.com")).length, 0, "and opened no socket");
    letGo("id.example.com");
    await Promise.all(provider);
    await lookup;
    letGo("turnstile.example.com");
    await Promise.all(checks);
    await until("every slot back", () => count.held === 0);
    await egress.close();
  });
});

describe("the strict proxy's tunnels with a server that offers HTTP/2 (M5A1-OPUS-13)", () => {
  test("three requests make three CONNECTs and speak HTTP/1.1, so no idle tunnel holds a slot after the last", async () => {
    const count = new TunnelCount(8, { lookup: 4 });
    const agent = proxyAgent(proxyUrl, 1_000, { ca: h2.ca }, count);
    connects.length = 0;
    const versions: string[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await request("https://h2.example.com/version", { dispatcher: agent });
      versions.push(await res.body.text());
    }
    // undici's own idle connection would hold its slot for its 4-second keep-alive, and an HTTP/2 session longer.
    await until("every slot back", () => count.held === 0, 1_000).catch(() => undefined);
    const tunnelsMade = connects.filter((t) => t === "h2.example.com:443").length;
    assert.deepEqual({ versions, tunnelsMade, held: count.held }, { versions: ["1.1", "1.1", "1.1"], tunnelsMade: 3, held: 0 }, "one CONNECT a request, each over HTTP/1.1, and no slot held after the last");
    await agent.close();
  });
});

describe("the public way's count", () => {
  test("4 hops' tunnels stay open, a fifth waits within its fetch's deadline and opens no socket when that passes", async () => {
    const count = new TunnelCount(4);
    const hosts = ["h1", "h2", "h3", "h4"].map((h) => `${h}.example.com`);
    hosts.forEach(holdAt);
    const before = stub.tunnels.filter((t) => t.port === "public").length;
    const hops = hosts.map((host) => tunnelHop({ proxy: stub.publicProxy, address: "93.184.215.14", host, signal: AbortSignal.timeout(10_000), connectAnswerMs: 2_000, tls: { ca: stub.ca }, count }));
    const fetches = hops.map((hop, i) => request(`https://${hosts[i]}/held`, { dispatcher: hop.dispatcher }).then((r) => r.body.text()));
    await until("four hops", () => count.held === 4);
    const late = tunnelHop({ proxy: stub.publicProxy, address: "93.184.215.14", host: "h5.example.com", signal: AbortSignal.timeout(200), connectAnswerMs: 2_000, tls: { ca: stub.ca }, count });
    await assert.rejects(request("https://h5.example.com/x", { dispatcher: late.dispatcher }));
    for (const h of hosts) letGo(h);
    await Promise.all(fetches);
    await Promise.all([...hops, late].map((h) => h.close()));
    await until("every slot back", () => count.held === 0);
    assert.equal(stub.tunnels.filter((t) => t.port === "public").length - before, 4, "the fifth opened no tunnel");
  });
});
