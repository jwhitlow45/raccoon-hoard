import assert from "node:assert/strict";
import { test } from "node:test";
import { BODY_MAX_BYTES } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import type { SaveRequest } from "../lib/autosave.ts";
import { PageSession } from "./session.ts";

/*
 * What a page's session says as it closes (docs/design/m3-pages.md,
 * section 5.5): whether the editor's text was stored, which only a save
 * that carried that text can say (M3C-ASTRA-09), and the revision text
 * kept from it builds on, answers after the close counted (M3C-OPUS-12).
 * The browser's connection and visibility are stood in for, since the
 * session listens to both.
 */

const quiet = () => undefined;
Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
Object.assign(globalThis, { addEventListener: quiet, removeEventListener: quiet, document: { visibilityState: "visible", addEventListener: quiet, removeEventListener: quiet } });

const body = (text: string) => editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

/** A session whose saves wait until the test answers each, in the order sent. */
function session(rev: number) {
  const sent: Array<{ req: SaveRequest; after: SaveRequest | null; answer: (value: unknown) => void; fail: (err: unknown) => void }> = [];
  const made = new PageSession({
    rev,
    doc: body("A"),
    signedIn: () => true,
    signedOut: quiet,
    send: (req, _signal, after) => new Promise((answer, fail) => sent.push({ req, after, answer, fail })),
  });
  return { made, sent };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("text kept from a closed editor builds on the highest revision its saves were stored as, one answered after the close included", async () => {
  const { made, sent } = session(1);
  made.edited(body("B"));
  void made.finish();
  assert.equal(sent.length, 1, "B goes at once");
  // Typed while B is out, so the close hands it over in one more save behind B.
  made.edited(body("C"));
  const closing = made.close();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.after, sent[0]!.req);
  sent[0]!.answer({ bodyRev: 2, links: {} });
  sent[1]!.fail(new Error("the network went"));
  assert.deepEqual(await closing, { kind: "temporary", why: "server", retryAfter: null }, "C was not stored");
  assert.equal(made.revision(), 1, "autosave ended before B was answered");
  assert.equal(made.storedRevision(), 2, "B, stored after the close, is what C builds on");
});

test("a close says the editor's text was stored only when the save answered carried it, never for an older save's answer", async () => {
  const { made, sent } = session(1);
  made.edited(body("B"));
  void made.finish();
  sent[0]!.answer({ bodyRev: 2, links: {} });
  await settle();
  assert.equal(made.settled(), true);
  // Past the size bound autosave stops, and the close sends nothing: the last save answered is B's.
  made.edited(body("x".repeat(BODY_MAX_BYTES)));
  assert.equal(made.view().halt?.kind, "too_big");
  const closing = made.close();
  assert.equal(sent.length, 1, "nothing more is sent");
  assert.equal(await closing, null, "B's answer says nothing of the text past the bound");
  // The save out carries the editor's text: its answer is the close's.
  const second = session(1);
  second.made.edited(body("B"));
  void second.made.finish();
  const stored = second.made.close();
  second.sent[0]!.answer({ bodyRev: 2, links: {} });
  assert.deepEqual(await stored, { kind: "saved", bodyRev: 2 });
});
