import assert from "node:assert/strict";
import { test } from "node:test";
import { BODY_MAX_BYTES, DOCUMENT_MAX_BYTES, SECRET_MAX_BYTES } from "#shared/editor/check.ts";
import { Autosave, type Prepared } from "../lib/autosave.ts";
import { prepareDocument } from "./session.ts";

/*
 * What a save sends of a DM's document (docs/design/m4-audiences.md,
 * sections 5.9 and 7): `checkDocument()` on the whole of it, the secrets it
 * deletes beside its new links, and each bound said apart, the public
 * body's 256 KiB, a secret's 64 KiB, the whole document's 512 KiB and its
 * 100 secrets, each stopping autosave until an edit fixes it.
 */

const S1 = "11111111-1111-4111-8111-111111111111";
const p = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const secret = (id: string, ...content: unknown[]) => ({ type: "secret", attrs: { id }, content });
const doc = (...content: unknown[]) => ({ type: "doc", content });
const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;

test("a document within its bounds goes with its new links and the secrets it deletes, and the size note hears the public body's size", () => {
  let sized = -1;
  const ready = prepareDocument(doc(p("a"), secret(S1, p("hidden"))), { newLinks: () => ({ h: "t" }), deleted: () => [id(7)] }, (bytes) => (sized = bytes));
  assert.equal(ready.ok, true);
  assert.deepEqual(ready.ok && { newLinks: ready.newLinks, deleted: ready.deleted }, { newLinks: { h: "t" }, deleted: [id(7)] });
  assert.equal(sized, JSON.stringify(doc(p("a"))).length);
});

test("each bound is said apart: a secret past 64 KiB, the document past 512 KiB, the public body past 256 KiB, and past 100 secrets", () => {
  const big = (bytes: number) => p("x".repeat(bytes));
  const secretPast = prepareDocument(doc(p("a"), secret(S1, big(SECRET_MAX_BYTES))), {});
  assert.equal(!secretPast.ok && secretPast.problem === "too_big" && secretPast.part, "secret");
  const documentPast = prepareDocument(doc(big(BODY_MAX_BYTES - 1024), ...Array.from({ length: 5 }, (_, i) => secret(id(i), big(SECRET_MAX_BYTES - 1024)))), {});
  assert.ok(JSON.stringify(doc(big(BODY_MAX_BYTES - 1024), ...Array.from({ length: 5 }, (_, i) => secret(id(i), big(SECRET_MAX_BYTES - 1024))))).length > DOCUMENT_MAX_BYTES);
  assert.equal(!documentPast.ok && documentPast.problem === "too_big" && documentPast.part, "document");
  let sized = -1;
  const bodyPast = prepareDocument(doc(big(BODY_MAX_BYTES)), {}, (bytes) => (sized = bytes));
  assert.deepEqual(bodyPast.ok ? null : { problem: bodyPast.problem, part: "part" in bodyPast ? bodyPast.part : undefined }, { problem: "too_big", part: undefined });
  assert.ok(sized > BODY_MAX_BYTES, "the size note hears the public body's size past its bound");
  const tooMany = prepareDocument(doc(p("a"), ...Array.from({ length: 101 }, (_, i) => secret(id(i), p("s")))), {});
  assert.equal(!tooMany.ok && tooMany.problem, "too_many_secrets");
});

test("a bound stops autosave with its own halt, which the next edit clears", () => {
  let next: Prepared = { ok: false, problem: "too_big", bytes: 70_000, part: "secret" };
  const auto = new Autosave<string>({ rev: 1, doc: "a", same: (a, b) => a === b, prepare: () => next, newId: () => id(1), live: () => true });
  auto.edited("b", 0);
  assert.equal(auto.take(10_000), null);
  assert.deepEqual(auto.halted(), { kind: "too_big", bytes: 70_000, part: "secret" });
  next = { ok: false, problem: "too_many_secrets" };
  auto.edited("c", 10_001);
  assert.equal(auto.take(20_000), null);
  assert.deepEqual(auto.halted(), { kind: "invalid", secrets: true });
  next = { ok: true, doc: { type: "doc", content: [{ type: "paragraph" }] }, newLinks: {}, deleted: [S1] };
  auto.edited("d", 20_001);
  assert.equal(auto.halted(), null);
  assert.deepEqual(auto.take(30_000)?.deleted, [S1]);
});

test("a save that deletes nothing sends no deleted, as a page without secrets always did, and the save a closing page sends after the one out names them too", () => {
  let deleted: string[] = [];
  const auto = new Autosave<string>({ rev: 1, doc: "a", same: (a, b) => a === b, prepare: (d) => ({ ok: true, doc: { type: "doc", content: [p(d)] }, newLinks: {}, deleted }), newId: () => id(2), live: () => true });
  auto.edited("b", 0);
  const first = auto.take(10_000)!;
  assert.equal("deleted" in first, false);
  deleted = [S1];
  auto.edited("c", 10_001);
  const closing = auto.close(10_002);
  assert.deepEqual(closing.at(-1)?.req.deleted, [S1]);
});
