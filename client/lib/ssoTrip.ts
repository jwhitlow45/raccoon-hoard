import { useSyncExternalStore } from "react";
import { SSO_RETURNED, type SensitiveChange, type SsoFinished, type SsoFinishInput } from "#shared/accounts.ts";
import type { InvitePreview } from "#shared/campaigns.ts";
import { safeNext } from "#shared/safeNext.ts";
import { answerSso, ApiError, finishSso, startSso } from "./api.ts";
import { device } from "./device.ts";
import { endedBetween } from "./deviceStore.ts";
import { dropHeldInvite, heldCode, heldInvite, holdCode, inviteFields, rememberPreview } from "./heldInvite.ts";
import { forgetLinkSecret, linkSecret, linkStillOpen, restoreLink, type LinkSecret } from "./linkFragment.ts";
import { navigate } from "./navigation.ts";
import { outcomeReplacesControl } from "./outcomeFocus.ts";
import type { ScreenSession } from "./pageSession.ts";
import { accountId, onNewSignIn, onSignedOutElsewhere, signedIn, signInTicket } from "./session.ts";

/**
 * A trip to the sign-in provider, as this tab makes it
 * (docs/design/sso.md, section 3). It is a full page load each way, which
 * drops the app's memory, so what the tab needs after it waits in
 * `sessionStorage`: where to return to, and an invite it held. The
 * question a trip can end in waits there too, with the trip's `state`,
 * so a reload, or a tab the phone dropped, asks it again.
 *
 * The provider's answer comes back in the fragment of `/sso`, which leaves
 * the address before the app first renders, as a link's secret does
 * (lib/linkFragment.ts).
 */

export type TripFor = { kind: "sign_in" } | { kind: "link" } | { kind: "confirm"; change: SensitiveChange };

type KeptInvite = { kind: "signup"; token: string } | { kind: "campaign"; by: { token: string } | { code: string }; preview: InvitePreview };

/** The question the page asks. `again` marks the person **Use another account** was meant to replace. */
export type Question = Extract<SsoFinished, { kind: "ask_new" | "ask_link" }> & { state: string; again: boolean };

type Trip = {
  /** The trip's own `state`, which the provider sends back, so a return is met by what was kept for it and by nothing else. */
  state: string | null;
  /** When it began. The server keeps a trip, and its question, for 10 minutes. */
  at: number;
  /** The device's mark of its last sign-out as it began (deviceStore.ts). Once that moved, everything here is another person's. */
  ended: string | null;
  what: TripFor;
  /** The path a sign-in goes on to, and the page the trip began on. */
  next: string;
  from: string;
  invite: KeptInvite | null;
  /** Whom **Use another account** was pressed for, to say so when the provider names them again. */
  not: { label: string; email: string | null } | null;
  /** The question that waits, with the account a link's asks about. */
  question: { asks: Question; account: string | null } | null;
};

export type SsoView =
  /** Nothing to finish and nothing to answer: a page opened by hand, or a trip long over. */
  | { status: "none" }
  | { status: "returned"; returned: SsoFinishInput; trip: Trip }
  | { status: "finishing"; trip: Trip }
  | { status: "asking"; asks: Question; trip: Trip }
  /** **Use another account** began a new trip, which ended the question. The browser is on its way, unless its person stopped it, which nothing tells the page. */
  | { status: "leaving"; trip: Trip }
  /** `resend` is what the finish sent, when the trip may still be there, so **Try again** sends it once more. */
  | { status: "failed"; error: unknown; email: string | null; resend: SsoFinishInput | null; trip: Trip };

const KEY = "hoard.sso";
const LASTS_MS = 10 * 60_000;

let view: SsoView = { status: "none" };
const listeners = new Set<() => void>();

function show(next: SsoView): void {
  view = next;
  for (const listener of listeners) listener();
}

export function ssoView(): SsoView {
  return view;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSsoView(): SsoView {
  return useSyncExternalStore(subscribe, ssoView);
}

/** A browser that keeps nothing loses the return path, the invite and a reloaded question, and signs in all the same. */
function keep(trip: Trip): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(trip));
  } catch {
    // As above.
  }
}

function forget(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing was kept.
  }
}

function kept(): Trip | null {
  try {
    const trip = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Trip | null;
    if (trip === null) return null;
    const age = Date.now() - trip.at;
    if (age >= 0 && age < LASTS_MS && !endedBetween(trip.ended, device().store.endedRaw())) return { ...trip, next: safeNext(trip.next), from: safeNext(trip.from) };
  } catch {
    // Not ours to read.
  }
  forget();
  return null;
}

