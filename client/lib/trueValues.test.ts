import assert from "node:assert/strict";
import { test } from "node:test";
import type { PropertiesInput } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { FieldDraft, TITLE_PART, TrueValues, type TrueValuesDeps } from "./trueValues.ts";
import { valueWords } from "./valueWords.ts";

/*
 * A page screen's alias and values only the DMs see
 * (docs/design/m4-audiences.md, sections 5.10 and 5.11, Appendix C): what
 * each write sends, one at a time, the page read again after it, and each
 * refusal in its own words, the limits a hide meets naming no page but
 * the one the DM writes.
 */

function harness(answer: (body: PropertiesInput) => Promise<unknown> = async () => ({})) {
  const sent: PropertiesInput[] = [];
  const calls = { changed: 0, moved: 0, signedOut: 0 };
  let standing = true;
  let title = "Mira Vell";
  const deps: TrueValuesDeps = {
    write: (body) => {
      sent.push(body);
      return answer(body);
    },
    title: () => title,
    changed: () => void calls.changed++,
    moved: () => void calls.moved++,
    stands: () => standing,
    signedOut: () => void calls.signedOut++,
  };
  const values = new TrueValues(deps);
  return {
    values,
    sent,
    calls,
    fall: () => (standing = false),
    rename: (next: string) => (title = next),
  };
}

test("Use alias, Remove alias and a value only you see each send one properties write, and a stored one reads the page again", async () => {
  const h = harness();
  assert.equal(await h.values.setAlias("The Harbormaster"), true);
  assert.equal(await h.values.removeAlias(), true);
  assert.equal(await h.values.setValue("status", "dead"), true);
  assert.equal(await h.values.setValue("status", null), true);
  assert.deepEqual(h.sent, [{ alias: "The Harbormaster" }, { alias: null }, { trueValues: { status: "dead" } }, { trueValues: { status: null } }]);
  assert.equal(h.calls.changed, 4);
  assert.deepEqual(h.values.snapshot(), { busy: false, error: null });
});

test("a value written while another write is out waits for its answer and then goes, the newest of each field alone, so a second field's blur is never dropped (M4C3-ASTRA-02, B3-FABLE-6)", async () => {
  const answers: Array<{ resolve: () => void; reject: (err: unknown) => void }> = [];
  const h = harness(() => new Promise<unknown>((resolve, reject) => answers.push({ resolve: () => resolve({}), reject })));
  const first = h.values.setValue("status", "dead");
  assert.equal(h.values.snapshot().busy, true);
  // The DM blurs a second field, then types it again and blurs once more, while the first write is out.
  const second = h.values.setValue("class", "Rogue 3");
  const again = h.values.setValue("class", "Rogue 4");
  const alias = h.values.setAlias("The Harbormaster");
  assert.equal(h.sent.length, 1, "nothing more goes while the first is out");
  // The first is refused: its words stay under its field while the next goes.
  answers[0]!.reject(new ApiError(429, "rate_limited", 60, { limit: "names:hide", max: 20 }));
  assert.equal(await first, false);
  await Promise.resolve();
  assert.deepEqual(h.sent.at(-1), { trueValues: { class: "Rogue 4" } }, "the field's newest value goes, never the older one");
  assert.equal(h.values.snapshot().error?.part, "status");
  answers[1]!.resolve();
  assert.deepEqual([await second, await again], [true, true], "both callers hear the write that stood for them");
  await Promise.resolve();
  assert.deepEqual(h.sent, [{ trueValues: { status: "dead" } }, { trueValues: { class: "Rogue 4" } }, { alias: "The Harbormaster" }]);
  answers[2]!.resolve();
  assert.equal(await alias, true);
  assert.equal(h.values.snapshot().busy, false);
  assert.equal(h.calls.changed, 2);
});

