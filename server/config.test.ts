import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEVELOPMENT_ORIGIN, DEVELOPMENT_SECRET_KEY, hasEmail, isSmtpHost, loadConfig } from "./config.ts";

const base = { NODE_ENV: "test", DATABASE_URL: "postgres://x@localhost/x" };
const key = Buffer.alloc(32, 7).toString("base64");
const production = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://x@localhost/x",
  PUBLIC_ORIGIN: "https://hoard.example.com",
  EGRESS_STRICT_PROXY: "http://egress:3128",
  EGRESS_PUBLIC_PROXY: "http://egress:3129",
  SECRET_KEY: key,
};

describe("loadConfig", () => {
  test("development defaults: port 3010, loopback, Vite's origin, the fixed key", () => {
    const c = loadConfig({ DATABASE_URL: "postgres://x@localhost/x" });
    assert.equal(c.NODE_ENV, "development");
    assert.equal(c.production, false);
    assert.equal(c.PORT, 3010);
    assert.equal(c.HOST, "127.0.0.1");
    assert.equal(c.publicOrigin, DEVELOPMENT_ORIGIN);
    assert.deepEqual(c.secretKey, DEVELOPMENT_SECRET_KEY);
  });

  test("DATABASE_URL is required, and an empty one is missing", () => {
    assert.throws(() => loadConfig({ NODE_ENV: "test" }), /DATABASE_URL/);
    assert.throws(() => loadConfig({ NODE_ENV: "test", DATABASE_URL: "" }), /DATABASE_URL/);
  });

  test("an empty value means unset, as compose passes one", () => {
    const c = loadConfig({ ...base, PORT: "", HOST: "", PUBLIC_ORIGIN: "", SECRET_KEY: "", EGRESS_STRICT_PROXY: "", EGRESS_PUBLIC_PROXY: "" });
    assert.equal(c.PORT, 3010);
    assert.equal(c.HOST, "127.0.0.1");
    assert.equal(c.publicOrigin, DEVELOPMENT_ORIGIN);
    assert.equal(c.EGRESS_STRICT_PROXY, undefined);
    assert.deepEqual(c.secretKey, DEVELOPMENT_SECRET_KEY);
    assert.throws(() => loadConfig({ ...production, SECRET_KEY: "" }), /without SECRET_KEY/, "an empty key in production is a missing key");
  });

  test("a bad PORT stops the boot", () => {
    for (const value of ["0", "70000", "abc", "3.5"]) assert.throws(() => loadConfig({ ...base, PORT: value }), /PORT/, value);
  });

  test("PUBLIC_ORIGIN becomes the exact origin a browser sends", () => {
    assert.equal(loadConfig({ ...base, PUBLIC_ORIGIN: "https://hoard.example.com/" }).publicOrigin, "https://hoard.example.com");
    assert.equal(loadConfig({ ...base, PUBLIC_ORIGIN: "https://Hoard.Example.com:443" }).publicOrigin, "https://hoard.example.com");
    assert.equal(loadConfig({ ...base, PUBLIC_ORIGIN: "http://127.0.0.1:9190" }).publicOrigin, "http://127.0.0.1:9190");
  });

  test("a PUBLIC_ORIGIN with a path, query or credentials stops the boot, and the message never repeats it", () => {
    for (const value of ["https://hoard.example.com/hoard", "https://hoard.example.com/?x=1", "https://j:hunter2@hoard.example.com", "ftp://hoard.example.com"]) {
      assert.throws(
        () => loadConfig({ ...base, PUBLIC_ORIGIN: value }),
        (err: Error) => /PUBLIC_ORIGIN/.test(err.message) && !err.message.includes("hunter2"),
        value,
      );
    }
  });

  test("TRUST_CF_CONNECTING_IP is 0 unless set to 1, and anything else stops the boot", () => {
    assert.equal(loadConfig(base).TRUST_CF_CONNECTING_IP, "0");
    assert.equal(loadConfig({ ...base, TRUST_CF_CONNECTING_IP: "" }).TRUST_CF_CONNECTING_IP, "0");
    assert.equal(loadConfig({ ...base, TRUST_CF_CONNECTING_IP: "1" }).TRUST_CF_CONNECTING_IP, "1");
    assert.equal(loadConfig({ ...production, TRUST_CF_CONNECTING_IP: "1" }).TRUST_CF_CONNECTING_IP, "1");
    for (const value of ["true", "yes", "2", " 1"]) {
      assert.throws(() => loadConfig({ ...base, TRUST_CF_CONNECTING_IP: value }), /TRUST_CF_CONNECTING_IP/, value);
    }
  });

  test("SIGNUPS_PER_IP_PER_DAY is 1 to 1,000 and SIGNUPS_PER_DAY 1 to 100,000, 5 and 50 by default, and anything else stops the boot", () => {
    const c = loadConfig({ ...base, SIGNUPS_PER_IP_PER_DAY: "", SIGNUPS_PER_DAY: "" });
    assert.equal(c.SIGNUPS_PER_IP_PER_DAY, 5);
    assert.equal(c.SIGNUPS_PER_DAY, 50);
    assert.equal(loadConfig({ ...base, SIGNUPS_PER_IP_PER_DAY: "1000", SIGNUPS_PER_DAY: "100000" }).SIGNUPS_PER_DAY, 100_000);
    assert.equal(loadConfig({ ...base, SIGNUPS_PER_IP_PER_DAY: "1", SIGNUPS_PER_DAY: "1" }).SIGNUPS_PER_IP_PER_DAY, 1);
    for (const [name, values] of [
      ["SIGNUPS_PER_IP_PER_DAY", ["0", "1001", "-1", "5.0", "1e2", "0x10", "five", " 5"]],
      ["SIGNUPS_PER_DAY", ["0", "100001", "50.5", "1e3", "lots"]],
    ] as const) {
      for (const value of values) assert.throws(() => loadConfig({ ...base, [name]: value }), (err: Error) => err.message.includes(name), `${name}=${value}`);
    }
  });

  test("an egress proxy must be an http or https URL", () => {
    assert.throws(() => loadConfig({ ...base, EGRESS_STRICT_PROXY: "egress:3128" }), /EGRESS_STRICT_PROXY/);
    assert.throws(() => loadConfig({ ...base, EGRESS_PUBLIC_PROXY: "socks5://egress:1080" }), /EGRESS_PUBLIC_PROXY/);
  });
});

