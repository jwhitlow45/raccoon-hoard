import assert from "node:assert/strict";
import { test } from "node:test";
import { frameMessage, readFrameMessage, widgetSize } from "./turnstile.ts";

/** The widget's size and the widget page's messages (docs/design/m1-accounts.md, section 6, D-261129-26). */

test("the widget is compact in a container under 300 px wide, as on a 320 px screen, and flexible otherwise", () => {
  assert.equal(widgetSize(0), "compact");
  assert.equal(widgetSize(288), "compact");
  assert.equal(widgetSize(299.5), "compact");
  assert.equal(widgetSize(300), "flexible");
  assert.equal(widgetSize(736), "flexible");
});

test("a widget page's message reads back as it was posted", () => {
  for (const message of [{ kind: "ready" }, { kind: "token", token: "a.b-c_d" }, { kind: "expired" }, { kind: "error" }, { kind: "failed" }] as const) {
    assert.deepEqual(readFrameMessage(frameMessage(message)), message);
  }
});

test("anything else is no message, a token the server would refuse included", () => {
  const noMessages: unknown[] = [
    null,
    "token",
    { kind: "token", token: "x" },
    { source: "other", kind: "token", token: "x" },
    { source: "hoard-turnstile", kind: "token" },
    { source: "hoard-turnstile", kind: "token", token: "" },
    { source: "hoard-turnstile", kind: "token", token: 7 },
    { source: "hoard-turnstile", kind: "token", token: "x".repeat(2_049) },
    { source: "hoard-turnstile", kind: "solved" },
  ];
  for (const data of noMessages) assert.equal(readFrameMessage(data), null, JSON.stringify(data));
  assert.deepEqual(readFrameMessage(frameMessage({ kind: "token", token: "x".repeat(2_048) })), { kind: "token", token: "x".repeat(2_048) });
});
