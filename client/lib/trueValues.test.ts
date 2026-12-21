import assert from "node:assert/strict";
import { test } from "node:test";
import type { PropertiesInput } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { TITLE_PART, TrueValues, type TrueValuesDeps } from "./trueValues.ts";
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

test("a second tap while a write is out sends nothing", async () => {
  let release!: () => void;
  const h = harness(() => new Promise<unknown>((resolve) => (release = () => resolve({}))));
  const first = h.values.setAlias("The Harbormaster");
  assert.equal(h.values.snapshot().busy, true);
  assert.equal(await h.values.setAlias("Another"), false);
  assert.equal(await h.values.setValue("status", "dead"), false);
  release();
  assert.equal(await first, true);
  assert.equal(h.sent.length, 1);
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
