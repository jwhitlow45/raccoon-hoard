import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import fc from "fast-check";
import { DEFAULT_LOOK, type Account, type SsoAnswerInput, type SsoFinished, type SsoFinishInput, type SsoStartInput } from "#shared/accounts.ts";
import type { InvitePreview } from "#shared/campaigns.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import type { ApiError } from "./api.ts";
import { device } from "./device.ts";
import type { EpochKeeper } from "./epoch.ts";
import { heldCode, heldInvite, holdCode, rememberPreview } from "./heldInvite.ts";
import { captureLinkFragment, forgetLinkSecret, linkSecret } from "./linkFragment.ts";
import { screenSession } from "./pageSession.ts";
import { loadSession, sessionState, signedIn, signedOut } from "./session.ts";
import type * as Trips from "./ssoTrip.ts";

/**
 * A trip to the sign-in provider as one tab sees it (lib/ssoTrip.ts,
 * docs/design/sso.md, sections 3 and 9), against a stand-in for the server
 * that keeps one trip a browser. Each page load runs the module afresh, as
 * a browser does, so only what the tab stored comes along.
 */

const ORIGIN = "https://hoard.example.com";
const PROVIDER = "https://id.example.com/authorize";
const KEY = "hoard.sso";
const BREE: Account = { id: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", email: "bree@example.com", displayName: "Bree", emailConfirmed: true, hasPassword: false, look: DEFAULT_LOOK };
const CONFIG = { signup: "invite", email: false, turnstileSiteKey: null, sso: { name: "Example ID", newAccounts: false }, passwordLogin: true };
const PREVIEW = { campaign: { id: "0b5c2a91-3f6e-4d1a-8c7b-2f4e6a9d1b02", name: "Lanterns of Vel" }, role: "player" } as unknown as InvitePreview;
const TOKEN = "A".repeat(43);
/** The session the browser's cookie holds while it is signed in. */
const SESSION = "3d7b8c1e-5a2f-4c6d-9e0b-7f1a2b3c4d05";

type Person = { label: string; email: string | null };
type Row = { state: string; kind: SsoStartInput["kind"]; asked: Person | null };
/** Whether a request's answer arrives, and whether the server got it when it does not. `slowed` is a server whose limit refuses a finish. */
type Line = "up" | "lost" | "down" | "slowed";

/** The server's side of the browser's one trip. */
let row: Row | null = null;
let trips = 0;
/** What the provider answers with when the browser returns, and what the next answer to a new person's question is. */
let who: Person & { linked: boolean } = { label: "bree", email: "bree@example.com", linked: false };
let refusal: string | null = null;
let line: Line = "up";
let signedInHere = false;
/** Another tab made this person's account while the question waited, so the answer signs in and joins nothing. */
let madeMeanwhile = false;
/** How often a page stopped a load it had begun. */
let stopped = 0;
let sent: Array<{ path: string; body: unknown }> = [];

let now = 0;
const store = new Map<string, string>();
let page = new URL(ORIGIN);
const realFetch = globalThis.fetch;
const realNow = Date.now;
const globals = globalThis as unknown as Record<string, unknown>;

function json(status: number, body: unknown): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function answer(path: string, body: unknown, session: string | null): Response {
  if (path === "/api/config") return json(200, CONFIG);
  if (path === "/api/account") return signedInHere ? json(200, { account: BREE, sessionId: SESSION }) : json(401, { error: "no_session" });
  if (path === "/api/sso/start") {
    // A link and a confirm act for the account, so they name its page's session, and a sign-in has none.
    if (session !== ((body as SsoStartInput).kind === "sign_in" ? null : SESSION)) return json(409, { error: "session_changed" });
    row = { state: `state-${++trips}`, kind: (body as SsoStartInput).kind, asked: null };
    return json(200, { url: `${PROVIDER}?state=${row.state}` });
  }
  if (path === "/api/sso/finish") {
    const returned = body as SsoFinishInput;
    if (row === null || row.asked !== null || returned.state !== row.state) return json(400, { error: "sso_expired" });
    if (returned.error !== undefined) {
      row = null;
      return json(400, { error: "sso_cancelled" });
    }
    if (row.kind === "link") row.asked = who;
    else if (who.linked) {
      row = null;
      signedInHere = true;
      return json(200, { kind: "sign_in", account: BREE } satisfies SsoFinished);
    } else row.asked = who;
    return json(200, row.kind === "link" ? { kind: "ask_link", label: who.label, email: who.email } : { kind: "ask_new", label: who.label, email: who.email, name: "Bree" });
  }
  if (path === "/api/sso/answer") {
    const given = body as SsoAnswerInput;
    if (given.answer === "cancel") {
      if (row?.state === given.state) row = null;
      return json(204, null);
    }
    if (row === null || row.asked === null || row.state !== given.state) return json(400, { error: "sso_expired" });
    if (refusal !== null) {
      const code = refusal;
      if (code === "sso_email_taken") row = null;
      return json(code === "invite_gone" ? 410 : 409, { error: code });
    }
    row = null;
    if (given.answer === "link") return json(200, { kind: "link" });
    signedInHere = true;
    return json(200, { kind: "sign_in", account: BREE, ...(!madeMeanwhile && ("campaignInvite" in given || "campaignCode" in given) ? { campaignId: PREVIEW.campaign.id } : {}) });
  }
  throw new Error(`no answer for ${path}`);
}

beforeEach(() => {
  now = 1_800_000_000_000;
  Date.now = () => now;
  [row, trips, refusal, line, signedInHere, madeMeanwhile, sent] = [null, 0, null, "up", false, false, []];
  who = { label: "bree", email: "bree@example.com", linked: false };
  store.clear();
  forgetLinkSecret();
  holdCode(null);
  globals.sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  globals.location = {
    get href() {
      return page.href;
    },
    get pathname() {
      return page.pathname;
    },
    get search() {
      return page.search;
    },
    get hash() {
      return page.hash;
    },
    assign: (url: string) => void (page = new URL(url)),
  };
  const go = (_state: unknown, _title: string, url: string) => void (page = new URL(url, page));
  globals.window = { stop: () => void stopped++ };
  globals.history = { state: null, pushState: go, replaceState: go };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const how = line;
    if (how === "down") throw new TypeError("no route to the server");
    sent.push({ path, body });
    if (how === "slowed" && path === "/api/sso/finish") return json(429, { error: "rate_limited" });
    const res = answer(path, body, new Headers(init?.headers).get(PAGE_SESSION_HEADER));
    if (how === "lost") throw new TypeError("the answer was lost");
    return res;
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  for (const name of ["sessionStorage", "location", "history", "window"]) delete globals[name];
});

let loads = 0;
/** Loads the app at `url`, as main.tsx does: the memory of the page before is gone. */
async function load(url: string): Promise<typeof Trips> {
  forgetLinkSecret();
  holdCode(null);
  page = new URL(url, ORIGIN);
  const replace = (to: string) => void (page = new URL(to, page));
  captureLinkFragment(page, replace);
  const specifier = `./ssoTrip.ts?load=${++loads}`;
  const trips = (await import(specifier)) as typeof Trips;
  trips.openTrip(page as unknown as Location, replace);
  const up = line;
  line = "up";
  await loadSession();
  line = up;
  return trips;
}
/** The provider sends the browser back, as the callback route passes it on. */
const back = (state: string | undefined, error?: string) => load(`/sso#${new URLSearchParams({ ...(error ? { error } : { code: "code" }), state: state ?? "" })}`);
const account = () => {
  const s = sessionState();
  return s.status === "ready" ? s.account : null;
};
const at = () => page.pathname + page.search;

test("a sign-in goes on to the path it began for, and leaves nothing in the tab or the address", async () => {
  who.linked = true;
  let trips = await load("/signin?next=%2Fc%2F1");
  await trips.signInAtProvider("/signin?next=%2Fc%2F1", "/c/1");
  assert.equal(trips.leftForProvider(), true);
  assert.equal(page.origin, "https://id.example.com");
  trips = await back(row!.state);
  assert.equal(page.href, `${ORIGIN}/sso`, "the answer left the address before the first render");
  assert.equal(trips.ssoView().status, "returned");
  await trips.finishTrip();
  assert.equal(at(), "/c/1");
  assert.deepEqual([account()?.id, store.size, trips.ssoView().status], [BREE.id, 0, "none"]);
});

test("a path the tab kept that leads off this site goes Home", async () => {
  who.linked = true;
  await (await load("/signin")).signInAtProvider("/signin", "//evil.example.com/x");
  const trips = await back(row!.state);
  await trips.finishTrip();
  assert.equal(page.href, `${ORIGIN}/`);
});

test("a question waits through a reload with a sign-up invite, which the new account uses up", async () => {
  await (await load(`/signup#invite=${TOKEN}`)).signInAtProvider("/signup", "/");
  await (await back(row!.state)).finishTrip();
  const trips = await load("/sso");
  const view = trips.ssoView();
  assert.ok(view.status === "asking" && view.asks.kind === "ask_new" && view.asks.label === "bree" && !view.asks.again);
  assert.equal(linkSecret()?.token, TOKEN);
  await trips.makeAccount("Bree", undefined);
  assert.deepEqual(sent.at(-1)?.body, { state: "state-1", answer: "new", displayName: "Bree", invite: TOKEN });
  assert.deepEqual([linkSecret(), store.size, at(), account()?.id], [null, 0, "/", BREE.id]);
});

/** The Join page showed this invite in the tab, by its link or its code. */
async function joining(by: "link" | "code"): Promise<typeof Trips> {
  const trip = await load(by === "link" ? `/join#invite=${TOKEN}` : "/join");
  const link = linkSecret();
  assert.equal(link?.kind, by === "link" ? "campaign_invite" : undefined);
  if (link === null) holdCode("ABCD-EFGH");
  rememberPreview(link === null ? { kind: "code", code: "ABCD-EFGH" } : { kind: "link", link }, PREVIEW);
  return trip;
}

test("a campaign invite, by link or by code, comes back with its preview, and joins the campaign once", async () => {
  for (const by of ["link", "code"] as const) {
    signedInHere = false;
    await (await joining(by)).signInAtProvider("/signup", "/join");
    const { state } = row!;
    const trip = await back(state);
    await trip.finishTrip();
    assert.equal(heldInvite()?.preview.campaign.name, "Lanterns of Vel", by);
    await trip.makeAccount("Bree", "solved");
    assert.deepEqual(sent.at(-1)?.body, { state, answer: "new", displayName: "Bree", ...(by === "link" ? { campaignInvite: TOKEN } : { campaignCode: "ABCD-EFGH" }), campaignId: PREVIEW.campaign.id, turnstileToken: "solved" });
    assert.deepEqual([heldInvite(), at()], [null, `/c/${PREVIEW.campaign.id}`], by);
  }
});

test("a campaign invite whose answer joined nothing stays, and the person goes on to Join with it", async () => {
  await (await joining("code")).signInAtProvider("/signup", "/join");
  const trip = await back(row!.state);
  await trip.finishTrip();
  madeMeanwhile = true;
  await trip.makeAccount("Bree", undefined);
  assert.deepEqual([heldInvite()?.preview.campaign.name, at()], ["Lanterns of Vel", "/join"]);
});

test("Use another account keeps the person it was pressed for, and nothing the next page could ask with", async () => {
  await (await load("/signin")).signInAtProvider("/signin", "/");
  let trips = await back(row!.state);
  await trips.finishTrip();
  await trips.useAnotherPerson();
  assert.equal(JSON.parse(store.get(KEY)!).question, null);
  assert.deepEqual(sent.at(-1)?.body, { kind: "sign_in", another: true });
  trips = await back(row!.state);
  await trips.finishTrip();
  let view = trips.ssoView();
  assert.ok(view.status === "asking" && view.asks.again, "the same person again");
  await trips.useAnotherPerson();
  who = { label: "bree", email: "other@example.com", linked: false };
  trips = await back(row!.state);
  await trips.finishTrip();
  view = trips.ssoView();
  assert.ok(view.status === "asking" && !view.asks.again, "the same label at another address is somebody else");
});

test("Back from Use another account finds no question that would only expire, and Try again there still knows the way", async () => {
  await (await joining("link")).signInAtProvider("/signup", "/join");
  let trips = await back(row!.state);
  await trips.finishTrip();
  await trips.useAnotherPerson();
  trips = await load("/sso");
  const view = trips.ssoView();
  assert.ok(view.status === "failed" && view.resend === null && (view.error as ApiError).code === "sso_expired");
  assert.deepEqual([view.trip.from, view.trip.next, heldInvite()?.preview.campaign.name], ["/signup", "/join", "Lanterns of Vel"]);
  await trips.tryAgain();
  who.linked = true;
  trips = await back(row!.state);
  await trips.finishTrip();
  assert.deepEqual([at(), heldInvite()?.preview.campaign.name], ["/join", "Lanterns of Vel"]);
});

test("Back to the page a trip began on gives its invite back, and Forward finds the trip with its invite and its path", async () => {
  await (await joining("link")).signInAtProvider("/signup", "/join");
  const { state } = row!;
  // Loaded twice, as by a reload of the page Back went to.
  for (const _ of [1, 2]) {
    await load("/signup");
    assert.equal(heldInvite()?.preview.campaign.name, "Lanterns of Vel");
  }
  let trips = await back(state);
  await trips.finishTrip();
  let view = trips.ssoView();
  assert.ok(view.status === "asking");
  assert.deepEqual([view.trip.next, view.trip.from, view.trip.invite?.kind], ["/join", "/signup", "campaign"]);

  // Its return takes it, and so do its 10 minutes.
  for (const ends of [() => back(row!.state, "access_denied"), () => ((now += 10 * 60_000), load("/signup"))]) {
    await (await joining("link")).signInAtProvider("/signup", "/join");
    await load("/signup");
    assert.equal(store.size, 1);
    trips = await ends();
    assert.equal(store.size, 0);
  }
  view = trips.ssoView();
  assert.deepEqual([view.status, heldInvite()], ["none", null]);
});

test("a press after its load was stopped begins a new trip, once the old load is given up", async () => {
  const trips = await load("/signin");
  const before = trips.departuresEnded();
  await trips.signInAtProvider("/signin", "/");
  const first = row!.state;
  assert.deepEqual([trips.leftForProvider(), trips.departuresEnded()], [true, before], "a page that is leaving has not ended its trip");
  stopped = 0;
  const again = trips.signInAtProvider("/signin", "/");
  assert.deepEqual([stopped, trips.leftForProvider(), trips.departuresEnded()], [1, false, before + 1], "before the server hears of the new one");
  await again;
  assert.deepEqual([page.searchParams.get("state") === row!.state, row!.state === first, trips.leftForProvider()], [true, false, true]);
});

test("a departure taken back goes nowhere, whether the server has yet to answer or the browser is on its way, and never takes a newer one along", async () => {
  signedInHere = true;
  const trips = await load("/account");
  const late = trips.linkAtProvider(screenSession(), "password");
  const first = trips.departuresEnded();
  trips.takeBackDeparture(first);
  await late;
  assert.deepEqual([page.href, store.size, trips.leftForProvider(), trips.departuresEnded()], [`${ORIGIN}/account`, 0, false, first + 1]);

  // Another line's start ends the one still out, since the server keeps the newest alone.
  const older = trips.confirmAtProvider(screenSession(), "email");
  const olderSince = trips.departuresEnded();
  const newer = trips.confirmAtProvider(screenSession(), "password");
  const newerSince = trips.departuresEnded();
  assert.equal(newerSince, olderSince + 1);
  trips.takeBackDeparture(olderSince);
  await Promise.all([older, newer]);
  assert.deepEqual([page.searchParams.get("state"), trips.leftForProvider(), trips.departuresEnded()], [row!.state, true, newerSince]);

  stopped = 0;
  trips.takeBackDeparture(newerSince);
  assert.deepEqual([stopped, store.size, trips.leftForProvider()], [1, 0, false], "the load is stopped, and nothing of its trip stays");
});

/**
 * The answers of the starts, each held until its test lets it go, and the
 * trip the browser's cookie names, which each answer writes as it arrives.
 */
function holdStarts(): { sent: () => number; answer: (nth: number) => void; cookie: () => string | null } {
  const inner = globalThis.fetch;
  const gates: Array<() => void> = [];
  let cookie: string | null = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await inner(input, init);
    if (String(input) !== "/api/sso/start") return res;
    const { state } = row!;
    await new Promise<void>((resolve, reject) => {
      gates.push(resolve);
      init?.signal?.addEventListener("abort", () => reject(new DOMException("given up", "AbortError")));
    });
    cookie = state;
    return res;
  }) as typeof fetch;
  return { sent: () => sent.filter(({ path }) => path === "/api/sso/start").length, answer: (nth) => gates[nth]!(), cookie: () => cookie };
}
const settled = () => new Promise<void>((resolve) => void setImmediate(resolve));

