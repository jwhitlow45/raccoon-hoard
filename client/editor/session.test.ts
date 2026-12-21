import assert from "node:assert/strict";
import { test } from "node:test";
import { BODY_MAX_BYTES } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { SaveOutcome, SaveRequest } from "../lib/autosave.ts";
import { SecretDeletes } from "../lib/secretDeletes.ts";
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

const secretId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const withSecrets = (text: string, ids: readonly string[]) => editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }, ...ids.map((id) => ({ type: "secret", attrs: { id }, content: [{ type: "paragraph" }] }))] });

/** A session wired to the page's deletions as client/editor/PageEditor.tsx wires it (client/lib/secretDeletes.ts). */
function withDeletes(rev: number, doc: ProseMirrorNode, deletes: SecretDeletes) {
  const sent: Array<{ req: SaveRequest; answer: (value: unknown) => void }> = [];
  const made = new PageSession({
    rev,
    doc,
    signedIn: () => true,
    signedOut: quiet,
    send: (req) => new Promise((answer) => sent.push({ req, answer })),
    deleted: (json) => deletes.deleted(json),
    sent: (req) => deletes.sent(req),
    answered: (req, outcome) => deletes.answered(req.saveId, outcome),
    owes: () => deletes.owes(),
  });
  return { made, sent };
}

test("the deletions hear each save the session sends and its answer, so a secret a stored save carried is named once the DM deletes it", async () => {
  const X = secretId(1);
  const deletes = new SecretDeletes();
  const read = withSecrets("A", []);
  deletes.start(read.toJSON(), read.toJSON());
  const { made, sent } = withDeletes(1, read, deletes);
  made.edited(withSecrets("A", [X]));
  void made.finish();
  assert.equal(sent.length, 1);
  sent[0]!.answer({ bodyRev: 2, links: {} });
  await settle();
  assert.deepEqual(deletes.stored(), [X], "the secret the stored save carried is stored");
  deletes.add(X);
  made.edited(withSecrets("A", []));
  void made.finish();
  assert.deepEqual(sent[1]?.req.deleted, [X]);
});

test("a save that could name only 100 deletions is followed at once by one that names the rest, its body the one stored", async () => {
  const stored = Array.from({ length: 51 }, (_, i) => secretId(i));
  const replacements = Array.from({ length: 50 }, (_, i) => secretId(100 + i));
  const deletes = new SecretDeletes();
  const read = withSecrets("A", stored);
  deletes.start(read.toJSON(), read.toJSON());
  for (const id of stored) deletes.add(id);
  // An earlier save carried the replacements, and met a conflict after its answer was lost, so either may be stored.
  const earlier = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  deletes.sent({ baseRev: 1, saveId: earlier, doc: withSecrets("A", replacements).toJSON() as SaveRequest["doc"], newLinks: {}, deleted: stored });
  const lost: SaveOutcome = { kind: "temporary", why: "network", retryAfter: null };
  deletes.answered(earlier, lost);
  deletes.answered(earlier, { kind: "conflict", bodyRev: 2 });
  for (const id of replacements) deletes.add(id);
  // Keep my version: the DM's document, with neither, saves from the newer revision.
  const { made, sent } = withDeletes(2, withSecrets("A", []), deletes);
  made.edited(withSecrets("B", []));
  const finished = made.finish();
  assert.equal(sent[0]?.req.deleted?.length, 100);
  sent[0]!.answer({ bodyRev: 3, links: {} });
  await settle();
  assert.equal(sent.length, 2, "the next save goes at once");
  assert.deepEqual(sent[1]?.req.doc, sent[0]?.req.doc);
  assert.deepEqual(sent[1]?.req.deleted, [...stored, ...replacements].sort().slice(100));
  sent[1]!.answer({ bodyRev: 4, links: {} });
  assert.equal(await finished, true);
  assert.equal(made.settled(), true);
});

test("a closing page's last save behind the save out names a secret only that save carried, and the deletions hear both answers after the close", async () => {
  const X = secretId(1);
  const deletes = new SecretDeletes();
  const read = withSecrets("A", []);
  deletes.start(read.toJSON(), read.toJSON());
  const { made, sent } = withDeletes(1, read, deletes);
  made.edited(withSecrets("A", [X]));
  void made.finish();
  deletes.add(X);
  made.edited(withSecrets("A", []));
  const closing = made.close();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1]?.req.deleted, [X], "named in case the save out is stored");
  sent[0]!.answer({ bodyRev: 2, links: {} });
  await settle();
  assert.deepEqual(deletes.stored(), [X], "the save out was stored after the close");
  sent[1]!.answer({ bodyRev: 3, links: {} });
  assert.deepEqual(await closing, { kind: "saved", bodyRev: 3 });
  assert.deepEqual(deletes.stored(), []);
  assert.deepEqual(deletes.kept(), [], "nothing is left for the copy to keep");
});