test("writes waiting behind one out go nowhere once the screen closes or the sign-in moves", async () => {
  let release!: () => void;
  const h = harness(() => new Promise<unknown>((resolve) => (release = () => resolve({}))));
  const first = h.values.setValue("status", "dead");
  const waiting = h.values.setValue("class", "Rogue 3");
  h.fall();
  release();
  assert.deepEqual([await first, await waiting], [false, false]);
  assert.equal(h.sent.length, 1);
  const closed = harness(() => new Promise<unknown>(() => undefined));
  void closed.values.setValue("status", "dead");
  const behind = closed.values.setValue("class", "Rogue 3");
  closed.values.end();
  // A write left waiting would never settle, so the check gives it a moment rather than wait forever.
  assert.equal(await Promise.race([behind, new Promise((settle) => setTimeout(() => settle("never settled"), 50))]), false);
  assert.equal(closed.sent.length, 1);
});

test("a field's draft keeps the DM's typing through a read that lands meanwhile, the one after their own write included, and shows the stored value once what they typed went (M4C3-ASTRA-02)", () => {
  const draft = new FieldDraft("Alive");
  draft.typed("Dea");
  draft.stored("Alive");
  assert.equal(draft.text, "Dea", "a read while the DM types keeps their text");
  draft.typed("Dead");
  draft.sent()(true);
  // They type on while their write is out, and the read after it lands with the value they sent.
  draft.typed("Dead, buried");
  draft.stored("Dead");
  assert.equal(draft.text, "Dead, buried");
  draft.sent()(true);
  draft.stored("Dead, buried");
  assert.equal(draft.text, "Dead, buried");
  // Another DM's change shows once nothing typed here waits.
  draft.stored("Missing");
  assert.equal(draft.text, "Missing");
});

test("an alias too long for a page that mentions it, and no room for the links, say so, naming only the page the DM writes as it was when the write went (D-261206-47)", async () => {
  const tooLong = harness(async () => {
    throw new ApiError(400, "page_too_big", null, { part: "links" });
  });
  assert.equal(await tooLong.values.setAlias("A very long name"), false);
  assert.deepEqual(tooLong.values.snapshot(), { busy: false, error: { part: TITLE_PART, words: valueWords.aliasTooLong } });
  let fail!: (err: unknown) => void;
  const full = harness(() => new Promise<unknown>((_resolve, reject) => (fail = reject)));
  const out = full.values.setAlias("The Harbormaster");
  full.rename("A title read after the write went");
  fail(new ApiError(409, "page_space", null, { max: 1, cap: "campaign", part: "links" }));
  assert.equal(await out, false);
  assert.deepEqual(full.values.snapshot().error, { part: TITLE_PART, words: valueWords.noRoomForLinks("Mira Vell") });
  assert.equal(full.calls.changed, 0);
  // A value's refusal sits under its own field.
  const field = harness(async () => {
    throw new ApiError(429, "rate_limited", 60, { limit: "names:hide", max: 20 });
  });
  assert.equal(await field.values.setValue("status", "dead"), false);
  assert.equal(field.values.snapshot().error?.part, "status");
  field.values.dismiss();
  assert.equal(field.values.snapshot().error, null);
  // Another hide running in the campaign answers at once, in words of its own (M4C3-ASTRA-03).
  const busy = harness(async () => {
    throw new ApiError(429, "busy", 2);
  });
  assert.equal(await busy.values.setAlias("The Harbormaster"), false);
  assert.deepEqual(busy.values.snapshot().error, { part: TITLE_PART, words: valueWords.hideBusy });
});

test("a refusal that means the page or the campaign changed reads both again, and a lost sign-in signs out", async () => {
  for (const code of ["not_found", "read_only", "campaign_archived", "page_in_trash"] as const) {
    const h = harness(async () => {
      throw new ApiError(code === "not_found" ? 404 : 409, code, null);
    });
    assert.equal(await h.values.setAlias("The Harbormaster"), false);
    assert.deepEqual([h.calls.moved, h.calls.signedOut], [1, 0], code);
  }
  const out = harness(async () => {
    throw new ApiError(401, "no_session", null);
  });
  assert.equal(await out.values.removeAlias(), false);
  assert.deepEqual([out.calls.moved, out.calls.signedOut], [0, 1]);
});

