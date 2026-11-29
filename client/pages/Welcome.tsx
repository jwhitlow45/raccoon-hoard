import { useRef, useState, type FormEvent } from "react";
import { FinishSignUpBody, type Account, type LinkInfo } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { breaksAnywhere, card, linkTarget, NewPasswordField, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { Notice, NoticeActions, SignedInAlready } from "../components/Notice.tsx";
import { commonWords, passwordWords, PASSWORD_REASONS, signUpSlowedWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, finishSignUp } from "../lib/api.ts";
import { forgetLinkSecret, linkSecret, linkStillOpen } from "../lib/linkFragment.ts";
import { navigate } from "../lib/navigation.ts";
import { signedIn } from "../lib/session.ts";
import { space } from "../lib/theme.ts";
import { useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { refused, useLinkCheck, type LinkState } from "../lib/useLinkCheck.ts";

const TITLE = "Finish signing up";

/**
 * Finish signing up, `/welcome#token=` (docs/design/m1-accounts.md,
 * sections 4.2 and 7, Appendix F): the page a sign-up link opens. It
 * checks the link before it asks for anything, shows the address the link
 * proves in a read-only field, so a password manager saves the pair, and
 * makes the account from a display name and a password with **Create
 * account**, which signs this device in.
 */
export function Welcome({ account }: { account: Account | null }) {
  const { state, retry, settle } = useLinkCheck("signup", account === null);
  if (account) return <SignedInAlready title={TITLE} account={account} />;
  return <LinkPage state={state} retry={retry} settle={settle} />;
}

function LinkPage({ state, retry, settle }: { state: LinkState; retry: () => void; settle: (next: LinkState) => void }) {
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
    case "inviteGone":
      return <Notice title={TITLE} text={WORDS.inviteGone} />;
    case "ok":
      // Keyed by the link's opening, so a link opened in the tab, the same one again included, gets a form of its own, not one still waiting for the last opening's answer.
      return <FinishForm key={state.opened} token={state.token} info={state.info} settle={settle} />;
    case "none":
    case "gone":
      // A link known to carry an invite cannot start again without one.
      return state.status === "gone" && state.invite ? (
        <Notice title={TITLE} text={`${WORDS.signupLinkGone} ${WORDS.askInviter}`} />
      ) : (
        <Notice title={TITLE} text={WORDS.signupLinkGone}>
          <NoticeActions>
            <Link href="/signup" style={linkTarget}>
              Start again
            </Link>
          </NoticeActions>
        </Notice>
      );
  }
}

function FinishForm({ token, info, settle }: { token: string; info: LinkInfo; settle: (next: LinkState) => void }) {
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { email: emailRef, displayName: nameRef, password: passwordRef }, statusRef);
  useOutcomeFocus(nameRef);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const body = { token, displayName, password };
    const checked = FinishSignUpBody.safeParse(body);
    if (!checked.success) {
      setError(fieldError(String(checked.error.issues[0]?.path[0] ?? "")));
      return;
    }
    setBusy(true);
    setError(null);
    const link = linkSecret();
    try {
      const made = await finishSignUp(body);
      // The answer signed this device in, whatever link is open now.
      signedIn(made);
      if (!linkStillOpen(link)) {
        setBusy(false);
        return;
      }
      forgetLinkSecret();
      navigate("/", { replace: true });
    } catch (err) {
      setBusy(false);
      if (!linkStillOpen(link)) return;
      if (err instanceof ApiError && (err.code === "link_gone" || err.code === "invite_gone")) settle(refused(err, info.invite));
      else setError(finishError(err));
    }
  }

  return (
    <section aria-labelledby="welcome-title" style={card()}>
      <h1 id="welcome-title" style={pageHeading}>
        {TITLE}
      </h1>
      {/* The field below cannot wrap a long address, so it shows here in full too. */}
      <p style={{ margin: 0, ...breaksAnywhere }}>{info.email}</p>
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(4) }}>
        <TextField id="email" label="Email" type="email" autoComplete="username" readOnly value={info.email} error={error} inputRef={emailRef} />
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

function fieldError(field: string): FormError {
  if (field === "displayName") return { field, text: WORDS.badName };
  return { field: "password", text: PASSWORD_REASONS.too_long };
}

function finishError(err: unknown): FormError {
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
      return { field: null, text: signUpSlowedWords(err.detail.limit, err.retryAfter) };
    case "signup_closed":
      return { field: null, text: WORDS.closed };
    case "invalid_body":
      return fieldError(String(err.detail.field ?? ""));
    default:
      return { field: null, text: commonWords(err) };
  }
}