test("a start waits for the one before it, one taken back too, so the trip that leaves is the one the cookie names", async () => {
  signedInHere = true;
  const trips = await load("/account");
  const starts = holdStarts();
  const older = trips.confirmAtProvider(screenSession(), "email");
  await settled();
  trips.takeBackDeparture(trips.departuresEnded());
  // Taken back in its turn while it waits, so the server never hears of it.
  const between = trips.confirmAtProvider(screenSession(), "delete");
  const newer = trips.confirmAtProvider(screenSession(), "password");
  await settled();
  assert.equal(starts.sent(), 1, "the newer one waits");
  starts.answer(0);
  await Promise.all([older, between]);
  await settled();
  assert.deepEqual([starts.sent(), page.href], [2, `${ORIGIN}/account`]);
  starts.answer(1);
  await newer;
  assert.deepEqual([starts.sent(), page.searchParams.get("state"), sent.at(-1)?.body], [2, starts.cookie(), { kind: "confirm", change: "password" }]);
});

test("a start with no answer is given up in the end, and the next one goes", async (t) => {
  const trips = await load("/signin");
  const starts = holdStarts();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const older = trips.signInAtProvider("/signin", "/");
  await settled();
  const newer = trips.signInAtProvider("/signin", "/");
  t.mock.timers.tick(trips.START_MS - 1);
  await settled();
  assert.equal(starts.sent(), 1);
  t.mock.timers.tick(1);
  await assert.rejects(older, { code: "network" });
  await settled();
  starts.answer(1);
  await newer;
  assert.deepEqual([starts.sent(), page.searchParams.get("state")], [2, starts.cookie()]);
});

