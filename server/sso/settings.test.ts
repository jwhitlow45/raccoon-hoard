import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { loadConfig } from "../config.ts";
import { BAD_HOSTS_LISTS, BAD_ISSUERS, BAD_ADDRESSES, GOOD_ADDRESSES, GOOD_HOSTS_LISTS, GOOD_ISSUERS } from "../fixtures/oidcSettings.ts";

/** Single sign-on's settings (docs/design/sso.md, section 1). docker/egress-entrypoint.sh is held to the same tables in server/egress.test.ts. */

const base = { NODE_ENV: "test", DATABASE_URL: "postgres://x@localhost/x", PUBLIC_ORIGIN: "https://hoard.example.com" };
const production = {
  ...base,
  NODE_ENV: "production",
  EGRESS_STRICT_PROXY: "http://egress:3128",
  EGRESS_PUBLIC_PROXY: "http://egress:3129",
  SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
};
const oidc = { ...production, OIDC_ISSUER: "https://auth.example.com", OIDC_CLIENT_ID: "hoard" };

/** Refused, by one message that names the setting, whatever its value, and so repeats none. */
function refuses(env: Record<string, string>, setting: string): void {
  const refusal = (value: string): string => {
    try {
      loadConfig({ ...oidc, ...env, [setting]: value });
    } catch (err) {
      return (err as Error).message;
    }
    return "";
  };
  const message = refusal(env[setting]!);
  assert.ok(message.includes(setting), `${JSON.stringify(env)} is refused, naming ${setting}: ${message}`);
  if (setting !== "OIDC_CLIENT_SECRET_FILE") assert.equal(message, refusal("\u0001"), JSON.stringify(env));
}

