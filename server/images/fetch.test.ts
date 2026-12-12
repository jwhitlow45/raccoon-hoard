import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { gzipSync } from "node:zlib";
import { IMAGE_FETCH_URL_MAX } from "#shared/images.ts";
import { checkedWay, createEgress, type PublicWay } from "../egress.ts";
import { RESERVED_SAMPLES } from "../fixtures/addresses.ts";
import { startEgressStub, type EgressStub } from "../fixtures/egressStub.ts";
import { ImageError } from "./errors.ts";
import { FETCH_ACCEPT, FETCH_USER_AGENT, fetchPublicImage, MAX_REDIRECTS, validateImageUrl } from "./fetch.ts";

/*
 * Fetch by address (docs/design/m4b-images.md, section 5.5, and section
 * 12's Fetch by address row): each rule of the address refused as
 * `bad_url` before anything goes out, and each hop of a fetch through the
 * real public way, looked up and tunnelled to the address it checked, out
 * to a stand-in for squid and the internet (server/fixtures/egressStub.ts).
 * Every failure after the address's own check is the same `fetch_failed`,
 * but a body past the cap, which is `too_large`.
 */

let stub: EgressStub;
let way: PublicWay;
let closeStrict: () => Promise<void>;
let dir: string;
let n = 0;

before(async () => {
  stub = await startEgressStub();
  const egress = createEgress({ production: false, EGRESS_STRICT_PROXY: stub.strictProxy, EGRESS_PUBLIC_PROXY: stub.publicProxy }, { tls: { ca: stub.ca } });
  way = egress.public;
  closeStrict = () => egress.close();
  dir = mkdtempSync(join(tmpdir(), "hoard-fetch-"));
  for (const name of ["pictures.example.com", "cdn.example.net", "hop1.example.com", "hop2.example.com", "hop3.example.com", "hop4.example.com", "wrong.example.org"]) stub.dns.set(name, ["93.184.215.14"]);
});

