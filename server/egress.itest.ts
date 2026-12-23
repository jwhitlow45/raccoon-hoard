import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import fc from "fast-check";
import nodemailer from "nodemailer";
import { request } from "undici";
import { loadConfig } from "./config.ts";
import { lookupPublic, LookupRefused, proxyAgent, tunnelHop } from "./egress.ts";
import { NUMERIC_SPELLINGS, RESERVED_SAMPLES } from "./fixtures/addresses.ts";
import { startEgressStub, type EgressStub } from "./fixtures/egressStub.ts";
import { makeCertificate, startSmtpStub, type Certificate, type SmtpStub } from "./fixtures/smtpStub.ts";
import { BAD_ADDRESSES, BAD_HOSTS_LISTS, BAD_ISSUERS, GOOD_ADDRESSES, GOOD_HOSTS_LISTS, GOOD_ISSUERS } from "./fixtures/oidcSettings.ts";
import { isHostName } from "./hostName.ts";
import { testEmail } from "./mail/texts.ts";
import { messageOf, smtpOptions } from "./mail/transport.ts";
import { providerWay } from "./sso/providerWay.ts";

/**
 * docker/squid.conf and docker/egress-entrypoint.sh in the squid image that
 * docker-compose.server.yml pins, run the way compose runs them: read-only,
 * with every capability dropped but squid's three, and the lists on a
 * /run tmpfs (docs/design/m1-accounts.md, Appendix C).
 *
 * The stub relay is this process's SMTP server, reached through a small
 * TCP relay in a container of the same image that listens on port 587, so
 * squid connects to a name it was told, on the real port. Docker gives
 * that relay a private address, which squid.conf refuses before anything
 * else, as it would refuse a relay on the LAN. So the first check runs the
 * real file and sees that refusal, and the send runs a copy with only the
 * two private-address denies taken out.
 *
 * The public port (docs/design/m4b-images.md, section 5.5) takes a
 * CONNECT to a checked IPv4 literal on 443 alone. The real file refuses a
 * name, every reserved range and every numeric spelling with no lookup,
 * which a copy with squid's DNS and cache debugging on shows in its log.
 * A tunnel to the relay, at a private address, runs the copy without the
 * two private-address denies, with the app's own lookup and checked tunnel
 * against a stand-in for Cloudflare's resolver and an image host
 * (server/fixtures/egressStub.ts) behind the relay.
 *
 * A sign-in provider at a private address (docs/design/sso.md, section 6)
 * runs the real file: OIDC_ADDRESS is what lets its one name through, and
 * the relay's own address stands for it.
 *
 * Needs Docker. Containers are named HOARD_DOCKER_PREFIX (default
 * `hoard-itest`) and a random suffix, use the default bridge, and are
 * removed when the tests end.
 */

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PREFIX = process.env.HOARD_DOCKER_PREFIX ?? "hoard-itest";
const compose = readFileSync(path.join(ROOT, "docker-compose.server.yml"), "utf8");
const IMAGE = /^\s+image: (ubuntu\/squid@sha256:[0-9a-f]{64})$/m.exec(compose)?.[1] ?? "";
const HOST = "smtp.hoard.test";
const OTHER = "other.hoard.test";

const containers: string[] = [];
let scratch: string;
let cert: Certificate;
let stub: SmtpStub;
let relayIp: string;