/** The invite the tab holds: the campaign invite Join showed, else a sign-up invite. */
function inviteNow(): KeptInvite | null {
  const joining = heldInvite();
  if (joining !== null) return { kind: "campaign", by: joining.source.kind === "link" ? { token: joining.source.link.token } : { code: joining.source.code }, preview: joining.preview };
  const link = linkSecret();
  return link?.kind === "invite" ? { kind: "signup", token: link.token } : null;
}

/** The invite the tab holds that a trip keeps or kept, its link or its code. */
let given: LinkSecret | { code: string } | null = null;

/** Notes the invite a trip keeps as the trip's, as the tab holds it now. */
function noteGiven(invite: KeptInvite): void {
  const by = invite.kind === "signup" ? invite : invite.by;
  if ("code" in by) given = by;
  else given = linkSecret()?.token === by.token ? linkSecret() : null;
}

/** Gives the tab its invite back, unless the page opened with a link of its own, which is the newer ask. */
function giveBack(invite: KeptInvite | null): void {
  if (invite === null || linkSecret() !== null) return;
  if (invite.kind === "signup") {
    restoreLink({ kind: "invite", token: invite.token });
  } else if ("token" in invite.by) {
    const link = restoreLink({ kind: "campaign_invite", token: invite.by.token });
    if (link !== null) rememberPreview({ kind: "link", link }, invite.preview);
  } else {
    holdCode(invite.by.code);
    rememberPreview({ kind: "code", code: invite.by.code }, invite.preview);
  }
  noteGiven(invite);
}

let dropped = 0;
/**
 * Forgets the invite a trip kept, if the tab still holds it, for a
 * sign-out: the person it was for has left the browser, and whoever is
 * next must not meet it. One that no trip kept stays, as at any sign-out.
 */
export function dropTripInvite(): void {
  if (given === null) return;
  if (!("code" in given)) {
    if (linkStillOpen(given)) forgetLinkSecret();
  } else if (heldCode() === given.code) holdCode(null);
  given = null;
  dropped++;
  for (const listener of listeners) listener();
}
/** Changes when a sign-out took a trip's invite, so a page that shows it opens anew (App.tsx). */
export function useTripInvitesDropped(): number {
  return useSyncExternalStore(subscribe, () => dropped);
}

/** What a trip nothing was kept for goes by. */
const UNKNOWN: Omit<Trip, "at" | "ended"> = { state: null, what: { kind: "sign_in" }, next: "/", from: "/signin", invite: null, not: null, question: null };

/** What the provider sent, out of `/sso`'s fragment, or null when the page opened without it. */
export function parseReturn(hash: string): SsoFinishInput | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const returned = Object.fromEntries(Object.keys(SSO_RETURNED).flatMap((name) => (params.has(name) ? [[name, params.get(name) ?? ""]] : [])));
  return Object.keys(returned).length === 0 ? null : returned;
}

type Address = Pick<Location, "href" | "hash" | "pathname">;
const isHere = (loc: Address) => loc.pathname.replace(/\/+$/, "") === "/sso";

/**
 * Takes what the provider sent out of the address of `/sso`. A real return
 * loads the page, so in one already open, whose fragment alone changed,
 * the values are somebody's copy: they leave the address and do nothing.
 */
export function takeReturn(loc: Address, replace: (url: string) => void): SsoFinishInput | null {
  const returned = isHere(loc) ? parseReturn(loc.hash) : null;
  if (returned !== null) {
    const url = new URL(loc.href);
    url.hash = "";
    replace(url.href);
  }
  return returned;
}

/**
 * Runs once as the app loads, after a link's own secret was read. Takes
 * the provider's answer out of the address, and the trip it answers out of
 * storage. A question that waits stays there until it is answered, and so
 * does a trip that has not returned.
 * `/sso` opened in the middle of a trip, as Back from **Use another {name}
 * account** does, has no question left to show, but says so with the way the
 * trip was on. A return of another trip than the one the tab kept, which
 * some providers open in the tab of their choice, uses none of it.
 */