test("once Use another account has begun its trip the question is over, and Try again begins one more for the same person and way", async () => {
  await (await joining("link")).signInAtProvider("/signup", "/join");
  let trips = await back(row!.state);
  await trips.finishTrip();
  // Refused, the start leaves the question as it was.
  line = "down";
  await assert.rejects(trips.useAnotherPerson());
  assert.equal(trips.ssoView().status, "asking");
  line = "up";
  await trips.useAnotherPerson();
  assert.equal(trips.ssoView().status, "leaving");
  // Its person stopped the browser on the way. The question's own answers have nothing to answer any more.
  sent = [];
  await trips.makeAccount("Bree", undefined);
  await trips.linkPerson();
  assert.deepEqual([sent, trips.ssoView().status], [[], "leaving"]);
  stopped = 0;
  await trips.tryAgain();
  assert.deepEqual([stopped, sent.map((s) => s.body), page.searchParams.get("state") === row!.state], [1, [{ kind: "sign_in", another: true }], true]);
  trips = await back(row!.state);
  await trips.finishTrip();
  const view = trips.ssoView();
  assert.ok(view.status === "asking" && view.asks.again);
  assert.deepEqual([view.trip.from, view.trip.next, heldInvite()?.preview.campaign.name], ["/signup", "/join", "Lanterns of Vel"]);
});

