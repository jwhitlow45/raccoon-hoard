import { useRef, useState, type FormEvent } from "react";
import { FinishSignUpBody, type Account, type LinkInfo, type ServerConfig } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { Foot } from "../components/Foot.tsx";
import { breaksAnywhere, card, linkAlone, linkTarget, NewPasswordField, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { Notice, NoticeActions, SignedInAlready } from "../components/Notice.tsx";
import { openAfterPress } from "../components/openAfterPress.ts";
import { TryAgain } from "../components/TryAgain.tsx";
import { commonWords, fullAtSignUpWords, passwordWords, PASSWORD_REASONS, signUpSlowedWords, signUpToJoinWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, finishSignUp } from "../lib/api.ts";
import { INVITE_WORDS, joinSlowedWords } from "../lib/inviteWords.ts";
import { forgetLinkSecret, linkSecret, linkStillOpen } from "../lib/linkFragment.ts";
import { signedIn, signInTicket } from "../lib/session.ts";
import { leading, space } from "../lib/theme.ts";
import { useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { refused, useLinkCheck, type LinkState } from "../lib/useLinkCheck.ts";

const TITLE = "Finish signing up";

/**
 * Finish signing up, `/welcome#token=` (docs/design/m1-accounts.md,
 * sections 4.2 and 7, Appendix F): the page a sign-up link opens. It
 * checks the link before it asks for anything, shows the address the link
 * proves in a read-only field, so a password manager saves the pair, and
 * makes the account from a display name and a password with **Create
 * account**, which signs this device in. A link asked for from a campaign
 * invite names the campaign above the form, and the account joins it as
 * it is made, so the page then opens the campaign
 * (docs/design/m2-campaigns.md, section 5.3). A link mailed before the
 * server turned passwords off sets none, so the page says so.
 */
export function Welcome({ config, account }: { config: ServerConfig; account: Account | null }) {
  const { state, retry, settle } = useLinkCheck("signup", account === null && config.passwordLogin);
  if (account) return <SignedInAlready title={TITLE} account={account} />;
  if (!config.passwordLogin) {
    return (
      <Notice title={TITLE} text={WORDS.passwordLoginOff}>
        <NoticeActions>
          <Link href="/signin" style={linkAlone}>
            Back to Sign in
          </Link>
        </NoticeActions>
      </Notice>
    );
  }
  return <LinkPage state={state} retry={retry} settle={settle} />;
}

function LinkPage({ state, retry, settle }: { state: LinkState; retry: () => void; settle: (next: LinkState) => void }) {
  switch (state.status) {
    case "checking":
      return <Notice title={TITLE} text={WORDS.checkingLink} waiting />;
    case "failed":
      return (
        <Notice title={TITLE} text={state.text}>
          <TryAgain again={retry} />
        </Notice>
      );
    case "inviteGone":
      return <Notice title={TITLE} text={state.campaign ? INVITE_WORDS.linkGone : WORDS.inviteGone} />;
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
            <Link href="/signup" style={linkAlone}>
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
      const ticket = signInTicket();
      const made = await finishSignUp(body);
      // The answer signed this device in, whatever link is open now.
      signedIn(made.account, ticket);
      if (!linkStillOpen(link)) {
        setBusy(false);
        return;
      }
      forgetLinkSecret();
      openAfterPress(made.campaignId ? `/c/${made.campaignId}` : "/", { replace: true });
    } catch (err) {
      setBusy(false);
      if (!linkStillOpen(link)) return;
      if (err instanceof ApiError && err.code === "invite_gone" && info.campaign) settle({ status: "inviteGone", campaign: true });
      else if (err instanceof ApiError && (err.code === "link_gone" || err.code === "invite_gone")) settle(refused(err, info.invite));
      else setError(info.campaign ? campaignFinishError(err, info.campaign.name) : finishError(err));
    }
  }

  return (
    <section aria-labelledby="welcome-title" style={card()}>
      <h1 id="welcome-title" style={pageHeading}>
        {TITLE}
      </h1>
      {info.campaign && <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{signUpToJoinWords(info.campaign.name)}</p>}
      {/* The field below cannot wrap a long address, so it shows here in full too. */}
      <p style={{ margin: 0, ...breaksAnywhere }}>{info.email}</p>
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(4) }}>
        <TextField id="email" label="Email" type="email" autoComplete="username" readOnly value={info.email} error={error} inputRef={emailRef} />
        <TextField id="displayName" label="Display name" autoComplete="nickname" value={displayName} onChange={(e) => setDisplayName(e.target.value)} error={error} inputRef={nameRef} />
        <NewPasswordField id="password" label="Password" value={password} onChange={setPassword} error={error} inputRef={passwordRef} />
        <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
        <Foot>
          <Button kind="main" type="submit" aria-busy={busy || undefined}>
            Create account
          </Button>
        </Foot>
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

/** The words for a refused finish of a link from a campaign invite: a full campaign and the join limits, then milestone 1's. */
function campaignFinishError(err: unknown, name: string): FormError {
  if (err instanceof ApiError && err.code === "campaign_full") return { field: null, text: fullAtSignUpWords(name, err) };
  if (err instanceof ApiError && err.code === "rate_limited" && (err.detail.limit === "join:ip" || err.detail.limit === "join:campaign")) return { field: null, text: joinSlowedWords(err) };
  return finishError(err);
}