async function docker(args: string[], input?: string): Promise<string> {
  if (input === undefined) return (await run("docker", args, { maxBuffer: 16 * 1024 * 1024 })).stdout;
  return new Promise((resolve, reject) => {
    const child = execFile("docker", args, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    child.stdin?.end(input);
  });
}

function name(role: string): string {
  const n = `${PREFIX}-${role}-${randomBytes(4).toString("hex")}`;
  containers.push(n);
  return n;
}

/** Where this machine's containers reach it: the bridge's gateway on Linux, and Docker's forward to the host's loopback on a Mac. */
async function stubAddress(): Promise<string> {
  if (process.platform === "darwin") return "127.0.0.1";
  return (await docker(["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"])).trim();
}

/** A TCP relay from port 587 in a container to the stub, so squid connects on the real port. */
const RELAY = `
use IO::Socket::INET; use IO::Select;
my ($port, $host, $to) = @ARGV;
my $l = IO::Socket::INET->new(LocalPort => $port, Listen => 16, ReuseAddr => 1) or die "listen: $!";
$SIG{CHLD} = 'IGNORE';
while (my $c = $l->accept) {
  if (fork) { close $c; next }
  my $u = IO::Socket::INET->new(PeerAddr => $host, PeerPort => $to) or exit 1;
  my $s = IO::Select->new($c, $u);
  while (my @r = $s->can_read) {
    for my $h (@r) {
      my $n = sysread($h, my $buf, 65536);
      exit 0 unless $n;
      syswrite($h == $c ? $u : $c, $buf);
    }
  }
}`;

type Squid = { name: string; strict: number; public: number };

/**
 * squid as compose runs it, with `conf` as its squid.conf and the
 * checkout's entrypoint. `env` adds the egress service's other settings,
 * and `hosts` more names that resolve to a relay.
 */
async function startSquid(conf: string, smtpHost: string | null, opts: { env?: Record<string, string>; hosts?: Record<string, string> } = {}): Promise<Squid> {
  const n = name("squid");
  await docker([
    "run", "-d", "--name", n, "--init", "--read-only",
    "--tmpfs", "/var/log/squid:mode=1777,size=32m", "--tmpfs", "/var/spool/squid:mode=1777,size=32m", "--tmpfs", "/run:mode=1777,size=8m", "--tmpfs", "/tmp:mode=1777,size=16m",
    "--cap-drop", "ALL", "--cap-add", "SETGID", "--cap-add", "SETUID", "--cap-add", "DAC_OVERRIDE", "--security-opt", "no-new-privileges:true",
    "--add-host", `${HOST}:${relayIp}`, "--add-host", `${OTHER}:${relayIp}`,
    ...Object.entries(opts.hosts ?? {}).flatMap(([host, ip]) => ["--add-host", `${host}:${ip}`]),
    "-e", `SMTP_HOST=${smtpHost ?? ""}`,
    ...Object.entries(opts.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    "-v", `${conf}:/etc/squid/squid.conf:ro`, "-v", `${path.join(ROOT, "docker/egress-entrypoint.sh")}:/etc/squid/egress-entrypoint.sh:ro`,
    "-p", "127.0.0.1::3128", "-p", "127.0.0.1::3129",
    "--entrypoint", "/bin/sh", IMAGE, "/etc/squid/egress-entrypoint.sh", "-f", "/etc/squid/squid.conf", "-NYC",
  ]);
  // The compose file's own health check: both ports accept.
  for (let i = 0; ; i++) {
    try {
      await docker(["exec", n, "bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/3128 && exec 4<>/dev/tcp/127.0.0.1/3129"]);
      break;
    } catch (err) {
      if (i >= 60) throw new Error(`squid did not start: ${await docker(["logs", n]).catch(() => "")}`, { cause: err });
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  const port = async (p: number) => Number((await docker(["port", n, `${p}/tcp`])).trim().split("\n")[0]?.split(":").at(-1));
  return { name: n, strict: await port(3128), public: await port(3129) };
}

/** The status line squid answers a CONNECT with. */
function connect(proxyPort: number, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let head = "";
    socket.on("data", (chunk) => {
      head += chunk.toString("latin1");
      if (head.includes("\r\n")) {
        socket.destroy();
        resolve(head.split("\r\n")[0] ?? "");
      }
    });
    socket.on("error", reject);
    socket.setTimeout(15_000, () => {
      socket.destroy();
      reject(new Error(`no answer to CONNECT ${target}`));
    });
  });
}

/** The real squid.conf without its two private-address denies, for a relay that Docker can only give a private address. */
function withoutPrivateDenies(): string {
  const real = readFileSync(path.join(ROOT, "docker/squid.conf"), "utf8");
  const denies = ["http_access deny to_private\n", "http_access deny to_private6\n"];
  for (const line of denies) assert.ok(real.includes(line), line);
  const file = path.join(scratch, "squid-no-private-denies.conf");
  writeFileSync(file, denies.reduce((conf, line) => conf.replace(line, ""), real));
  return file;
}

/** The real squid.conf with its DNS lookups (section 78) and its address cache (section 14) written to cache.log, so a test sees every lookup squid makes. */
function withLookupsLogged(): string {
  const file = path.join(scratch, "squid-lookups-logged.conf");
  writeFileSync(file, `${readFileSync(path.join(ROOT, "docker/squid.conf"), "utf8")}\ndebug_options ALL,1 78,3 14,3\n`);
  return file;
}

/**
 * Every name squid looked up or asked its resolver for, and every address it
 * asked a name of, from a cache.log `withLookupsLogged()` wrote, IP literals
 * left out of the names. A reverse lookup counts too: it would send the
 * address to the resolver, as a `dstdom_regex` without `-n` does for an IPv6
 * literal it does not match.
 */
async function lookedUp(squid: Squid): Promise<string[]> {
  const log = await docker(["exec", squid.name, "cat", "/var/log/squid/cache.log"]);
  const names = [...log.matchAll(/ipcache_gethostbyname: '([^']*)'/g)].map((m) => m[1]!).filter((name) => net.isIP(name) === 0);
  const queries = [...log.matchAll(/idns(?:ALookup|PTRLookup|SendQuery)[^\n]*/g)].map((m) => m[0]);
  return [...names, ...queries];
}

/** A relay from port 443 in a container to `port` on this machine, and its address. */
async function relayTo(port: number): Promise<string> {
  const relay = name("relay-tls");
  await docker(["run", "-d", "--name", relay, "--add-host", "stub:host-gateway", "--entrypoint", "perl", IMAGE, "-e", RELAY, "443", "stub", String(port)]);
  const ip = (await docker(["inspect", relay, "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}"])).trim();
  assert.match(ip, /^\d+\.\d+\.\d+\.\d+$/);
  return ip;
}

before(async () => {
  assert.match(IMAGE, /^ubuntu\/squid@sha256:/, "the compose file pins squid by digest");
  // Under the checkout, since Docker on a Mac shares the home folder with its VM and not the system's temporary one.
  scratch = path.join(ROOT, "test-results", `${PREFIX}-egress-${randomBytes(4).toString("hex")}`);
  mkdirSync(scratch, { recursive: true });
  cert = makeCertificate(HOST);
  stub = await startSmtpStub({ certificate: cert, tlsMode: "starttls", host: await stubAddress() });
  const relay = name("relay");
  await docker(["run", "-d", "--name", relay, "--add-host", "stub:host-gateway", "--entrypoint", "perl", IMAGE, "-e", RELAY, "587", "stub", String(stub.port)]);
  relayIp = (await docker(["inspect", relay, "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}"])).trim();
  assert.match(relayIp, /^\d+\.\d+\.\d+\.\d+$/);
});

after(async () => {
  if (containers.length > 0) await docker(["rm", "-f", ...containers]).catch(() => undefined);
  await stub?.close();
  cert?.drop();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

/** Whether the entrypoint accepts each value of a setting, run by the image's own sh in one container. */
async function verdictsOf(values: Array<[setting: string, value: string]>, env: Record<string, string> = {}): Promise<boolean[]> {
  // Each line is a setting and its value in base64, and the trailing x keeps a newline at the value's end through $(...).
  const driver = `
    mkdir -p /tmp/fake && printf '#!/bin/sh\\nexit 0\\n' > /tmp/fake/entrypoint.sh && chmod +x /tmp/fake/entrypoint.sh
    while IFS=' ' read -r setting line; do
      value=$(printf '%s' "$line" | base64 -d; printf x); value=\${value%x}
      if env "$setting=$value" HOARD_EGRESS_DIR=/tmp/lists PATH="/tmp/fake:$PATH" sh /etc/squid/egress-entrypoint.sh -NYC >/dev/null 2>&1; then echo ok; else echo no; fi
    done`;
  const input = values.map(([setting, value]) => `${setting} ${Buffer.from(value).toString("base64")}\n`).join("");
  const out = await docker(
    ["run", "--rm", "-i", "--read-only", "--tmpfs", "/tmp:mode=1777,exec", ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), "-v", `${path.join(ROOT, "docker/egress-entrypoint.sh")}:/etc/squid/egress-entrypoint.sh:ro`, "--entrypoint", "/bin/sh", IMAGE, "-c", driver],
    input,
  );
  const verdicts = out.trim().split("\n");
  assert.equal(verdicts.length, values.length);
  return verdicts.map((verdict) => verdict === "ok");
}

describe("the pinned squid image", () => {
  test("its entrypoint is the one the script runs by name, and its command is the one compose passes", async () => {
    const config = JSON.parse(await docker(["image", "inspect", IMAGE, "--format", "{{json .Config}}"])) as { Entrypoint: string[]; Cmd: string[] };
    assert.deepEqual(config.Entrypoint, ["entrypoint.sh"]);
    assert.deepEqual(config.Cmd, ["-f", "/etc/squid/squid.conf", "-NYC"]);
    assert.ok(compose.includes(`    command: ${JSON.stringify(config.Cmd).replaceAll(",", ", ")}\n`));
    const script = readFileSync(path.join(ROOT, "docker/egress-entrypoint.sh"), "utf8");
    assert.match(script, /\nexec entrypoint\.sh "\$@"\n$/);
    const found = await docker(["run", "--rm", "--entrypoint", "/bin/sh", IMAGE, "-c", "command -v entrypoint.sh && head -n 1 \"$(command -v entrypoint.sh)\""]);
    assert.deepEqual(found.trim().split("\n"), ["/usr/local/bin/entrypoint.sh", "#!/bin/bash"]);
  });

  test("its dash runs the entrypoint, which accepts exactly what config.ts accepts", async () => {
    const hosts = [
      "smtp.example.com",
      "mail-1.relay.example.co.uk",
      "smtp.example.com\n",
      "smtp.example.com\nevil.example.com",
      " smtp.example.com",
      "smtp example.com",
      "smtp.example.com/",
      ".example.com",
      "192.0.2.1",
      "SMTP.example.com",
      "smtp",
      "smtp.example.123",
      "smötp.example.com",
      `${"a".repeat(63)}.example.com`,
      `${"a".repeat(64)}.example.com`,
      ...fc.sample(fc.stringMatching(/^[a-z0-9.\- _]{1,20}$/), { seed: 20261129, numRuns: 120 }),
    ];
    const verdicts = await verdictsOf(hosts.map((host) => ["SMTP_HOST", host]));
    hosts.forEach((host, i) => assert.equal(verdicts[i], host !== "" && isHostName(host), JSON.stringify(host)));
  });

  test("its dash judges the provider's settings as the app does", async () => {
    const cases: Array<["OIDC_ISSUER" | "OIDC_HOSTS" | "OIDC_ADDRESS", string, boolean]> = [
      ...GOOD_ISSUERS.map(([text]): ["OIDC_ISSUER", string, boolean] => ["OIDC_ISSUER", text, true]),
      ...BAD_ISSUERS.map((text): ["OIDC_ISSUER", string, boolean] => ["OIDC_ISSUER", text, false]),
      ...GOOD_HOSTS_LISTS.map(([text]): ["OIDC_HOSTS", string, boolean] => ["OIDC_HOSTS", text, true]),
      ...BAD_HOSTS_LISTS.map((text): ["OIDC_HOSTS", string, boolean] => ["OIDC_HOSTS", text, false]),
      ...GOOD_ADDRESSES.map((text): ["OIDC_ADDRESS", string, boolean] => ["OIDC_ADDRESS", text, true]),
      ...BAD_ADDRESSES.map((text): ["OIDC_ADDRESS", string, boolean] => ["OIDC_ADDRESS", text, false]),
    ];
    const verdicts = await verdictsOf(cases.map(([setting, text]) => [setting, text]), { OIDC_ISSUER: "https://auth.example.com" });
    cases.forEach(([setting, text, good], i) => assert.equal(verdicts[i], good, `${setting} ${JSON.stringify(text)}`));
  });
});

describe("squid's strict port", () => {
  test("with the real squid.conf, writes the lists and refuses a relay on a private address, even by its allowed name", async () => {
    const squid = await startSquid(path.join(ROOT, "docker/squid.conf"), HOST);
    assert.equal(await docker(["exec", squid.name, "cat", "/run/hoard-egress/smtp-host"]), `${HOST}\n`);
    // Fetch by address is on by default, which allows Cloudflare's resolver for the app's lookups.
    assert.equal(await docker(["exec", squid.name, "cat", "/run/hoard-egress/strict-hosts"]), "cloudflare-dns.com\n");
    assert.match(await connect(squid.strict, `${HOST}:587`), /^HTTP\/1\.1 403 /);
    assert.equal(stub.messages.length, 0);
  });

  test("an empty list matches nothing", async () => {
    const squid = await startSquid(withoutPrivateDenies(), null);
    assert.equal(await docker(["exec", squid.name, "cat", "/run/hoard-egress/smtp-host"]), "");
    for (const target of [`${HOST}:587`, `${HOST}:465`, `${HOST}:443`]) assert.match(await connect(squid.strict, target), /^HTTP\/1\.1 403 /, target);
  });

  test("allows Cloudflare's host and the Pwned Passwords API on port 443 each when its setting is on, and neither without", async () => {
    // A relay on 443, so squid's CONNECT to an allowed name connects and answers 200.
    const relay443 = name("relay443");
    await docker(["run", "-d", "--name", relay443, "--add-host", "stub:host-gateway", "--entrypoint", "perl", IMAGE, "-e", RELAY, "443", "stub", String(stub.port)]);
    const ip = (await docker(["inspect", relay443, "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}"])).trim();
    const hosts = { "challenges.cloudflare.com": ip, "api.pwnedpasswords.com": ip };
    // IMAGE_FETCH=0 keeps Cloudflare's resolver off the list, so each case's list holds its own names alone.
    const cases: Array<{ env: Record<string, string>; list: string; allowed: string[] }> = [
      { env: { TURNSTILE_SITE_KEY: "1x00000000000000000000AA", IMAGE_FETCH: "0" }, list: "challenges.cloudflare.com\n", allowed: ["challenges.cloudflare.com"] },
      { env: { PWNED_PASSWORDS: "1", IMAGE_FETCH: "0" }, list: "api.pwnedpasswords.com\n", allowed: ["api.pwnedpasswords.com"] },
      { env: { TURNSTILE_SITE_KEY: "1x00000000000000000000AA", PWNED_PASSWORDS: "1", IMAGE_FETCH: "0" }, list: "challenges.cloudflare.com\napi.pwnedpasswords.com\n", allowed: ["challenges.cloudflare.com", "api.pwnedpasswords.com"] },
      { env: { IMAGE_FETCH: "0" }, list: "", allowed: [] },
    ];
    for (const { env, list, allowed } of cases) {
      const squid = await startSquid(withoutPrivateDenies(), null, { env, hosts });
      assert.equal(await docker(["exec", squid.name, "cat", "/run/hoard-egress/strict-hosts"]), list, JSON.stringify(env));
      for (const host of Object.keys(hosts)) {
        assert.match(await connect(squid.strict, `${host}:443`), allowed.includes(host) ? /^HTTP\/1\.1 200 / : /^HTTP\/1\.1 403 /, `${host} with ${JSON.stringify(env)}`);
        for (const port of [587, 80]) assert.match(await connect(squid.strict, `${host}:${port}`), /^HTTP\/1\.1 403 /, `${host}:${port}`);
        assert.match(await connect(squid.public, `${host}:443`), /^HTTP\/1\.1 403 /, "the public port");
      }
      for (const target of [`${OTHER}:443`, `${ip}:443`]) assert.match(await connect(squid.strict, target), /^HTTP\/1\.1 403 /, target);
      await docker(["rm", "-f", squid.name]);
    }
  });

  test("one email goes through to the relay by its allowed name, and nothing else does", async () => {
    const squid = await startSquid(withoutPrivateDenies(), HOST);
    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://x@localhost/x",
      PUBLIC_ORIGIN: "https://hoard.example.com",
      SMTP_HOST: HOST,
      SMTP_FROM: "hoard@example.com",
      EGRESS_STRICT_PROXY: `http://127.0.0.1:${squid.strict}`,
    });
    const options = smtpOptions(config);
    assert.equal(options.port, 587);
    // The stub's certificate is trusted here as a real relay's is through the system's store. Everything else is the server's own.
    const transport = nodemailer.createTransport({ ...options, tls: { ...options.tls, ca: cert.cert } });
    try {
      await transport.sendMail(messageOf(config, { to: "bree@example.com", email: testEmail(config.publicOrigin) }));
    } finally {
      transport.close();
    }
    assert.equal(stub.messages.length, 1);
    assert.deepEqual(stub.messages[0]?.to, ["bree@example.com"]);
    assert.deepEqual(stub.servernames, [HOST]);
    // nodemailer's CONNECT names the host, which is what the name list matches.
    let logs = "";
    for (let i = 0; i < 40 && !logs.includes(`CONNECT ${HOST}:587`); i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      logs = await docker(["logs", squid.name]);
    }
    assert.match(logs, new RegExp(`TCP_TUNNEL/200 \\d+ CONNECT ${HOST.replaceAll(".", "\\.")}:587 `));

    assert.match(await connect(squid.strict, `${HOST}:587`), /^HTTP\/1\.1 200 /, "the allowed name on 587");
    for (const target of [`${relayIp}:587`, `${HOST}:25`, `${HOST}:443`, `${HOST}:2525`, `${OTHER}:587`]) {
      assert.match(await connect(squid.strict, target), /^HTTP\/1\.1 403 /, target);
    }
    assert.match(await connect(squid.public, `${HOST}:587`), /^HTTP\/1\.1 403 /, "the public port");
  });
});

describe("squid's public port", () => {
  let egressStub: EgressStub;
  let tlsRelay: string;

  before(async () => {
    egressStub = await startEgressStub({ host: await stubAddress() });
    tlsRelay = await relayTo(egressStub.tlsPort);
    egressStub.dns.set("pictures.example.com", ["93.184.215.14"]);
  });

  after(async () => {
    await egressStub?.close();
  });

  test("with the real squid.conf, refuses a CONNECT by name, to every reserved range, by any numeric spelling or on any port but 443, with no lookup", async () => {
    // A name squid could resolve to a public address, as its hosts file says, is refused all the same.
    const squid = await startSquid(withLookupsLogged(), null, { hosts: { "public.hoard.test": "1.1.1.1" } });
    assert.equal(await docker(["exec", squid.name, "cat", "/run/hoard-egress/public-clients"]), "all\n", "every client while fetch is on");
    const targets = [
      "public.hoard.test:443",
      "example.com:443",
      `${HOST}:443`,
      ...RESERVED_SAMPLES.map(({ address }) => (address.includes(":") ? `[${address}]:443` : `${address}:443`)),
      "[::ffff:10.0.0.1]:443",
      ...NUMERIC_SPELLINGS.map((spelling) => `${spelling}:443`),
      "0x7f.0.0.1:443",
      "1.1.1.1:80",
      "1.1.1.1:8443",
    ];
    for (const target of targets) assert.match(await connect(squid.public, target), /^HTTP\/1\.1 403 /, target);
    assert.deepEqual(await lookedUp(squid), [], "squid looked nothing up");
  });

  test("tunnels a CONNECT to an address literal on 443, and the app's checked tunnel reaches the host by its name, with its certificate checked for the name", async () => {
    const squid = await startSquid(withoutPrivateDenies(), null);
    assert.match(await connect(squid.public, `${tlsRelay}:443`), /^HTTP\/1\.1 200 /);
    for (const target of [`${tlsRelay}:80`, "pictures.example.com:443"]) assert.match(await connect(squid.public, target), /^HTTP\/1\.1 403 /, target);
    const url = egressStub.picture("pictures.example.com", "/through-squid.png", Buffer.from("through squid"));
    const hop = tunnelHop({ proxy: `http://127.0.0.1:${squid.public}`, address: tlsRelay, host: "pictures.example.com", signal: AbortSignal.timeout(10_000), connectAnswerMs: 10_000, tls: { ca: egressStub.ca } });
    try {
      const res = await request(url, { dispatcher: hop.dispatcher });
      assert.equal(res.statusCode, 200);
      assert.equal(await res.body.text(), "through squid");
    } finally {
      await hop.close();
    }
    assert.equal(egressStub.servernames.at(-1), "pictures.example.com");
    assert.equal(egressStub.requests.at(-1)?.headers.host, "pictures.example.com");
    let logs = "";
    for (let i = 0; i < 40 && !logs.includes(`CONNECT ${tlsRelay}:443`); i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      logs = await docker(["logs", squid.name]);
    }
    assert.match(logs, new RegExp(`TCP_TUNNEL/200 \\d+ CONNECT ${tlsRelay.replaceAll(".", "\\.")}:443 `), "squid connected to the address it was given");
    assert.doesNotMatch(logs, /TCP_TUNNEL\/200 \d+ CONNECT pictures\.example\.com/, "no tunnel by the name");
    // A certificate the name does not cover fails, through squid as anywhere.
    const wrong = tunnelHop({ proxy: `http://127.0.0.1:${squid.public}`, address: tlsRelay, host: "pictures.example.org", signal: AbortSignal.timeout(10_000), connectAnswerMs: 10_000, tls: { ca: egressStub.ca } });
    try {
      await assert.rejects(request("https://pictures.example.org/through-squid.png", { dispatcher: wrong.dispatcher }));
    } finally {
      await wrong.close();
    }
  });

  test("the app's lookup goes through the strict port to cloudflare-dns.com while fetch is on, and finds it refused while it is off", async () => {
    const hosts = { "cloudflare-dns.com": tlsRelay };
    const on = await startSquid(withoutPrivateDenies(), null, { hosts });
    const strict = proxyAgent(`http://127.0.0.1:${on.strict}`, 10_000, { ca: egressStub.ca });
    try {
      assert.deepEqual(await lookupPublic("pictures.example.com", strict, AbortSignal.timeout(10_000)), ["93.184.215.14"]);
    } finally {
      await strict.close();
    }
    const off = await startSquid(withoutPrivateDenies(), null, { hosts, env: { IMAGE_FETCH: "0" } });
    assert.equal(await docker(["exec", off.name, "cat", "/run/hoard-egress/strict-hosts"]), "");
    assert.equal(await docker(["exec", off.name, "cat", "/run/hoard-egress/public-clients"]), "", "no client");
    assert.match(await connect(off.strict, "cloudflare-dns.com:443"), /^HTTP\/1\.1 403 /);
    const closed = proxyAgent(`http://127.0.0.1:${off.strict}`, 10_000, { ca: egressStub.ca });
    try {
      await assert.rejects(lookupPublic("pictures.example.com", closed, AbortSignal.timeout(10_000)), LookupRefused);
    } finally {
      await closed.close();
    }
    // With IMAGE_FETCH=0 the public port refuses every CONNECT, the literal it would otherwise tunnel included.
    for (const target of [`${tlsRelay}:443`, "1.1.1.1:443", "pictures.example.com:443"]) assert.match(await connect(off.public, target), /^HTTP\/1\.1 403 /, target);
  });
});

describe("the way to a sign-in provider", () => {
  const ISSUER = "https://auth.example.com/realms/table";
  let egressStub: EgressStub;
  let relay: string;

  before(async () => {
    egressStub = await startEgressStub({ host: await stubAddress() });
    relay = await relayTo(egressStub.tlsPort);
  });

  after(async () => {
    await egressStub?.close();
  });

  test("with the real squid.conf, OIDC_ADDRESS lets a tunnel through to the issuer's host at that private address on 443, and to nothing else there", async () => {
    // keys.example.com is one of the provider's other hosts, at the same address, which the exception leaves out.
    const squid = await startSquid(withLookupsLogged(), null, {
      env: { OIDC_ISSUER: ISSUER, OIDC_HOSTS: "keys.example.com", OIDC_ADDRESS: relay, IMAGE_FETCH: "0" },
      hosts: { "keys.example.com": relay, "elsewhere.example.com": relay },
    });
    const before = await lookedUp(squid);
    const answer = Buffer.from('{"issuer":"x"}');
    const url = egressStub.picture("auth.example.com", "/realms/table/.well-known/openid-configuration", answer, "application/json");
    const strict = proxyAgent(`http://127.0.0.1:${squid.strict}`, 10_000, { ca: egressStub.ca });
    try {
      const { fetch } = providerWay({ issuer: ISSUER, hosts: ["auth.example.com", "keys.example.com"] }, strict);
      assert.deepEqual(await fetch(url, { method: "GET", headers: {} }), { status: 200, text: answer.toString() });
      assert.equal(egressStub.servernames.at(-1), "auth.example.com");
      await assert.rejects(fetch("https://keys.example.com/jwks", { method: "GET", headers: {} }));
    } finally {
      await strict.close();
    }
    for (const target of ["keys.example.com:443", "elsewhere.example.com:443", `${relay}:443`, "auth.example.com:80", "auth.example.com:587", "auth.example.com:8443", "sub.auth.example.com:443"]) {
      assert.match(await connect(squid.strict, target), /^HTTP\/1\.1 403 /, target);
    }
    for (const target of ["auth.example.com:443", `${relay}:443`]) assert.match(await connect(squid.public, target), /^HTTP\/1\.1 403 /, `the public port, ${target}`);
    assert.deepEqual((await lookedUp(squid)).slice(before.length).filter((line) => line.includes("auth.example.com") && line.includes("idns")), [], "no resolver was asked for the issuer's name");
  });

  test("an issuer's name that leads to another private address than OIDC_ADDRESS gives, or to any without it, is refused", async () => {
    const elsewhere = relay.replace(/\d+$/, (last) => String((Number(last) % 250) + 1));
    for (const env of [{ OIDC_ADDRESS: elsewhere }, {}] as Array<Record<string, string>>) {
      const squid = await startSquid(path.join(ROOT, "docker/squid.conf"), null, { env: { OIDC_ISSUER: ISSUER, ...env }, hosts: { "auth.example.com": relay } });
      const status = await connect(squid.strict, "auth.example.com:443");
      if (env.OIDC_ADDRESS === undefined) assert.match(status, /^HTTP\/1\.1 403 /);
      else assert.doesNotMatch(status, /^HTTP\/1\.1 200 /);
      await docker(["rm", "-f", squid.name]);
    }
  });

  test("without OIDC_ADDRESS the provider's hosts stand beside the other strict names, on 443 alone", async () => {
    const squid = await startSquid(withoutPrivateDenies(), null, {
      env: { OIDC_ISSUER: ISSUER, OIDC_HOSTS: "keys.example.com", IMAGE_FETCH: "0" },
      hosts: { "auth.example.com": relay, "keys.example.com": relay, "elsewhere.example.com": relay },
    });
    for (const host of ["auth.example.com", "keys.example.com"]) {
      assert.match(await connect(squid.strict, `${host}:443`), /^HTTP\/1\.1 200 /, host);
      for (const port of [80, 587, 8443]) assert.match(await connect(squid.strict, `${host}:${port}`), /^HTTP\/1\.1 403 /, `${host}:${port}`);
      assert.match(await connect(squid.public, `${host}:443`), /^HTTP\/1\.1 403 /, "the public port");
    }
    assert.match(await connect(squid.strict, "elsewhere.example.com:443"), /^HTTP\/1\.1 403 /);
  });
});
