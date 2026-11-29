import { useRef, useState, type FormEvent } from "react";
import { SignInBody } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { card, emailInput, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { commonWords, PASSWORD_REASONS, slowedWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, signIn } from "../lib/api.ts";
import { navigate } from "../lib/navigation.ts";
import { setAccount } from "../lib/session.ts";
import { space } from "../lib/theme.ts";

/**
 * Sign in (docs/design/m1-accounts.md, section 7 and Appendix F). Every
 * path a signed-out device opens shows this, and once signed in the app
 * returns to that path, which lib/router.ts has already made a path on
 * this origin.
 */
export function SignIn({ next }: { next: string }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { email: emailRef, password: passwordRef }, statusRef);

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
      setAccount(await signIn({ email, password }));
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
        <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
        <Button kind="primary" type="submit" aria-busy={busy || undefined} style={{ alignSelf: "flex-start" }}>
          Sign in
        </Button>
      </form>
    </section>
  );
}

function signInError(err: unknown): FormError {
  if (!(err instanceof ApiError)) return { field: null, text: WORDS.network };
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
