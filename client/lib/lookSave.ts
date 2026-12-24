import { useSyncExternalStore } from "react";
import type { Look } from "#shared/accounts.ts";
import { ApiError, changeLook } from "./api.ts";
import { applyLook, lookNow, onLook } from "./look.ts";
import type { ScreenSession } from "./pageSession.ts";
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
/** The choice the server has not acknowledged, with the session of the Account page it was made on. */
let wanted: { look: Look; session: ScreenSession } | null = null;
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
      await sent.session.run((id) => changeLook(id, sent.look));
      if (since !== sessionGeneration()) return;
      if (wanted === sent) wanted = null;
    }
    say(then);
  } catch (err) {
    if (since !== sessionGeneration()) return;
    // Kept until **Try again** or the next choice, which sends the look on the screen by then.
    wanted = null;
    if (err instanceof ApiError && err.code === "no_session") signedOut(since);
    // Another account signed in here, so the page this was chosen on has stopped and says why.
    else if (!(err instanceof ApiError && err.code === "session_changed")) say("failed");
  } finally {
    sending = false;
    // A choice made under the sign-in that came meanwhile waited for this answer.
    if (since !== sessionGeneration() && wanted !== null) void send("idle");
  }
}

/** Draws `next` on this device at once, then saves it to the account that `session`'s page shows. */
export function chooseLook(next: Look, session: ScreenSession): Promise<void> {
  applyLook(next);
  wanted = { look: next, session };
  return send("idle");
}

/** **Try again**: saves the look now on the screen. */
export function saveLookAgain(session: ScreenSession): Promise<void> {
  wanted = { look: lookNow(), session };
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
