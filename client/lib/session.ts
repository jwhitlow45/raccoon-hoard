import { useSyncExternalStore } from "react";
import type { Account, ServerConfig } from "#shared/accounts.ts";
import { ApiError, getAccount, getConfig, getSignedIn } from "./api.ts";
import { device } from "./device.ts";
import type { Ticket } from "./deviceStore.ts";
import { applyLook, lookMoment, readLook } from "./look.ts";

/**
 * What every page needs before it draws: the server's config and who this
 * device is signed in as, or no one. One store, so a sign-in, a sign-out
 * or a name change shows everywhere at once.
 *
 * Answers can arrive late, such as a name change that lands after its
 * page signed out. So the store counts sign-ins: each sign-in, sign-out
 * and deletion starts a new one, and an answer to a request begun under
 * an earlier one changes nothing. Otherwise a late answer would put a
 * signed-out account back on a shared device's screen.
 */
export type SessionState =
  | { status: "loading" }
  /** Neither answer arrived, so the page says why, with a way to try again. */
  | { status: "failed"; error: unknown }
  /**
   * `signOutFailed` holds the words for a sign-out that failed after a
   * late password change put a live session back in the browser, which
   * the signed-in pages show with **Sign out** again.
   */
  | { status: "ready"; config: ServerConfig; account: Account | null; signOutFailed?: string };

let state: SessionState = { status: "loading" };
let generation = 0;
/** The session this tab loaded under, by the sign-in it belongs to (docs/design/m3-pages.md, D-261202-34, M3B-SEC-13). */
let loaded: { generation: number; sessionId: string } | null = null;
const listeners = new Set<() => void>();
const signInListeners = new Set<() => void>();