after(async () => {
  await closeStrict?.();
  await stub?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** A fresh file for one fetch's body, opened as the intake opens it. */
function target(): { path: string; open: () => ReturnType<typeof open> } {
  const path = join(dir, `body-${++n}`);
  return { path, open: () => open(path, "wx", 0o600) };
}

/** The refusal a fetch answered, as its status and code. */
async function refusal(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (err) {
    if (err instanceof ImageError) {
      // No failure carries a cause, which could name the address or the network behind the proxy.
      assert.equal(err.cause, undefined, "no cause");
      assert.equal(err.message, err.code, "no detail in the message");
      return `${err.status} ${err.code}`;
    }
    throw err;
  }
  return "fetched";
}

const fetchOf = (url: string, opts: { maxBytes?: number; timeoutMs?: number; way?: PublicWay; signal?: AbortSignal } = {}) => {
  const file = target();
  return { file, run: fetchPublicImage(url, { way: opts.way ?? way, open: file.open, ...(opts.maxBytes ? { maxBytes: opts.maxBytes } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}), ...(opts.signal ? { signal: opts.signal } : {}) }) };
};

/** A way out that records each name it is asked for and goes no further. */
function recording(): { way: PublicWay; asked: string[] } {
  const asked: string[] = [];
  return { asked, way: { hop: (host) => (asked.push(host), Promise.reject(new Error("nothing goes out"))) } };
}

describe("an address's own check", () => {
  test("refuses each rule as bad_url before anything goes out: https on the default port, no userinfo, a DNS name with a dot, at most 2,048 characters", async () => {
    const long = `https://pictures.example.com/${"a".repeat(IMAGE_FETCH_URL_MAX - "https://pictures.example.com/".length + 1)}`;
    const refused = [
      "",
      "pictures.example.com/a.png",
      "//pictures.example.com/a.png",
      "http://pictures.example.com/a.png",
      "ftp://pictures.example.com/a.png",
      "data:image/png;base64,iVBORw0KGgo=",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "https://pictures.example.com:444/a.png",
      "https://pictures.example.com:8443/a.png",
      "https://user@pictures.example.com/a.png",
      "https://user:pass@pictures.example.com/a.png",
      "https://:pass@pictures.example.com/a.png",
      "https://127.0.0.1/a.png",
      "https://93.184.215.14/a.png",
      "https://[::1]/a.png",
      "https://[2606:4700:4700::1111]/a.png",
      "https://0x7f.1/a.png",
      "https://2130706433/a.png",
      "https://127.1/a.png",
      "https://012.0.0.1/a.png",
      "https://localhost/a.png",
      "https://hoard/a.png",
      "https://pictures.example.com./a.png",
      "https://exa mple.com/a.png",
      long,
    ];
    for (const raw of refused) {
      assert.throws(() => validateImageUrl(raw), (err: unknown) => err instanceof ImageError && err.status === 400 && err.code === "bad_url", JSON.stringify(raw.slice(0, 80)));
      const { way: none, asked } = recording();
      assert.equal(await refusal(fetchOf(raw, { way: none }).run), "400 bad_url", raw.slice(0, 80));
      assert.deepEqual(asked, [], "nothing asked of the way out");
    }
    const fits = `https://pictures.example.com/${"a".repeat(IMAGE_FETCH_URL_MAX - "https://pictures.example.com/".length)}`;
    assert.equal(fits.length, IMAGE_FETCH_URL_MAX);
    assert.equal(validateImageUrl(fits).hostname, "pictures.example.com");
    assert.equal(validateImageUrl("https://pictures.example.com:443/a.png?x=1#y").href, "https://pictures.example.com/a.png?x=1#y");
    assert.equal(validateImageUrl("https://PICTURES.Example.com/a.png").hostname, "pictures.example.com");
  });
});

describe("a fetch", () => {
  test("of a name with A records and no AAAA record writes the body, counted and hashed, asking for the four types without AVIF, uncompressed, as Hoard", async () => {
    const bytes = Buffer.from("a picture's bytes");
    const url = stub.picture("pictures.example.com", "/harbor.png", bytes);
    const lookups = stub.lookups.length;
    const { file, run } = fetchOf(url);
    const received = await run;
    assert.equal(received.size, bytes.length);
    assert.deepEqual(received.sha256, createHash("sha256").update(bytes).digest());
    assert.deepEqual(readFileSync(file.path), bytes);
    const asked = stub.requests.findLast((r) => r.path === "/harbor.png")!;
    assert.equal(asked.headers.accept, FETCH_ACCEPT);
    assert.ok(!FETCH_ACCEPT.includes("avif"));
    assert.equal(asked.headers["accept-encoding"], "identity");
    assert.equal(asked.headers["user-agent"], FETCH_USER_AGENT);
    assert.equal(asked.headers.host, "pictures.example.com");
    assert.deepEqual(stub.lookups.slice(lookups).map((l) => l.type), ["A"], "A records alone, once");
    assert.equal(stub.tunnels.findLast((t) => t.port === "public")?.target, "93.184.215.14:443");
  });

  test("follows 3 redirects, each looked up and checked as the first, and refuses a fourth", async () => {
    const bytes = Buffer.from("at the end");
    const end = stub.picture("cdn.example.net", "/end.png", bytes);
    const hop = (from: string, to: string) =>
      stub.pictures.set(from, (_req, res) => {
        res.writeHead(302, { location: to }).end();
      });
    hop("hop1.example.com/a", "https://hop2.example.com/b");
    hop("hop2.example.com/b", "https://hop3.example.com/c");
    hop("hop3.example.com/c", end);
    const lookups = stub.lookups.length;
    assert.equal((await fetchOf("https://hop1.example.com/a").run).size, bytes.length);
    assert.deepEqual(stub.lookups.slice(lookups).map((l) => l.name), ["hop1.example.com", "hop2.example.com", "hop3.example.com", "cdn.example.net"]);
    hop("hop4.example.com/d", "https://hop1.example.com/a");
    assert.equal(MAX_REDIRECTS, 3);
    assert.equal(await refusal(fetchOf("https://hop4.example.com/d").run), "422 fetch_failed", "a fourth redirect");
  });

  test("refuses a redirect to a reserved address, by its lookup, and one the address's check refuses, with nothing asked of the host", async () => {
    for (const { address } of RESERVED_SAMPLES) {
      if (address.includes(":")) continue;
      stub.dns.set("inward.example.com", [address]);
      stub.pictures.set("pictures.example.com/inward", (_req, res) => {
        res.writeHead(301, { location: "https://inward.example.com/x.png" }).end();
      });
      const asked = stub.requests.length;
      assert.equal(await refusal(fetchOf("https://pictures.example.com/inward").run), "422 fetch_failed", address);
      assert.ok(!stub.requests.slice(asked).some((r) => r.host === "inward.example.com"), `nothing asked of ${address}`);
    }
    // A picture the redirects below would reach if their address went unchecked, as one with userinfo would.
    stub.picture("pictures.example.com", "/x.png", Buffer.from("reachable"));
    for (const location of ["http://pictures.example.com/x.png", "https://user:pass@pictures.example.com/x.png", "https://127.0.0.1/x.png", "https://pictures.example.com:8443/x.png", "https://localhost/x.png", "javascript:alert(1)"]) {
      stub.pictures.set("pictures.example.com/bad-redirect", (_req, res) => {
        res.writeHead(307, { location }).end();
      });
      assert.equal(await refusal(fetchOf("https://pictures.example.com/bad-redirect").run), "422 fetch_failed", location);
    }
    stub.pictures.set("pictures.example.com/no-location", (_req, res) => {
      res.writeHead(302).end();
    });
    assert.equal(await refusal(fetchOf("https://pictures.example.com/no-location").run), "422 fetch_failed");
  });

  test("answers every failure of the network the same fetch_failed: a reserved, a missing or a failed lookup, a refused tunnel, a certificate for another name, any status but 200 and a compressed answer", async () => {
    const answers: string[] = [];
    stub.dns.set("private.example.com", ["93.184.215.14", "192.168.1.1"]);
    answers.push(await refusal(fetchOf("https://private.example.com/a.png").run));
    stub.dns.set("nothing.example.com", []);
    answers.push(await refusal(fetchOf("https://nothing.example.com/a.png").run));
    stub.dns.set("broken.example.com", (res: ServerResponse) => {
      res.writeHead(500).end();
    });
    answers.push(await refusal(fetchOf("https://broken.example.com/a.png").run));
    stub.dns.set("refused.example.com", ["151.101.1.69"]);
    stub.refused.add("151.101.1.69");
    answers.push(await refusal(fetchOf("https://refused.example.com/a.png").run));
    stub.refused.delete("151.101.1.69");
    stub.picture("wrong.example.org", "/a.png", Buffer.from("x"));
    answers.push(await refusal(fetchOf("https://wrong.example.org/a.png").run));
    for (const status of [201, 204, 304, 404, 500]) {
      stub.pictures.set(`pictures.example.com/status-${status}`, (_req, res) => {
        res.writeHead(status).end();
      });
      answers.push(await refusal(fetchOf(`https://pictures.example.com/status-${status}`).run));
    }
    stub.pictures.set("pictures.example.com/gzip", (_req, res) => {
      const body = gzipSync(Buffer.from("x".repeat(1000)));
      res.writeHead(200, { "content-type": "image/png", "content-encoding": "gzip", "content-length": String(body.length) }).end(body);
    });
    answers.push(await refusal(fetchOf("https://pictures.example.com/gzip").run));
    stub.pictures.set("pictures.example.com/cut", (req, res) => {
      res.writeHead(200, { "content-type": "image/png", "content-length": "1000" });
      res.write(Buffer.alloc(100));
      req.socket.destroy();
    });
    answers.push(await refusal(fetchOf("https://pictures.example.com/cut").run));
    assert.deepEqual(new Set(answers), new Set(["422 fetch_failed"]), answers.join(", "));
  });

  test("refuses a body past the cap as too_large, by its Content-Length before a byte is read and as it streams", async () => {
    const declared = Buffer.alloc(2_000, 1);
    stub.pictures.set("pictures.example.com/declared", (_req, res) => {
      res.writeHead(200, { "content-type": "image/png", "content-length": String(declared.length) }).end(declared);
    });
    // Its headers alone, the body never sent, so only the Content-Length can refuse it before the time runs out.
    stub.pictures.set("pictures.example.com/declared-only", (_req, res) => {
      res.writeHead(200, { "content-type": "image/png", "content-length": String(declared.length) });
      res.flushHeaders();
    });
    assert.equal(await refusal(fetchOf("https://pictures.example.com/declared-only", { maxBytes: 1_000, timeoutMs: 3_000 }).run), "413 too_large");
    stub.pictures.set("pictures.example.com/streamed", (_req, res) => {
      res.writeHead(200, { "content-type": "image/png" });
      for (let i = 0; i < 4; i++) res.write(Buffer.alloc(500, 2));
      res.end();
    });
    const { file, run } = fetchOf("https://pictures.example.com/streamed", { maxBytes: 1_000 });
    assert.equal(await refusal(run), "413 too_large");
    assert.ok(readFileSync(file.path).length <= 1_000, "no more than the cap was written");
    // At the cap exactly it passes.
    assert.equal((await fetchOf("https://pictures.example.com/declared", { maxBytes: 2_000 }).run).size, 2_000);
  });

  test("holds every hop, its lookup and the whole body to one time, and a fetch its asker left ends at once", { timeout: 20_000 }, async () => {
    stub.pictures.set("pictures.example.com/never", () => undefined);
    let started = Date.now();
    assert.equal(await refusal(fetchOf("https://pictures.example.com/never", { timeoutMs: 500 }).run), "422 fetch_failed");
    assert.ok(Date.now() - started < 3_000, "an answer that never comes");
    stub.pictures.set("pictures.example.com/trickle", (_req, res) => {
      res.writeHead(200, { "content-type": "image/png" });
      const timer = setInterval(() => res.write(Buffer.alloc(1)), 50);
      res.on("close", () => clearInterval(timer));
    });
    started = Date.now();
    assert.equal(await refusal(fetchOf("https://pictures.example.com/trickle", { timeoutMs: 500 }).run), "422 fetch_failed");
    assert.ok(Date.now() - started < 3_000, "a body that never ends");
    stub.dns.set("slow-lookup.example.com", () => undefined);
    started = Date.now();
    assert.equal(await refusal(fetchOf("https://slow-lookup.example.com/a.png", { timeoutMs: 500 }).run), "422 fetch_failed");
    assert.ok(Date.now() - started < 3_000, "a lookup that never answers");
    const gone = new AbortController();
    const { run } = fetchOf("https://pictures.example.com/never", { signal: gone.signal });
    started = Date.now();
    setTimeout(() => gone.abort(), 100);
    assert.equal(await refusal(run), "422 fetch_failed");
    assert.ok(Date.now() - started < 3_000, "the asker went away");
  });

  test("closes each hop's way out however the hop ends", async () => {
    const closed: string[] = [];
    const real = checkedWay({ strict: createEgress({ production: false, EGRESS_STRICT_PROXY: stub.strictProxy }, { tls: { ca: stub.ca } }).strict, proxy: stub.publicProxy, tls: { ca: stub.ca } });
    const counting: PublicWay = {
      hop: async (host, signal) => {
        const hop = await real.hop(host, signal);
        return { dispatcher: hop.dispatcher, close: async () => (closed.push(host), hop.close()) };
      },
    };
    stub.pictures.set("hop1.example.com/close", (_req, res) => {
      res.writeHead(302, { location: "https://cdn.example.net/close.png" }).end();
    });
    stub.picture("cdn.example.net", "/close.png", Buffer.from("closed"));
    await fetchOf("https://hop1.example.com/close", { way: counting }).run;
    stub.pictures.set("cdn.example.net/missing", (_req, res) => {
      res.writeHead(404).end();
    });
    await refusal(fetchOf("https://cdn.example.net/missing", { way: counting }).run);
    assert.deepEqual(closed, ["hop1.example.com", "cdn.example.net", "cdn.example.net"]);
  });
});
