import assert from "node:assert/strict";
import { test } from "node:test";
import { outsideHref } from "#shared/editor/links.ts";
import { addressParts } from "./addressParts.ts";

test("an address stands in the bar with its host apart, whose end says whose site it is, and nothing before it that looks like a site", () => {
  const host = `${"accounts.example.com.".repeat(9)}owner.example`;
  const longest = `${"tides.".repeat(40)}owner.example.:65535`;
  assert.equal(longest.length, 253 + ".:65535".length);
  const cases: Array<[href: string, host: string, rest: string]> = [
    ["https://example.com/Map", "example.com", "/Map"],
    ["https://example.com/", "example.com", "/"],
    ["https://example.com:8443/?of=tides#low", "example.com:8443", "/?of=tides#low"],
    [`https://${host}/sign-in`, host, "/sign-in"],
    [`https://${longest}/`, longest, "/"],
    [`https://a${longest}/`, "", `https://a${longest}/`],
    ["https://accounts.example.com@owner.example/a@b", "owner.example", "/a@b"],
    ["https://accounts.example.com:secret@owner.example/", "owner.example", "/"],
    ["mailto:mira@example.com?subject=Tides", "", "mailto:mira@example.com?subject=Tides"],
    // Longer than any site's name, so it is none, and would fill a phone's window.
    [`https://${"a.".repeat(200)}example/x`, "", `https://${"a.".repeat(200)}example/x`],
  ];
  for (const [href, site, rest] of cases) {
    assert.equal(outsideHref(href), href, "as a link stores it");
    const parts = addressParts(href);
    assert.deepEqual([parts.host, parts.rest], [site, rest], href);
    assert.equal(parts.before + parts.host + parts.rest, href, "nothing of it is lost");
  }
});
