import { useSyncExternalStore } from "react";
import type { Look } from "#shared/accounts.ts";
import { ApiError, changeLook } from "./api.ts";
import { applyLook, chosenSince, drawLook, drawNewer, LOOK_KEY, lookKept, lookMoment, lookNow, lookSaved, ofThisSignIn, onLook, sameLook } from "./look.ts";
import type { ScreenSession } from "./pageSession.ts";
import { accountId, onNewSignIn, signedOut } from "./session.ts";

/*
 * Keeping the look for the account (docs/design/m6-players.md, section
 * 5.12). A choice draws at once and is sent after, one request at a time
 * and the newest choice last, since two on their way together could reach
 * the server in either order. It outlives the Account page, so a choice
 * that was not saved still says so when the page opens again.
 *
 * Every tab of a sign-in draws what another one of it kept. A tab that
 * holds a choice of its own, one the account has not got yet, keeps it when
 * the other tab only read the account, and lets it go when somebody chose a
 * look there since (D-261223-616).
 */

/** `failed` until the choice is saved or gives way to another, `saving` while **Try again** tries, and `saved` once it has saved the look it sent, for as long as the page it was pressed on stays open. */
export type LookSaving = "idle" | "failed" | "saving" | "saved";

/** A look somebody chose here, with the session of the Account page they chose it on. `again` says that **Try again** sends it. */
type Choice = { readonly look: Look; readonly session: ScreenSession; readonly again: boolean };

let saving: LookSaving = "idle";
/** The visit to the Account page that **Try again** was last pressed on, by the session it took as it opened. The answer `saved` is its own. */
let askedOn: ScreenSession | null = null;
/** The newest choice, until the account has it or it failed. The choice on its way is this one, or an older one. */
let wanted: Choice | null = null;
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
    // Another tab's later choice may have reached the account before this one did, so it goes out once more.
    const later = chosenSince();
    if (later !== null) {
      drawLook(later.look, later.times);
      wanted = { look: later.look, session: sent.session, again: false };
      continue;
    }
    // Kept on the screen until **Try again** or the next choice, which sends the look drawn by then.
    wanted = null;
    if (err === null) {
      lookSaved();
      say(sent.again ? "saved" : "idle");
    }
    else if (err instanceof ApiError && err.code === "no_session") signedOut(sent.session.since);
    // After another account's sign-in here the page this was chosen on has stopped and says why.
    else say(err instanceof ApiError && err.code === "session_changed" ? "idle" : "failed");
  }
  sending = false;
}

/** Draws `next` on this device at once, then saves it to the account that `session`'s page shows. */
export function chooseLook(next: Look, session: ScreenSession): Promise<void> {
  applyLook(next, { chosenAt: lookMoment() });
  wanted = { look: next, session, again: false };
  return send();
}

/** **Try again**: saves the look now on the screen, and says what became of that. */
export function saveLookAgain(session: ScreenSession): Promise<void> {
  askedOn = session;
  say("saving");
  wanted = { look: lookNow(), session, again: true };
  return send();
}

/** Another tab kept a look. A `clear()` names no key and changes nothing here. */
export function lookHeard(event: { readonly key: string | null; readonly newValue: string | null }): void {
  if (event.key !== LOOK_KEY) return;
  const next = lookKept(event.newValue);
  // A tab that shows no account has none to save a look to, and draws in the device's own.
  if (accountId() === null) return drawLook(next.look, next.times, next.signIn);
  // Another account's, chosen in a tab that has not heard of this sign-in yet. Drawn here, the next change would save it to this one's.
  if (!ofThisSignIn(next)) return;
  if (next.times.chosenAt === undefined && (wanted !== null || saving === "failed")) return;
  if (!drawNewer(next.look, next.times)) return;
  // Told late of the look this tab is already sending, which needs no second request.
  if (wanted !== null && sameLook(wanted.look, next.look)) return;
  // Sent once more after an older choice of this tab's that is on its way, which could reach the server after it.
  if (wanted !== null) wanted = { look: next.look, session: wanted.session, again: false };
  say("idle");
}

/** What the card says on the visit that `session` belongs to. To any but the one that asked, a try that worked is no news. */
export function lookSaving(session: ScreenSession): LookSaving {
  return saving === "saved" && askedOn !== session ? "idle" : saving;
}

/** Calls `onChange` each time the words may have changed. Answers how to stop. */
export function watchLookSaving(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

export function useLookSaving(session: ScreenSession): LookSaving {
  return useSyncExternalStore(watchLookSaving, () => lookSaving(session));
}
