import assert from "node:assert/strict";
import { test } from "node:test";
import { barSays, EDITOR_WORDS, haltWords, keptFieldWords, pageStatusLine, strayWords, type StatusLine, shownStatus, statusWords, waitingWords } from "./editorWords.ts";

test("the formatting bar says every state of the save but Saved and a plain Saving…", () => {
  const says = (words: string, detail: string | null = null) => barSays({ words, detail });
  assert.equal(barSays(null), null, "before the editor knows");
  assert.equal(says(statusWords("saved")), null);
  assert.equal(says(statusWords("saving")), null, "it comes and goes at each pause");
  assert.equal(says(statusWords("saving"), waitingWords("busy", 30_000, 0)), "Saving… Trying again in 30 seconds.");
  assert.equal(says(statusWords("offline")), "Offline, saved on this device");
  assert.equal(says(statusWords("offline", false)), EDITOR_WORDS.offlineUnkept);
  assert.equal(says(statusWords("unreached")), "Can't reach the server, saved on this device");
  assert.equal(says(statusWords("unreached", false)), "Can't reach the server, and this device couldn't keep a copy. Keep this page open until it's saved.");
  assert.equal(says(statusWords("not_saved")), "Not saved. The reason is at the top of the page.");
  assert.equal(says(EDITOR_WORDS.notSavedYet), "Not saved yet. What waits is at the top of the page.");
});

test("the status says that the server can't be reached from the second try in a row without an answer on, for the text and for a field alike (D-261225-25)", () => {
  const shown = (over: Partial<Parameters<typeof shownStatus>[0]>) => shownStatus({ body: "saving", held: false, offline: false, unanswered: 0, ...over });
  assert.deepEqual([0, 1, 2, 9].map((unanswered) => shown({ unanswered })), ["saving", "saving", "unreached", "unreached"]);
  assert.deepEqual([1, 2].map((unanswered) => shown({ body: "saved", held: true, unanswered })), ["saving", "unreached"], "a field that goes again, beside stored text");
  assert.equal(shown({ body: "saved", held: true, unanswered: 0 }), "saving", "names a busy server put off");
  assert.equal(shown({ body: "saved", unanswered: 9 }), "saved", "with nothing left to store");
  assert.deepEqual([shown({ body: "offline", offline: true, unanswered: 9 }), shown({ body: "saved", held: true, offline: true, unanswered: 9 })], ["offline", "offline"], "a browser with no connection says that first");
  assert.equal(shown({ body: "not_saved", unanswered: 9 }), "not_saved");
});

test("a refusal an edit can fix says to undo the last change, and any other says to copy the text and reload (M3C-OPUS-5)", () => {
  for (const code of ["invalid_body", "bad_request"]) assert.equal(haltWords({ kind: "refused", code, detail: {} }), EDITOR_WORDS.invalid, code);
  // A refused page link becomes text, an edit, and a refused mention waits for the DM to remove it, which the words say
  // (docs/design/m4-audiences.md, section 5.11, D-261206-46).
  assert.equal(haltWords({ kind: "refused", code: "link_refused", detail: {} }), "A link here points to a page that isn't available, so your changes aren't saved. Remove the link to save them.");
  assert.equal(
    haltWords({ kind: "refused", code: "secret_limit", detail: { max: 50_000 } }),
    "This change would take the campaign past 50,000 secrets, the most this server allows, so it isn't saved. Delete secrets you no longer need. Secrets on pages in the trash count until you delete those pages for good.",
  );
  for (const code of ["cross_origin", "status_418"]) assert.equal(haltWords({ kind: "refused", code, detail: {} }), EDITOR_WORDS.reload, code);
  assert.equal(haltWords({ kind: "invalid" }), EDITOR_WORDS.invalid);
});

test("the page's status says Saved only once none of its writes is on its way and no text of its waits, and what the editor says besides comes first (SAY-OPUS-6)", () => {
  const says = (editor: StatusLine | null, writes: boolean, waits: boolean) => pageStatusLine(editor, { writes, waits })?.words ?? null;
  const line = (words: string): StatusLine => ({ words, detail: null, tone: "quiet" });
  const saved = line(EDITOR_WORDS.saved);
  assert.deepEqual([says(saved, false, false), says(saved, true, false), says(saved, true, true), says(saved, false, true)], ["Saved", "Saving…", "Saving…", "Not saved yet"]);
  assert.deepEqual([says(null, false, false), says(null, true, false), says(null, false, true)], [null, "Saving…", "Not saved yet"], "before the editor has loaded");
  for (const words of [EDITOR_WORDS.saving, EDITOR_WORDS.offline, EDITOR_WORDS.notSaved]) assert.equal(says(line(words), true, true), words);
  assert.equal(pageStatusLine(saved, { writes: false, waits: true })?.tone, "warning");
});

test("a text whose field is gone says where it is, on this device or in this tab alone (SAY-FABLE-18)", () => {
  assert.equal(keptFieldWords("Status", "place"), "Status isn't part of a Place any more, so your change to it wasn't saved. It's kept on this device.");
  assert.equal(keptFieldWords("Status", null), "Your change to Status wasn't saved. It's kept on this device.", "once the page's type has the field again");
  assert.equal(strayWords("Status", "place"), "Status isn't part of a Place any more, so your change to it wasn't saved. It's still in this tab.");
});
