import { useSyncExternalStore } from "react";
import { ApiError, signOut } from "./api.ts";
import { device } from "./device.ts";
import { keepLook } from "./look.ts";
import { PAGE_WORDS } from "./pageWords.ts";
import { adoptAgain, onSignedOutElsewhere, sessionGeneration, signedOut } from "./session.ts";
import { clearSignInHint, leaveSignInHint } from "./signInHint.ts";
import { dropTripInvite } from "./ssoTrip.ts";

/*
 * Leaving this device's sign-in (docs/design/m3-pages.md, section 5.6):
 * the epoch, then every copy of unsaved edits, go before the server hears,
 * beside the `Clear-Site-Data` it answers with, and the device's other
 * tabs hear of it. The sign-out step asks first when copies exist, from
 * each place that offers **Sign out**: the account menu, the notice a
 * page such as Sign up shows a device already signed in, and the screen
 * after a sign-out failed (SignOutStep.tsx).
 *
 * The look this device last drew stays, so whoever reads it reads the next
 * screen too (docs/design/m6-players.md, section 5.12). `Clear-Site-Data`
 * takes it with the rest, so each way out keeps it again after the answer.
 */

/** The person at this browser left it, so what a trip to the sign-in provider kept for them goes, its invite too. The look stays. */
function showSignedOut(): void {
  dropTripInvite();
  keepLook();
  signedOut();
}

/**
 * **Sign out**. Throws the server's refusal, after which this tab is still
 * signed in and adopts its session again. `beforeShown` runs just before
 * the screen shows the device signed out, as a notice that hands focus to
 * the page it stood in for needs. A success is device-wide, as account
 * deletion's is: its answer cleared the browser's cookie and storage,
 * whichever sign-in they held by then, so the epoch any later sign-in
 * adopted goes too, and the screen and every editor end (M3D-SEC-15).
 */
export async function signOutDevice(beforeShown?: () => void): Promise<void> {
  const since = sessionGeneration();
  await device().epochs.retire();
  try {
    await endSession();
  } catch (err) {
    void adoptAgain(since);
    throw err;
  }
  await device().epochs.retire();
  beforeShown?.();
  showSignedOut();
}

/**
 * Whether a sign-out on this device, since the page loaded, may have been
 * of an account linked at the sign-in provider: this tab's own says so,
 * and another tab's, or one whose answer was lost, may have been. Hoard's
 * sign-out leaves the provider's own session as it is, so whoever presses
 * its button next may come in as the last person, and the words stand
 * above the button wherever it shows (SsoButton.tsx, docs/design/sso.md,
 * section 9). They stay until the page loads anew: nothing here can tell
 * when that session ends.
 */
let atProvider = false;
const listeners = new Set<() => void>();

function stillThere(): void {
  atProvider = true;
  for (const listener of listeners) listener();
}

onSignedOutElsewhere(stillThere);

/** The sign-out's one request. When no answer came the session may be over all the same, and the next request finds none to tell of. */
async function endSession(): Promise<void> {
  try {
    if (await signOut()) stillThere();
  } catch (err) {
    if (err instanceof ApiError && err.code === "network") stillThere();
    throw err;
  }
}

export function maybeAtProvider(): boolean {
  return atProvider;
}

export function useMaybeAtProvider(): boolean {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, maybeAtProvider);
}

/**
 * After **Delete account** succeeded: the epoch and every copy go, as at
 * sign-out, and the device shows itself signed out. Device-wide even when
 * a sign-in came meanwhile, here or in another tab: the answer cleared the
 * browser's cookie and storage, whichever session they held by then, so no
 * account stays signed in here, and the screen and every editor in the tab
 * end with it, not only the sign-in that asked (M3D-SEC-11).
 */
export async function accountDeleted(): Promise<void> {
  await device().epochs.retire();
  showSignedOut();
}

/**
 * The sign-out after a password change's late answer (Account.tsx). Its
 * `Clear-Site-Data` deletes every copy on the device where the browser
 * honors it, so this tab deletes them too once it succeeds, and when any
 * held unsaved edits, the signed-out screen says they were deleted
 * (D-261202-36). The words wait for Sign in before the request goes,
 * since a tab that finds its epoch cleared meanwhile shows Sign in
 * without waiting for this answer. Throws the server's refusal, with the
 * copies kept and the words dropped.
 */
export async function signOutRotated(): Promise<void> {
  const held = device().store.heldCopies() > 0;
  if (held) leaveSignInHint({ email: "", notice: PAGE_WORDS.copiesDeletedAtSignOut });
  try {
    await endSession();
  } catch (err) {
    if (held) clearSignInHint();
    throw err;
  }
  // Device-wide, as account deletion is: whatever sign-in holds the tab now, the cookie went with this answer (M3D-SEC-11).
  await device().epochs.retire();
  showSignedOut();
}
