import { useEffect, useRef, useState, type FormEvent } from "react";
import { InviteSignUpBody, SignUpBody, type Account, type ServerConfig } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { card, emailInput, linkTarget, NewPasswordField, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { Notice, SignedInAlready } from "../components/Notice.tsx";
import { commonWords, passwordWords, PASSWORD_REASONS, signUpSent, signUpSlowedWords, slowedWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, inviteWorks, signUpByEmail, signUpWithInvite } from "../lib/api.ts";
import { forgetLinkSecret, useLinkSecret } from "../lib/linkFragment.ts";
import { navigate } from "../lib/navigation.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { signedIn } from "../lib/session.ts";
import { space } from "../lib/theme.ts";

/**
 * Sign up (docs/design/m1-accounts.md, sections 4.2 and 7, Appendix F).
 * An invite link, `/signup#invite=`, whose token main.tsx has already
 * taken out of the address bar, is checked before the page asks for
 * anything. On a server with email the page asks for the address alone
 * and **Send sign-up link** mails the link that makes the account
 * (D-261129-12), from an invite or, when sign-up is open, without one. On
 * a server without email it takes an invite only, and makes the account
 * and signs in from one form. A device that is signed in is told who it
 * is, and to sign out to make another account.
 */
export function SignUp({ config, account }: { config: ServerConfig; account: Account | null }) {
  const secret = useLinkSecret();
  const invite = secret?.kind === "invite" ? secret.token : null;
  // null while the check runs, then whether the invite works.
  const [works, setWorks] = useState<boolean | null>(null);
  // Why the check failed, or null while it has not.
  const [checkFailed, setCheckFailed] = useState<{ error: unknown } | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Kept here, since sending drops the invite, which would show the page without one.
  const [sentTo, setSentTo] = useState<string | null>(null);

  useEffect(() => {
    if (invite === null || account) return;
    let current = true;
    setWorks(null);
    setCheckFailed(null);
    inviteWorks(invite).then(
      (ok) => current && setWorks(ok),
      (error: unknown) => current && setCheckFailed({ error }),
    );
    return () => {
      current = false;
    };
  }, [invite, account, attempt]);

  if (account) return <SignedInAlready title="Sign up" account={account} />;
  if (sentTo !== null) return <Notice title="Sign up" text={signUpSent(sentTo)} tone="info" />;
  if (invite === null) {
    if (config.email && config.signup === "open") return <EmailForm invite={null} onGone={() => setWorks(false)} onSent={setSentTo} />;
    return <Notice title="Sign up" text={config.signup === "closed" ? WORDS.closed : WORDS.needsInvite} />;
  }
  if (checkFailed) {
    return (
      <Notice title="Sign up" text={commonWords(checkFailed.error)}>
        <Button
          onClick={() => {
            outcomeReplacesControl();
            setAttempt((n) => n + 1);
          }}
          style={{ alignSelf: "flex-start" }}
        >
          Try again
        </Button>
      </Notice>
    );
  }
  if (works === false) return <Notice title="Sign up" text={WORDS.inviteGone} />;
  if (works === null) return <Notice title="Sign up" text="Checking your invite…" waiting />;
  if (config.email) return <EmailForm invite={invite} onGone={() => setWorks(false)} onSent={setSentTo} />;
  return <InviteForm invite={invite} onGone={() => setWorks(false)} />;
}

/**
 * Sign-up on a server with email: the address alone. The answer is the
 * same whether or not the address has an account, so the page says the
 * same too, and the email says the rest.
 */
function EmailForm({ invite, onGone, onSent }: { invite: string | null; onGone: () => void; onSent: (email: string) => void }) {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { email: emailRef }, statusRef);
  useOutcomeFocus(emailRef);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const body = invite === null ? { email } : { email, invite };
    const checked = SignUpBody.safeParse(body);
    if (!checked.success) {
      setError({ field: "email", text: WORDS.badEmail });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await signUpByEmail(body);
      outcomeReplacesControl();
      onSent(checked.data.email);
      forgetLinkSecret();
    } catch (err) {
      setBusy(false);
      if (err instanceof ApiError && err.code === "invite_gone") {
        outcomeReplacesControl();
        onGone();
      } else setError(emailError(err));
    }
  }

  return (
    <section aria-labelledby="sign-up-title" style={card()}>
      <h1 id="sign-up-title" style={pageHeading}>
        Sign up
      </h1>
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(4) }}>
        <TextField id="email" label="Email" autoComplete="email" {...emailInput} value={email} onChange={(e) => setEmail(e.target.value)} error={error} inputRef={emailRef} />
        <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
        <Button kind="primary" type="submit" aria-busy={busy || undefined} style={{ alignSelf: "flex-start" }}>
          Send sign-up link
        </Button>
      </form>
    </section>
  );
}