test("a page that takes the place of a trip on its way keeps the browser from the provider", async () => {
  await (await load("/signup")).signInAtProvider("/signup", "/");
  const trips = await back(row!.state);
  await trips.finishTrip();
  await trips.useAnotherPerson();
  stopped = 0;
  page = new URL("/sso", ORIGIN);
  trips.pageLeft();
  assert.deepEqual([trips.ssoView().status, trips.leftForProvider(), stopped, store.size], ["leaving", true, 0, 1], "still there, as in React's rehearsal in development");
  page = new URL("/forgot", ORIGIN);
  trips.pageLeft();
  assert.deepEqual([trips.ssoView(), trips.leftForProvider(), stopped, store.size], [{ status: "none" }, false, 1, 0]);
});

/** Runs `work` on a device whose sign-ins other tabs make and end. */
async function shared(work: (tabs: { signsIn: () => void; signsOut: () => void; epochs: EpochKeeper }) => Promise<void>): Promise<void> {
  const { store: kept, epochs } = device();
  let [stored, ended, ends]: [string | null, string | null, number] = [null, "before", 0];
  kept.endedRaw = () => ended;
  kept.epochRaw = () => stored;
  try {
    epochs.heard();
    await work({
      signsIn: () => void (stored = JSON.stringify({ account: BREE.id, session: "11111111-1111-4111-8111-111111111111", mark: `m${ends}` })),
      signsOut: () => {
        [stored, ended] = [null, `end ${++ends}`];
        row = null;
      },
      epochs,
    });
  } finally {
    delete (kept as { epochRaw?: unknown }).epochRaw;
    delete (kept as { endedRaw?: unknown }).endedRaw;
    epochs.heard();
  }
}

/** Begins a trip with an invite of each kind a tab can hold, and says whether the tab holds one. */
const INVITES: Array<[string, () => Promise<typeof Trips>, () => boolean]> = [
  ["a sign-up invite", () => load(`/signup#invite=${TOKEN}`), () => linkSecret() !== null],
  ["a campaign's link", () => joining("link"), () => heldInvite() !== null || linkSecret() !== null],
  ["a campaign's code", () => joining("code"), () => heldInvite() !== null || heldCode() !== null],
];

test("a sign-out in another tab ends the question and takes the trip's invite, whether this tab heard it, slept or loads anew (SSO-08, SSO-11)", async () => {
  await shared(async ({ signsIn, signsOut, epochs }) => {
    for (const [what, open, holds] of INVITES) {
      for (const how of ["heard", "slept", "slept through the sign-in too", "loaded"]) {
        // A page reads the mark as it loads, which this file's one keeper of it does by hearing.
        epochs.heard();
        await (await open()).signInAtProvider("/signup", "/campaigns");
        let trips = await back(row!.state);
        await trips.finishTrip();
        // Another tab signs in, which ends nothing here, and signs out.
        signsIn();
        if (how !== "slept through the sign-in too") epochs.heard();
        assert.deepEqual([trips.ssoView().status, holds()], ["asking", true], what);
        signsOut();
        if (how === "loaded") trips = await load("/sso");
        else if (how === "heard") epochs.heard();
        else epochs.woken();
        assert.deepEqual([trips.ssoView().status, store.size, holds()], ["none", 0, false], `${what}, ${how}`);
      }
    }
  });
});

