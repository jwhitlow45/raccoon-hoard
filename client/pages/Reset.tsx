import { useRef, useState, type FormEvent } from "react";
import { ResetBody, type Account, type LinkInfo } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { card, linkTarget, NewPasswordField, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { Notice, NoticeActions } from "../components/Notice.tsx";
import { commonWords, passwordWords, PASSWORD_REASONS, WORDS } from "../lib/accountWords.ts";
import { ApiError, resetPassword } from "../lib/api.ts";
import { forgetLinkSecret } from "../lib/linkFragment.ts";
import { navigate } from "../lib/navigation.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { leaveSignInHint } from "../lib/signInHint.ts";
import { space } from "../lib/theme.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { refused, useLinkCheck, type LinkState } from "../lib/useLinkCheck.ts";

const TITLE = "Reset password";

/**
 * Reset password, `/reset#token=` (docs/design/m1-accounts.md, sections
 * 4.5 and 7, Appendix F): the page a reset link opens, from the email or
 * from the admin command's `reset-link`. It checks the link first, then
 * **Save password** sets the new one, which signs out every device, and
 * the page goes on to **Sign in** with the address filled in
 * (D-261129-24).
 */
export function Reset({ account }: { account: Account | null }) {
  const { state, retry, settle } = useLinkCheck("reset", true);
  switch (state.status) {
    case "checking":
      return <Notice title={TITLE} text={WORDS.checkingLink} waiting />;
    case "failed":
      return (
        <Notice title={TITLE} text={state.text}>
          <Button onClick={retry} style={{ alignSelf: "flex-start" }}>
            Try again
          </Button>
        </Notice>
      );
    case "ok":
      return <ResetForm token={state.token} info={state.info} account={account} settle={settle} />;
    default:
      return (
        <Notice title={TITLE} text={WORDS.resetLinkGone}>
          <NoticeActions>
            <Link href="/forgot" style={linkTarget}>
              Send a new link
            </Link>
          </NoticeActions>
        </Notice>
      );
  }
}

function ResetForm({ token, info, account, settle }: { token: string; info: LinkInfo; account: Account | null; settle: (next: LinkState) => void }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { password: passwordRef }, statusRef);
  useOutcomeFocus(passwordRef);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!ResetBody.safeParse({ token, password }).success) {
      setError({ field: "password", text: PASSWORD_REASONS.too_long });
      return;
    }
    setBusy(true);
    setError(null);
    const since = sessionGeneration();
    try {
      await resetPassword(token, password);
      forgetLinkSecret();
      leaveSignInHint({ email: info.email, notice: WORDS.passwordSaved });
      // Every session of the account ended, this device's too when it was signed in to it.
      if (account?.email === info.email) signedOut(since);
      // Sign in's words say the password was saved, in place of this form.
      outcomeReplacesControl();
      navigate("/signin", { replace: true });
    } catch (err) {
      setBusy(false);
      if (!(err instanceof ApiError)) setError({ field: null, text: commonWords(err) });
      else if (err.code === "link_gone") settle(refused(err, false));
      else if (err.code === "password_rejected") setError({ field: "password", text: passwordWords(err.detail.reason) });
      else if (err.code === "invalid_body") setError({ field: "password", text: PASSWORD_REASONS.too_long });
      else setError({ field: null, text: commonWords(err) });
    }
  }

  return (
    <section aria-labelledby="reset-title" style={card()}>
      <h1 id="reset-title" style={pageHeading}>
        {TITLE}
      </h1>
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(4) }}>
        <TextField id="email" label="Email" type="email" autoComplete="username" readOnly value={info.email} />
        <NewPasswordField id="password" label="New password" value={password} onChange={setPassword} error={error} inputRef={passwordRef} />
        <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
        <Button kind="primary" type="submit" aria-busy={busy || undefined} style={{ alignSelf: "flex-start" }}>
          Save password
        </Button>
      </form>
    </section>
  );
}
