import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_LOOK } from "#shared/accounts.ts";
import type { CampaignInvite, MadeInvite } from "#shared/campaigns.ts";
import { atMoment, forgetInvite, forgetMissing, heldInviteIds, madeInvites, rememberMadeInvite, rememberNewCode, shownInvites } from "./madeInvites.ts";
import { sessionGeneration, signedIn, signedOut } from "./session.ts";

/** The links and codes a tab made, shown once (docs/design/m2-campaigns.md, section 5.2, D-261201-10). */

function invite(id: string, codeExpiresAt = "2026-12-02T12:00:00.000Z"): CampaignInvite {
  return { id, role: "player", uses: 0, maxUses: 6, expiresAt: "2026-12-08T12:00:00.000Z", codeExpiresAt, byEmail: false, madeBy: "Bree" };
}

function made(id: string): MadeInvite {
  return { invite: invite(id), link: `https://hoard.example.com/join#invite=${id}`, code: "K7QH2MXA4F" };
}

const DEC_1 = Date.parse("2026-12-01T12:00:00.000Z");

test("keeps the last invite and each new code by campaign, apart from every other campaign's", () => {
  const since = sessionGeneration();
  rememberMadeInvite("a", made("1"), since);
  rememberMadeInvite("a", made("2"), since);
  rememberMadeInvite("b", made("3"), since);
  rememberNewCode("a", invite("9"), "ABCDABCDAB", since);
  rememberNewCode("a", invite("8"), "EFGHEFGHEF", since);
  assert.equal(madeInvites("a").made?.invite.id, "2");
  assert.equal(madeInvites("b").made?.invite.id, "3");
  assert.deepEqual([...shownInvites(madeInvites("a"), DEC_1).codes], [
    ["9", "ABCDABCDAB"],
    ["8", "EFGHEFGHEF"],
  ]);
  assert.deepEqual([...madeInvites("b").codes], []);
  assert.equal(madeInvites("c").made, null);
});

test("a new code for the invite on show replaces its code and the code's end there too, since the old one no longer works", () => {
  const since = sessionGeneration();
  rememberMadeInvite("n", made("1"), since);
  rememberNewCode("n", invite("1", "2026-12-03T09:00:00.000Z"), "ABCDABCDAB", since);
  const shown = shownInvites(madeInvites("n"), DEC_1);
  assert.equal(shown.made?.code, "ABCDABCDAB");
  assert.equal(shown.code, "ABCDABCDAB");
  assert.equal(shown.made?.invite.codeExpiresAt, "2026-12-03T09:00:00.000Z");
  assert.equal(shown.made?.link, "https://hoard.example.com/join#invite=1", "the link stays");
});

test("a code shows only while it works, and an invite only while it works", () => {
  const since = sessionGeneration();
  rememberMadeInvite("t", made("1"), since);
  rememberNewCode("t", invite("2", "2026-12-01T18:00:00.000Z"), "ABCDABCDAB", since);
  assert.equal(shownInvites(madeInvites("t"), DEC_1).code, "K7QH2MXA4F");
  const nextDay = shownInvites(madeInvites("t"), Date.parse("2026-12-02T12:00:00.000Z"));
  assert.equal(nextDay.code, null, "the code lapsed at noon");
  assert.equal(nextDay.made?.invite.id, "1", "the link still works");
  assert.equal(nextDay.codes.size, 0, "the new code lapsed at six");
  assert.equal(shownInvites(madeInvites("t"), Date.parse("2026-12-08T12:00:00.000Z")).made, null, "the invite ended");
});

test("a revoked invite's link and code go, and the rest stay", () => {
  const since = sessionGeneration();
  rememberMadeInvite("d", made("5"), since);
  rememberNewCode("d", invite("5"), "ABCDABCDAB", since);
  rememberNewCode("d", invite("6"), "EFGHEFGHEF", since);
  forgetInvite("d", "6", since);
  assert.equal(madeInvites("d").made?.invite.id, "5");
  assert.deepEqual([...madeInvites("d").codes.keys()], ["5"]);
  forgetInvite("d", "5", since);
  assert.equal(madeInvites("d").made, null);
  assert.equal(madeInvites("d").codes.size, 0);
});

test("a fresh list of live invites drops a held one it leaves out, but not one made after it was asked for", () => {
  const since = sessionGeneration();
  rememberMadeInvite("m", made("1"), since);
  rememberNewCode("m", invite("2"), "ABCDABCDAB", since);
  rememberNewCode("m", invite("3"), "EFGHEFGHEF", since);
  const asked = heldInviteIds("m");
  // Made while the list was on its way, so the list could not hold it.
  rememberNewCode("m", invite("4"), "HJKMHJKMHJ", since);
  forgetMissing("m", asked, [{ id: "3" }], since);
  assert.equal(madeInvites("m").made, null, "the invite on show was revoked elsewhere");
  assert.deepEqual([...madeInvites("m").codes.keys()], ["3", "4"]);
});