test("a sign-out in another tab also ends a trip that has no question yet, with whom it was not for (SOS-OPUS-10)", async () => {
  await shared(async ({ signsIn, signsOut }) => {
    await (await load(`/signup#invite=${TOKEN}`)).signInAtProvider("/signup", "/campaigns");
    let trips = await back(row!.state);
    await trips.finishTrip();
    await trips.useAnotherPerson();
    const { state } = row!;
    assert.match(store.get(KEY)!, /bree@example\.com/);
    signsIn();
    signsOut();
    // Back brings the tab to its page, and Forward to the return.
    trips = await load("/sso");
    assert.deepEqual([trips.ssoView().status, store.size, linkSecret()], ["none", 0, null]);
    trips = await back(state);
    await trips.finishTrip();
    const view = trips.ssoView();
    assert.ok(view.status === "failed" && (view.error as ApiError).code === "sso_expired");
    assert.deepEqual([view.trip.from, view.trip.next, view.trip.not, linkSecret()], ["/signin", "/", null, null]);
  });
});

test("Back from the browser's cache shows no invite of a trip that a sign-out in another tab ended meanwhile (SOS-OPUS-11)", async () => {
  await shared(async ({ signsIn, signsOut, epochs }) => {
    for (const [what, open, holds] of INVITES) {
      for (const newer of [false, true]) {
        epochs.heard();
        const trips = await open();
        await trips.signInAtProvider("/signup", "/campaigns");
        assert.deepEqual([trips.leftForProvider(), holds()], [true, true]);
        signsIn();
        signsOut();
        // The page as it was, with a link opened into it since or none.
        if (newer) captureLinkFragment(new URL(`/signup#invite=${TOKEN}`, ORIGIN), () => undefined);
        epochs.woken();
        assert.deepEqual([trips.ssoView().status, store.size, linkSecret()?.token, heldCode()], ["none", 0, newer ? TOKEN : undefined, null], what);
      }
    }
  });
});

test("an invite the tab opened itself outlives a sign-out in another tab, over the one a trip gave back too", async () => {
  await shared(async ({ signsIn, signsOut, epochs }) => {
    let trips = await load(`/signup#invite=${TOKEN}`);
    signsIn();
    signsOut();
    epochs.heard();
    assert.equal(linkSecret()?.token, TOKEN);
    assert.equal(trips.ssoView().status, "none");

    await trips.signInAtProvider("/signup", "/");
    trips = await back(row!.state);
    await trips.finishTrip();
    // The same link once more, by its person's own hand.
    captureLinkFragment(new URL(`/signup#invite=${TOKEN}`, ORIGIN), () => undefined);
    signsIn();
    signsOut();
    epochs.heard();
    assert.deepEqual([trips.ssoView().status, linkSecret()?.token], ["none", TOKEN]);

    // Another code, typed over the one that came back.
    await (await joining("code")).signInAtProvider("/signup", "/join");
    trips = await load("/join");
    assert.equal(heldCode(), "ABCD-EFGH");
    holdCode("WXYZ-2345");
    signsIn();
    signsOut();
    epochs.heard();
    assert.equal(heldCode(), "WXYZ-2345");
  });
});

test("each way to leave this browser takes the invite its trip kept, and one the server refused does not (SSO-11)", async () => {
  const { accountDeleted, signOutDevice, signOutRotated } = await import("./signOut.ts");
  // The sign-outs' own copy of the module is the one that must hold the invite.
  const trips = await import("./ssoTrip.ts");
  const serve = globalThis.fetch;
  for (const [how, leave, answer] of [
    ["Sign out", signOutDevice, 204],
    ["Delete account", accountDeleted, 204],
    ["the sign-out after a password change", signOutRotated, 204],
    ["a refused Sign out", () => signOutDevice().catch(() => undefined), 500],
  ] as const) {
    for (const [what, open, holds] of INVITES) {
      await (await open()).signInAtProvider("/signup", "/join");
      forgetLinkSecret();
      holdCode(null);
      page = new URL("/signup", ORIGIN);
      trips.openTrip(page as unknown as Location, () => undefined);
      assert.ok(holds());
      signedIn(BREE);
      assert.ok(holds(), "a sign-in keeps it, for Join");
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => (String(input) === "/api/session" ? json(answer, answer === 204 ? null : { error: "internal" }) : serve(input, init))) as typeof fetch;
      await leave();
      globalThis.fetch = serve;
      assert.equal(holds(), answer === 500, `${how}, ${what}`);
      signedOut();
    }
  }
});

test("Cancel works while the browser is on its way to the provider, and stops it", async () => {
  // Pressed while the start is under way, and once the browser waits for the provider's page.
  for (const started of [false, true]) {
    await (await load("/signup?from=1")).signInAtProvider("/signup?from=1", "/");
    const trips = await back(row!.state);
    await trips.finishTrip();
    stopped = 0;
    const leaving = trips.useAnotherPerson();
    if (started) await leaving;
    page = new URL("/sso", ORIGIN);
    trips.closeQuestion();
    await leaving;
    assert.deepEqual([page.href, store.size, trips.ssoView().status, trips.leftForProvider(), stopped], [`${ORIGIN}/signup?from=1`, 0, "none", false, Number(started)]);
  }
});

test("a link's and a confirm's outcomes wait for the card they began on", async () => {
  signedInHere = true;
  let trips = await load("/account");
  await trips.linkAtProvider(screenSession(), "password");
  trips = await back(row!.state);
  await trips.finishTrip();
  const view = trips.ssoView();
  assert.ok(view.status === "asking" && view.trip.question?.account === BREE.id);
  await trips.linkPerson();
  assert.deepEqual([trips.accountNotice(), at(), store.size], [{ card: "sso", outcome: "linked" }, "/account", 0]);
  trips.clearAccountNotice();
  await trips.confirmAtProvider(screenSession(), "delete");
  trips = await back(row!.state, "access_denied");
  await trips.finishTrip();
  const notice = trips.accountNotice();
  assert.ok(notice?.card === "delete" && typeof notice.outcome === "object");
  assert.equal(at(), "/account");
});

