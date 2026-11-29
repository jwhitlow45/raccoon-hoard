import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { contentSecurityPolicy, csrfAllowed, securityHeaders } from "./security.ts";

const ORIGIN = "https://hoard.example.com";

describe("CSRF rule", () => {
  const post = (headers: Record<string, string>) => ({ method: "POST", headers });

  test("safe methods always pass", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) assert.equal(csrfAllowed({ method, headers: { "sec-fetch-site": "cross-site" } }, ORIGIN), true, method);
  });

  test("Sec-Fetch-Site must be same-origin when present, whatever Origin says", () => {
    assert.equal(csrfAllowed(post({ "sec-fetch-site": "same-origin" }), ORIGIN), true);
    for (const site of ["same-site", "cross-site", "none"]) {
      assert.equal(csrfAllowed(post({ "sec-fetch-site": site, origin: ORIGIN }), ORIGIN), false, site);
    }
  });

  test("without Sec-Fetch-Site the Origin must match exactly", () => {
    assert.equal(csrfAllowed(post({ origin: ORIGIN }), ORIGIN), true);
    assert.equal(csrfAllowed(post({ origin: `${ORIGIN}/` }), ORIGIN), false);
    assert.equal(csrfAllowed(post({ origin: "https://hoard.example.com.evil.test" }), ORIGIN), false);
    assert.equal(csrfAllowed(post({ origin: "http://hoard.example.com" }), ORIGIN), false);
    assert.equal(csrfAllowed(post({ origin: "null" }), ORIGIN), false);
    assert.equal(csrfAllowed(post({}), ORIGIN), false);
    for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal(csrfAllowed({ method, headers: {} }, ORIGIN), false, method);
  });
});

describe("security headers", () => {
  test("the CSP is exactly the assurance case's, with Trusted Types required", () => {
    assert.equal(
      contentSecurityPolicy(),
      "default-src 'self'; img-src 'self' blob: data:; connect-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; require-trusted-types-for 'script'",
    );
  });

  test("HSTS only in production", () => {
    assert.equal(securityHeaders({ production: true })["strict-transport-security"], "max-age=31536000");
    assert.equal(securityHeaders({ production: false })["strict-transport-security"], undefined);
  });

  test("the rest are always sent", () => {
    const h = securityHeaders({ production: false });
    assert.equal(h["referrer-policy"], "no-referrer");
    assert.equal(h["x-content-type-options"], "nosniff");
    assert.equal(h["permissions-policy"], "camera=(), microphone=(), geolocation=()");
    assert.equal(h["content-security-policy"], contentSecurityPolicy());
  });
});