test("an answer that comes once the screen closed, or under another sign-in, changes nothing", async () => {
  let release!: () => void;
  const h = harness(() => new Promise<unknown>((resolve) => (release = () => resolve({}))));
  const out = h.values.setAlias("The Harbormaster");
  const before = h.values.snapshot();
  h.fall();
  release();
  assert.equal(await out, false);
  assert.equal(h.calls.changed, 0);
  assert.equal(h.values.snapshot(), before);
  const closed = harness(async () => {
    throw new ApiError(400, "page_too_big", null, { part: "links" });
  });
  let heard = 0;
  closed.values.subscribe(() => heard++);
  const going = closed.values.setAlias("x");
  closed.values.end();
  assert.equal(await going, false);
  assert.equal(heard, 1, "only the busy state before the end was heard");
});

test("the words never call a real name a true title, nor a value only you see a true value or a DM-only field, and hold no em dash", () => {
  const all = [...Object.values(valueWords as Record<string, unknown>).filter((w): w is string => typeof w === "string"), valueWords.noRoomForLinks("X"), valueWords.aliasStep("X", "Y"), valueWords.removeStep("X"), valueWords.playersSee("Y"), valueWords.bothValues("Status", "Alive", "Dead")];
  for (const words of all) {
    assert.ok(!/true (title|value)|dm-only/i.test(words), words);
    assert.ok(!words.includes("\u2014"), words);
  }
  assert.equal(valueWords.bothValues("Status", "Alive", "Dead"), "Status: Alive · Only you: Dead");
  assert.equal(valueWords.aliasStep("Mira Vell", "The Harbormaster"), "Players who read Mira Vell see The Harbormaster from now on. Anyone who already read that name may remember it.");
});

test("a newer text submitted while an older write is out stays through that write's read, and refused stays for the DM to fix, until they type or send again (M4C3-ASTRA-10)", async () => {
  const outs: Array<(err?: unknown) => void> = [];
  const h = harness(() => new Promise<unknown>((resolve, reject) => outs.push((err) => (err === undefined ? resolve(undefined) : reject(err)))));
  const draft = new FieldDraft("");
  // As OnlyYouValue sends each, settling the draft with the write's outcome.
  const send = (text: string) => {
    draft.typed(text);
    const settle = draft.sent();
    return h.values.setValue("class", text).then(settle);
  };
  const a = send("Rogue 3");
  const b = send("Rogue 4");
  assert.equal(draft.waiting(), true);
  // A's write is stored and its read lands, while B waits behind it.
  outs.shift()!();
  await a;
  draft.stored("Rogue 3");
  assert.equal(draft.text, "Rogue 4", "an older write's read never replaces newer text");
  // B is refused: its text stays, with its words, for the DM to fix, through any read.
  await Promise.resolve();
  outs.shift()!(new ApiError(429, "rate_limited", 60, { limit: "page:writes", max: 60 }));
  await b;
  assert.equal(draft.waiting(), false);
  draft.stored("Rogue 3");
  assert.equal(draft.text, "Rogue 4", "a refused text stays");
  assert.equal(h.values.snapshot().error?.part, "class");
  // Sent again and stored, the next read shows the stored value.
  const again = send("Rogue 4");
  outs.shift()!();
  await again;
  draft.stored("Rogue 4");
  draft.stored("Rogue 5");
  assert.equal(draft.text, "Rogue 5", "once the newest write is stored, another DM's change shows");
  // An older write refused after a newer one went changes nothing of the newer one's outcome.
  const older = send("Rogue 6");
  const newer = send("Rogue 7");
  outs.shift()!(new ApiError(500, "internal", null));
  await older;
  await Promise.resolve();
  outs.shift()!();
  await newer;
  draft.stored("Rogue 7");
  draft.stored("Rogue 8");
  assert.equal(draft.text, "Rogue 8");
});
