import assert from "node:assert/strict";
import { test } from "node:test";
import { BODY_MAX_BYTES, DOCUMENT_MAX_BYTES, SECRET_MAX_BYTES, type BodyJson } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Autosave, SAVE_EVERY_MS, type Prepared, type SaveRequest } from "../lib/autosave.ts";
import { DeviceStore } from "../lib/deviceStore.ts";
import { MemoryStorage, QueueLock, testMark } from "../lib/deviceTesting.ts";
import { PageCopy } from "../lib/pageCopy.ts";
import { SecretDeletes } from "../lib/secretDeletes.ts";
import { keptBody } from "./deviceCopy.ts";
import { runDeleteSecret, secretRulesPlugin } from "./secrets.ts";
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

test("text a tab from before a page link took another's place kept on the device, two on the same words, still opens and saves", () => {
  const link = (i: number) => ({ type: "pageLink", attrs: { link: id(i) } });
  const held = (...marks: unknown[]) => doc({ type: "paragraph", content: [{ type: "text", text: "the docks", marks }] });
  assert.deepEqual(keptBody(held(link(1), link(2))), held(link(1)));
  const ready = prepareDocument(held(link(1), link(2)), {});
  assert.deepEqual(ready.ok && JSON.parse(JSON.stringify(ready.doc)), held(link(1)));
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

test("Delete secret on the secret whose size stopped autosave sends deleted with its ID at once, and the device's copy keeps it in its pending save", () => {
  const deletes = new SecretDeletes();
  const loaded = editorSchema.nodeFromJSON(doc(p("a"), secret(S1, p("hidden"))));
  deletes.start({ rev: 1, ids: [S1] }, loaded.toJSON());
  let state = EditorState.create({ doc: loaded, plugins: [secretRulesPlugin()] });
  const copy = new PageCopy<ProseMirrorNode>(
    {
      store: new DeviceStore({ storage: () => new MemoryStorage(), lock: new QueueLock().lock, mark: testMark }),
      guard: { account: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", page: "55555555-5555-4555-8555-000000000001", epoch: "e", token: "t" },
      campaign: "33333333-3333-4333-8333-333333333333",
      title: () => "Saltmere",
      same: (a, b) => a.eq(b),
      json: (d) => d.toJSON() as BodyJson,
      deleted: () => deletes.kept(),
      dm: true,
      schedule: () => () => undefined,
      now: () => 0,
      stopped: () => undefined,
      changed: () => undefined,
    },
    { ackRev: 1, ackDoc: loaded, pending: null, pendingDoc: null, latest: null, edits: null },
  );
  const auto = new Autosave<ProseMirrorNode>({ rev: 1, doc: loaded, same: (a, b) => a.eq(b), prepare: (d) => prepareDocument(d.toJSON(), { deleted: (json) => deletes.deleted(json) }), newId: () => "77777777-7777-4777-8777-777777777777", live: () => true });
  const sent: SaveRequest[] = [];
  let now = 0;
  // As PageSession.edited() runs on each dispatch: the copy hears the edit, then autosave, then what is due goes.
  const dispatch = (tr: Transaction) => {
    state = state.apply(tr);
    copy.edited(state.doc);
    auto.edited(state.doc, now);
    const req = auto.take(now);
    if (req !== null) {
      // The page's store hands the save to the copy as it sends it (client/lib/pageStore.ts).
      copy.carries(req.saveId, state.doc);
      deletes.sent(req);
      void copy.sending(req);
      sent.push(req);
    }
  };
  // The DM writes the secret past its 64 KiB, and autosave stops on it.
  const inSecret = 3 + "hidden".length + 1;
  dispatch(state.tr.insertText("x".repeat(SECRET_MAX_BYTES), inSecret));
  now = SAVE_EVERY_MS;
  assert.equal(auto.take(now), null);
  assert.equal(auto.halted()?.kind, "too_big");
  // Then deletes it: the save it makes due at once names it.
  assert.equal(runDeleteSecret(state, S1, () => deletes.add(S1), dispatch), true);
  assert.equal(sent.length, 1, "the save went during the dispatch");
  assert.deepEqual(sent[0]?.deleted, [S1]);
  assert.deepEqual(copy.edits()?.pending?.deleted, [S1], "and the copy's pending save names it");
});
