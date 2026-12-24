import { useSyncExternalStore } from "react";
import type { Look } from "#shared/accounts.ts";
import { ApiError, changeLook } from "./api.ts";
import { applyLook, drawLook, keepLook, LOOK_KEY, lookKept, lookNow, onLook } from "./look.ts";
import type { ScreenSession } from "./pageSession.ts";
import { onNewSignIn, signedOut } from "./session.ts";

/*
 * Keeping the look for the account (docs/design/m6-players.md, section
 * 5.12). A choice draws at once and is sent after, one request at a time
 * and the newest choice last, since two on their way together could reach
 * the server in either order. It outlives the Account page, so a choice
 * that was not saved still says so when the page opens again.
 *
 * Every tab of the device draws what another one kept. A tab that holds a
 * choice of its own, one the account has not got yet, keeps it when the
 * other tab only read the account, and lets it go when somebody chose a
 * look there, since that is the newer choice (D-261223-616).
 */

/** `failed` until the choice is saved or gives way to another, `saving` while **Try again** tries, and `saved` once it has saved the look it sent, until the page is left. */
export type LookSaving = "idle" | "failed" | "saving" | "saved";

/** A look somebody chose here, with the session of the Account page they chose it on. `again` says that **Try again** sends it. */
type Choice = { readonly look: Look; readonly session: ScreenSession; readonly again: boolean };

let saving: LookSaving = "idle";
/** The newest choice, until the account has it or it failed. The choice on its way is this one, or an older one. */
let wanted: Choice | null = null;
let sending = false;
/** The cards that show what became of a save, one while the Account page is open. */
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

/** Sends the newest choice until none is left. What became of an older one is not said, since the newer one goes out whether or not the older one was saved. */
async function send(): Promise<void> {
  if (sending) return;
  sending = true;
  while (wanted !== null) {
    const sent = wanted;
    const err = await sent.session.run((id) => changeLook(id, sent.look)).then(
      () => null,
      (reason: unknown) => reason,
    );
    if (wanted !== sent) continue;
    // Kept on the screen until **Try again** or the next choice, which sends the look drawn by then.
    wanted = null;
    if (err === null) {
      // A tab that read the account meanwhile draws and keeps the look from before, so it hears of this one again.
      keepLook();
      // To nobody once the page was left, so it can't greet the next visit.
      say(sent.again && listeners.size > 0 ? "saved" : "idle");
    }
    else if (err instanceof ApiError && err.code === "no_session") signedOut(sent.session.since);
    // After another account's sign-in here the page this was chosen on has stopped and says why.
    else say(err instanceof ApiError && err.code === "session_changed" ? "idle" : "failed");
  }
  sending = false;
}

/** Draws `next` on this device at once, then saves it to the account that `session`'s page shows. */
export function chooseLook(next: Look, session: ScreenSession): Promise<void> {
  applyLook(next, true);
  wanted = { look: next, session, again: false };
  return send();
}

/** **Try again**: saves the look now on the screen, and says what became of that. */
export function saveLookAgain(session: ScreenSession): Promise<void> {
  say("saving");
  wanted = { look: lookNow(), session, again: true };
  return send();
}

/** Another tab kept a look. A `clear()` names no key and changes nothing here. */
export function lookHeard(event: { readonly key: string | null; readonly newValue: string | null }): void {
  if (event.key !== LOOK_KEY) return;
  const { look, chosen } = lookKept(event.newValue);
  if (!chosen && (wanted !== null || saving === "failed")) return;
  // Sent once more after an older choice of this tab's that is on its way, which could reach the server after it.
  if (wanted !== null) wanted = { look, session: wanted.session, again: false };
  drawLook(look);
  say("idle");
}

export function lookSaving(): LookSaving {
  return saving;
}

/** Calls `onChange` each time the words change, while a card shows them. Answers what the card calls as it goes. */
export function watchLookSaving(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
    if (listeners.size === 0 && saving === "saved") saving = "idle";
  };
}

export function useLookSaving(): LookSaving {
  return useSyncExternalStore(watchLookSaving, lookSaving);
}
