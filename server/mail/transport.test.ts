import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import nodemailer from "nodemailer";
import { loadConfig, type Config } from "../config.ts";
import { makeCertificate, startConnectProxy, startSmtpStub, type Certificate, type StubOptions } from "../fixtures/smtpStub.ts";
import { testEmail } from "./texts.ts";
import { CONNECT_MS, createMailTransport, describeSendFailure, messageOf, responseCodeOf, SEND_MS, smtpOptions, smtpTransport, SOCKET_MS } from "./transport.ts";

/**
 * The SMTP transport (docs/design/m1-accounts.md, section 5) against a stub
 * relay, reached through a CONNECT proxy of the test's own that tunnels
 * every name to the stub, so the relay's name resolves nowhere and TLS is
 * still checked against it. server/egress.itest.ts sends one through the
 * real squid image.
 */

const HOST = "smtp.hoard.test";
const PASSWORD = "canary-smtp-password-3e7a";
const TO = "bree@example.com";

let cert: Certificate;
let otherCert: Certificate;

before(() => {
  cert = makeCertificate(HOST);
  otherCert = makeCertificate("other.hoard.test");
});

after(() => {
  cert?.drop();
  otherCert?.drop();
});

function smtpConfig(env: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://x@localhost/x",
    PUBLIC_ORIGIN: "https://hoard.example.com",
    SMTP_HOST: HOST,
    SMTP_FROM: "hoard@example.com",
    SMTP_USER: "hoard",
    SMTP_PASSWORD: PASSWORD,
    ...env,
  });
}

/** One send to a stub through a test proxy, with the stub's certificate trusted, as the real relay's is through the system's. */
async function sendThroughStub(stubOptions: Omit<StubOptions, "certificate"> & { certificate?: Certificate }, env: Record<string, string> = {}) {
  const stub = await startSmtpStub({ certificate: cert, ...stubOptions });
  const proxy = await startConnectProxy({ host: "127.0.0.1", port: stub.port });
  const config = smtpConfig({ EGRESS_STRICT_PROXY: proxy.url, ...env });
  const transport = nodemailer.createTransport({ ...smtpOptions(config), tls: { ...smtpOptions(config).tls, ca: cert.cert } });
  try {
    const result = await transport.sendMail(messageOf(config, { to: TO, email: testEmail(config.publicOrigin) })).then(
      (info) => ({ ok: true as const, info }),
      (err: unknown) => ({ ok: false as const, err }),
    );
    return { result, stub, proxy };
  } finally {
    transport.close();
    await proxy.close();
    await stub.close();
  }
}

describe("smtpOptions", () => {
  test("587 requires STARTTLS, 465 is TLS from the start, and the certificate is always checked against SMTP_HOST", () => {
    const starttls = smtpOptions(smtpConfig());
    assert.equal(starttls.port, 587);
    assert.equal(starttls.secure, false);
    assert.equal(starttls.requireTLS, true);
    const implicit = smtpOptions(smtpConfig({ SMTP_PORT: "465" }));
    assert.equal(implicit.port, 465);
    assert.equal(implicit.secure, true);
    assert.equal(implicit.requireTLS, false);
    for (const options of [starttls, implicit]) {
      assert.equal(options.host, HOST);
      assert.deepEqual(options.tls, { rejectUnauthorized: true, servername: HOST });
      assert.equal(options.ignoreTLS, undefined);
      assert.equal(options.opportunisticTLS, undefined);
    }
  });

  test("goes out through the strict egress proxy when there is one, and directly in development without it", () => {
    assert.equal(smtpOptions(smtpConfig({ EGRESS_STRICT_PROXY: "http://egress:3128", EGRESS_PUBLIC_PROXY: "http://egress:3129" })).proxy, "http://egress:3128");
    assert.equal(smtpOptions(smtpConfig()).proxy, undefined);
  });

  test("connects and greets within 10 seconds, idles at most 30, logs nothing and reads no file or URL", () => {
    const options = smtpOptions(smtpConfig());
    assert.equal(CONNECT_MS, 10_000);
    assert.equal(SOCKET_MS, 30_000);
    assert.equal(SEND_MS, 60_000);
    assert.equal(options.connectionTimeout, CONNECT_MS);
    assert.equal(options.greetingTimeout, CONNECT_MS);
    assert.equal(options.socketTimeout, SOCKET_MS);
    assert.equal(options.logger, false);
    assert.equal(options.debug, false);
    assert.equal(options.disableFileAccess, true);
    assert.equal(options.disableUrlAccess, true);
    assert.equal(options.name, "hoard.example.com", "EHLO names the server, not the container");
  });

  test("logs in only with both SMTP_USER and SMTP_PASSWORD", () => {
    assert.deepEqual(smtpOptions(smtpConfig()).auth, { user: "hoard", pass: PASSWORD });
    // An empty value is an unset one, as compose passes it.
    assert.equal(smtpOptions(smtpConfig({ SMTP_USER: "", SMTP_PASSWORD: "" })).auth, undefined);
  });
});