export function openTrip(loc: Address, replace: (url: string) => void): void {
  const here = isHere(loc);
  const returned = takeReturn(loc, replace);
  const trip = kept();
  if (returned !== null) {
    const own = trip !== null && trip.state === returned.state ? trip : null;
    if (own !== null) forget();
    giveBack(own?.invite ?? null);
    // The press that began the trip was on a page the browser left, so what the trip ends in takes the focus here.
    outcomeReplacesControl();
    show({ status: "returned", returned, trip: own ?? { ...UNKNOWN, at: Date.now(), ended: device().store.endedRaw() } });
  } else if (trip?.question) {
    if (!here) return;
    giveBack(trip.invite);
    show({ status: "asking", asks: trip.question.asks, trip });
  } else if (trip !== null) {
    // Kept until its return or its 10 minutes, since Forward from the page that Back went to can still bring that.
    giveBack(trip.invite);
    if (here) show({ status: "failed", error: new ApiError(400, "sso_expired", null), email: null, resend: null, trip });
  }
}

/** Whether this page has gone to the provider, so a browser that shows it again as it was, on Back, loads it afresh (main.tsx). */
let left = false;
export function leftForProvider(): boolean {
  return left;
}

/** Whether a start is out that the server has not answered. */
let starting = false;

/** Counts what ends a departure under way, so a start that answers after it does not take the browser to the provider, and its button is free again. */
let stays = 0;
function stay(): void {
  stays++;
  // The browser may wait for the provider's page already.
  if (left) window.stop();
  left = false;
  starting = false;
  for (const listener of listeners) listener();
}
export function departuresEnded(): number {
  return stays;
}
export function useDeparturesEnded(): number {
  return useSyncExternalStore(subscribe, departuresEnded);
}

/** Takes back the departure that began with `since` from `departuresEnded()`, as what its button stood on shuts, unless it ended already. */
export function takeBackDeparture(since: number): void {
  if (since !== stays) return;
  const went = left;
  stay();
  // Until it goes, the tab keeps an earlier trip, which may still return.
  if (went) forget();
}

/** How long a start may wait for its answer, since the next one waits for it. */
export const START_MS = 20_000;

/** Settles once the last start that was sent has ended, however it ended. */
let startsEnded: Promise<unknown> = Promise.resolve();

/**
 * Asks for the provider's address once every start before it has ended, one
 * taken back too: each answer writes the browser's one trip cookie, so an
 * older one that came last would name a trip nobody is on. Null, with
 * nothing sent, when the departure ended while it waited.
 */
function afterOlderStarts(since: number, start: (signal: AbortSignal) => Promise<string>): Promise<string | null> {
  const address = startsEnded.then(async () => {
    if (since !== stays) return null;
    const ends = new AbortController();
    const bound = setTimeout(() => ends.abort(), START_MS);
    try {
      return await start(ends.signal);
    } finally {
      clearTimeout(bound);
    }
  });
  startsEnded = address.catch(() => {});
  return address;
}

/**
 * Goes to the provider, whose address `start` asks for. Throws the server's
 * refusal, with the page as it was. An earlier departure is given up
 * first, whether the server has yet to answer it, the browser waits for its
 * page or its person stopped that load, since the server has only the
 * newest trip.
 */
async function leave(trip: Pick<Trip, "what" | "next" | "from" | "invite" | "not">, start: (signal: AbortSignal) => Promise<string>): Promise<void> {
  if (left || starting) stay();
  const since = stays;
  starting = true;
  const url = await afterOlderStarts(since, start).finally(() => {
    if (since === stays) starting = false;
  });
  if (url === null || since !== stays) return;
  keep({ ...trip, state: new URL(url).searchParams.get("state"), at: Date.now(), ended: device().store.endedRaw(), question: null });
  // Back can show this page as it was, from the browser's cache, with the invite in its memory.
  if (trip.invite !== null) noteGiven(trip.invite);
  left = true;
  location.assign(url);
}

/** **Sign in with {name}**, from the page at `from`, going on to `next` after it. */
export function signInAtProvider(from: string, next: string): Promise<void> {
  return leave({ what: { kind: "sign_in" }, next, from, invite: inviteNow(), not: null }, (signal) => startSso({ kind: "sign_in" }, signal));
}

/** **Link {name}** on the Account page, whose session this is, with the current password. */
export function linkAtProvider(session: ScreenSession, password: string): Promise<void> {
  return leave({ what: { kind: "link" }, next: "/account", from: "/account", invite: inviteNow(), not: null }, (signal) => session.run((id) => startSso({ kind: "link", password }, signal, id)));
}

/** **Confirm with {name}** on the Account page, whose session this is, for one change. */
export function confirmAtProvider(session: ScreenSession, change: SensitiveChange): Promise<void> {
  return leave({ what: { kind: "confirm", change }, next: "/account", from: "/account", invite: inviteNow(), not: null }, (signal) => session.run((id) => startSso({ kind: "confirm", change }, signal, id)));
}