describe("single sign-on's settings", () => {
  test("unset or empty, there is no provider and passwords work, whatever the other settings hold", () => {
    for (const env of [{}, { OIDC_ISSUER: "" }, { OIDC_ISSUER: "", OIDC_CLIENT_ID: "hoard", OIDC_CLIENT_SECRET: "x", OIDC_AUTO_CREATE: "true", OIDC_PASSWORD_LOGIN: "true", OIDC_HOSTS: "a.example.com" }]) {
      const c = loadConfig({ ...production, ...env });
      assert.deepEqual([c.sso, c.passwordLogin], [null, true]);
    }
    // One at a time, so none hides behind another. Each of these stops the start beside an issuer.
    for (const [setting, value] of [["OIDC_CLIENT_ID", "a\nb"], ["OIDC_CLIENT_SECRET", "x".repeat(5_000)], ["OIDC_CLIENT_SECRET_FILE", "/".repeat(5_000)], ["OIDC_PROVIDER_NAME", "x".repeat(5_000)], ["OIDC_AUTO_CREATE", "0"], ["OIDC_PASSWORD_LOGIN", "0"], ["OIDC_HOSTS", "*".repeat(5_000)], ["OIDC_ADDRESS", "x".repeat(5_000)]] as const) {
      const c = loadConfig({ ...production, [setting]: value });
      assert.deepEqual([c.sso, c.passwordLogin], [null, true], setting);
      refuses({ [setting]: value }, setting);
    }
    assert.throws(() => loadConfig({ ...production, OIDC_PASSWORD_LOGIN: "false" }), /OIDC_PASSWORD_LOGIN=false needs OIDC_ISSUER/);
  });

  test("an issuer and a client ID are enough, and the rest has its defaults", () => {
    const c = loadConfig(oidc);
    assert.deepEqual(c.sso, {
      issuer: "https://auth.example.com",
      clientId: "hoard",
      clientSecret: null,
      name: "auth.example.com",
      autoCreate: false,
      hosts: ["auth.example.com"],
      redirectUri: "https://hoard.example.com/api/sso/callback",
    });
    assert.equal(c.passwordLogin, true);
    assert.equal(Object.keys(c).some((key) => key.startsWith("OIDC_")), false, "the settings live in one place");
    assert.throws(() => loadConfig({ ...production, OIDC_ISSUER: "https://auth.example.com" }), /OIDC_ISSUER needs OIDC_CLIENT_ID/);
    assert.throws(() => loadConfig({ ...production, OIDC_ISSUER: "https://auth.example.com", OIDC_CLIENT_ID: " " }), /OIDC_ISSUER needs OIDC_CLIENT_ID/);
  });

  test("every setting is read", () => {
    const c = loadConfig({ ...oidc, OIDC_ISSUER: "https://auth.example.com/realms/table/", OIDC_CLIENT_ID: " hoard ", OIDC_CLIENT_SECRET: " top:secret\n", OIDC_PROVIDER_NAME: " Authelia ", OIDC_AUTO_CREATE: "true", OIDC_PASSWORD_LOGIN: "false", OIDC_HOSTS: "keys.example.com, auth2.example.com", OIDC_ADDRESS: "192.168.1.20" });
    assert.deepEqual(c.sso, {
      issuer: "https://auth.example.com/realms/table/",
      clientId: "hoard",
      clientSecret: "top:secret",
      name: "Authelia",
      autoCreate: true,
      hosts: ["auth.example.com", "keys.example.com", "auth2.example.com"],
      redirectUri: "https://hoard.example.com/api/sso/callback",
    });
    assert.equal(c.passwordLogin, false);
  });

  test("the issuer is an https address on 443 at a DNS name, in the one form a URL has", () => {
    for (const [issuer, host] of GOOD_ISSUERS) {
      const { sso } = loadConfig({ ...oidc, OIDC_ISSUER: issuer });
      assert.deepEqual([sso?.issuer, sso?.hosts[0]], [issuer, host], "kept exactly as written");
    }
    for (const issuer of BAD_ISSUERS) refuses({ OIDC_ISSUER: issuer }, "OIDC_ISSUER");
    // In the one form a URL parser gives, so tokens and links hold one text for one provider. The proxy reads the host alone.
    for (const issuer of ["https://auth.example.com/a/../b", "https://auth.example.com/./a", "https://auth.example.com//a", "https://auth.example.com//", `https://auth.example.com/${"a".repeat(500)}`]) refuses({ OIDC_ISSUER: issuer }, "OIDC_ISSUER");
  });

  test("a provider on this machine's loopback passes outside production alone", () => {
    const c = loadConfig({ ...base, OIDC_ISSUER: "http://127.0.0.1:9091", OIDC_CLIENT_ID: "hoard" });
    assert.deepEqual([c.sso?.issuer, c.sso?.hosts], ["http://127.0.0.1:9091", ["127.0.0.1"]]);
    for (const issuer of ["http://127.0.0.1:9091", "https://127.0.0.1"]) refuses({ OIDC_ISSUER: issuer }, "OIDC_ISSUER");
    for (const issuer of ["http://auth.example.com", "http://localhost:9091", "http://127.0.0.2:9091", "http://192.168.1.20"]) {
      assert.throws(() => loadConfig({ ...base, OIDC_ISSUER: issuer, OIDC_CLIENT_ID: "hoard" }), /OIDC_ISSUER must be/, issuer);
    }
  });

  test("the other hosts are at most 8 DNS names, each once", () => {
    for (const [text, hosts] of GOOD_HOSTS_LISTS) assert.deepEqual(loadConfig({ ...oidc, OIDC_HOSTS: text }).sso?.hosts.slice(1), hosts, JSON.stringify(text));
    for (const text of BAD_HOSTS_LISTS) refuses({ OIDC_HOSTS: text }, "OIDC_HOSTS");
  });

  test("the address is a private one", () => {
    for (const address of GOOD_ADDRESSES) assert.ok(loadConfig({ ...oidc, OIDC_ADDRESS: address }).sso, address);
    for (const address of BAD_ADDRESSES) refuses({ OIDC_ADDRESS: address }, "OIDC_ADDRESS");
  });

  test("a flag is true or false, a name is one people can read, and an ID is one line", () => {
    for (const setting of ["OIDC_AUTO_CREATE", "OIDC_PASSWORD_LOGIN"]) for (const value of ["1", "0", "yes", "TRUE", " true"]) refuses({ [setting]: value }, setting);
    for (const name of ["x".repeat(41), "\u200b", "Auth\u0007elia", "  ", "\u3164", "a\ud800"]) refuses({ OIDC_PROVIDER_NAME: name }, "OIDC_PROVIDER_NAME");
    assert.equal(loadConfig({ ...oidc, OIDC_PROVIDER_NAME: "é".repeat(40) }).sso?.name.length, 40);
    for (const id of ["a\nb", "é", "x".repeat(256)]) refuses({ OIDC_CLIENT_ID: id }, "OIDC_CLIENT_ID");
  });

  describe("the client's secret", () => {
    let dir: string;
    before(() => {
      dir = mkdtempSync(path.join(tmpdir(), "hoard-sso-"));
    });
    after(() => rmSync(dir, { recursive: true, force: true }));

    test("comes from the setting or from a file, never both, and no message holds it or the file's path", () => {
      const file = path.join(dir, "secret");
      writeFileSync(file, "from-a-file\n");
      assert.equal(loadConfig({ ...oidc, OIDC_CLIENT_SECRET_FILE: file }).sso?.clientSecret, "from-a-file");
      assert.throws(() => loadConfig({ ...oidc, OIDC_CLIENT_SECRET: "hunter2hunter2", OIDC_CLIENT_SECRET_FILE: file }), (err: Error) => /not both/.test(err.message) && !err.message.includes("hunter2"));
      for (const unread of [path.join(dir, "missing"), dir]) {
        assert.throws(() => loadConfig({ ...oidc, OIDC_CLIENT_SECRET_FILE: unread }), (err: Error) => /^OIDC_CLIENT_SECRET_FILE could not be read \((ENOENT|EISDIR)\)\.$/.test(err.message), unread);
      }
      for (const text of ["", " \n", "two\nlines", "x".repeat(1_025)]) {
        writeFileSync(file, text);
        refuses({ OIDC_CLIENT_SECRET_FILE: file }, "OIDC_CLIENT_SECRET_FILE");
      }
      for (const secret of ["two\nlines-of-it", "clé-secrète"]) refuses({ OIDC_CLIENT_SECRET: secret }, "OIDC_CLIENT_SECRET");
    });
  });
});
