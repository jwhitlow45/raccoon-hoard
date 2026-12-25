import assert from "node:assert/strict";
import { test } from "node:test";
import type { PageSecret } from "#shared/pages.ts";
import { haltWords } from "./editorWords.ts";
import { documentTooBig, pastPageWords, SECRET_WORDS, secretLabel, secretTooBig } from "./secretWords.ts";

/*
 * A secret's words (docs/design/m4-audiences.md, sections 5.9 and 8,
 * Appendix C): its label by the audience the answer names, "Shared with
 * you" for a chosen reader, ordinary text for one who reads it as the
 * party does, the line for a secret that reaches past its page, and the
 * bounds.
 */

const BREE = { id: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", displayName: "Bree" };
const CORIN = { id: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c02", displayName: "Corin" };
const secret = (over: Partial<PageSecret>): PageSecret => ({ id: "s", at: 0, body: {}, updatedAt: "", ...over });

test("a secret's label is its audience in words, with its look, and ordinary text for a reader of the party's", () => {
  assert.deepEqual(secretLabel(secret({ audience: "dms", readers: [] }), 1), { look: "only", words: "Only you" });
  assert.deepEqual(secretLabel(secret({ audience: "party", readers: [] }), 1), { look: "party", words: "The party sees this" });
  assert.deepEqual(secretLabel(secret({ audience: "chosen", readers: [BREE] }), 1), { look: "chosen", words: "Shared with Bree" });
  assert.deepEqual(secretLabel(secret({ audience: "chosen", readers: [BREE, CORIN] }), 1), { look: "chosen", words: "Shared with Bree and Corin" });
  assert.deepEqual(secretLabel(secret({ you: true }), 1), { look: "chosen", words: "Shared with you" });
  assert.equal(secretLabel(secret({}), 1), null, "a reader who reads it as the party does");
  assert.deepEqual(secretLabel(undefined, 1), { look: "only", words: "Only you" }, "a secret the DM just made");
  for (const one of [undefined, secret({ audience: "dms", readers: [] })]) assert.deepEqual(secretLabel(one, 2), { look: "only", words: "Only the DMs" }, "in a campaign of more than one DM");
});

test("a secret that reaches past its page says who sees it once they can read the page, and a reader sees no such line", () => {
  const dms = { kind: "dms" as const, readers: [] };
  assert.equal(pastPageWords(dms, secret({ audience: "chosen", readers: [BREE] })), "Bree sees this once Bree can read the page.");
  assert.equal(pastPageWords(dms, secret({ audience: "chosen", readers: [BREE, CORIN] })), "Bree and Corin see this once they can read the page.");
  assert.equal(pastPageWords(dms, secret({ audience: "party", readers: [] })), "The party sees this once the party can read the page.");
  assert.equal(pastPageWords({ kind: "chosen", readers: [BREE] }, secret({ audience: "chosen", readers: [BREE, CORIN] })), "Corin sees this once Corin can read the page.");
  assert.equal(pastPageWords({ kind: "chosen", readers: [BREE] }, secret({ audience: "chosen", readers: [BREE] })), null);
  assert.equal(pastPageWords({ kind: "party", readers: [] }, secret({ audience: "chosen", readers: [BREE] })), null);
  assert.equal(pastPageWords({ kind: "party", readers: [] }, secret({ audience: "party", readers: [] })), null);
  assert.equal(pastPageWords(dms, secret({ audience: "dms", readers: [] })), null);
  assert.equal(pastPageWords({ kind: "party" }, secret({ you: true })), null);
  assert.equal(pastPageWords(dms, undefined), null);
});

test("each bound says its size and its limit, a secret's, the whole document's and the page's own", () => {
  assert.equal(secretTooBig(70.2 * 1024), "This secret is 70.2 KiB, over the 64 KiB a secret may hold.");
  assert.equal(documentTooBig(530.1 * 1024), "This page and its secrets are 530.1 KiB, over the 512 KiB they may hold together. Move some of it to a page of its own.");
  assert.equal(SECRET_WORDS.tooMany, "This page holds 100 secrets, the most a page may hold.");
  assert.equal(haltWords({ kind: "too_big", bytes: 70.2 * 1024, part: "secret" }), secretTooBig(70.2 * 1024));
  assert.equal(haltWords({ kind: "too_big", bytes: 530.1 * 1024, part: "document" }), documentTooBig(530.1 * 1024));
  assert.match(haltWords({ kind: "too_big", bytes: 300 * 1024 }), /^This page is 300\.0 KiB, over the 256 KiB/);
  assert.equal(haltWords({ kind: "invalid", secrets: true }), SECRET_WORDS.tooMany);
  assert.equal(haltWords({ kind: "refused", code: "page_too_big", detail: { bytes: 70.2 * 1024, part: "secret", max: 65536 } }), secretTooBig(70.2 * 1024));
  assert.equal(haltWords({ kind: "refused", code: "page_too_big", detail: { bytes: 530.1 * 1024, part: "document", max: 524288 } }), documentTooBig(530.1 * 1024));
  assert.match(haltWords({ kind: "refused", code: "page_too_big", detail: { bytes: 300 * 1024, max: 262144 } }), /^This page is 300\.0 KiB/);
});
