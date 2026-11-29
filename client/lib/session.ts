import { useSyncExternalStore } from "react";
import type { Account, ServerConfig } from "#shared/accounts.ts";
import { getAccount, getConfig } from "./api.ts";

/**
 * What every page needs before it draws: the server's config and who this
 * device is signed in as, or no one. One store, so a sign-in, a sign-out
 * or a name change shows everywhere at once.
 */
export type SessionState =
  | { status: "loading" }
  /** Neither answer arrived, so the page says the server can't be reached. */
  | { status: "failed" }
  | { status: "ready"; config: ServerConfig; account: Account | null };

let state: SessionState = { status: "loading" };
const listeners = new Set<() => void>();

function set(next: SessionState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSession(): SessionState {
  return useSyncExternalStore(subscribe, () => state);
}

/** Asks the server for both. A failure of either shows the page that says so, with a way to try again. */
export async function loadSession(): Promise<void> {
  set({ status: "loading" });
  try {
    const [config, account] = await Promise.all([getConfig(), getAccount()]);
    set({ status: "ready", config, account });
  } catch {
    set({ status: "failed" });
  }
}

/** The account this device now uses: after a sign-in or sign-up, or a change to it. */
export function setAccount(account: Account | null): void {
  if (state.status === "ready") set({ ...state, account });
}
