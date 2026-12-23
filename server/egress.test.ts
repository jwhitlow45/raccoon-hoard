import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { LookupAddress } from "node:dns";
import fc from "fast-check";
import { request } from "undici";
import { runSettings } from "#core/testing/property.ts";
import { answeredAddresses, checkedWay, createEgress, DNS_ANSWER_MAX_BYTES, guardedLookup, guardedWay, inReservedRange, isPublicAddress, lookupPublic, LookupRefused, RESERVED_IPV4, RESERVED_IPV6, tunnelHop } from "./egress.ts";
import { MAPPED_SAMPLES, NUMERIC_SPELLINGS, PUBLIC_SAMPLES, RESERVED_SAMPLES } from "./fixtures/addresses.ts";
import { startEgressStub, type EgressStub } from "./fixtures/egressStub.ts";
import { BAD_ADDRESSES, BAD_HOSTS_LISTS, BAD_ISSUERS, GOOD_ADDRESSES, GOOD_HOSTS_LISTS, GOOD_ISSUERS } from "./fixtures/oidcSettings.ts";
import { isHostName } from "./hostName.ts";

/**
 * The ways out: the strict dispatcher, the public way's lookup by DNS over
 * HTTPS and its checked tunnel, against a stand-in for squid and the
 * internet (server/fixtures/egressStub.ts), squid's ports as
 * docker/squid.conf writes them, the egress service in
 * docker-compose.server.yml, and docker/egress-entrypoint.sh run by this
 * machine's sh. server/egress.itest.ts runs the same files in the pinned
 * squid image (docs/design/m4b-images.md, section 12, Fetch by address).
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const { seed, runs } = runSettings(process.env);

describe("the strict dispatcher", () => {
  test("a production server refuses to run without both proxies", async () => {
    assert.throws(() => createEgress({ production: true }), /Production needs EGRESS_STRICT_PROXY and EGRESS_PUBLIC_PROXY/);
    assert.throws(() => createEgress({ production: true, EGRESS_STRICT_PROXY: "http://egress:3128" }), /Production needs/);
    assert.throws(() => createEgress({ production: true, EGRESS_PUBLIC_PROXY: "http://egress:3129" }), /Production needs/);
    await createEgress({ production: true, EGRESS_STRICT_PROXY: "http://egress:3128", EGRESS_PUBLIC_PROXY: "http://egress:3129" }).close();
  });

  test("in development without squid, both ways connect directly, and never to an address that is not public", async () => {
    const egress = createEgress({ production: false });
    const blocked = (err: unknown) => (err as { code?: string }).code === "EBLOCKED";
    try {
      await assert.rejects(request("https://localhost/x", { dispatcher: egress.strict }), blocked);
      const hop = await egress.public.hop("localhost", AbortSignal.timeout(5_000));
      try {
        await assert.rejects(request("https://localhost/x", { dispatcher: hop.dispatcher }), blocked);
      } finally {
        await hop.close();
      }
    } finally {
      await egress.close();
    }
  });

  test("a proxy that takes a CONNECT and never answers fails the request near the limit, and the next one still reaches it", { timeout: 15_000 }, async () => {
    let connects = 0;
    const sockets: net.Socket[] = [];
    const proxy = net.createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => undefined);
      socket.on("data", (chunk) => {
        if (String(chunk).startsWith("CONNECT")) connects++;
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const { port } = proxy.address() as net.AddressInfo;
    const egress = createEgress({ production: false, EGRESS_STRICT_PROXY: `http://127.0.0.1:${port}` }, { connectAnswerMs: 300 });
    const timedOut = (err: unknown) => (err as { code?: string }).code === "UND_ERR_HEADERS_TIMEOUT";
    try {
      const started = Date.now();
      await assert.rejects(request("https://challenges.cloudflare.com/a", { dispatcher: egress.strict }), timedOut);
      const took = Date.now() - started;
      assert.ok(took >= 250 && took < 5_000, `failed after ${took} ms`);
      await assert.rejects(request("https://challenges.cloudflare.com/b", { dispatcher: egress.strict }), timedOut);
      assert.equal(connects, 2);
      const closed = await Promise.race([egress.close().then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3_000))]);
      assert.ok(closed, "close resolves");
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});

describe("which addresses are public", () => {
  test("isPublicAddress() refuses a representative of every reserved range, each IPv4-mapped private address and each numeric spelling, and passes public ones", () => {
    for (const { range, address } of RESERVED_SAMPLES) {
      assert.equal(isPublicAddress(address), false, `${address} (${range})`);
      // The lists alone refuse each, whatever ipaddr.js calls it, so a range dropped from them fails here.
      assert.equal(inReservedRange(address), true, `${address} is in ${range}`);
    }
    for (const address of [...MAPPED_SAMPLES, ...NUMERIC_SPELLINGS, "", "example.com", "::ffff:0:0"]) assert.equal(isPublicAddress(address), false, address);
    for (const address of PUBLIC_SAMPLES) assert.equal(isPublicAddress(address), true, address);
  });

  test("each layer refuses on its own: the lists judge an IPv4-mapped address as its IPv4 and refuse what is no address, and ipaddr.js's rule refuses ranges the lists leave out", () => {
    for (const address of [...MAPPED_SAMPLES, "", "example.com", "1.2.3.4.5"]) assert.equal(inReservedRange(address), true, address);
    // AS112's and AMT's ranges are globally reachable in IANA's registries, so outside Appendix B, and RFC 6145's
    // translated form is in neither. ipaddr.js names each apart from unicast, and no image host lives there.
    for (const address of ["192.31.196.1", "192.52.193.1", "2620:4f:8000::1", "::ffff:0:8.8.8.8"]) {
      assert.equal(inReservedRange(address), false, `${address} is outside the lists`);
      assert.equal(isPublicAddress(address), false, address);
    }
  });

  test("the lists are Appendix B's, the same as squid.conf's to_private and to_private6", () => {
    const acl = (name: string) => squidLines().find((l) => l.startsWith(`acl ${name} dst `))?.slice(`acl ${name} dst `.length).split(" ");
    assert.deepEqual(acl("to_private"), [...RESERVED_IPV4]);
    // squid writes a single address without its length.
    assert.deepEqual(acl("to_private6")?.map((e) => (e.includes("/") ? e : `${e}/128`)), [...RESERVED_IPV6]);
    // Every sample's range is a list's entry, so the samples cover the lists.
    assert.deepEqual(new Set(RESERVED_SAMPLES.map((r) => r.range)), new Set([...RESERVED_IPV4, ...RESERVED_IPV6]));
  });

  test("the development dispatcher's lookup refuses a name with any such address among public ones, or none, and passes one whose every address is public", async () => {
    const lookup = (addresses: string[]) =>
      new Promise<{ code?: string; answered?: unknown }>((resolve) => {
        const resolver = (_h: string, _o: unknown, cb: (err: NodeJS.ErrnoException | null, a: LookupAddress[]) => void) => cb(null, addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
        guardedLookup(resolver)("images.example.com", { all: true }, (err, answered) => resolve(err ? { code: (err as NodeJS.ErrnoException).code } : { answered }));
      });
    for (const address of [...RESERVED_SAMPLES.map((r) => r.address), ...MAPPED_SAMPLES, ...NUMERIC_SPELLINGS]) {
      assert.equal((await lookup([address])).code, "EBLOCKED", address);
      assert.equal((await lookup(["93.184.215.14", address])).code, "EBLOCKED", `${address} among public ones`);
    }
    assert.equal((await lookup([])).code, "EBLOCKED", "no address");
    assert.equal((await lookup([...PUBLIC_SAMPLES])).code, undefined);
    // Its way gives each hop an agent of its own, destroyed after the hop.
    const way = guardedWay();
    const [a, b] = [await way.hop("a.example.com", AbortSignal.timeout(1_000)), await way.hop("b.example.com", AbortSignal.timeout(1_000))];
    assert.notEqual(a.dispatcher, b.dispatcher);
    await Promise.all([a.close(), b.close()]);
    assert.equal((a.dispatcher as unknown as { destroyed: boolean }).destroyed, true);
  });
});

describe("the lookup's answer", () => {
  const a = (data: unknown, type = 1) => ({ name: "pictures.example.com", type, TTL: 60, data });
  test("gives the A records' addresses, passing other records over, and an answer without records is an empty list", () => {
    assert.deepEqual(answeredAddresses({ Status: 0, TC: false, Answer: [a("pictures.cdn.example.net.", 5), a("93.184.215.14"), a("151.101.1.69")] }), ["93.184.215.14", "151.101.1.69"]);
    assert.deepEqual(answeredAddresses({ Status: 0 }), []);
    assert.deepEqual(answeredAddresses({ Status: 0, Answer: [] }), []);
    assert.deepEqual(answeredAddresses({ Status: 0, Answer: Array.from({ length: 32 }, () => a("1.1.1.1")) }).length, 32);
  });

  test("fails closed on any status but 0, a truncated answer, an ill-formed one and more than 32 A records", () => {
    const refused: unknown[] = [
      null,
      "",
      [],
      { Status: 2, Answer: [a("1.1.1.1")] },
      { Status: 3 },
      { Answer: [a("1.1.1.1")] },
      { Status: "0", Answer: [a("1.1.1.1")] },
      { Status: 0, TC: true, Answer: [a("1.1.1.1")] },
      { Status: 0, TC: 1, Answer: [a("1.1.1.1")] },
      { Status: 0, Answer: a("1.1.1.1") },
      { Status: 0, Answer: [null] },
      { Status: 0, Answer: ["1.1.1.1"] },
      { Status: 0, Answer: [{ data: "1.1.1.1" }] },
      { Status: 0, Answer: [a(16843009)] },
      { Status: 0, Answer: [a("1.1.1")] },
      { Status: 0, Answer: [a("1.2.3.4.5")] },
      { Status: 0, Answer: [a("01.1.1.1")] },
      { Status: 0, Answer: [a("127.1")] },
      { Status: 0, Answer: [a("2130706433")] },
      { Status: 0, Answer: [a("0x7f.0.0.1")] },
      { Status: 0, Answer: [a("2606:4700:4700::1111")] },
      { Status: 0, Answer: [a(" 1.1.1.1")] },
      { Status: 0, Answer: Array.from({ length: 33 }, () => a("1.1.1.1")) },
    ];
    for (const answer of refused) assert.throws(() => answeredAddresses(answer), LookupRefused, JSON.stringify(answer));
  });
});

describe("the public way", () => {
  let stub: EgressStub;
  before(async () => {
    stub = await startEgressStub();
  });
  after(async () => {
    await stub?.close();
  });
  const strictOf = () => createEgress({ production: false, EGRESS_STRICT_PROXY: stub.strictProxy }, { tls: { ca: stub.ca } }).strict;
  const signal = () => AbortSignal.timeout(5_000);

  test("looks a name's A records up alone by DNS over HTTPS through the strict port, and answers them when every one is public", async () => {
    const strict = strictOf();
    try {
      stub.dns.set("ok.example.com", ["93.184.215.14", "151.101.1.69"]);
      const before = stub.lookups.length;
      assert.deepEqual(await lookupPublic("ok.example.com", strict, signal()), ["93.184.215.14", "151.101.1.69"]);
      assert.deepEqual(stub.lookups.slice(before), [{ name: "ok.example.com", type: "A", accept: "application/dns-json" }], "A records alone");
      assert.ok(stub.tunnels.some((t) => t.port === "strict" && t.target === "cloudflare-dns.com:443"));
    } finally {
      await strict.close();
    }
  });

  test("refuses a name whose answer holds any reserved address among public ones, no address, or an answer it cannot trust", async () => {
    const strict = strictOf();
    const refuses = (name: string) => assert.rejects(lookupPublic(name, strict, signal()), LookupRefused, name);
    try {
      for (const { address } of RESERVED_SAMPLES) {
        if (address.includes(":")) continue;
        stub.dns.set("mixed.example.com", ["93.184.215.14", address]);
        await refuses("mixed.example.com");
      }
      stub.dns.set("none.example.com", []);
      await refuses("none.example.com");
      const answer = (status: number, body: string, headers: Record<string, string> = {}) => (res: import("node:http").ServerResponse) => {
        res.writeHead(status, { "content-type": "application/dns-json", ...headers });
        res.end(body);
      };
      const record = { name: "x", type: 1, TTL: 60, data: "93.184.215.14" };
      const cases: Record<string, (res: import("node:http").ServerResponse) => void> = {
        "status.example.com": answer(500, JSON.stringify({ Status: 0, Answer: [record] })),
        "servfail.example.com": answer(200, JSON.stringify({ Status: 2, Answer: [record] })),
        "truncated.example.com": answer(200, JSON.stringify({ Status: 0, TC: true, Answer: [record] })),
        "malformed.example.com": answer(200, "{ not json"),
        "many.example.com": answer(200, JSON.stringify({ Status: 0, Answer: Array.from({ length: 33 }, () => record) })),
        "oversized.example.com": answer(200, JSON.stringify({ Status: 0, Answer: [record], Padding: "x".repeat(DNS_ANSWER_MAX_BYTES) })),
        "chunked.example.com": (res) => {
          res.writeHead(200, { "content-type": "application/dns-json" });
          res.write(`{"Status":0,"Answer":[${JSON.stringify(record)}],"Padding":"`);
          for (let i = 0; i < 9; i++) res.write("x".repeat(8 * 1024));
          res.end('"}');
        },
      };
      for (const [name, write] of Object.entries(cases)) {
        stub.dns.set(name, write);
        await refuses(name);
      }
      // An answer that declares more than the cap is refused by its header, before its body, which here never comes.
      stub.dns.set("declared.example.com", (res) => {
        res.writeHead(200, { "content-type": "application/dns-json", "content-length": String(DNS_ANSWER_MAX_BYTES + 1) });
        res.flushHeaders();
      });
      const started = Date.now();
      await refuses("declared.example.com");
      assert.ok(Date.now() - started < 2_000, "refused by its Content-Length");
    } finally {
      await strict.close();
    }
  });

  test("a lookup that never answers fails closed when its signal ends", { timeout: 10_000 }, async () => {
    const strict = strictOf();
    try {
      stub.dns.set("slow.example.com", () => undefined);
      const started = Date.now();
      await assert.rejects(lookupPublic("slow.example.com", strict, AbortSignal.timeout(300)), LookupRefused);
      assert.ok(Date.now() - started < 3_000);
    } finally {
      await strict.close();
    }
  });

  test("tunnels to the address it checked, through a fresh connection for each hop, with the certificate checked for the name", async () => {
    const strict = strictOf();
    const way = checkedWay({ strict, proxy: stub.publicProxy, tls: { ca: stub.ca } });
    try {
      stub.dns.set("a.example.com", ["93.184.215.14"]);
      stub.dns.set("b.example.net", ["151.101.1.69"]);
      const url = stub.picture("a.example.com", "/x.png", Buffer.from("a"));
      const other = stub.picture("b.example.net", "/y.png", Buffer.from("b"));
      const start = { tunnels: stub.tunnels.length, names: stub.servernames.length };
      for (const [target, name] of [[url, "a.example.com"], [other, "b.example.net"], [url, "a.example.com"]] as const) {
        const hop = await way.hop(name, signal());
        try {
          const res = await request(target, { dispatcher: hop.dispatcher });
          assert.equal(res.statusCode, 200);
          await res.body.text();
        } finally {
          await hop.close();
        }
      }
      const tunnels = stub.tunnels.slice(start.tunnels).filter((t) => t.port === "public");
      assert.deepEqual(tunnels.map((t) => t.target), ["93.184.215.14:443", "151.101.1.69:443", "93.184.215.14:443"], "each hop a tunnel of its own, to the checked address");
      assert.deepEqual(stub.servernames.slice(start.names).filter((n) => n !== "cloudflare-dns.com"), ["a.example.com", "b.example.net", "a.example.com"]);
      assert.deepEqual(stub.requests.filter((r) => r.path === "/x.png" || r.path === "/y.png").map((r) => r.headers.host), ["a.example.com", "b.example.net", "a.example.com"]);

      // A name the certificate does not cover fails, as does a tunnel the proxy refuses.
      stub.dns.set("wrong.example.org", ["93.184.215.14"]);
      const wrong = await way.hop("wrong.example.org", signal());
      try {
        await assert.rejects(request("https://wrong.example.org/x.png", { dispatcher: wrong.dispatcher }), (err: unknown) => /altname|certificate/i.test(String((err as Error).message ?? err)));
      } finally {
        await wrong.close();
      }
      stub.refused.add("151.101.1.69");
      const refused = await way.hop("b.example.net", signal());
      try {
        await assert.rejects(request(other, { dispatcher: refused.dispatcher }));
      } finally {
        await refused.close();
        stub.refused.delete("151.101.1.69");
      }
      // A name whose lookup refuses gets no tunnel at all.
      stub.dns.set("inward.example.com", ["10.0.0.1"]);
      const tunnelsBefore = stub.tunnels.filter((t) => t.port === "public").length;
      await assert.rejects(way.hop("inward.example.com", signal()), LookupRefused);
      assert.equal(stub.tunnels.filter((t) => t.port === "public").length, tunnelsBefore);
    } finally {
      await strict.close();
    }
  });

  test("a hop's tunnel names the address alone, never the name, and its connection ends with the hop", async () => {
    const hop = tunnelHop({ proxy: stub.publicProxy, address: "93.184.215.14", host: "c.example.com", signal: signal(), connectAnswerMs: 5_000, tls: { ca: stub.ca } });
    const url = stub.picture("c.example.com", "/z.png", Buffer.from("c"));
    const res = await request(url, { dispatcher: hop.dispatcher });
    assert.equal(res.statusCode, 200);
    await res.body.text();
    assert.equal(stub.tunnels.at(-1)?.target, "93.184.215.14:443");
    await hop.close();
    assert.equal((hop.dispatcher as unknown as { destroyed: boolean }).destroyed, true);
  });

  test("a tunnel the proxy answers with anything but 200 fails, even when the proxy goes on to carry it", async () => {
    const liar = await testProxy((client) => {
      client.write("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
      const upstream = net.connect(stub.tlsPort, "127.0.0.1", () => {
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
    });
    const hop = tunnelHop({ proxy: liar.uri, address: "93.184.215.14", host: "c.example.com", signal: signal(), connectAnswerMs: 5_000, tls: { ca: stub.ca } });
    const url = stub.picture("c.example.com", "/z.png", Buffer.from("c"));
    try {
      await assert.rejects(request(url, { dispatcher: hop.dispatcher }), /403/);
    } finally {
      await hop.close();
      await liar.close();
    }
  });

  test("closing a hop ends its connection to the proxy while the proxy keeps the CONNECT unanswered", async () => {
    let closed = false;
    let reached: () => void = () => undefined;
    const connected = new Promise<void>((resolve) => (reached = resolve));
    const silent = await testProxy((client) => {
      client.on("close", () => (closed = true));
      reached();
    });
    const hop = tunnelHop({ proxy: silent.uri, address: "93.184.215.14", host: "c.example.com", signal: signal(), connectAnswerMs: 10_000, tls: { ca: stub.ca } });
    const pending = request("https://c.example.com/z.png", { dispatcher: hop.dispatcher }).catch(() => undefined);
    try {
      await connected;
      await hop.close();
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(closed, true, "the proxy's connection ends with the hop, not when the CONNECT times out");
      await pending;
    } finally {
      await silent.close();
    }
  });
});

/** A CONNECT proxy for one test, handing each client to `answer` once the CONNECT's head has come. */
async function testProxy(answer: (client: net.Socket) => void): Promise<{ uri: string; close(): Promise<void> }> {
  const clients = new Set<net.Socket>();
  const server = net.createServer((client) => {
    clients.add(client);
    client.on("error", () => undefined);
    client.on("close", () => clients.delete(client));
    let head = "";
    const onData = (chunk: Buffer) => {
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      client.off("data", onData);
      answer(client);
    };
    client.on("data", onData);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    uri: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    async close() {
      for (const client of clients) client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** squid.conf's directives in order, comments and blank lines dropped. */
function squidLines(): string[] {
  return read("docker/squid.conf")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

describe("squid's ports", () => {
  test("refuse a name and a closed list on the public port before any other rule, let only the provider's one name at its one address past the reserved-range denies, allow SMTP_HOST on 465 and 587 after them and before the 443-only line, and the strict hosts and the public port after the plain http deny", () => {
    const lines = squidLines();
    const access = lines.filter((l) => l.startsWith("http_access "));
    assert.deepEqual(access, [
      "http_access deny public_port !public_literal",
      "http_access deny public_port !public_on",
      "http_access allow strict_port CONNECT oidc_host oidc_address SSL_ports",
      "http_access deny to_private",
      "http_access deny to_private6",
      "http_access allow strict_port CONNECT smtp_host smtp_ports",
      "http_access deny CONNECT !SSL_ports",
      "http_access deny !CONNECT",
      "http_access allow strict_port strict_hosts",
      "http_access allow public_port",
      "http_access deny all",
    ]);
    assert.ok(lines.includes('acl smtp_host dstdomain -n "/run/hoard-egress/smtp-host"'));
    assert.ok(lines.includes("acl smtp_ports port 465 587"));
    assert.ok(lines.includes('acl strict_hosts dstdomain -n "/run/hoard-egress/strict-hosts"'));
    assert.ok(lines.includes('acl oidc_host dstdomain -n "/run/hoard-egress/oidc-host"'));
    assert.ok(lines.includes('acl oidc_address dst "/run/hoard-egress/oidc-address"'));
    assert.ok(lines.includes("hosts_file /run/hoard-egress/hosts"));
    assert.ok(lines.includes('acl public_on src "/run/hoard-egress/public-clients"'));
  });

  test("take every name from the entrypoint's files, matching names only, so no host is written into the config itself, and the public port's one pattern is an IPv4 literal's", () => {
    const domainAcls = squidLines().filter((l) => /^acl \S+ (dstdomain|dstdom_regex)\b/.test(l));
    assert.equal(domainAcls.length, 4);
    const names = domainAcls.filter((l) => !l.startsWith("acl public_literal "));
    assert.equal(names.length, 3);
    for (const acl of names) assert.match(acl, /^acl \S+ dstdomain -n "\/run\/hoard-egress\/[a-z-]+"$/, acl);
    const literal = domainAcls.find((l) => l.startsWith("acl public_literal "));
    assert.ok(literal);
    assert.match(literal, /^acl public_literal dstdom_regex -n \S+$/);
    const pattern = new RegExp(literal.slice("acl public_literal dstdom_regex -n ".length));
    for (const address of ["1.1.1.1", "93.184.215.14", "0.0.0.0", "255.255.255.255", "10.0.0.1"]) assert.ok(pattern.test(address), address);
    for (const host of ["example.com", "1.2.3.4.5", "01.1.1.1", "1.1.1", "256.1.1.1", "1.1.1.1.example.com", "a1.1.1.1", "[::1]", "::1", "0x7f.0.0.1", "127.1", "2130706433", "012.0.0.1"]) assert.ok(!pattern.test(host), host);
  });
});

describe("the egress service", () => {
  const compose = read("docker-compose.server.yml");
  const egress = compose.slice(compose.indexOf("\n  egress:\n"), compose.indexOf("\nnetworks:\n"));
  const hoard = compose.slice(compose.indexOf("\n  hoard:\n"), compose.indexOf("\n  postgres:\n"));

  test("runs the entrypoint through sh with squid's own arguments, both files mounted read-only", () => {
    assert.ok(egress.includes("      - ./docker/squid.conf:/etc/squid/squid.conf:ro\n"));
    assert.ok(egress.includes("      - ./docker/egress-entrypoint.sh:/etc/squid/egress-entrypoint.sh:ro\n"));
    assert.ok(egress.includes('    entrypoint: ["/bin/sh", "/etc/squid/egress-entrypoint.sh"]\n'));
    assert.ok(egress.includes('    command: ["-f", "/etc/squid/squid.conf", "-NYC"]\n'));
    assert.ok(egress.includes("      - /run:mode=1777,size=8m\n"), "the lists' tmpfs");
  });

  test("gets SMTP_HOST, TURNSTILE_SITE_KEY, PWNED_PASSWORDS and IMAGE_FETCH, the same values the app gets, and no secret", () => {
    const env = egress.slice(egress.indexOf("    environment:\n"), egress.indexOf("    restart:"));
    assert.deepEqual(
      env.split("\n").filter((l) => l.startsWith("      - ")),
      ["SMTP_HOST", "TURNSTILE_SITE_KEY", "PWNED_PASSWORDS", "IMAGE_FETCH"].map((name) => `      - ${name}=\${${name}:-}`),
    );
    for (const name of ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM", "TURNSTILE_SITE_KEY", "TURNSTILE_SECRET", "PWNED_PASSWORDS", "IMAGE_FETCH"]) assert.ok(hoard.includes(`      - ${name}=\${${name}:-}\n`), name);
    assert.ok(hoard.includes("      - EGRESS_PUBLIC_PROXY=http://egress:3129\n"), "the app reaches the public port");
    assert.ok(!hoard.includes("DEV_MAIL_DIR"), "production refuses it");
  });

  // No screen begins a trip yet, and docs/operations.md does not say what one needs, so nobody can turn on half of it.
  test("names no setting of single sign-on in either service, and neither does .env.example, until its screens are there", () => {
    assert.ok(!hoard.includes("OIDC_") && !egress.includes("OIDC_"));
    for (const text of [compose, read(".env.example")]) assert.ok(!text.includes("OIDC_"));
  });
});

/** Runs the entrypoint with this machine's sh, its lists in a folder of the test's own and a stand-in for the image's entrypoint.sh on PATH. */
function runEntrypoint(env: Record<string, string>, args = ["-f", "/etc/squid/squid.conf", "-NYC"]) {
  const run = spawnSync("/bin/sh", [path.join(ROOT, "docker/egress-entrypoint.sh"), ...args], {
    env: { PATH: `${fakeBin}:/usr/bin:/bin`, HOARD_EGRESS_DIR: path.join(work, "run"), ...env },
    // Beside a file with a host's name, which a `*` in a setting must never turn into.
    cwd: path.join(work, "beside"),
    encoding: "utf8",
  });
  const list = (name: string) => (existsSync(path.join(work, "run", name)) ? readFileSync(path.join(work, "run", name), "utf8") : null);
  const result = { status: run.status, stderr: run.stderr, smtpHost: list("smtp-host"), strictHosts: list("strict-hosts"), publicClients: list("public-clients"), oidcHost: list("oidc-host"), oidcAddress: list("oidc-address"), hosts: list("hosts"), exec: existsSync(execLog) ? readFileSync(execLog, "utf8") : null };
  rmSync(path.join(work, "run"), { recursive: true, force: true });
  rmSync(execLog, { force: true });
  return result;
}

let work: string;
let fakeBin: string;
let execLog: string;

before(() => {
  work = mkdtempSync(path.join(tmpdir(), "hoard-egress-"));
  fakeBin = path.join(work, "bin");
  execLog = path.join(work, "exec.log");
  spawnSync("mkdir", [fakeBin, path.join(work, "beside")]);
  writeFileSync(path.join(work, "beside", "evil.googleapis.com"), "");
  writeFileSync(path.join(fakeBin, "entrypoint.sh"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${execLog}'\n`);
  chmodSync(path.join(fakeBin, "entrypoint.sh"), 0o755);
});

after(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

describe("docker/egress-entrypoint.sh", () => {
  test("writes SMTP_HOST and an empty strict list, then runs the image's entrypoint with squid's arguments", () => {
    const out = runEntrypoint({ SMTP_HOST: "smtp.example.com", IMAGE_FETCH: "0" });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.smtpHost, "smtp.example.com\n");
    assert.equal(out.strictHosts, "");
    assert.equal(out.exec, "-f\n/etc/squid/squid.conf\n-NYC\n");
  });

  test("without SMTP_HOST, writes an empty list, which matches nothing", () => {
    for (const env of [{}, { SMTP_HOST: "" }] as Array<Record<string, string>>) {
      const out = runEntrypoint({ ...env, IMAGE_FETCH: "0" });
      assert.equal(out.status, 0, out.stderr);
      assert.equal(out.smtpHost, "");
      assert.equal(out.strictHosts, "");
    }
  });

  test("refuses an SMTP_HOST with a space, a newline, a slash, a leading dot or anything else config.ts refuses, before writing anything", () => {
    for (const host of [" smtp.example.com", "smtp.example.com ", "smtp\nexample.com", "smtp.example.com\nevil.example.com", "smtp.example.com/", ".example.com", ".smtp.example.com", "192.0.2.1", "smtp.example.com:587", "SMTP.example.com", "smtp", "smtp..example.com", "-a.example.com", "a-.example.com", "smtp.example.123", "smtp_x.example.com", "smötp.example.com", `${"a".repeat(64)}.example.com`, `${"a".repeat(63)}.${"a".repeat(63)}.${"a".repeat(63)}.${"b".repeat(59)}.io`]) {
      const out = runEntrypoint({ SMTP_HOST: host });
      assert.equal(out.status, 2, JSON.stringify(host));
      assert.match(out.stderr, /^egress: SMTP_HOST must be a lowercase DNS name/, JSON.stringify(host));
      assert.equal(out.smtpHost, null, JSON.stringify(host));
      assert.equal(out.exec, null, JSON.stringify(host));
    }
  });

  test("allows Cloudflare's host when TURNSTILE_SITE_KEY is set, and nothing more", () => {
    const on = runEntrypoint({ SMTP_HOST: "smtp.example.com", TURNSTILE_SITE_KEY: "1x00000000000000000000AA", IMAGE_FETCH: "0" });
    assert.equal(on.status, 0, on.stderr);
    assert.equal(on.strictHosts, "challenges.cloudflare.com\n");
    assert.equal(on.smtpHost, "smtp.example.com\n");
    for (const env of [{}, { TURNSTILE_SITE_KEY: "" }] as Array<Record<string, string>>) assert.equal(runEntrypoint({ ...env, IMAGE_FETCH: "0" }).strictHosts, "", JSON.stringify(env));
    // The list holds the fixed name, whatever the key holds.
    const odd = runEntrypoint({ TURNSTILE_SITE_KEY: "x\nevil.example.com", IMAGE_FETCH: "0" });
    assert.equal(odd.status, 0, odd.stderr);
    assert.equal(odd.strictHosts, "challenges.cloudflare.com\n");
  });

  test("allows the Pwned Passwords API when PWNED_PASSWORDS=1, after Cloudflare's host when both are on, and refuses any other value", () => {
    assert.equal(runEntrypoint({ PWNED_PASSWORDS: "1", IMAGE_FETCH: "0" }).strictHosts, "api.pwnedpasswords.com\n");
    assert.equal(runEntrypoint({ PWNED_PASSWORDS: "1", TURNSTILE_SITE_KEY: "1x00000000000000000000AA", IMAGE_FETCH: "0" }).strictHosts, "challenges.cloudflare.com\napi.pwnedpasswords.com\n");
    for (const env of [{}, { PWNED_PASSWORDS: "" }, { PWNED_PASSWORDS: "0" }] as Array<Record<string, string>>) {
      const out = runEntrypoint({ ...env, IMAGE_FETCH: "0" });
      assert.equal(out.status, 0, out.stderr);
      assert.equal(out.strictHosts, "", JSON.stringify(env));
    }
    for (const value of ["true", "2", " 1", "1\napi.example.com"]) {
      const out = runEntrypoint({ PWNED_PASSWORDS: value });
      assert.equal(out.status, 2, JSON.stringify(value));
      assert.match(out.stderr, /^egress: PWNED_PASSWORDS must be 0 or 1\./);
      assert.equal(out.strictHosts, null, "nothing written");
      assert.equal(out.exec, null);
    }
  });

  test("allows cloudflare-dns.com on the strict port and every client on the public port while IMAGE_FETCH is 1, its default, neither while it is 0, and refuses any other value", () => {
    for (const env of [{}, { IMAGE_FETCH: "" }, { IMAGE_FETCH: "1" }] as Array<Record<string, string>>) {
      const out = runEntrypoint(env);
      assert.equal(out.status, 0, out.stderr);
      assert.equal(out.strictHosts, "cloudflare-dns.com\n", JSON.stringify(env));
      assert.equal(out.publicClients, "all\n", JSON.stringify(env));
    }
    const all = runEntrypoint({ TURNSTILE_SITE_KEY: "1x00000000000000000000AA", PWNED_PASSWORDS: "1" });
    assert.equal(all.strictHosts, "challenges.cloudflare.com\napi.pwnedpasswords.com\ncloudflare-dns.com\n");
    const off = runEntrypoint({ IMAGE_FETCH: "0", PWNED_PASSWORDS: "1" });
    assert.equal(off.status, 0, off.stderr);
    assert.equal(off.strictHosts, "api.pwnedpasswords.com\n");
    assert.equal(off.publicClients, "", "an empty list matches no client, so the port refuses everything");
    for (const value of ["true", "2", " 1", "on", "1\nall"]) {
      const out = runEntrypoint({ IMAGE_FETCH: value });
      assert.equal(out.status, 2, JSON.stringify(value));
      assert.match(out.stderr, /^egress: IMAGE_FETCH must be 0 or 1\./);
      assert.equal(out.strictHosts, null, "nothing written");
      assert.equal(out.publicClients, null);
      assert.equal(out.exec, null);
    }
  });

  test("allows the sign-in provider's hosts on the strict port, each once, and none without OIDC_ISSUER, when the other two wait unread as in the app", () => {
    for (const [issuer, host] of GOOD_ISSUERS) {
      const out = runEntrypoint({ OIDC_ISSUER: issuer, IMAGE_FETCH: "0" });
      assert.equal(out.status, 0, out.stderr);
      assert.equal(out.strictHosts, `${host}\n`, issuer);
      assert.deepEqual([out.oidcHost, out.oidcAddress], ["", ""], "no name passes the refusal of private addresses");
      assert.ok(out.hosts === readFileSync("/etc/hosts", "utf8"), "the container's own hosts file");
    }
    for (const [text, hosts] of GOOD_HOSTS_LISTS) {
      const out = runEntrypoint({ OIDC_ISSUER: "https://auth.example.com", OIDC_HOSTS: text, IMAGE_FETCH: "0" });
      assert.equal(out.status, 0, out.stderr);
      assert.equal(out.strictHosts, ["auth.example.com", ...hosts, ""].join("\n"), JSON.stringify(text));
    }
    const twice = runEntrypoint({ OIDC_ISSUER: "https://auth.example.com", OIDC_HOSTS: "auth.example.com,api.pwnedpasswords.com", PWNED_PASSWORDS: "1" });
    assert.equal(twice.strictHosts, "api.pwnedpasswords.com\ncloudflare-dns.com\nauth.example.com\n");
    const off = runEntrypoint({ OIDC_HOSTS: "*", OIDC_ADDRESS: "93.184.215.14", IMAGE_FETCH: "0" });
    assert.equal(off.status, 0, off.stderr);
    assert.deepEqual([off.strictHosts, off.oidcHost, off.oidcAddress], ["", "", ""]);
  });

  test("OIDC_ADDRESS lets the issuer's host alone past the refusal of private addresses, at that address, which squid reads from the hosts file", () => {
    for (const address of GOOD_ADDRESSES) {
      const out = runEntrypoint({ OIDC_ISSUER: "https://auth.example.com/realms/table", OIDC_HOSTS: "keys.example.com", OIDC_ADDRESS: address, IMAGE_FETCH: "0" });
      assert.equal(out.status, 0, out.stderr);
      assert.deepEqual([out.oidcHost, out.oidcAddress], ["auth.example.com\n", `${address}\n`]);
      assert.equal(out.strictHosts, "auth.example.com\nkeys.example.com\n");
      assert.ok(out.hosts === `${readFileSync("/etc/hosts", "utf8")}${address} auth.example.com\n`, "the container's own hosts file, then the provider");
    }
  });

  test("refuses each provider setting the app refuses, before writing anything", () => {
    const good = { OIDC_ISSUER: "https://auth.example.com" };
    const refused: Array<[string, Record<string, string>]> = [
      ...BAD_ISSUERS.map((OIDC_ISSUER): [string, Record<string, string>] => ["OIDC_ISSUER", { OIDC_ISSUER }]),
      ...BAD_HOSTS_LISTS.map((OIDC_HOSTS): [string, Record<string, string>] => ["OIDC_HOSTS", { ...good, OIDC_HOSTS }]),
      ...BAD_ADDRESSES.map((OIDC_ADDRESS): [string, Record<string, string>] => ["OIDC_ADDRESS", { ...good, OIDC_ADDRESS }]),
    ];
    for (const [setting, env] of refused) {
      const out = runEntrypoint(env);
      assert.equal(out.status, 2, JSON.stringify(env));
      assert.match(out.stderr, new RegExp(`^egress: ${setting} must be [^\n]+\n$`), JSON.stringify(env));
      assert.deepEqual([out.strictHosts, out.oidcHost, out.oidcAddress, out.hosts, out.exec], [null, null, null, null, null], JSON.stringify(env));
    }
  });

  test("refuses to run without squid's arguments, which compose passes as the command", () => {
    const out = runEntrypoint({ SMTP_HOST: "smtp.example.com" }, []);
    assert.equal(out.status, 2);
    assert.match(out.stderr, /squid's arguments/);
    assert.equal(out.exec, null);
  });

  test("accepts exactly what config.ts accepts", () => {
    // Labels near the limits, the characters either side of each range, and the separators a value could smuggle in.
    const piece = fc.oneof(
      fc.constantFrom("a", "z", "0", "9", "-", ".", "smtp", "example", "com", "x1", "A", "_", " ", "\n", "\t", "/", ":", "@", "*", "é", "'", '"', "$", "`", ";"),
      fc.stringMatching(/^[a-z0-9-]{60,64}$/),
    );
    const host = fc.oneof(
      fc.array(piece, { minLength: 1, maxLength: 9 }).map((parts) => parts.join("")),
      fc.array(fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,8}[a-z0-9]$/), { minLength: 1, maxLength: 4 }).map((labels) => labels.join(".")),
    );
    fc.assert(
      fc.property(host, (value) => {
        // An environment variable cannot hold NUL, and an empty one means unset on both sides.
        fc.pre(value !== "" && !value.includes("\0"));
        const out = runEntrypoint({ SMTP_HOST: value });
        assert.equal(out.status === 0, isHostName(value), `${JSON.stringify(value)}: ${out.stderr}`);
        if (out.status === 0) assert.equal(out.smtpHost, `${value}\n`);
      }),
      { seed, numRuns: runs ?? 300 },
    );
  });
});