describe("production", () => {
  test("starts with every value its security needs", () => {
    const c = loadConfig(production);
    assert.equal(c.production, true);
    assert.equal(c.publicOrigin, "https://hoard.example.com");
    assert.deepEqual(c.secretKey, Buffer.alloc(32, 7));
  });

  test("refuses to start without PUBLIC_ORIGIN, either egress proxy or SECRET_KEY, naming each", () => {
    for (const name of ["PUBLIC_ORIGIN", "EGRESS_STRICT_PROXY", "EGRESS_PUBLIC_PROXY", "SECRET_KEY"] as const) {
      const { [name]: _gone, ...rest } = production;
      assert.throws(() => loadConfig(rest), new RegExp(`Refusing to start in production without ${name}`), name);
    }
    assert.throws(() => loadConfig({ NODE_ENV: "production", DATABASE_URL: "postgres://x@localhost/x" }), /without PUBLIC_ORIGIN, EGRESS_STRICT_PROXY, EGRESS_PUBLIC_PROXY, SECRET_KEY\..*openssl rand -base64 32/);
  });

  test("refuses an origin that is not https", () => {
    assert.throws(() => loadConfig({ ...production, PUBLIC_ORIGIN: "http://hoard.example.com" }), /not https/);
  });
});

describe("SECRET_KEY", () => {
  test("a key that is not 32 bytes of base64 stops the boot instead of becoming another key, and the message never repeats it", () => {
    for (const bad of [Buffer.alloc(16).toString("base64"), Buffer.alloc(33).toString("base64"), `${key.slice(0, 10)}!${key.slice(11)}`, "not a key"]) {
      assert.throws(
        () => loadConfig({ ...base, SECRET_KEY: bad }),
        (err: Error) => /SECRET_KEY must be 32 random bytes/.test(err.message) && !err.message.includes(bad),
        bad,
      );
    }
  });

  test("the key's text is not kept in the config", () => {
    const c = loadConfig({ ...base, SECRET_KEY: key });
    assert.ok(!("SECRET_KEY" in c));
    assert.ok(!JSON.stringify(c).includes(key));
    assert.deepEqual(c.secretKey, Buffer.alloc(32, 7));
  });
});

