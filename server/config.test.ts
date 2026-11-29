import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEVELOPMENT_ORIGIN, DEVELOPMENT_SECRET_KEY, loadConfig } from "./config.ts";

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