test("an answer from before a sign-out and another sign-in changes nothing", () => {
  const since = sessionGeneration();
  rememberMadeInvite("s", made("1"), since);
  const asked = heldInviteIds("s");
  signedOut(since);
  signedIn({ id: "0b5c2a91-3f6e-4d1a-8c7b-2f4e6a9d1b02", email: "corin@example.com", displayName: "Corin", emailConfirmed: null, hasPassword: true, look: DEFAULT_LOOK });
  const now = sessionGeneration();
  rememberMadeInvite("s", made("2"), now);
  // New code, revoke and the list, each answered late, for the account before.
  rememberNewCode("s", invite("2"), "ABCDABCDAB", since);
  rememberMadeInvite("s", made("3"), since);
  forgetInvite("s", "2", since);
  forgetMissing("s", new Set([...asked, "2"]), [], since);
  assert.equal(madeInvites("s").made?.code, "K7QH2MXA4F", "the new account's invite keeps its own code");
  assert.equal(madeInvites("s").made?.invite.id, "2");
  assert.equal(madeInvites("s").codes.size, 0);
});

test("a sign-out drops them all, since they belong to the account that made them", () => {
  const since = sessionGeneration();
  rememberMadeInvite("e", made("7"), since);
  rememberNewCode("e", invite("7"), "ABCDABCDAB", since);
  signedOut(since);
  assert.equal(madeInvites("e").made, null);
  assert.equal(madeInvites("e").codes.size, 0);
  // A new invite after it starts afresh, with no code of the account before.
  rememberMadeInvite("e", made("8"), sessionGeneration());
  assert.equal(madeInvites("e").codes.size, 0);
});

test("the moment an invite ends is waited for however far off it is, past setTimeout's longest delay, and never early", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: DEC_1 });
  const longest = 2 ** 31 - 1;
  // A browser fires a longer delay at once, which the mock timers do not, so each delay asked for is checked against it.
  const delays: number[] = [];
  const mocked = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn: () => void, ms: number) => {
    delays.push(ms);
    return mocked(fn, ms);
  });
  const DAY = 24 * 60 * 60 * 1_000;
  // A 30-day invite's end, past the longest delay a timer keeps.
  const at = DEC_1 + 30 * DAY;
  let fired = 0;
  atMoment(at, () => fired++);
  t.mock.timers.tick(longest);
  assert.equal(fired, 0, "not at the longest delay, 24.8 days in");
  t.mock.timers.tick(at - DEC_1 - longest - 1);
  assert.equal(fired, 0, "not a moment early");
  t.mock.timers.tick(1);
  assert.equal(fired, 1, "at its end");
  t.mock.timers.tick(30 * DAY);
  assert.equal(fired, 1, "once");

  // A near end waits its own time, and a cancel stops the wait at any step.
  let near = 0;
  atMoment(Date.now() + 5_000, () => near++);
  t.mock.timers.tick(5_000);
  assert.equal(near, 1);
  let cancelled = 0;
  const cancel = atMoment(Date.now() + 30 * DAY, () => cancelled++);
  t.mock.timers.tick(longest + 1);
  cancel();
  t.mock.timers.tick(30 * DAY);
  assert.equal(cancelled, 0);
  assert.ok(delays.length > 0 && delays.every((ms) => ms >= 0 && ms <= longest), "no delay past the longest a browser keeps");
});

test("a wall clock set back during the wait is waited out, since timers keep a steady clock that it does not move", (t) => {
  // Timers alone are mocked, and Date.now() reads a wall clock the test moves apart from them, as a correction does.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let wall = DEC_1;
  t.mock.method(Date, "now", () => wall);
  const pass = (ms: number) => {
    wall += ms;
    t.mock.timers.tick(ms);
  };
  const HOUR = 3_600_000;
  let fired = 0;
  atMoment(DEC_1 + HOUR, () => fired++);
  pass(HOUR / 2);
  wall -= 3 * HOUR;
  pass(HOUR / 2);
  assert.equal(fired, 0, "the timer's hour has passed, but the wall clock is 3 hours short of the end");
  pass(3 * HOUR - 1);
  assert.equal(fired, 0);
  pass(1);
  assert.equal(fired, 1, "at the end by the wall clock");
});