describe("email settings", () => {
  const smtp = { ...base, SMTP_HOST: "smtp.example.com", SMTP_FROM: "hoard@example.com" };
  const PASSWORD = "canary-smtp-password-8c41";

  test("unset, the server has no email, and the port defaults to 587", () => {
    const c = loadConfig(base);
    assert.equal(hasEmail(c), false);
    assert.equal(c.SMTP_HOST, undefined);
    assert.equal(c.SMTP_PORT, 587);
    const empty = loadConfig({ ...base, SMTP_HOST: "", SMTP_PORT: "", SMTP_USER: "", SMTP_PASSWORD: "", SMTP_FROM: "", DEV_MAIL_DIR: "" });
    assert.equal(hasEmail(empty), false, "compose's empty values mean unset");
  });

  test("an SMTP relay gives the server email, with its port, login and From address", () => {
    const c = loadConfig({ ...smtp, SMTP_PORT: "465", SMTP_USER: "hoard", SMTP_PASSWORD: PASSWORD });
    assert.equal(hasEmail(c), true);
    assert.equal(c.SMTP_HOST, "smtp.example.com");
    assert.equal(c.SMTP_PORT, 465);
    assert.equal(c.SMTP_USER, "hoard");
    assert.equal(c.SMTP_PASSWORD, PASSWORD);
    assert.equal(loadConfig({ ...smtp, SMTP_PORT: "587" }).SMTP_PORT, 587);
    assert.equal(loadConfig(smtp).SMTP_USER, undefined, "a relay may take no login");
  });

  test("SMTP_HOST takes a lowercase DNS name of two or more labels", () => {
    const label63 = "a".repeat(63);
    const longest = `${label63}.${label63}.${label63}.${"b".repeat(58)}.io`;
    assert.equal(longest.length, 253);
    for (const host of ["smtp.example.com", "mail-1.relay.example.co.uk", "x.io", "123.example.com", `${label63}.example.com`, longest, "xn--bcher-kva.example", "smtp.example.c0m"]) {
      assert.equal(isSmtpHost(host), true, host);
      assert.equal(loadConfig({ ...smtp, SMTP_HOST: host }).SMTP_HOST, host, host);
    }
  });

  test("SMTP_HOST refuses an IP address, a port, a scheme, a leading dot, a bad label and anything else, naming the setting", () => {
    const refused = [
      "192.0.2.1",
      "10.0.0.25",
      "::1",
      "[2001:db8::1]",
      "smtp.example.com:587",
      "smtps://smtp.example.com",
      "smtp.example.com/",
      ".example.com",
      ".smtp.example.com",
      "smtp.example.com.",
      "smtp..example.com",
      "smtp",
      "localhost",
      "SMTP.Example.com",
      "-smtp.example.com",
      "smtp-.example.com",
      "smtp.-example.com",
      "smtp.example.123",
      "smtp.example.-com",
      "smtp_relay.example.com",
      "smtp.ex\u00e4mple.com",
      " smtp.example.com",
      "smtp.example.com ",
      "smtp example.com",
      "smtp.example.com\nsmtp.evil.com",
      "smtp.example.com\r",
      "smtp.example.com\tx",
      "smtp\u0000.example.com",
      "user@smtp.example.com",
      `${"a".repeat(64)}.example.com`,
      `${"a".repeat(63)}.${"a".repeat(63)}.${"a".repeat(63)}.${"b".repeat(59)}.io`,
    ];
    for (const host of refused) {
      assert.equal(isSmtpHost(host), false, JSON.stringify(host));
      assert.throws(() => loadConfig({ ...smtp, SMTP_HOST: host }), /SMTP_HOST/, JSON.stringify(host));
    }
  });

  test("SMTP_PORT is 465 or 587 and nothing else", () => {
    for (const port of ["25", "2525", "465 ", "0587", "smtp", "-587"]) assert.throws(() => loadConfig({ ...smtp, SMTP_PORT: port }), /SMTP_PORT/, port);
  });

  test("SMTP_USER and SMTP_PASSWORD go together, and no message repeats the password", () => {
    const messages: string[] = [];
    for (const env of [{ ...smtp, SMTP_PASSWORD: PASSWORD }, { ...smtp, SMTP_USER: "hoard" }]) {
      assert.throws(
        () => loadConfig(env),
        (err: Error) => {
          messages.push(err.message);
          return /SMTP_USER and SMTP_PASSWORD go together/.test(err.message);
        },
      );
    }
    assert.throws(
      () => loadConfig({ ...smtp, SMTP_USER: "hoard", SMTP_PASSWORD: "x".repeat(1_001) }),
      (err: Error) => {
        messages.push(err.message);
        return /SMTP_PASSWORD/.test(err.message);
      },
    );
    assert.throws(
      () => loadConfig({ ...smtp, SMTP_HOST: "bad host", SMTP_USER: "hoard", SMTP_PASSWORD: PASSWORD }),
      (err: Error) => {
        messages.push(err.message);
        return /SMTP_HOST/.test(err.message);
      },
    );
    for (const message of messages) assert.ok(!message.includes(PASSWORD) && !message.includes("xxxxxxxx"), message);
  });

  test("SMTP_HOST needs SMTP_FROM, one address, kept in normalizeEmail()'s form", () => {
    assert.throws(() => loadConfig({ ...base, SMTP_HOST: "smtp.example.com" }), /SMTP_HOST needs SMTP_FROM/);
    assert.equal(loadConfig({ ...smtp, SMTP_FROM: "  Hoard@Example.COM " }).SMTP_FROM, "hoard@example.com");
    for (const from of ["Raccoon Hoard <hoard@example.com>", "a@example.com, b@example.com", "hoard", "hoard@example.com\r\nBcc: x@example.com", '"h"@example.com']) {
      assert.throws(() => loadConfig({ ...smtp, SMTP_FROM: from }), /SMTP_FROM/, JSON.stringify(from));
    }
  });

  test("DEV_MAIL_DIR gives a development server email, and is refused in production and beside SMTP_HOST", () => {
    const c = loadConfig({ ...base, DEV_MAIL_DIR: "tmp/mail" });
    assert.equal(hasEmail(c), true);
    assert.equal(c.DEV_MAIL_DIR, "tmp/mail");
    assert.throws(() => loadConfig({ ...production, DEV_MAIL_DIR: "/tmp/mail" }), /Refusing to start in production with DEV_MAIL_DIR/);
    assert.throws(() => loadConfig({ ...smtp, DEV_MAIL_DIR: "tmp/mail" }), /Set SMTP_HOST or DEV_MAIL_DIR, not both/);
  });

  test("production starts with an SMTP relay", () => {
    const c = loadConfig({ ...production, SMTP_HOST: "smtp.example.com", SMTP_FROM: "hoard@example.com", SMTP_USER: "hoard", SMTP_PASSWORD: PASSWORD });
    assert.equal(hasEmail(c), true);
  });
});