function set(next: SessionState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The state now, as the hook reads it. */
export function sessionState(): SessionState {
  return state;
}

/** The account this device is signed in as, or null while it is signed in as no one or the answer has not come. */
export function accountId(): string | null {
  return state.status === "ready" ? (state.account?.id ?? null) : null;
}

export function useSession(): SessionState {
  return useSyncExternalStore(subscribe, sessionState);
}

/** The sign-in this device is on now. A request takes it when it starts and hands it back with its answer. */
export function sessionGeneration(): number {
  return generation;
}

/** Calls `listener` each time a new sign-in starts: a sign-in, a sign-out, or a failed sign-out's account back. Answers how to stop. */
export function onNewSignIn(listener: () => void): () => void {
  signInListeners.add(listener);
  return () => signInListeners.delete(listener);
}

/** Starts a new sign-in. What was kept for the one before it, as text an editor could not save, goes with it at once. */
function nextSignIn(): void {
  generation++;
  for (const listener of [...signInListeners]) listener();
}

/** How many times an answer is dropped before the tab makes do: for a stale ticket it shows that it could not start, with **Try again**, and for a newer look it draws that one. */
const ADOPT_TRIES = 5;

/** The number of the newest load, whose answer alone counts. */
let newestLoad = 0;

/**
 * Asks the server for both. A failure of either shows the page that says so, with a way to try again.
 *
 * The account's read takes a ticket as it starts and adopts the session's
 * epoch under it (docs/design/m3-pages.md, section 5.6), so an answer that
 * another tab's sign-in or sign-out overtook is dropped and read again, and
 * starting up never replaces a newer epoch (SEC-08, SEC-12).
 *
 * One that nobody pressed for, `byItself`, leaves why the last one failed on
 * the screen until its answer. The newest one alone counts, so one that
 * hangs until its time is up never takes away the app that a press started.
 */
export async function loadSession(byItself = false): Promise<void> {
  watchEpoch();
  const load = ++newestLoad;
  const since = generation;
  if (!byItself) set({ status: "loading" });
  const { epochs } = device();
  for (let tries = 1; ; tries++) {
    const ticket = epochs.ticket();
    const askedAt = lookMoment();
    let next: SessionState;
    let sessionId: string | null = null;
    try {
      const [config, signedIn] = await Promise.all([getConfig(), getSignedIn()]);
      next = { status: "ready", config, account: signedIn?.account ?? null };
      sessionId = signedIn?.sessionId ?? null;
    } catch (error) {
      next = { status: "failed", error };
    }
    if (load !== newestLoad) return;
    if (since !== generation) {
      // The answer is about a sign-in that has ended, so ask again rather than wait in loading.
      if (state.status !== "ready") await loadSession(byItself);
      return;
    }
    const account = next.status === "ready" ? next.account : null;
    let stale: boolean;
    if (account && sessionId !== null) {
      const adopted = await epochs.adopt(ticket, account.id, sessionId);
      if (load !== newestLoad) return;
      if (since !== generation) {
        if (state.status !== "ready") await loadSession(byItself);
        return;
      }
      stale = adopted === "stale";
    } else {
      // An answer that names no one, or a failure, is dropped too when another tab's sign-in or sign-out overtook it,
      // so a late 401 never shows this device signed out under a newer sign-in (M3D-SEC-06).
      stale = !epochs.fresh(ticket);
    }
    if (stale) {
      if (tries < ADOPT_TRIES) continue;
      // Still moving after every try: nothing stale is shown, and the page offers Try again.
      set({ status: "failed", error: new Error("The sign-in on this device kept changing.") });
      return;
    }
    // Before the first signed-in screen, so it draws once, in the account's look rather than the one this device kept.
    // An answer from before a choice another tab saved meanwhile holds the look that choice replaced, so it is read again.
    if (account && !readLook(account.look, askedAt) && tries < ADOPT_TRIES) continue;
    loaded = sessionId === null ? null : { generation, sessionId };
    set(next);
    if (account) tellAdopted();
    return;
  }
}

/**
 * Takes the ticket a sign-in or sign-up request carries as it starts, so
 * its answer is dropped when another tab's sign-in or sign-out overtook it
 * (docs/design/m3-pages.md, section 5.6).
 */
export function signInTicket(): Ticket {
  return device().epochs.ticket();
}

/** Where a sign-in in this tab learns its session's ID: pageSession.ts's binding, once it is loaded. */
let sessionIds: (() => Promise<string>) | null = null;

/** Names the source of this sign-in's session ID, asked once per sign-in (pageSession.ts). */
export function sessionIdsFrom(source: () => Promise<string>): void {
  sessionIds = source;
}

/** The session the cookie names, while it is `account`'s. */
async function sessionIdOf(account: string): Promise<string> {
  const answer = await getSignedIn();
  if (answer === null || answer.account.id !== account || answer.sessionId === null) throw new ApiError(409, "session_changed", null);
  return answer.sessionId;
}

/** Drops what this tab shows and reads the account again, as a new sign-in: an answer its ticket no longer matched. */
function readAgain(): void {
  nextSignIn();
  device().epochs.invalidate();
  void loadSession();
}

/**
 * After a sign-in in this tab, whose answer names no session: reads the
 * session the cookie now names and adopts its epoch under the ticket taken
 * just after the answer. An account that is not the one signed in, or a
 * ticket that moved, means another tab's sign-in came between, so the tab
 * reads the account again.
 */
async function adoptSignedIn(ticket: Ticket, account: string, since: number): Promise<void> {
  // A device that keeps no storage keeps no epoch, so there is nothing to ask.
  if (!device().store.available()) return;
  let sessionId: string;
  try {
    // The page screens' own binding when it is loaded, which asks once per sign-in and refuses another account's.
    sessionId = sessionIds !== null ? await sessionIds() : await sessionIdOf(account);
  } catch (err) {
    // The cookie names another account now: another tab's sign-in came between, so the account is read again.
    if (since === generation && err instanceof ApiError && err.code === "session_changed") return readAgain();
    // Any other failure leaves this tab with no epoch, so it keeps no copies until it starts again, and nothing of
    // another account's stays on the device meanwhile (M3D-SEC-01). Under the sign-in's own ticket: another tab's
    // sign-in meanwhile keeps its epoch and copies, and this tab reads the account again (M3D-SEC-07).
    if (since !== generation) return;
    if ((await device().epochs.leave(ticket, account)) === "stale" && since === generation) readAgain();
    return;
  }
  if (since !== generation) return;
  const adopted = await device().epochs.adopt(ticket, account, sessionId);
  if (since !== generation) return;
  if (adopted === "stale") return readAgain();
  tellAdopted();
}

/**
 * A sign-out that failed on the server leaves its session there, and this
 * tab signed in, with no epoch: the tab adopts the session again, under a
 * new mark that no older tab holds (section 5.6, SEC-12).
 */
export async function adoptAgain(since: number): Promise<void> {
  const shown = state.status === "ready" ? state.account : null;
  if (shown === null) return;
  const ticket = device().epochs.ticket();
  let answer: Awaited<ReturnType<typeof getSignedIn>>;
  try {
    answer = await getSignedIn();
  } catch {
    return;
  }
  if (since !== generation) return;
  if (answer === null || answer.account.id !== shown.id || answer.sessionId === null) return readAgain();
  if ((await device().epochs.adopt(ticket, shown.id, answer.sessionId)) === "stale" && since === generation) readAgain();
}

const adoptedListeners = new Set<() => void>();

/** Tells `listener` each time this tab adopts its sign-in's epoch: at start signed in and after a sign-in, when copies are sent. */
export function onAdopted(listener: () => void): () => void {
  adoptedListeners.add(listener);
  return () => adoptedListeners.delete(listener);
}

function tellAdopted(): void {
  for (const listener of [...adoptedListeners]) listener();
}

const movedListeners = new Set<() => void>();

/** Tells `listener` when another tab's sign-in replaced this tab's epoch, or while it holds none the stored one it last read, after the sign-in it began under ended here. */
export function onSignInMoved(listener: () => void): () => void {
  movedListeners.add(listener);
  return () => movedListeners.delete(listener);
}

/**
 * Calls `listener` each time another tab ended this device's sign-in, by a
 * sign-out, by deleting the account or by another account's sign-in,
 * whether or not this tab showed an account, just before this tab shows
 * it. A tab that was asleep hears of it as it shows again. Answers how to
 * stop.
 */
export function onSignedOutElsewhere(listener: () => void): () => void {
  return device().epochs.onEnded(listener);
}

let watching = false;

/**
 * This tab follows the device's sign-in: once another tab signed out or
 * deleted the account, this one shows itself signed out, and once another
 * tab's sign-in replaced the epoch, the sign-in this tab began under ends,
 * so nothing it queued is sent and its page screens stop (D-261202-34).
 * Its editors have stopped first, as they hear of it too.
 */
function watchEpoch(): void {
  if (watching) return;
  watching = true;
  device().epochs.onLost(({ why, local }) => {
    // A tab that shows no account has no sign-in to end, and what its page asked goes on, such as Join's check of an invite.
    if (local || state.status !== "ready" || state.account === null) return;
    if (why === "gone") {
      signedOut(generation);
      return;
    }
    nextSignIn();
    for (const listener of [...movedListeners]) listener();
  });
}

/**
 * The ID of the session this tab loaded under, while that sign-in lasts:
 * requests that act for the account name it, so one queued under it is
 * refused once another tab's sign-in replaced it, even as the same account.
 * Null after a sign-in in this tab, whose answer names no session.
 */
export function loadedSessionId(): string | null {
  return loaded?.generation === generation ? loaded.sessionId : null;
}

/**
 * This device just signed in or signed up as `account`, by a request that
 * took `ticket` as it started (`signInTicket()`). When another tab's
 * sign-in or sign-out came between, the answer is dropped and the account
 * read again, so this tab shows whoever the cookie now names. Otherwise the
 * tab adopts the new session's epoch, which deletes other accounts' copies,
 * and draws in the account's look (docs/design/m6-players.md, section 5.12).
 */
export function signedIn(account: Account, ticket?: Ticket): void {
  const { epochs } = device();
  if (ticket !== undefined && !epochs.fresh(ticket)) return readAgain();
  nextSignIn();
  epochs.forsake();
  applyLook(account.look);
  if (state.status === "ready") set({ status: "ready", config: state.config, account });
  void adoptSignedIn(epochs.ticket(), account.id, generation);
}

/**
 * This device is signed out: by its own sign-out or deletion, or because
 * an answer to a request begun under `since` found its session gone. A
 * sign-in or sign-out since then wins, so a late answer cannot sign out
 * the account that came after. The epoch and copies stay for a session
 * that ended elsewhere, so the same person signs in again and they send:
 * a sign-out here retires them first (signOut.ts).
 */
export function signedOut(since: number = generation): void {
  if (since !== generation) return;
  nextSignIn();
  device().epochs.invalidate();
  if (state.status === "ready") set({ status: "ready", config: state.config, account: null });
}

/**
 * A sign-out begun under `since` failed while the browser holds a live
 * session of `account`, which a late password change's answer put there
 * (D-261129-38). The device is signed in as that account again, so the
 * screen says so, with `words` for why, rather than show it signed out.
 * A sign-in or sign-out since then wins, as for `signedOut()`.
 */
export function signOutFailed(account: Account, words: string, since: number): void {
  if (since !== generation) return;
  nextSignIn();
  device().epochs.invalidate();
  if (state.status === "ready") set({ status: "ready", config: state.config, account, signOutFailed: words });
}

/** A change to the account, from an answer to a request begun under `since`. Ignored once the device has signed in or out since. */
export function accountChanged(account: Account, since: number): void {
  if (since !== generation || state.status !== "ready") return;
  set({ ...state, account });
}

/**
 * Sets `fields` on the account on screen, from an answer to a request
 * begun under `since` that changed only those fields, while the account
 * on screen is still `id`. The rest of the answer's account is a copy from
 * when the server answered, which another answer may have overtaken, such
 * as a move to a new address that lands before a name change's late
 * answer. Ignored once the device has signed in or out since.
 */
export function accountFieldsChanged(id: string, fields: Partial<Omit<Account, "id">>, since: number): void {
  if (since !== generation || state.status !== "ready" || state.account?.id !== id) return;
  set({ ...state, account: { ...state.account, ...fields } });
}

/**
 * The account's address `email` is confirmed, from an answer to a request
 * begun under `since`. Only that one mark changes, and only while the
 * account on screen still has that address: an email change confirmed
 * while the answer was on its way has moved the account since, and a copy
 * of the account taken when the request began would put the old address
 * back. Ignored once the device has signed in or out since.
 */
export function addressConfirmed(email: string, since: number): void {
  if (since !== generation || state.status !== "ready" || state.account?.email !== email) return;
  set({ ...state, account: { ...state.account, emailConfirmed: true } });
}

/**
 * Asks again who this device is, after a change that this page cannot see
 * the whole of, such as an email change confirmed from a link: the device
 * that asked for it is now at the new address, the account's other
 * devices are signed out, and any other device is as it was. A failed ask
 * leaves the store as it is.
 */
export async function reloadAccount(since: number): Promise<void> {
  let account: Account | null;
  try {
    account = await getAccount();
  } catch {
    return;
  }
  if (account === null) signedOut(since);
  else accountChanged(account, since);
}
