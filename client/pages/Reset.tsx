import { useRef, useState, type FormEvent } from "react";
import { ResetBody, type Account, type LinkInfo, type ServerConfig } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { Foot } from "../components/Foot.tsx";
import { breaksAnywhere, card, linkAlone, muted, NewPasswordField, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { Notice, NoticeActions, SignedInAlready } from "../components/Notice.tsx";
import { openAfterPress } from "../components/openAfterPress.ts";
import { TryAgain } from "../components/TryAgain.tsx";
import { commonWords, passwordSavedElsewhere, passwordWords, PASSWORD_REASONS, signOutToReset, WORDS } from "../lib/accountWords.ts";
import { ApiError, resetPassword } from "../lib/api.ts";
import { forgetLinkSecret, linkSecret, linkStillOpen, useLinkOutcome, type LinkSecret } from "../lib/linkFragment.ts";
import { sessionGeneration, signedIn, signedOut, signInTicket } from "../lib/session.ts";
import { leaveSignInHint } from "../lib/signInHint.ts";
import { leaveAccountNotice } from "../lib/ssoTrip.ts";
import { canForgot, resetUnlinks, SSO_WORDS } from "../lib/ssoWords.ts";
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
 * (D-261129-24). A device signed in to another account stays signed in,
 * so the page says the password was saved in place, with **Sign out** to
 * go on to Sign in, and leaves nothing for a later Sign in until then.
 *
 * While passwords are off only the owner's link works, and it signs this
 * device in, so one signed in to another account signs out first, and the
 * page goes on to the Account page, whose card links the provider
 * (docs/design/sso.md, section 3.4).
 */
export function Reset({ config, account }: { config: ServerConfig; account: Account | null }) {
  const { state, retry, settle } = useLinkCheck("reset", true);
  // The address whose password this device saved while signed in to another account.
  const [savedFor, setSavedFor] = useLinkOutcome<string>();
  if (savedFor !== null && account && account.email !== savedFor) {
    return (
      <SignedInAlready
        title={TITLE}
        account={account}
        text={passwordSavedElsewhere(savedFor, account)}
        afterSignOut={() => {
          leaveSignInHint({ email: savedFor, notice: WORDS.passwordSaved });
          openAfterPress("/signin", { replace: true });
        }}
      />
    );
  }
  switch (state.status) {
    case "checking":
      return <Notice title={TITLE} text={WORDS.checkingLink} waiting />;
    case "failed":
      return (
        <Notice title={TITLE} text={state.text}>
          <TryAgain again={retry} />
        </Notice>
      );
    case "ok":
      if (!config.passwordLogin && account && account.email !== state.info.email) return <SignedInAlready title={TITLE} account={account} text={signOutToReset(state.info.email, account)} />;
      // Keyed by the link's opening, so a link opened in the tab, the same one again included, gets a form of its own, not one still waiting for the last opening's answer.
      return <ResetForm key={state.opened} token={state.token} info={state.info} provider={config.sso?.name ?? null} account={account} settle={settle} onSavedElsewhere={setSavedFor} />;
    default:
      if (!canForgot(config)) return <Notice title={TITLE} text={`${WORDS.resetLinkGone} ${SSO_WORDS.askForReset}`} />;
      return (
        <Notice title={TITLE} text={WORDS.resetLinkGone}>
          <NoticeActions>
            <Link href="/forgot" style={linkAlone}>
              Send a new link
            </Link>
          </NoticeActions>
        </Notice>
      );
  }
}

function ResetForm({
  token,
  info,
  provider,
  account,
  settle,
  onSavedElsewhere,
}: {
  token: string;
  info: LinkInfo;
  provider: string | null;
  account: Account | null;
  settle: (next: LinkState) => void;
  onSavedElsewhere: (email: string, from: LinkSecret | null) => void;
}) {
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
    const link = linkSecret();
    const ticket = signInTicket();
    try {
      const now = await resetPassword(token, password);
      if (now !== null) {
        // The answer signed this device in, whatever link is open now.
        signedIn(now, ticket);
        if (!linkStillOpen(link)) {
          setBusy(false);
          return;
        }
        forgetLinkSecret();
        outcomeReplacesControl();
        leaveAccountNotice({ card: "sso", outcome: "back" });
        openAfterPress("/account", { replace: true, line: "sso" });
        return;
      }
      // Every session of the account ended, this device's too when it was
      // signed in to it, whether or not another link has opened since.
      if (account?.email === info.email) signedOut(since);
      if (!linkStillOpen(link)) {
        setBusy(false);
        return;
      }
      if (account && account.email !== info.email) {
        // This device stays signed in to its own account, so Sign in would send it straight Home.
        onSavedElsewhere(info.email, link);
        forgetLinkSecret();
        outcomeReplacesControl();
        return;
      }
      forgetLinkSecret();
      leaveSignInHint({ email: info.email, notice: WORDS.passwordSaved });
      // Sign in's words say the password was saved, in place of this form.
      outcomeReplacesControl();
      openAfterPress("/signin", { replace: true });
    } catch (err) {
      setBusy(false);
      if (!linkStillOpen(link)) return;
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
      {/* The field below cannot wrap a long address, so it shows here in full too. */}
      <p style={{ margin: 0, ...breaksAnywhere }}>{info.email}</p>
      {info.linked && provider !== null && <p style={{ ...muted, ...breaksAnywhere }}>{resetUnlinks(provider)}</p>}
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(4) }}>
        <TextField id="email" label="Email" type="email" autoComplete="username" readOnly value={info.email} />
        <NewPasswordField id="password" label="New password" value={password} onChange={setPassword} error={error} inputRef={passwordRef} />
        <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
        <Foot>
          <Button kind="main" type="submit" aria-busy={busy || undefined}>
            Save password
          </Button>
        </Foot>
      </form>
    </section>
  );
}