/** What a trip leaves for the Account page to say, on the card it was for. `back` says nothing and only returns there. */
export type AccountNotice = { card: "sso" | SensitiveChange; outcome: "linked" | "confirmed" | "back" | { error: unknown } };
let notice: AccountNotice | null = null;

/** The notice, if one waits. Reading it twice gives the same, so a component may read it in its first render. */
export function accountNotice(): AccountNotice | null {
  return notice;
}
export function clearAccountNotice(): void {
  notice = null;
}
export function leaveAccountNotice(next: AccountNotice): void {
  notice = next;
}

/**
 * Whoever signs in here, or out in this tab or another, may be somebody
 * else, so a trip from before it is over here, with the address its
 * failure can name and the question that waited. The server ends the
 * browser's trip at a sign-out itself.
 */
function tripOver(): void {
  stay();
  forget();
  clearAccountNotice();
  show({ status: "none" });
}
onNewSignIn(tripOver);
onSignedOutElsewhere(() => {
  // The words that follow take the place of a page whose field or button may have had the focus.
  if ((view.status === "asking" || view.status === "leaving") && isHere(location)) outcomeReplacesControl();
  tripOver();
  dropTripInvite();
});

/**
 * The person left `/sso`. A trip that failed is over then, so Back never
 * shows its words again, which can name an address. One on its way to the
 * provider is given up, so it does not take them from where they went.
 */
export function pageLeft(): void {
  // Still at `/sso`, the page only takes its place again, as in React's rehearsal of each effect in development.
  if (isHere(location)) return;
  if (view.status === "leaving") {
    stay();
    forget();
  } else if (view.status !== "failed") return;
  show({ status: "none" });
}

/** On to `path`, in place of `/sso`, unless the tab has moved on by itself. `line` stands open there. */
function goOn(path: string, line?: string): void {
  forget();
  if (location.pathname === "/sso") {
    outcomeReplacesControl();
    navigate(path, { replace: true, line });
  }
  show({ status: "none" });
}

/** Back to the line of the Account page that the trip began on, or to **Delete account**, which opens its own step. */
function toAccount(next: AccountNotice): void {
  leaveAccountNotice(next);
  goOn("/account", next.card === "delete" ? undefined : next.card);
}

/** Whether no answer came, so the same request may still be worth sending. */
function unanswered(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "network" || error.code === "busy");
}

/** Whether the same finish may still end the trip. The server's limits refuse one before they take its trip. */
function resendable(error: unknown): boolean {
  return unanswered(error) || (error instanceof ApiError && error.code === "rate_limited");
}

/** Sends the provider's answer, once, and goes where it leads: on, back to the Account page, or to the question. */
export async function finishTrip(): Promise<void> {
  if (view.status !== "returned") return;
  const { returned, trip } = view;
  const finishing: SsoView = { status: "finishing", trip };
  show(finishing);
  // Another tab's sign-in or sign-out meanwhile drops the answer, as at Sign in.
  const ticket = signInTicket();
  let finished: SsoFinished;
  try {
    finished = await finishSso(returned);
  } catch (error) {
    // A sign-in or a sign-out here ended the trip meanwhile.
    if (ssoView() !== finishing) return;
    // A trip the account began goes back to its card, which can begin it again.
    if (trip.what.kind !== "sign_in" && accountId() !== null && !resendable(error)) toAccount({ card: trip.what.kind === "link" ? "sso" : trip.what.change, outcome: { error } });
    else show({ status: "failed", error, email: null, resend: resendable(error) ? returned : null, trip });
    return;
  }
  if (finished.kind === "sign_in") {
    signedIn(finished.account, ticket);
    goOn(trip.next);
  } else if (ssoView() !== finishing) {
    return;
  } else if (finished.kind === "confirm") {
    toAccount({ card: finished.change, outcome: "confirmed" });
  } else {
    const again = trip.not !== null && trip.not.label === finished.label && trip.not.email === finished.email;
    const asks: Question = { ...finished, state: returned.state ?? "", again };
    const asking = { ...trip, question: { asks, account: finished.kind === "ask_link" ? accountId() : null } };
    keep(asking);
    show({ status: "asking", asks, trip: asking });
  }
}