test("a page opened by hand at /sso has nothing to finish, and a trip or question 10 minutes old is over", async () => {
  assert.equal((await load("/sso")).ssoView().status, "none");
  await (await load(`/signup#invite=${TOKEN}`)).signInAtProvider("/signup", "/");
  await (await back(row!.state)).finishTrip();
  now += 10 * 60_000;
  assert.equal((await load("/sso")).ssoView().status, "none");
  assert.deepEqual([store.size, linkSecret()], [0, null]);
});

test("a browser that stores nothing signs in all the same", async () => {
  const refuse = () => {
    throw new Error("SecurityError");
  };
  globals.sessionStorage = { getItem: refuse, setItem: refuse, removeItem: refuse };
  who.linked = true;
  await (await load("/signin")).signInAtProvider("/signin", "/c/1");
  const trips = await back(row!.state);
  await trips.finishTrip();
  assert.deepEqual([account()?.id, at()], [BREE.id, "/"]);
});

test("a link opened during the trip is the newer ask, so the invite from before it does not come back over it", async () => {
  await (await load(`/signup#invite=${TOKEN}`)).signInAtProvider("/signup", "/");
  await (await back(row!.state)).finishTrip();
  await load(`/signup#invite=${"B".repeat(43)}`);
  assert.equal(linkSecret()?.token, "B".repeat(43));
  assert.ok(store.has(KEY), "and the question still waits at /sso");
  await load(`/sso#invite=${"C".repeat(43)}`);
  assert.equal(linkSecret()?.token, "C".repeat(43));

  await (await joining("code")).signInAtProvider("/signup", "/join");
  await (await back(row!.state)).finishTrip();
  await load(`/sso#invite=${"D".repeat(43)}`);
  assert.deepEqual([linkSecret()?.token, heldInvite()], ["D".repeat(43), null]);
});

test("a finish no answer came to, or that a limit refused, is sent once more as it was, for a sign-in and for a change's confirmation", async () => {
  signedInHere = true;
  who.linked = true;
  const starts = [(trip: typeof Trips) => trip.signInAtProvider("/signin", "/c/1"), (trip: typeof Trips) => trip.confirmAtProvider(screenSession(), "email")];
  for (const [start, how] of starts.flatMap((begin) => [[begin, "down"], [begin, "slowed"]] as const)) {
    await start(await load("/account"));
    const trip = await back(row!.state);
    line = how;
    await trip.finishTrip();
    const view = trip.ssoView();
    assert.ok(view.status === "failed" && view.resend !== null, how);
    assert.deepEqual([at(), trip.accountNotice()], ["/sso", null], "the page stays, since the same answer may still finish it");
    line = "up";
    await trip.tryAgain();
    assert.deepEqual(sent.at(-1), { path: "/api/sso/finish", body: { code: "code", state: row?.state ?? `state-${trips}` } });
  }
});

test("Try again after a refusal begins a new trip for the same page and path", async () => {
  await (await load("/signin?next=%2Fc%2F1")).signInAtProvider("/signin?next=%2Fc%2F1", "/c/1");
  const trip = await back(row!.state, "access_denied");
  await trip.finishTrip();
  await trip.tryAgain();
  const kept = JSON.parse(store.get(KEY)!) as { from: string; next: string };
  assert.deepEqual([kept.from, kept.next, page.origin], ["/signin?next=%2Fc%2F1", "/c/1", "https://id.example.com"]);
});

test("an answer that finishes after the person went elsewhere in the tab leaves them there", async () => {
  who.linked = true;
  await (await load("/signin")).signInAtProvider("/signin", "/c/1");
  const trip = await back(row!.state);
  const finishing = trip.finishTrip();
  page = new URL("/signup", ORIGIN);
  await finishing;
  assert.equal(at(), "/signup");
});

test("an ended invite leaves the question without it, a reload of it too, and an ended question says why", async () => {
  await (await load(`/signup#invite=${TOKEN}`)).signInAtProvider("/signup", "/");
  let trip = await back(row!.state);
  await trip.finishTrip();
  refusal = "invite_gone";
  await assert.rejects(trip.makeAccount("Bree", undefined));
  for (const now of [trip, await load("/sso")]) {
    const view = now.ssoView();
    assert.ok(view.status === "asking" && view.trip.invite === null);
    assert.equal(linkSecret(), null);
    trip = now;
  }
  refusal = "sso_email_taken";
  await trip.makeAccount("Bree", undefined);
  const taken = trip.ssoView();
  assert.ok(taken.status === "failed" && taken.email === "bree@example.com");

  await trip.tryAgain();
  trip = await back(row!.state);
  await trip.finishTrip();
  row = null;
  await trip.makeAccount("Bree", undefined);
  const expired = trip.ssoView();
  assert.ok(expired.status === "failed" && expired.resend === null);
  assert.equal(store.size, 0);
});