describe("messageOf", () => {
  test("to and from are address objects, plain text only, with no name of anyone's", () => {
    const config = smtpConfig();
    const message = messageOf(config, { to: TO, email: { subject: "s", text: "t" } });
    assert.deepEqual(message.from, { name: "Raccoon Hoard", address: "hoard@example.com" });
    assert.deepEqual(message.to, { name: "", address: TO });
    assert.equal(message.text, "t");
    assert.equal(message.html, undefined);
    assert.equal(message.attachments, undefined);
  });

  test("refuses anything but one address in normalizeEmail()'s form, so nodemailer never reads a list", () => {
    const config = smtpConfig();
    for (const to of ["a@example.com, b@example.com", "Bree <bree@example.com>", "Bree@Example.com", " bree@example.com", "bree@example.com\r\nBcc: x@example.com", ""]) {
      assert.throws(() => messageOf(config, { to, email: { subject: "s", text: "t" } }), /one address/, JSON.stringify(to));
    }
  });
});

describe("a send to a relay", () => {
  test("over STARTTLS on 587: the CONNECT names the relay, TLS asks for it by name, and nothing but EHLO and STARTTLS crosses in the clear", async () => {
    const { result, stub, proxy } = await sendThroughStub({ tlsMode: "starttls" });
    assert.ok(result.ok, String(!result.ok && result.err));
    assert.deepEqual(proxy.connects, [`CONNECT ${HOST}:587 HTTP/1.1`]);
    assert.deepEqual(stub.servernames, [HOST]);
    assert.deepEqual(stub.plaintextCommands, ["EHLO", "STARTTLS"]);
    assert.deepEqual(stub.logins, [{ user: "hoard", pass: PASSWORD }]);
    assert.equal(stub.messages.length, 1);
    const [message] = stub.messages;
    assert.equal(message?.from, "hoard@example.com");
    assert.deepEqual(message?.to, [TO]);
    assert.match(message?.data ?? "", /^Content-Type: text\/plain; charset=utf-8$/im);
    assert.match(message?.data ?? "", /^From: Raccoon Hoard <hoard@example\.com>$/m);
    assert.match(message?.data ?? "", /^To: bree@example\.com$/m);
    assert.match(message?.data ?? "", /^Subject: Test email from Raccoon Hoard$/m);
    assert.doesNotMatch(message?.data ?? "", /text\/html|multipart|X-Mailer/i);
  });

  test("over TLS from the start on 465", async () => {
    const { result, stub, proxy } = await sendThroughStub({ tlsMode: "implicit" }, { SMTP_PORT: "465" });
    assert.ok(result.ok, String(!result.ok && result.err));
    assert.deepEqual(proxy.connects, [`CONNECT ${HOST}:465 HTTP/1.1`]);
    assert.deepEqual(stub.servernames, [HOST]);
    assert.deepEqual(stub.plaintextCommands, []);
    assert.equal(stub.messages.length, 1);
  });

  test("a relay that offers no STARTTLS on 587 gets no login and no email", async () => {
    const { result, stub } = await sendThroughStub({ tlsMode: "none" });
    assert.equal(result.ok, false);
    assert.deepEqual(stub.logins, []);
    assert.deepEqual(stub.messages, []);
    // requireTLS asks for STARTTLS even unoffered, and stops at the refusal.
    assert.deepEqual(stub.plaintextCommands, ["EHLO", "STARTTLS"]);
  });

  test("a certificate for another name gets no login and no email", async () => {
    const stub = await startSmtpStub({ certificate: otherCert, tlsMode: "starttls" });
    const proxy = await startConnectProxy({ host: "127.0.0.1", port: stub.port });
    const config = smtpConfig({ EGRESS_STRICT_PROXY: proxy.url });
    // The other certificate is trusted, so only its name can fail the check.
    const transport = nodemailer.createTransport({ ...smtpOptions(config), tls: { ...smtpOptions(config).tls, ca: otherCert.cert } });
    try {
      await assert.rejects(transport.sendMail(messageOf(config, { to: TO, email: testEmail(config.publicOrigin) })));
      assert.deepEqual(stub.logins, []);
      assert.deepEqual(stub.messages, []);
    } finally {
      transport.close();
      await proxy.close();
      await stub.close();
    }
  });

  test("nodemailer writes nothing to the console, where its logger would write the session and the login", async () => {
    const written: string[] = [];
    const restore = captureOutput(written);
    let ok: boolean;
    try {
      ok = (await sendThroughStub({ tlsMode: "starttls" })).result.ok;
    } finally {
      restore();
    }
    assert.ok(ok);
    assert.deepEqual(written, []);
  });

  test("with its logger on, nodemailer would write the session, so the check above can see it", async () => {
    const written: string[] = [];
    const restore = captureOutput(written);
    try {
      const stub = await startSmtpStub({ certificate: cert, tlsMode: "starttls" });
      const proxy = await startConnectProxy({ host: "127.0.0.1", port: stub.port });
      const config = smtpConfig({ EGRESS_STRICT_PROXY: proxy.url });
      const transport = nodemailer.createTransport({ ...smtpOptions(config), logger: true, debug: true, tls: { ...smtpOptions(config).tls, ca: cert.cert } });
      try {
        await transport.sendMail(messageOf(config, { to: TO, email: testEmail(config.publicOrigin) }));
      } finally {
        transport.close();
        await proxy.close();
        await stub.close();
      }
    } finally {
      restore();
    }
    assert.ok(written.join("").includes(TO), "the debug log holds the session");
  });

  test("a refused login and a refused recipient give their codes, and the words for the owner hold neither the password nor the address", async () => {
    const login = await sendThroughStub({ tlsMode: "starttls", refuseLogin: true });
    assert.equal(login.result.ok, false);
    const loginErr = !login.result.ok ? login.result.err : null;
    assert.equal(responseCodeOf(loginErr), 535);
    const loginWords = describeSendFailure(loginErr, smtpConfig());
    assert.match(loginWords, /The relay refused the login \(535\)\. Check SMTP_USER and SMTP_PASSWORD\./);

    const recipient = await sendThroughStub({ tlsMode: "starttls", refuseRecipient: true });
    assert.equal(recipient.result.ok, false);
    const recipientErr = !recipient.result.ok ? recipient.result.err : null;
    assert.equal(responseCodeOf(recipientErr), 550);
    assert.ok(String((recipientErr as Error).message).includes(TO), "the relay's own text quotes the address");
    const recipientWords = describeSendFailure(recipientErr, smtpConfig());
    assert.match(recipientWords, /refused the sender or the recipient \(550\)/);
    for (const words of [loginWords, recipientWords]) {
      assert.ok(!words.includes(PASSWORD) && !words.includes(TO), words);
    }
  });

  test("a proxy that refuses the CONNECT reads as squid's refusal of a relay it does not allow", async () => {
    const stub = await startSmtpStub({ certificate: cert, tlsMode: "starttls" });
    const proxy = await startConnectProxy({ host: "127.0.0.1", port: stub.port }, { refuse: true });
    const config = smtpConfig({ EGRESS_STRICT_PROXY: proxy.url });
    const transport = nodemailer.createTransport(smtpOptions(config));
    try {
      const err = await transport.sendMail(messageOf(config, { to: TO, email: testEmail(config.publicOrigin) })).then(
        () => null,
        (e: unknown) => e,
      );
      assert.match(describeSendFailure(err, config), /egress proxy refused the connection to smtp\.hoard\.test on port 587.*never a private address/);
      assert.equal(stub.messages.length, 0);
    } finally {
      transport.close();
      await proxy.close();
      await stub.close();
    }
  });
});

