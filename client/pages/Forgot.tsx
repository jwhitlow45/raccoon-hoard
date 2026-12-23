import { useRef, useState, type FormEvent } from "react";
import { ForgotBody, type ServerConfig } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { card, emailInput, linkAlone, linkTarget, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { Notice, NoticeActions } from "../components/Notice.tsx";
import { commonWords, signUpSlowedWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, forgotPassword } from "../lib/api.ts";
import { outcomeReplacesControl } from "../lib/outcomeFocus.ts";
import { SSO_WORDS } from "../lib/ssoWords.ts";
import { space } from "../lib/theme.ts";

const TITLE = "Forgot password";

/**
 * Forgot password, `/forgot` (docs/design/m1-accounts.md, sections 4.5
 * and 7, Appendix F). **Send reset link** says the same whether or not an
 * account uses the address, since the server answers the same, and an
 * email goes only to an address with an account. A server without email
 * says to ask the person who runs it, who prints a link with the admin
 * command, and so does one that takes no password.
 */
export function Forgot({ config }: { config: ServerConfig }) {
  const [sent, setSent] = useState(false);
  const back = (
    <NoticeActions>
      <Link href="/signin" style={linkAlone}>
        Back to Sign in
      </Link>
    </NoticeActions>
  );
  if (!config.passwordLogin) {
    return (
      <Notice title={TITLE} text={`${WORDS.passwordLoginOff} ${SSO_WORDS.noForgot}`}>
        {back}
      </Notice>
    );
  }
  if (!config.email) return <Notice title={TITLE} text={WORDS.noEmail} />;
  if (sent) {
    return (
      <Notice title={TITLE} text={WORDS.forgotSent} tone="info">
        {back}
      </Notice>
    );
  }
  return <ForgotForm onSent={() => setSent(true)} />;
}

function ForgotForm({ onSent }: { onSent: () => void }) {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { email: emailRef }, statusRef);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!ForgotBody.safeParse({ email }).success) {
      setError({ field: "email", text: WORDS.badEmail });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await forgotPassword(email);
      outcomeReplacesControl();
      onSent();
    } catch (err) {
      setBusy(false);
      if (!(err instanceof ApiError)) setError({ field: null, text: commonWords(err) });
      else if (err.code === "rate_limited") setError({ field: null, text: signUpSlowedWords(err.detail.limit, err.retryAfter) });
      else if (err.code === "invalid_body") setError({ field: "email", text: WORDS.badEmail });
      else setError({ field: null, text: commonWords(err) });
    }
  }

  return (
    <section aria-labelledby="forgot-title" style={card()}>
      <h1 id="forgot-title" style={pageHeading}>
        {TITLE}
      </h1>
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(4) }}>
        <TextField id="email" label="Email" autoComplete="email" {...emailInput} value={email} onChange={(e) => setEmail(e.target.value)} error={error} inputRef={emailRef} />
        <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
        <div style={{ display: "flex", flexWrap: "wrap", gap: space(2), alignItems: "center" }}>
          <Button kind="primary" type="submit" aria-busy={busy || undefined}>
            Send reset link
          </Button>
          <Link href="/signin" style={linkTarget}>
            Back to Sign in
          </Link>
        </div>
      </form>
    </section>
  );
}
