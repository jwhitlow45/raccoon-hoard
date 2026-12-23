import { useSyncExternalStore } from "react";
import type { Look } from "#shared/accounts.ts";
import { ApiError, changeLook } from "./api.ts";
import { applyLook, lookNow, onLook } from "./look.ts";
import { onNewSignIn, sessionGeneration, signedOut } from "./session.ts";

/*
 * Keeping the look for the account (docs/design/m6-players.md, section
 * 5.12). A choice draws at once and is sent after, one request at a time
 * and the newest choice last, since two on their way together could reach
 * the server in either order. It outlives the Account page, so a choice
 * that was not saved still says so when the page opens again.
 */

/** `failed` until the choice is saved or gives way to another, and `saved` once **Try again** has saved it. */
export type LookSaving = "idle" | "failed" | "saved";

let saving: LookSaving = "idle";
/** The choice the server has not acknowledged. */
let wanted: Look | null = null;
let sending = false;
const listeners = new Set<() => void>();

function say(next: LookSaving): void {
  if (saving === next) return;
  saving = next;
  for (const listener of [...listeners]) listener();
}

// Whatever draws another look, a choice here, another tab's or the account's answer, takes the last one's words with it.
onLook(() => say("idle"));
onNewSignIn(() => {
  wanted = null;
  say("idle");
});

async function send(then: LookSaving): Promise<void> {
  if (sending) return;
  sending = true;
  const since = sessionGeneration();
  try {
    while (wanted !== null) {
      const sent = wanted;
      await changeLook(sent);
      if (since !== sessionGeneration()) return;
      if (wanted === sent) wanted = null;
    }
    say(then);
  } catch (err) {
    if (since !== sessionGeneration()) return;
    // Kept until **Try again** or the next choice, which sends the look on the screen by then.
    wanted = null;
    if (err instanceof ApiError && err.code === "no_session") signedOut(since);
    else say("failed");
  } finally {
    sending = false;
    // A choice made under the sign-in that came meanwhile waited for this answer.
    if (since !== sessionGeneration() && wanted !== null) void send("idle");
  }
}

/** Draws `next` on this device at once, then saves it to the account. */
export function chooseLook(next: Look): Promise<void> {
  applyLook(next);
  wanted = next;
  return send("idle");
}

/** **Try again**: saves the look now on the screen. */
export function saveLookAgain(): Promise<void> {
  wanted = lookNow();
  return send("saved");
}

export function lookSaving(): LookSaving {
  return saving;
}

export function useLookSaving(): LookSaving {
  return useSyncExternalStore((onChange) => {
    listeners.add(onChange);
    return () => void listeners.delete(onChange);
  }, lookSaving);
}
