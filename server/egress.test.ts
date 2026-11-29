import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { request } from "undici";
import { runSettings } from "#core/testing/property.ts";
import { isSmtpHost } from "./config.ts";
import { createStrictEgress } from "./egress.ts";

/**
 * The way out: the strict dispatcher, squid's strict port as
 * docker/squid.conf writes it, the egress service in
 * docker-compose.server.yml, and docker/egress-entrypoint.sh run by this
 * machine's sh. server/egress.itest.ts runs the same files in the pinned
 * squid image.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const { seed, runs } = runSettings(process.env);

describe("the strict dispatcher", () => {
  test("a production server refuses to run without the strict proxy", async () => {
    assert.throws(() => createStrictEgress({ production: true }), /Production needs EGRESS_STRICT_PROXY/);
    await createStrictEgress({ production: true, EGRESS_STRICT_PROXY: "http://egress:3128" }).close();
  });

  test("in development without squid, it connects directly, and never to an address that is not public", async () => {
    const egress = createStrictEgress({ production: false });
    try {
      await assert.rejects(request("https://localhost/x", { dispatcher: egress.strict }), (err: unknown) => (err as { code?: string }).code === "EBLOCKED");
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
    const egress = createStrictEgress({ production: false, EGRESS_STRICT_PROXY: `http://127.0.0.1:${port}` }, { connectAnswerMs: 300 });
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

/** squid.conf's directives in order, comments and blank lines dropped. */
function squidLines(): string[] {
  return read("docker/squid.conf")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

describe("squid's strict port", () => {
  test("allows SMTP_HOST on 465 and 587 only, after the private-address denies and before the 443-only line, and the strict hosts after the plain http deny", () => {
    const lines = squidLines();
    const access = lines.filter((l) => l.startsWith("http_access "));
    assert.deepEqual(access, [
      "http_access deny to_private",
      "http_access deny to_private6",
      "http_access allow strict_port CONNECT smtp_host smtp_ports",
      "http_access deny CONNECT !SSL_ports",
      "http_access deny !CONNECT",
      "http_access allow strict_port strict_hosts",
      "http_access deny all",
    ]);
    assert.ok(lines.includes('acl smtp_host dstdomain -n "/run/hoard-egress/smtp-host"'));
    assert.ok(lines.includes("acl smtp_ports port 465 587"));
    assert.ok(lines.includes('acl strict_hosts dstdomain -n "/run/hoard-egress/strict-hosts"'));
  });

  test("takes every name from the entrypoint's files, matching names only, so no host is written into the config itself", () => {
    const domainAcls = squidLines().filter((l) => /^acl \S+ (dstdomain|dstdom_regex)\b/.test(l));
    assert.equal(domainAcls.length, 2);
    for (const acl of domainAcls) assert.match(acl, /^acl \S+ dstdomain -n "\/run\/hoard-egress\/[a-z-]+"$/, acl);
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

  test("gets SMTP_HOST, TURNSTILE_SITE_KEY and PWNED_PASSWORDS, the same values the app gets, and no secret", () => {
    const env = egress.slice(egress.indexOf("    environment:\n"), egress.indexOf("    restart:"));
    assert.deepEqual(
      env.split("\n").filter((l) => l.startsWith("      - ")),
      ["      - SMTP_HOST=${SMTP_HOST:-}", "      - TURNSTILE_SITE_KEY=${TURNSTILE_SITE_KEY:-}", "      - PWNED_PASSWORDS=${PWNED_PASSWORDS:-}"],
    );
    for (const name of ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM", "TURNSTILE_SITE_KEY", "TURNSTILE_SECRET", "PWNED_PASSWORDS"]) assert.ok(hoard.includes(`      - ${name}=\${${name}:-}\n`), name);
    assert.ok(!hoard.includes("DEV_MAIL_DIR"), "production refuses it");
  });
});

/** Runs the entrypoint with this machine's sh, its lists in a folder of the test's own and a stand-in for the image's entrypoint.sh on PATH. */
function runEntrypoint(env: Record<string, string>, args = ["-f", "/etc/squid/squid.conf", "-NYC"]) {
  const run = spawnSync("/bin/sh", [path.join(ROOT, "docker/egress-entrypoint.sh"), ...args], {
    env: { PATH: `${fakeBin}:/usr/bin:/bin`, HOARD_EGRESS_DIR: path.join(work, "run"), ...env },
    encoding: "utf8",
  });
  const list = (name: string) => (existsSync(path.join(work, "run", name)) ? readFileSync(path.join(work, "run", name), "utf8") : null);
  const result = { status: run.status, stderr: run.stderr, smtpHost: list("smtp-host"), strictHosts: list("strict-hosts"), exec: existsSync(execLog) ? readFileSync(execLog, "utf8") : null };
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
  spawnSync("mkdir", [fakeBin]);
  writeFileSync(path.join(fakeBin, "entrypoint.sh"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${execLog}'\n`);
  chmodSync(path.join(fakeBin, "entrypoint.sh"), 0o755);
});

after(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

describe("docker/egress-entrypoint.sh", () => {
  test("writes SMTP_HOST and an empty strict list, then runs the image's entrypoint with squid's arguments", () => {
    const out = runEntrypoint({ SMTP_HOST: "smtp.example.com" });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.smtpHost, "smtp.example.com\n");
    assert.equal(out.strictHosts, "");
    assert.equal(out.exec, "-f\n/etc/squid/squid.conf\n-NYC\n");
  });

  test("without SMTP_HOST, writes an empty list, which matches nothing", () => {
    for (const env of [{}, { SMTP_HOST: "" }] as Array<Record<string, string>>) {
      const out = runEntrypoint(env);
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
    const on = runEntrypoint({ SMTP_HOST: "smtp.example.com", TURNSTILE_SITE_KEY: "1x00000000000000000000AA" });
    assert.equal(on.status, 0, on.stderr);
    assert.equal(on.strictHosts, "challenges.cloudflare.com\n");
    assert.equal(on.smtpHost, "smtp.example.com\n");
    for (const env of [{}, { TURNSTILE_SITE_KEY: "" }] as Array<Record<string, string>>) assert.equal(runEntrypoint(env).strictHosts, "", JSON.stringify(env));
    // The list holds the fixed name, whatever the key holds.
    const odd = runEntrypoint({ TURNSTILE_SITE_KEY: "x\nevil.example.com" });
    assert.equal(odd.status, 0, odd.stderr);
    assert.equal(odd.strictHosts, "challenges.cloudflare.com\n");
  });

  test("allows the Pwned Passwords API when PWNED_PASSWORDS=1, after Cloudflare's host when both are on, and refuses any other value", () => {
    assert.equal(runEntrypoint({ PWNED_PASSWORDS: "1" }).strictHosts, "api.pwnedpasswords.com\n");
    assert.equal(runEntrypoint({ PWNED_PASSWORDS: "1", TURNSTILE_SITE_KEY: "1x00000000000000000000AA" }).strictHosts, "challenges.cloudflare.com\napi.pwnedpasswords.com\n");
    for (const env of [{}, { PWNED_PASSWORDS: "" }, { PWNED_PASSWORDS: "0" }] as Array<Record<string, string>>) {
      const out = runEntrypoint(env);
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
        assert.equal(out.status === 0, isSmtpHost(value), `${JSON.stringify(value)}: ${out.stderr}`);
        if (out.status === 0) assert.equal(out.smtpHost, `${value}\n`);
      }),
      { seed, numRuns: runs ?? 300 },
    );
  });
});
