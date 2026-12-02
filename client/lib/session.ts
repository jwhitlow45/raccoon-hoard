import { useSyncExternalStore } from "react";
import type { Account, ServerConfig } from "#shared/accounts.ts";
import { getAccount, getConfig, getSignedIn } from "./api.ts";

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

/** Asks the server for both. A failure of either shows the page that says so, with a way to try again. */
export async function loadSession(): Promise<void> {
  const since = generation;
  set({ status: "loading" });
  let next: SessionState;
  let sessionId: string | null = null;
  try {
    const [config, signedIn] = await Promise.all([getConfig(), getSignedIn()]);
    next = { status: "ready", config, account: signedIn?.account ?? null };
    sessionId = signedIn?.sessionId ?? null;
  } catch (error) {
    next = { status: "failed", error };
  }
  if (since === generation) {
    loaded = sessionId === null ? null : { generation, sessionId };
    set(next);
  }
  // The answer is about a sign-in that has ended, so ask again rather than wait in loading.
  else if (state.status === "loading") await loadSession();
}

/**
 * The ID of the session this tab loaded under, while that sign-in lasts:
 * page requests name it, so one queued under it is refused once another
 * tab's sign-in replaced it, even as the same account. Null after a
 * sign-in in this tab, whose answer names no session.
 */
export function loadedSessionId(): string | null {
  return loaded?.generation === generation ? loaded.sessionId : null;
}

/** This device just signed in or signed up as `account`. */
export function signedIn(account: Account): void {
  nextSignIn();
  if (state.status === "ready") set({ status: "ready", config: state.config, account });
}

/**
 * This device is signed out: by its own sign-out or deletion, or because
 * an answer to a request begun under `since` found its session gone. A
 * sign-in or sign-out since then wins, so a late answer cannot sign out
 * the account that came after.
 */
export function signedOut(since: number = generation): void {
  if (since !== generation) return;
  nextSignIn();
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
