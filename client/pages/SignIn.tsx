import { useEffect, useRef, useState, type FormEvent } from "react";
import { SignInBody, type ServerConfig } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { card, emailInput, linkTarget, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { commonWords, PASSWORD_REASONS, slowedWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, signIn } from "../lib/api.ts";
import { navigate } from "../lib/navigation.ts";
import { useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { signedIn } from "../lib/session.ts";
import { clearSignInHint, signInHint } from "../lib/signInHint.ts";
import { space } from "../lib/theme.ts";

/**
 * Sign in (docs/design/m1-accounts.md, section 7 and Appendix F). Every
 * path a signed-out device opens shows this, and once signed in the app
 * returns to that path, which lib/router.ts has already made a path on
 * this origin. After a reset it opens with the address filled in and says
 * the password was saved (D-261129-24). It links to Forgot password, and
 * to Sign up when sign-up is open.
 */
export function SignIn({ next, config }: { next: string; config: ServerConfig }) {
  // Read in the first render and dropped after it, so a later visit starts plain.
  const [hint] = useState(signInHint);
  useEffect(clearSignInHint, []);
  const [email, setEmail] = useState(hint?.email ?? "");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { email: emailRef, password: passwordRef }, statusRef);
  // After a reset, the words saying the password was saved.
  useOutcomeFocus(statusRef, hint !== null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const checked = SignInBody.safeParse({ email, password });
    if (!checked.success) {
      setError(checked.error.issues[0]?.path[0] === "email" ? { field: "email", text: WORDS.badEmail } : { field: "password", text: password === "" ? WORDS.noPassword : PASSWORD_REASONS.too_long });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      signedIn(await signIn({ email, password }));
      navigate(next, { replace: true });
    } catch (err) {
      setBusy(false);
      setError(signInError(err));
    }
  }

  return (
    <section aria-labelledby="sign-in-title" style={card()}>
      <h1 id="sign-in-title" style={pageHeading}>
        Sign in
      </h1>
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(4) }}>
        <TextField id="email" label="Email" autoComplete="email" {...emailInput} value={email} onChange={(e) => setEmail(e.target.value)} error={error} inputRef={emailRef} />
        <TextField id="password" label="Password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={error} inputRef={passwordRef} />
        <StatusLine message={error?.text ?? hint?.notice ?? null} drawn={error ? error.field === null : hint !== null} tone={error ? "error" : "info"} statusRef={statusRef} />
        <Button kind="primary" type="submit" aria-busy={busy || undefined} style={{ alignSelf: "flex-start" }}>
          Sign in
        </Button>
      </form>
      <div style={{ display: "flex", flexWrap: "wrap", columnGap: space(4), alignItems: "center" }}>
        <Link href="/forgot" style={linkTarget}>
          Forgot password?
        </Link>
        {config.signup === "open" && (
          <Link href="/signup" style={linkTarget}>
            Sign up
          </Link>
        )}
      </div>
    </section>
  );
}

function signInError(err: unknown): FormError {
  if (!(err instanceof ApiError)) return { field: null, text: commonWords(err) };
  switch (err.code) {
    case "wrong_sign_in":
      return { field: "password", text: WORDS.wrongSignIn };
    case "rate_limited":
      return { field: null, text: slowedWords(err.retryAfter) };
    case "invalid_body":
      return err.detail.field === "email" ? { field: "email", text: WORDS.badEmail } : { field: "password", text: PASSWORD_REASONS.too_long };
    default:
      return { field: null, text: commonWords(err) };
  }
}