function emailError(err: unknown): FormError {
  if (!(err instanceof ApiError)) return { field: null, text: commonWords(err) };
  switch (err.code) {
    case "signup_closed":
      return { field: null, text: WORDS.closed };
    case "rate_limited":
      return { field: null, text: signUpSlowedWords(err.detail.limit, err.retryAfter) };
    case "invalid_body":
      return { field: "email", text: WORDS.badEmail };
    default:
      return { field: null, text: commonWords(err) };
  }
}

function InviteForm({ invite, onGone }: { invite: string; onGone: () => void }) {
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { email: emailRef, displayName: nameRef, password: passwordRef }, statusRef);
  useOutcomeFocus(emailRef);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const body = { invite, email, displayName, password };
    const checked = InviteSignUpBody.safeParse(body);
    if (!checked.success) {
      setError(fieldError(String(checked.error.issues[0]?.path[0] ?? "")));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const made = await signUpWithInvite(body);
      forgetLinkSecret();
      signedIn(made);
      navigate("/", { replace: true });
    } catch (err) {
      setBusy(false);
      if (err instanceof ApiError && err.code === "invite_gone") {
        outcomeReplacesControl();
        onGone();
      } else setError(signUpError(err));
    }
  }

  return (
    <section aria-labelledby="sign-up-title" style={card()}>
      <h1 id="sign-up-title" style={pageHeading}>
        Sign up
      </h1>
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(4) }}>
        <TextField id="email" label="Email" autoComplete="email" {...emailInput} value={email} onChange={(e) => setEmail(e.target.value)} error={error} inputRef={emailRef} />
        <TextField id="displayName" label="Display name" autoComplete="nickname" value={displayName} onChange={(e) => setDisplayName(e.target.value)} error={error} inputRef={nameRef} />
        <NewPasswordField id="password" label="Password" value={password} onChange={setPassword} error={error} inputRef={passwordRef} />
        <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
        <Button kind="primary" type="submit" aria-busy={busy || undefined} style={{ alignSelf: "flex-start" }}>
          Create account
        </Button>
      </form>
    </section>
  );
}

/** A field the body's own check refused, before anything was sent or as the server named it. */
function fieldError(field: string): FormError {
  if (field === "email") return { field, text: WORDS.badEmail };
  if (field === "displayName") return { field, text: WORDS.badName };
  return { field: "password", text: PASSWORD_REASONS.too_long };
}

function signUpError(err: unknown): FormError {
  if (!(err instanceof ApiError)) return { field: null, text: commonWords(err) };
  switch (err.code) {
    case "email_taken":
      return {
        field: "email",
        text: WORDS.emailTaken,
        action: (
          <Link href="/signin" style={linkTarget}>
            Sign in
          </Link>
        ),
      };
    case "password_rejected":
      return { field: "password", text: passwordWords(err.detail.reason) };
    case "rate_limited":
      return { field: null, text: slowedWords(err.retryAfter) };
    case "invalid_body":
      return fieldError(String(err.detail.field ?? ""));
    default:
      return { field: null, text: commonWords(err) };
  }
}
