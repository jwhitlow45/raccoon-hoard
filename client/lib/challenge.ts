import { WORDS } from "./accountWords.ts";
import { ApiError } from "./api.ts";

/**
 * A form's side of the Turnstile check (docs/design/m1-accounts.md,
 * sections 4.2, 4.3 and 6, Appendix F), kept apart from the pages so the
 * choices can be tested without a browser, as RaccoonVTT's
 * client/pages/joinChallenge.ts at commit d2768be0258d does for its join.
 *
 * Sign in shows the check once the server asks for it for the typed
 * address, and Sign up shows it from the start when sign-up is open and
 * the page has no invite. Once shown, it stays for the page's life.
 */

/** What a refusal of the check means for the form, or null for any other refusal. */
export type CheckRefusal = {
  /** The check's words show, focused: Appendix F's "Check needed". */
  needed: boolean;
  /** The words for the status line instead, for a check that cannot be done now. */
  error: string | null;
  /**
   * Send again as soon as the check gives a token. Only for
   * `turnstile_required`, where nothing was checked yet. After a refused
   * token the person presses the button again, so a check that keeps
   * failing cannot send request after request on its own.
   */
  resend: boolean;
};

export function checkRefusal(err: unknown): CheckRefusal | null {
  if (!(err instanceof ApiError)) return null;
  switch (err.code) {
    case "turnstile_required":
      return { needed: true, error: null, resend: true };
    case "turnstile_failed":
      return { needed: true, error: null, resend: false };
    case "turnstile_unavailable":
      return { needed: true, error: WORDS.checkUnavailable, resend: false };
    default:
      return null;
  }
}

export type CheckSend =
  /** Send now, with the check's token when the form shows the check. */
  | { kind: "send"; turnstileToken?: string }
  /** The check is still running. Send once its token arrives. */
  | { kind: "wait" }
  /** The form shows the check but it can give no token: it could not load, or this page has no site key. */
  | { kind: "unavailable" };

/** What pressing the form's button does, given whether it shows the check and where the check is. */
export function checkSend(shown: boolean, turnstile: { required: boolean; token: string | null; failed: boolean }): CheckSend {
  if (!shown) return { kind: "send" };
  if (turnstile.token) return { kind: "send", turnstileToken: turnstile.token };
  if (!turnstile.required || turnstile.failed) return { kind: "unavailable" };
  return { kind: "wait" };
}