/** **Try again**: the same finish once more where its trip may still be there, else a new sign-in. */
export async function tryAgain(): Promise<void> {
  if (view.status === "failed" && view.resend !== null) {
    outcomeReplacesControl();
    show({ status: "returned", returned: view.resend, trip: view.trip });
    return finishTrip();
  }
  if (view.status === "leaving") return leave({ ...view.trip, invite: inviteNow() }, (signal) => startSso({ kind: "sign_in", another: true }, signal));
  return view.status === "failed" ? signInAtProvider(view.trip.from, view.trip.next) : signInAtProvider("/signin", "/");
}

/** The question on the page, or null once it was answered in this tab. */
function asking(): Extract<SsoView, { status: "asking" }> | null {
  return view.status === "asking" ? view : null;
}

/** A refusal that ended the question. Its invite is unspent, and the tab still holds it. */
function ended(error: unknown, asks: Question, trip: Trip): void {
  forget();
  outcomeReplacesControl();
  show({ status: "failed", error, email: asks.email, resend: null, trip });
}

/**
 * **Make a new account**. Throws a refusal that leaves the question for
 * another try, for the page to say. An invite that has ended goes, so the
 * page stops offering what it can't make.
 */
export async function makeAccount(displayName: string, turnstileToken: string | undefined): Promise<void> {
  const now = asking();
  if (now === null) return;
  const { asks, trip } = now;
  const invite = inviteNow();
  const joining = heldInvite();
  const ticket = signInTicket();
  try {
    const made = await answerSso({
      state: asks.state,
      answer: "new",
      displayName,
      ...(invite?.kind === "signup" ? { invite: invite.token } : {}),
      ...(joining === null ? {} : { ...inviteFields(joining.source), campaignId: joining.preview.campaign.id }),
      ...(turnstileToken ? { turnstileToken } : {}),
    });
    if (made?.kind !== "sign_in") throw new Error("a new account's answer names no account");
    signedIn(made.account, ticket);
    // A campaign invite is spent only when it joined the campaign: another tab may have made this person's account
    // first. A sign-up invite is worth nothing to somebody signed in.
    if (made.campaignId !== undefined && joining !== null) dropHeldInvite(joining);
    if (invite?.kind === "signup") forgetLinkSecret();
    goOn(made.campaignId !== undefined ? `/c/${made.campaignId}` : trip.next);
  } catch (error) {
    if (view !== now) return;
    if (error instanceof ApiError && (error.code === "sso_expired" || error.code === "sso_email_taken")) return ended(error, asks, trip);
    if (error instanceof ApiError && error.code === "invite_gone") {
      if (joining !== null) dropHeldInvite(joining);
      else forgetLinkSecret();
      const without = { ...trip, invite: null };
      keep(without);
      show({ status: "asking", asks, trip: without });
    }
    throw error;
  }
}

/** **Link** on a link's question. Throws only what another press may settle. */
export async function linkPerson(): Promise<void> {
  const now = asking();
  if (now === null) return;
  try {
    await answerSso({ state: now.asks.state, answer: "link" });
    if (view === now) toAccount({ card: "sso", outcome: "linked" });
  } catch (error) {
    if (view !== now) return;
    if (unanswered(error) || accountId() === null) throw error;
    toAccount({ card: "sso", outcome: { error } });
  }
}

/**
 * Closes the question and goes to `path`, or for a link back to its card.
 * The page never waits to hear: an unanswered question ends by itself. It
 * also ends the way to the provider that **Use another {name} account**
 * began, so nobody is stuck here with one that never answers.
 */
export function closeQuestion(path?: string): void {
  if (view.status !== "asking" && view.status !== "leaving") return;
  const { trip } = view;
  const asks = view.status === "asking" ? view.asks : null;
  stay();
  // A new trip ended the question itself.
  if (asks !== null) void answerSso({ state: asks.state, answer: "cancel" }).catch(() => undefined);
  if (asks?.kind === "ask_link") toAccount({ card: "sso", outcome: "back" });
  else goOn(path ?? trip.from);
}

/**
 * **Use another {name} account**, whose new trip ends the question. Its
 * words and `state` go with it, since the old answer would only expire,
 * and the person it named stays, to tell whether the next one is the same.
 * The page offers **Try again** and **Cancel** from then on, for whoever
 * stops the browser on its way.
 */
export async function useAnotherPerson(): Promise<void> {
  const now = asking();
  if (now === null) return;
  const { asks, trip } = now;
  const next = { ...trip, question: null, not: { label: asks.label, email: asks.email } };
  await leave({ ...next, invite: inviteNow() }, (signal) => startSso({ kind: "sign_in", another: true }, signal));
  if (!left) return;
  outcomeReplacesControl();
  show({ status: "leaving", trip: next });
}
