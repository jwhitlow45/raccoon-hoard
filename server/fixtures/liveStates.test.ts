import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { DRAWN_CLIENT_MIN } from "../live/rooms.ts";
import { anchorsIn, buildDocument } from "../pages/secrets.ts";
import { comparableStream } from "./liveStates.ts";

/** The test fixture that compares the twins' streams, where a wrong normalizer would hide a difference or make one. */

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

test("a body sent as a difference of the same history adds to the one held, so an empty one keeps each anchor resolving where it did (ROOMS-ASTRA-06)", () => {
  const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Harbor" }] }, { type: "paragraph", content: [{ type: "text", text: "Lights" }] }] } as BodyJson;
  const doc = buildDocument(body, DRAWN_CLIENT_MIN + 5);
  const anchor = b64(anchorsIn(doc, [{ id: "s", at: 1 }]).get("s")!);
  const sv = b64(Y.encodeStateVector(doc));
  const page = "p";
  const opened = (o: number, state: string, diff: boolean) => ({ t: "opened", page, o, mode: "read", m: o + 1, body: { history: "h", sv, state, ...(diff ? { diff: true } : {}) }, secrets: [{ id: "s", anchor, history: null, sv: b64(Y.encodeStateVector(new Y.Doc())), state: null }], facts: {} });
  const whole = b64(Y.encodeStateAsUpdate(doc));
  const empty = b64(Y.encodeStateAsUpdate(doc, Y.encodeStateVector(doc)));
  const stream = comparableStream([opened(0, whole, false), opened(1, empty, true)]) as Array<{ secrets: Array<{ anchor: { at: unknown } }> }>;
  assert.deepEqual(stream.map((m) => m.secrets[0]!.anchor.at), [1, 1]);
  doc.destroy();
});
