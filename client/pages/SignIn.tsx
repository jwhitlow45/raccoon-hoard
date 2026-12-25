import { useEffect, useRef, useState, type FormEvent } from "react";
import { SignInBody, type ServerConfig } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { Foot } from "../components/Foot.tsx";
import { card, emailInput, type FormError, linkTarget, linkTargetPull, muted, pageHeading, StatusLine, TextField, useFocusOnError } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { openAfterPress } from "../components/openAfterPress.ts";
import { SignInWithProvider } from "../components/SsoButton.tsx";
import { useTurnstile } from "../components/Turnstile.tsx";
import { commonWords, PASSWORD_REASONS, slowedWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, signIn } from "../lib/api.ts";
import { checkRefusal, checkSend } from "../lib/challenge.ts";
import { useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { signInPath } from "../lib/router.ts";
import { signedIn, signInTicket } from "../lib/session.ts";
import { clearSignInHint, signInHint } from "../lib/signInHint.ts";
import { color, space } from "../lib/theme.ts";
import { DOING } from "../lib/working.ts";

/**
 * Sign in (docs/design/m1-accounts.md, section 7 and Appendix F). Every
 * path a signed-out device opens shows this, and once signed in the app
 * returns to that path, which lib/router.ts has already made a path on
 * this origin. After a reset it opens with the address filled in and says
 * the password was saved (D-261129-24). It links to Forgot password, and
 * to Sign up when sign-up is open.
 *
 * When the server asks for the Turnstile check for the typed address
 * (section 4.3, step 3), the page shows it, says why and sends the sign-in
 * again once the check gives a token (lib/challenge.ts).
 *
 * On a server with single sign-on **Sign in with {name}** stands above the
 * form, or alone while passwords are off (docs/design/sso.md, section 9).
 */
export function SignIn({ next, config }: { next: string; config: ServerConfig }) {
  if (config.passwordLogin || config.sso === null) return <PasswordSignIn next={next} config={config} />;
  return <ProviderSignIn next={next} config={config} sso={config.sso} />;
}

function ProviderSignIn({ next, config, sso }: { next: string; config: ServerConfig; sso: NonNullable<ServerConfig["sso"]> }) {
  const [hint] = useState(signInHint);
  useEffect(clearSignInHint, []);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useOutcomeFocus(statusRef, hint !== null);
  return (
    <section aria-labelledby="sign-in-title" style={card()}>
      <h1 id="sign-in-title" style={pageHeading}>
        Sign in
      </h1>
      <StatusLine message={hint?.notice ?? null} drawn={hint !== null} tone="info" statusRef={statusRef} />
      <SignInWithProvider config={config} sso={sso} from={signInPath(next)} next={next} />
    </section>
  );
}

function PasswordSignIn({ next, config }: { next: string; config: ServerConfig }) {
  // Read in the first render and dropped after it, so a later visit starts plain.
  const [hint] = useState(signInHint);
  useEffect(clearSignInHint, []);
  const [email, setEmail] = useState(hint?.email ?? "");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  // Set once the server asks for the check. It stays: the address keeps
  // asking for as long as the failures keep coming.
  const [challenged, setChallenged] = useState(false);
  // Moves focus to the check's words each time the server asks again.
  const [asked, setAsked] = useState(0);
  // Sign in was pressed, or the server asked, while the check had no
  // token, so the sign-in goes out as soon as one arrives.
  const [waiting, setWaiting] = useState(false);
  const checkRef = useRef<HTMLParagraphElement>(null);
  const turnstile = useTurnstile(config.turnstileSiteKey, checkRef);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { email: emailRef, password: passwordRef }, statusRef);
  // After a reset, the words saying the password was saved.
  useOutcomeFocus(statusRef, hint !== null);
  useEffect(() => {
    if (asked > 0) checkRef.current?.focus();
  }, [asked]);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const checked = SignInBody.safeParse({ email, password });
    if (!checked.success) {
      setWaiting(false);
      setError(checked.error.issues[0]?.path[0] === "email" ? { field: "email", text: WORDS.badEmail } : { field: "password", text: password === "" ? WORDS.noPassword : PASSWORD_REASONS.too_long });
      return;
    }
    go();
  }

  function go() {
    const action = checkSend(challenged, turnstile);
    setWaiting(false);
    if (action.kind === "send") void send(action.turnstileToken);
    else if (action.kind === "wait") {
      setError(null);
      setWaiting(true);
    } else setError({ field: null, text: WORDS.checkUnavailable });
  }

  async function send(turnstileToken: string | undefined) {
    setBusy(true);
    setError(null);
    try {
      // The ticket goes with the request, so an answer another tab's sign-in or sign-out overtook is dropped (docs/design/m3-pages.md, section 5.6).
      const ticket = signInTicket();
      signedIn(await signIn({ email, password, ...(turnstileToken ? { turnstileToken } : {}) }), ticket);
      openAfterPress(next, { replace: true, line: hint?.line });
    } catch (err) {
      setBusy(false);
      const refusal = checkRefusal(err);
      if (refusal) {
        setChallenged(true);
        setWaiting(refusal.resend);
        if (refusal.error) setError({ field: null, text: refusal.error });
        else setAsked((n) => n + 1);
      } else setError(signInError(err));
    } finally {
      // A token works once, so every answer gets a fresh check.
      if (turnstileToken) turnstile.reset();
    }
  }

  // A check that cannot load says so at once, rather than at the next
  // press, and Try again, which draws a fresh check, takes the words away.
  useEffect(() => {
    if (!challenged) return;
    if (turnstile.failed) setError({ field: null, text: WORDS.checkUnavailable });
    else setError((shown) => (shown?.text === WORDS.checkUnavailable ? null : shown));
  }, [turnstile.failed]);

  // The check usually solves itself within a second or two, so the person
  // does not press Sign in a second time. It also settles a wait that can
  // never end, when the check could not load or the page has no site key.
  useEffect(() => {
    if (waiting && !busy && checkSend(challenged, turnstile).kind !== "wait") go();
  }, [waiting, busy, challenged, turnstile.token, turnstile.failed, turnstile.required]);

  return (
    <section aria-labelledby="sign-in-title" style={card()}>
      <h1 id="sign-in-title" style={pageHeading}>
        Sign in
      </h1>
      {config.sso !== null && <SignInWithProvider config={config} sso={config.sso} from={signInPath(next)} next={next} />}
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(4) }}>
        <TextField id="email" label="Email" autoComplete="email" {...emailInput} value={email} onChange={(e) => setEmail(e.target.value)} error={error} inputRef={emailRef} />
        <TextField id="password" label="Password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={error} inputRef={passwordRef} />
        {challenged && (
          <div style={{ display: "flex", flexDirection: "column", gap: space(2), minWidth: 0 }}>
            <p ref={checkRef} role="status" tabIndex={-1} style={{ ...muted, color: color.text, outline: "none" }}>
              {WORDS.checkSignIn}
            </p>
            {turnstile.widget}
          </div>
        )}
        <StatusLine message={error?.text ?? hint?.notice ?? null} drawn={error ? error.field === null : hint !== null} tone={error ? "error" : "info"} statusRef={statusRef} />
        {/* It refuses every tap while the check is out, and a check that fails ends the wait, in the effect on `turnstile.failed` above, so nobody gets stuck. */}
        <Foot>
          <Button kind="main" type="submit" aria-busy={busy || waiting || undefined} doing={busy ? DOING.signIn : undefined}>
            Sign in
          </Button>
        </Foot>
      </form>
      <div style={{ display: "flex", flexWrap: "wrap", columnGap: space(4), alignItems: "center", marginBlock: linkTargetPull }}>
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