test("Cancel tells the server which question it closes, and goes back to where the trip began", async () => {
  await (await load("/signup")).signInAtProvider("/signup", "/");
  let trip = await back(row!.state);
  await trip.finishTrip();
  const { state } = row!;
  trip.closeQuestion();
  assert.deepEqual([at(), trip.ssoView().status], ["/signup", "none"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent.at(-1)?.body, { state, answer: "cancel" });

  signedInHere = true;
  await (await load("/account")).linkAtProvider(screenSession(), "password");
  trip = await back(row!.state);
  await trip.finishTrip();
  trip.closeQuestion();
  assert.deepEqual([at(), trip.accountNotice()], ["/account", { card: "sso", outcome: "back" }]);
});

test("a link's yes that no answer came to stays on the question, and a refused one goes to the card", async () => {
  signedInHere = true;
  await (await load("/account")).linkAtProvider(screenSession(), "password");
  const trip = await back(row!.state);
  await trip.finishTrip();
  line = "down";
  await assert.rejects(trip.linkPerson());
  assert.equal(trip.ssoView().status, "asking");
  line = "up";
  refusal = "sso_taken";
  await trip.linkPerson();
  const notice = trip.accountNotice();
  assert.ok(notice?.card === "sso" && typeof notice.outcome === "object");
  assert.equal(at(), "/account");
});

test("a failed trip and a waiting question end with the sign-in they came before, so the next person on this browser meets neither", async () => {
  // Bree's address turns out to have an account. She goes to Sign in, which loads no page, and signs in and out there.
  await (await load("/signup")).signInAtProvider("/signup", "/");
  let trip = await back(row!.state);
  await trip.finishTrip();
  refusal = "sso_email_taken";
  await trip.makeAccount("Bree", undefined);
  const taken = trip.ssoView();
  assert.ok(taken.status === "failed" && taken.email === "bree@example.com");
  page = new URL("/signin", ORIGIN);
  signedIn(BREE);
  assert.deepEqual(trip.ssoView(), { status: "none" });
  signedOut();

  // The same without a sign-in: the page is left, and Back opens it again.
  refusal = null;
  await (await load("/signup")).signInAtProvider("/signup", "/");
  trip = await back(row!.state, "access_denied");
  await trip.finishTrip();
  assert.equal(trip.ssoView().status, "failed");
  trip.pageLeft();
  assert.equal(trip.ssoView().status, "failed", "still there, as in React's rehearsal in development");
  page = new URL("/signup", ORIGIN);
  trip.pageLeft();
  assert.deepEqual(trip.ssoView(), { status: "none" });

  // A question waits in the tab while the person opens another page there and signs in with a password, or signs out.
  for (const ends of [() => signedIn(BREE), () => signedOut()]) {
    await (await load("/signup")).signInAtProvider("/signup", "/");
    trip = await back(row!.state);
    await trip.finishTrip();
    trip.pageLeft();
    assert.equal(trip.ssoView().status, "asking", "leaving the page alone keeps the question");
    trip = await load("/signin");
    assert.ok(store.has(KEY));
    ends();
    assert.equal(store.size, 0);
  }
});

test("a sign-out while a request of the trip is on its way ends the trip in this tab, whatever the answer", async () => {
  for (const [asked, how] of [["finish", null], ["finish", "access_denied"], ["make", "invite_gone"], ["make", "sso_email_taken"], ["link", null], ["link", "sso_taken"]] as const) {
    signedInHere = asked === "link";
    [row, refusal] = [null, null];
    signedOut();
    let trip = await load("/account");
    await (asked === "link" ? trip.linkAtProvider(screenSession(), "password") : trip.signInAtProvider("/signin", "/"));
    trip = await back(row!.state, asked === "finish" && how !== null ? how : undefined);
    if (asked !== "finish") {
      await trip.finishTrip();
      refusal = how;
    }
    const answered = asked === "finish" ? trip.finishTrip() : asked === "make" ? trip.makeAccount("Bree", undefined) : trip.linkPerson();
    signedOut();
    await answered;
    assert.deepEqual([trip.ssoView(), store.size, trip.accountNotice()], [{ status: "none" }, 0, null], `${asked} ${how}`);
  }
  // A start that answers after it takes nobody to the provider.
  const trip = await load("/signin");
  const starting = trip.signInAtProvider("/signin", "/");
  signedOut();
  await starting;
  assert.deepEqual([page.origin, store.size, trip.leftForProvider()], [ORIGIN, 0, false]);
});

test("an outcome for the Account page is for the account that was there", async () => {
  signedInHere = true;
  const trip = await load("/account");
  trip.leaveAccountNotice({ card: "sso", outcome: "linked" });
  signedOut();
  assert.equal(trip.accountNotice(), null);
});

test("a return whose state is another trip's takes nothing the tab kept: not its invite, its path or its page", async () => {
  who.linked = true;
  await (await joining("link")).signInAtProvider("/signup", "/join");
  const theirs = { state: "state-elsewhere", kind: "sign_in" as const, asked: null };
  row = theirs;
  const trip = await back(theirs.state);
  const view = trip.ssoView();
  assert.ok(view.status === "returned");
  assert.deepEqual([view.trip.what, view.trip.next, view.trip.from, view.trip.invite], [{ kind: "sign_in" }, "/", "/signin", null]);
  assert.deepEqual([linkSecret(), heldInvite(), store.size], [null, null, 1], "its own trip waits for its own return");
  await trip.finishTrip();
  assert.equal(at(), "/");
});

test("what the provider sent leaves the address of a page already open too, and finishes nothing there", async () => {
  const trip = await load("/sso");
  for (const [url, stays] of [["/sso#code=c&state=s", "/sso"], ["/sso/#error=access_denied", "/sso/"], ["/sso?x=1#iss=i", "/sso?x=1"], ["/campaigns#code=c", "/campaigns#code=c"], ["/sso#other", "/sso#other"]] as const) {
    page = new URL(url, ORIGIN);
    trip.takeReturn(page as unknown as Location, (to) => void (page = new URL(to, page)));
    assert.equal(page.href, ORIGIN + stays, url);
    assert.equal(trip.ssoView().status, "none");
  }
});

/**
 * One tab's trips with every answer that may be refused, lost or never
 * sent, reloads, Back, waits, and another tab whose trip replaces this
 * one's. What must hold after each step:
 *
 * - TRUE-QUESTION: a question on the page has the words and the `state` the
 *   server asks with, unless another trip replaced that one.
 * - INVITE-KEPT: the tab holds its invite until the invite is spent, has
 *   ended, or was dropped by a load with no trip behind it.
 * - NOTHING-LEFT: once a trip is over, by its return or its 10 minutes,
 *   the tab stores nothing of it.
 * - NEVER-WAITS: with no request on its way the page finishes nothing.
 */
const AWAY = ["return", "return", "return", "return", "cancel there", "back", "other tab", "wait"];
const ASKED = ["make", "make", "another", "another", "reload", "reload", "cancel", "other tab", "wait"];
const FAILED = ["again", "again", "again", "reload", "other tab", "wait"];
const IDLE = ["begin", "begin", "begin", "begin", "reload", "other tab", "wait"];
/** Forward from the page that Back went to is the same trip's return. */
const FORWARD = ["forward", "forward"];
/** Back from the provider, a wait of exactly the trip's 10 minutes, Forward to its return, and a new trip. */
const FORWARD_AT_TEN_MINUTES = [
  { pick: 0, ms: 1 },
  { pick: 77, ms: 1 },
  { pick: 6, ms: 245_854 },
  { pick: 42, ms: 354_146 },
  { pick: 52, ms: 1 },
  { pick: 0, ms: 1 },
  { pick: 0, ms: 1 },
  { pick: 0, ms: 1 },
].map((step) => ({ ...step, line: "up" as const, refusal: null, person: { label: "bree", email: "bree@example.com", linked: false } }));
test("whatever is lost, repeated or reloaded, the page asks only what the server asks and keeps an unspent invite", async () => {
  const step = fc.record({
    pick: fc.nat(99),
    line: fc.constantFrom<Line>("up", "up", "up", "lost", "down", "slowed"),
    refusal: fc.constantFrom(null, null, "invalid_body", "invite_gone", "sso_email_taken"),
    person: fc.constantFrom<Person & { linked: boolean }>({ label: "bree", email: "bree@example.com", linked: false }, { label: "bree", email: null, linked: false }, { label: "corin", email: "corin@example.com", linked: true }),
    ms: fc.integer({ min: 1, max: 6 * 60_000 }),
  });
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 3, maxLength: 14 }), async (steps) => {
      [row, trips, signedInHere, line] = [null, 0, false, "up"];
      store.clear();
      signedOut();
      let trip = await load(`/signup#invite=${TOKEN}`);
      let invite: string | null = TOKEN;
      let away: string | null = null;
      let leftFrom = "";
      /** The trip the tab began last, until it returns. */
      let open: string | null = null;
      const age = () => now - (JSON.parse(store.get(KEY) ?? "{}") as { at?: number }).at!;
      /** What a load drops: a trip of 10 minutes, and the invite with no trip behind it. */
      const loading = () => {
        if (store.has(KEY) && age() < 10 * 60_000) return;
        [open, invite] = [null, null];
      };
      for (const drawn of steps) {
        // Only what a person can do on the page they are on.
        const status = trip.ssoView().status;
        const can: readonly string[] = away !== null ? AWAY : status === "asking" ? ASKED : [...(status === "failed" ? FAILED : IDLE), ...(open !== null ? FORWARD : [])];
        const s = { ...drawn, do: can[drawn.pick % can.length] };
        ({ line, refusal } = s);
        who = s.person;
        const stored = store.has(KEY);
        const swallow = (work: Promise<void>) => work.catch(() => undefined);
        const leave = async (work: Promise<void>) => {
          leftFrom = page.href;
          await swallow(work);
          if (page.origin !== ORIGIN) open = away = page.searchParams.get("state");
        };
        if (away !== null) {
          // The browser is at the provider, so only what can happen there does.
          if (s.do === "return" || s.do === "cancel there") {
            const state: string = away;
            away = null;
            loading();
            open = null;
            trip = await back(state, s.do === "return" ? undefined : "access_denied");
            await trip.finishTrip();
          } else if (s.do === "back") {
            away = null;
            loading();
            trip = await load(leftFrom);
          } else if (s.do === "wait") now += s.ms;
          else row = { state: `state-${++trips}`, kind: "sign_in", asked: null };
        } else if (s.do === "begin") await leave(trip.signInAtProvider("/signup", "/"));
        else if (s.do === "another") await leave(trip.useAnotherPerson());
        else if (s.do === "again") await leave(trip.tryAgain());
        else if (s.do === "forward") {
          // Taken before the load, which drops a trip of 10 minutes though its return still comes.
          const state = open;
          loading();
          open = null;
          if (state === null) continue;
          trip = await back(state);
          await trip.finishTrip();
        } else if (s.do === "reload") {
          loading();
          trip = await load(page.href);
        } else if (s.do === "make") {
          const before = trip.ssoView();
          const could = before.status === "asking" && row?.asked != null && row.state === before.asks.state;
          await swallow(trip.makeAccount("Bree", undefined));
          if (could && (line === "up" || line === "slowed") && (refusal === null || refusal === "invite_gone")) invite = null;
        } else if (s.do === "cancel") {
          trip.closeQuestion();
          await new Promise((resolve) => setImmediate(resolve));
        } else if (s.do === "other tab") row = { state: `state-${++trips}`, kind: "sign_in", asked: null };
        else now += s.ms;

        const view = trip.ssoView();
        assert.ok(view.status !== "finishing" && view.status !== "returned", "NEVER-WAITS");
        if (view.status === "asking" && row?.state === view.asks.state) {
          assert.deepEqual({ label: view.asks.label, email: view.asks.email }, { label: row.asked?.label, email: row.asked?.email }, "TRUE-QUESTION");
        }
        assert.equal(away === null ? (linkSecret()?.token ?? null) : invite, invite, "INVITE-KEPT");
        if (away === null) assert.equal(store.has(KEY), view.status === "asking" || open !== null || (stored && s.do === "wait"), "NOTHING-LEFT");
      }
    }),
    { numRuns: 300, examples: [[FORWARD_AT_TEN_MINUTES]] },
  );
});
