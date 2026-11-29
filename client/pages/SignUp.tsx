import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { InviteSignUpBody, type Account, type ServerConfig } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { breaksAnywhere, card, emailInput, linkTarget, muted, NewPasswordField, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { commonWords, passwordWords, PASSWORD_REASONS, slowedWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, inviteWorks, signOut, signUpWithInvite } from "../lib/api.ts";
import { forgetLinkSecret, useLinkSecret } from "../lib/linkFragment.ts";
import { navigate } from "../lib/navigation.ts";
import { setAccount } from "../lib/session.ts";
import { space } from "../lib/theme.ts";

/**
 * Sign up (docs/design/m1-accounts.md, sections 4.2 and 7, Appendix F).
 * On a server without email it takes an invite link, `/signup#invite=`,
 * whose token main.tsx has already taken out of the address bar, checks
 * the invite before it asks for anything, and makes the account and signs
 * in from one form. A device that is signed in is told who it is, and to
 * sign out to make another account.
 */
export function SignUp({ config, account }: { config: ServerConfig; account: Account | null }) {
  const secret = useLinkSecret();
  const invite = secret?.kind === "invite" ? secret.token : null;
  // null while the check runs, then whether the invite works.
  const [works, setWorks] = useState<boolean | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (invite === null || account) return;
    let current = true;
    setWorks(null);
    setCheckFailed(false);
    inviteWorks(invite).then(
      (ok) => current && setWorks(ok),
      () => current && setCheckFailed(true),
    );
    return () => {
      current = false;
    };
  }, [invite, account, attempt]);

  if (account) return <SignedInAlready account={account} />;
  if (invite === null) return <Notice title="Sign up" text={config.signup === "closed" ? WORDS.closed : WORDS.needsInvite} />;
  if (checkFailed) {
    return (
      <Notice title="Sign up" text={WORDS.network}>
        <Button onClick={() => setAttempt((n) => n + 1)} style={{ alignSelf: "flex-start" }}>
          Try again
        </Button>
      </Notice>
    );
  }
  if (works === false) return <Notice title="Sign up" text={WORDS.inviteGone} />;
  if (works === null) return <Notice title="Sign up" text="Checking your invite…" />;
  return <InviteForm invite={invite} onGone={() => setWorks(false)} />;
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
      setAccount(made);
      navigate("/", { replace: true });
    } catch (err) {
      setBusy(false);
      if (err instanceof ApiError && err.code === "invite_gone") onGone();
      else setError(signUpError(err));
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
  if (!(err instanceof ApiError)) return { field: null, text: WORDS.network };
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

function Notice({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
  return (
    <section aria-labelledby="notice-title" style={card()}>
      <h1 id="notice-title" style={pageHeading}>
        {title}
      </h1>
      <p role="status" style={{ ...muted, ...breaksAnywhere }}>
        {text}
      </p>
      {children}
    </section>
  );
}

function SignedInAlready({ account }: { account: Account }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <Notice title="Sign up" text={`You're signed in as ${account.displayName} (${account.email}). To make another account, sign out first.`}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: space(2), alignItems: "center" }}>
        <Button
          aria-busy={busy || undefined}
          onClick={async () => {
            if (busy) return;
            setBusy(true);
            try {
              await signOut();
              setAccount(null);
            } catch (err) {
              setFailed(err instanceof ApiError ? commonWords(err) : WORDS.network);
            } finally {
              setBusy(false);
            }
          }}
        >
          Sign out
        </Button>
        <Link href="/" style={linkTarget}>
          Back to Home
        </Link>
      </div>
      {failed && <StatusLine message={failed} drawn />}
    </Notice>
  );
}