describe("smtpTransport", () => {
  test("a relay that takes the email and never answers is given up on at the send's deadline", { timeout: 10_000 }, async () => {
    const stub = await startSmtpStub({ certificate: cert, tlsMode: "starttls", hangOnData: true });
    const proxy = await startConnectProxy({ host: "127.0.0.1", port: stub.port });
    const config = smtpConfig({ EGRESS_STRICT_PROXY: proxy.url });
    const options = smtpOptions(config);
    const transport = smtpTransport(config, { ...options, tls: { ...options.tls, ca: cert.cert } }, 500);
    try {
      const started = Date.now();
      const err = await transport.send({ to: TO, email: testEmail(config.publicOrigin) }).then(
        () => null,
        (e: unknown) => e,
      );
      const took = Date.now() - started;
      assert.ok(err, "the send fails");
      assert.ok(took >= 400 && took < 5_000, `gave up after ${took} ms`);
      assert.equal(stub.messages.length, 1, "the relay had the whole message");
      assert.match(describeSendFailure(err, config), /Couldn't reach smtp\.hoard\.test on port 587, or it stopped answering/);
    } finally {
      transport.close();
      await proxy.close();
      await stub.close();
    }
  });

  test("sends through the MailTransport interface, as the queue does", async () => {
    const stub = await startSmtpStub({ certificate: cert, tlsMode: "starttls" });
    const proxy = await startConnectProxy({ host: "127.0.0.1", port: stub.port });
    const config = smtpConfig({ EGRESS_STRICT_PROXY: proxy.url });
    const options = smtpOptions(config);
    const transport = smtpTransport(config, { ...options, tls: { ...options.tls, ca: cert.cert } });
    try {
      await transport.send({ to: TO, email: testEmail(config.publicOrigin) });
      assert.equal(stub.messages.length, 1);
      await assert.rejects(transport.send({ to: "Bree <bree@example.com>", email: testEmail(config.publicOrigin) }), /one address/);
      assert.equal(stub.messages.length, 1);
    } finally {
      transport.close();
      await proxy.close();
      await stub.close();
    }
  });
});

describe("createMailTransport", () => {
  test("is null on a server without email", () => {
    assert.equal(createMailTransport(loadConfig({ NODE_ENV: "test", DATABASE_URL: "postgres://x@localhost/x" })), null);
  });

  test("with DEV_MAIL_DIR, each email becomes a JSON file of its fields, in the order sent, which only its user can read", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hoard-dev-mail-"));
    // No umask to narrow what the transport asks for, so the modes below are its own.
    const umask = process.umask(0);
    try {
      const mailDir = path.join(dir, "mail");
      const config = loadConfig({ NODE_ENV: "test", DATABASE_URL: "postgres://x@localhost/x", DEV_MAIL_DIR: mailDir });
      const transport = createMailTransport(config);
      assert.ok(transport);
      await transport.send({ to: TO, email: { subject: "first", text: "one" } });
      await transport.send({ to: "otter@example.com", email: { subject: "second", text: "two" } });
      transport.close();
      const files = readdirSync(mailDir).sort();
      assert.equal(files.length, 2);
      const [first, second] = files.map((f) => JSON.parse(readFileSync(path.join(mailDir, f), "utf8")) as { from: unknown; to: unknown; subject: string; text: string });
      assert.deepEqual(first?.from, { name: "Raccoon Hoard", address: "hoard@example.com" });
      assert.deepEqual(first?.to, [{ name: "", address: TO }]);
      assert.equal(first?.subject, "first");
      assert.equal(first?.text, "one");
      assert.equal(second?.subject, "second");
      assert.equal(statSync(mailDir).mode & 0o777, 0o700, "the folder");
      for (const f of files) assert.equal(statSync(path.join(mailDir, f)).mode & 0o777, 0o600, f);
      await assert.rejects(transport.send({ to: "a@example.com, b@example.com", email: { subject: "s", text: "t" } }), /one address/);
    } finally {
      process.umask(umask);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with DEV_MAIL_DIR, a reader polling the folder never meets a .json file half written", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hoard-dev-mail-"));
    try {
      const mailDir = path.join(dir, "mail");
      const transport = createMailTransport(loadConfig({ NODE_ENV: "test", DATABASE_URL: "postgres://x@localhost/x", DEV_MAIL_DIR: mailDir }));
      assert.ok(transport);
      // Large bodies make each write take long enough for the reader to land inside one.
      const text = "x".repeat(4_000_000);
      let sending = true;
      const torn: string[] = [];
      const reader = (async () => {
        while (sending) {
          let names: string[] = [];
          try {
            names = readdirSync(mailDir).filter((n) => n.endsWith(".json"));
          } catch {
            // The folder appears with the first email.
          }
          for (const name of names) {
            try {
              JSON.parse(readFileSync(path.join(mailDir, name), "utf8"));
            } catch {
              torn.push(name);
            }
          }
          await new Promise((resolve) => setImmediate(resolve));
        }
      })();
      // Settled, never rejected, so the reader always stops before the folder goes.
      const sent = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => transport.send({ to: TO, email: { subject: `mail ${i}`, text } })));
      sending = false;
      await reader;
      transport.close();
      assert.deepEqual(sent.filter((s) => s.status === "rejected"), []);
      assert.deepEqual(torn, []);
      const names = readdirSync(mailDir);
      assert.equal(names.filter((n) => n.endsWith(".json")).length, 12);
      assert.deepEqual(names.filter((n) => !n.endsWith(".json")), [], "no partial file is left behind");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Collects everything written to the console, where nodemailer's logger writes, until the returned function runs. */
function captureOutput(into: string[]): () => void {
  const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
  const saved = methods.map((m) => console[m]);
  for (const m of methods) console[m] = (...args: unknown[]) => into.push(args.map(String).join(" "));
  return () => {
    methods.forEach((m, i) => {
      console[m] = saved[i] as (typeof console)[typeof m];
    });
  };
}