describe("Turnstile settings", () => {
  // Cloudflare's published test keys, which always pass and hold nothing secret.
  const SITE_KEY = "1x00000000000000000000AA";
  const SECRET = ["1x", "0".repeat(31), "AA"].join("");

  test("unset, there is no check, and both together turn it on", () => {
    const off = loadConfig(base);
    assert.equal(off.TURNSTILE_SITE_KEY, undefined);
    assert.equal(off.TURNSTILE_SECRET, undefined);
    const on = loadConfig({ ...base, TURNSTILE_SITE_KEY: SITE_KEY, TURNSTILE_SECRET: SECRET });
    assert.equal(on.TURNSTILE_SITE_KEY, SITE_KEY);
    assert.equal(on.TURNSTILE_SECRET, SECRET);
    assert.equal(loadConfig({ ...production, TURNSTILE_SITE_KEY: SITE_KEY, TURNSTILE_SECRET: SECRET }).TURNSTILE_SECRET, SECRET);
  });

  test("the two keys go together, and an empty one means unset", () => {
    for (const env of [{ TURNSTILE_SITE_KEY: SITE_KEY }, { TURNSTILE_SECRET: SECRET }, { TURNSTILE_SITE_KEY: SITE_KEY, TURNSTILE_SECRET: "" }]) {
      assert.throws(() => loadConfig({ ...base, ...env }), /TURNSTILE_SITE_KEY and TURNSTILE_SECRET go together/, JSON.stringify(env));
    }
  });

  test("a key with a space, a line break or a quote, or over 256 characters, stops the boot, naming the setting and never the value", () => {
    const bad = ["hunter2 secret", "hunter2\nsecret", "hunter2\tsecret", "hunter2é", "x".repeat(257)];
    for (const value of bad) {
      for (const name of ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET"]) {
        const other = name === "TURNSTILE_SITE_KEY" ? { TURNSTILE_SECRET: SECRET } : { TURNSTILE_SITE_KEY: SITE_KEY };
        assert.throws(
          () => loadConfig({ ...base, ...other, [name]: value }),
          (err: Error) => err.message.includes(name) && !err.message.includes(value),
          `${name}=${JSON.stringify(value)}`,
        );
      }
    }
    assert.equal(loadConfig({ ...base, TURNSTILE_SITE_KEY: "x".repeat(256), TURNSTILE_SECRET: "!~".repeat(128) }).TURNSTILE_SECRET, "!~".repeat(128));
  });
});

describe("PWNED_PASSWORDS", () => {
  test("is 0 unless set to 1, and anything else stops the boot, naming the setting", () => {
    assert.equal(loadConfig(base).PWNED_PASSWORDS, "0");
    assert.equal(loadConfig({ ...base, PWNED_PASSWORDS: "" }).PWNED_PASSWORDS, "0");
    assert.equal(loadConfig({ ...base, PWNED_PASSWORDS: "1" }).PWNED_PASSWORDS, "1");
    assert.equal(loadConfig({ ...production, PWNED_PASSWORDS: "1" }).PWNED_PASSWORDS, "1");
    for (const value of ["true", "yes", "2", " 1", "01"]) assert.throws(() => loadConfig({ ...base, PWNED_PASSWORDS: value }), /PWNED_PASSWORDS/, value);
  });
});
