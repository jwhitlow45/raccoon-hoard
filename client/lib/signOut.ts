import { getAccountSso, signOut } from "./api.ts";
import { device } from "./device.ts";
import { PAGE_WORDS } from "./pageWords.ts";
import { adoptAgain, sessionGeneration, sessionState, signedOut } from "./session.ts";
import { clearSignInHint, leaveSignInHint } from "./signInHint.ts";
import { stillAtProvider } from "./ssoWords.ts";

/*
 * Leaving this device's sign-in (docs/design/m3-pages.md, section 5.6):
 * the epoch, then every copy of unsaved edits, go before the server hears,
 * beside the `Clear-Site-Data` it answers with, and the device's other
 * tabs hear of it. The sign-out step asks first when copies exist, from
 * each place that offers **Sign out**: the account menu, the notice a
 * page such as Sign up shows a device already signed in, and the screen
 * after a sign-out failed (SignOutStep.tsx).
 */

/**
 * **Sign out**. Throws the server's refusal, after which this tab is still
 * signed in and adopts its session again. `beforeShown` runs just before
 * the screen shows the device signed out, as a notice that hands focus to
 * the page it stood in for needs. A success is device-wide, as account
 * deletion's is: its answer cleared the browser's cookie and storage,
 * whichever sign-in they held by then, so the epoch any later sign-in
 * adopted goes too, and the screen and every editor end (M3D-SEC-15).
 * Hoard's sign-out leaves the provider's session as it is, so `beforeShown`
 * is told the words for a linked account, or null (`thenSignIn()`).
 */
export async function signOutDevice(beforeShown?: (atProvider: string | null) => void): Promise<void> {
  const since = sessionGeneration();
  // Asked while there is still a session to ask with. A failure only loses the words.
  const [atProvider] = await Promise.all([linkedProvider(), device().epochs.retire()]);
  try {
    await signOut();
  } catch (err) {
    void adoptAgain(since);
    throw err;
  }
  await device().epochs.retire();
  beforeShown?.(atProvider === null ? null : stillAtProvider(atProvider));
  signedOut();
}

/** The provider's name when this account is linked there. */
async function linkedProvider(): Promise<string | null> {
  const state = sessionState();
  const provider = state.status === "ready" ? state.config.sso : null;
  if (provider === null) return null;
  return getAccountSso().then(
    ({ link }) => (link === null ? null : provider.name),
    () => null,
  );
}

/** For a **Sign out** that Sign in follows, which then says what the provider still holds (docs/design/sso.md, section 9). */
export function thenSignIn(atProvider: string | null): void {
  if (atProvider !== null) leaveSignInHint({ email: "", notice: atProvider });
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
  signedOut();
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
    await signOut();
  } catch (err) {
    if (held) clearSignInHint();
    throw err;
  }
  // Device-wide, as account deletion is: whatever sign-in holds the tab now, the cookie went with this answer (M3D-SEC-11).
  await device().epochs.retire();
  signedOut();
}
