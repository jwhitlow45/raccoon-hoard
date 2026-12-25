import { useEffect, useRef, useState, type FormEvent } from "react";
import { InviteSignUpBody, SignUpBody, type Account, type ServerConfig } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { Foot } from "../components/Foot.tsx";
import { breaksAnywhere, card, emailInput, linkAlone, linkTarget, muted, NewPasswordField, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { Notice, NoticeActions, SignedInAlready } from "../components/Notice.tsx";
import { openAfterPress } from "../components/openAfterPress.ts";
import { SignInWithProvider } from "../components/SsoButton.tsx";
import { TryAgain } from "../components/TryAgain.tsx";
import { useTurnstile } from "../components/Turnstile.tsx";
import { signsUpByAddress } from "../lib/ssoWords.ts";
import { commonWords, fullAtSignUpWords, passwordWords, PASSWORD_REASONS, signUpSent, signUpSlowedWords, signUpToJoinWords, slowedWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, inviteWorks, signUpByEmail, signUpWithInvite } from "../lib/api.ts";
import { checkRefusal, checkSend } from "../lib/challenge.ts";
import { dropHeldInvite, heldInvite, inviteFields, stillHeld, type HeldInvite } from "../lib/heldInvite.ts";
import { INVITE_WORDS, joinSlowedWords } from "../lib/inviteWords.ts";
import { forgetLinkSecret, linkSecret, linkStillOpen, useLinkOutcome, useLinkSecret, type LinkSecret } from "../lib/linkFragment.ts";
import { navigate } from "../lib/navigation.ts";
import { hasFocus, outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { signInPath } from "../lib/router.ts";
import { signedIn, signInTicket } from "../lib/session.ts";
import { color, leading, space } from "../lib/theme.ts";

/**
 * Sign up (docs/design/m1-accounts.md, sections 4.2 and 7, Appendix F).
 * An invite link, `/signup#invite=`, whose token main.tsx has already
 * taken out of the address bar, is checked before the page asks for
 * anything. On a server with email the page asks for the address alone
 * and **Send sign-up link** mails the link that makes the account
 * (D-261129-12), from an invite or, when sign-up is open, without one. On
 * a server without email it takes an invite only, and makes the account
 * and signs in from one form. A device that is signed in is told who it
 * is, and to sign out to make another account. Open sign-up without an
 * invite shows the Turnstile check when the server has it (section 6).
 *
 * **Sign up to join** on Join opens it with the campaign invite whose
 * preview Join showed (docs/design/m2-campaigns.md, section 5.3), held in
 * lib/heldInvite.ts, never read as a sign-up invite: the page names the
 * campaign, and the account joins it as it is made. A campaign invite link
 * that reaches it without a preview goes back to Join, which checks it.
 *
 * On a server with single sign-on **Sign in with {name}** stands above
 * each form, for whoever holds an invite or needs none, and takes the
 * invite along. While passwords are off it is all the page has
 * (docs/design/sso.md, section 9).
 */
export function SignUp({ config, account }: { config: ServerConfig; account: Account | null }) {
  const secret = useLinkSecret();
  const invite = secret?.kind === "invite" ? secret.token : null;
  // Which opening of the invite's link this is: the same invite opened again is checked again and gets a fresh form.
  const opened = secret?.kind === "invite" ? secret.opened : null;
  // null while the check runs, then whether the invite works.
  const [works, setWorks] = useState<boolean | null>(null);
  // Why the check failed, or null while it has not.
  const [checkFailed, setCheckFailed] = useState<{ error: unknown } | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Whether the next check is one that nobody pressed for.
  const byItself = useRef(false);
  const tryAgain = useRef<HTMLButtonElement>(null);
  // Kept here, since sending drops the invite, which would show the page without one.
  const [sentTo, setSentTo] = useLinkOutcome<string>();
  // A campaign invite the server says no longer works, kept here for the same reason, since the page then drops it.
  const [inviteGone, setInviteGone] = useLinkOutcome<true>();
  // Read each render: a link opened in the tab re-renders through `secret` and can replace it.
  const joining = heldInvite();
  const unchecked = joining === null && secret?.kind === "campaign_invite";

  useEffect(() => {
    if (unchecked && !account) navigate("/join", { replace: true });
  }, [unchecked, account]);

  useEffect(() => {
    if (invite === null || account) return;
    let current = true;
    // That one leaves why the last check failed on the page until its answer.
    if (!byItself.current) {
      setWorks(null);
      setCheckFailed(null);
    }
    byItself.current = false;
    inviteWorks(invite).then(
      (ok) => {
        if (!current) return;
        if (hasFocus(tryAgain)) outcomeReplacesControl();
        setWorks(ok);
        setCheckFailed(null);
      },
      (error: unknown) => current && setCheckFailed({ error }),
    );
    return () => {
      current = false;
    };
  }, [invite, opened, account, attempt]);

  if (account) return <SignedInAlready title="Sign up" account={account} />;
  if (sentTo !== null) return <Notice title="Sign up" text={signUpSent(sentTo)} tone="info" />;
  if (inviteGone !== null) return <Notice title="Sign up" text={INVITE_WORDS.linkGone} />;
  if (joining) return <CampaignSignUp key={joining.key} config={config} joining={joining} onSent={setSentTo} onGone={(from) => setInviteGone(true, from)} />;
  if (unchecked) return <Notice title="Sign up" text={INVITE_WORDS.checking} waiting />;
  if (invite === null) {
    if (signsUpByAddress(config)) return <EmailForm invite={null} config={config} siteKey={config.turnstileSiteKey} onGone={() => setWorks(false)} onSent={setSentTo} />;
    if (config.sso?.newAccounts) return <ProviderSignUp config={config} next="/" />;
    return <Notice title="Sign up" text={config.signup === "closed" ? WORDS.closed : WORDS.needsInvite} />;
  }
  if (checkFailed) {
    return (
      <Notice title="Sign up" text={commonWords(checkFailed.error)}>
        <TryAgain
          ref={tryAgain}
          error={checkFailed.error}
          again={(nobodyPressed) => {
            byItself.current = nobodyPressed;
            if (!nobodyPressed) outcomeReplacesControl();
            setAttempt((n) => n + 1);
          }}
        />
      </Notice>
    );
  }
  if (works === false) return <Notice title="Sign up" text={WORDS.inviteGone} />;
  if (works === null) return <Notice title="Sign up" text="Checking your invite…" waiting />;
  if (!config.passwordLogin) return <ProviderSignUp config={config} next="/" />;
  // Keyed by the invite link's opening, so an invite opened in the tab, the same one again included, gets a form of its own, not one still waiting for the last opening's answer.
  if (config.email) return <EmailForm key={opened} invite={invite} config={config} siteKey={null} onGone={() => setWorks(false)} onSent={setSentTo} />;
  return <InviteForm key={opened} invite={invite} config={config} onGone={() => setWorks(false)} />;
}

/** Sign up where the provider's button is the only way to make an account: while passwords are off, or without an invite where only the provider makes one for anyone. */
function ProviderSignUp({ config, next, campaign }: { config: ServerConfig; next: string; campaign?: string }) {
  if (config.sso === null) return <Notice title="Sign up" text={WORDS.passwordLoginOff} />;
  return (
    <section aria-labelledby="sign-up-title" style={card()}>
      <h1 id="sign-up-title" style={pageHeading}>
        Sign up
      </h1>
      {campaign !== undefined && <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{signUpToJoinWords(campaign)}</p>}
      <SignInWithProvider config={config} sso={config.sso} from="/signup" next={next} alone />
    </section>
  );
}

/**
 * Sign-up on a server with email: the address alone. The answer is the
 * same whether or not the address has an account, so the page says the
 * same too, and the email says the rest. `siteKey` is Turnstile's, for
 * open sign-up without an invite on a server that has it, else null.
 */
function EmailForm({ invite, config, siteKey, onGone, onSent }: { invite: string | null; config: ServerConfig; siteKey: string | null; onGone: () => void; onSent: (email: string, from: LinkSecret | null) => void }) {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  // Send was pressed while the check had no token, so the address goes out as soon as one arrives.
  const [waiting, setWaiting] = useState(false);
  // Moves focus to the check's words when the server refuses a token.
  const [asked, setAsked] = useState(0);
  const checkRef = useRef<HTMLParagraphElement>(null);
  const turnstile = useTurnstile(siteKey, checkRef);
  const challenged = siteKey !== null;
  const emailRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { email: emailRef }, statusRef);
  useOutcomeFocus(emailRef);
  useEffect(() => {
    if (asked > 0) checkRef.current?.focus();
  }, [asked]);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const checked = SignUpBody.safeParse(invite === null ? { email } : { email, invite });
    if (!checked.success) {
      setWaiting(false);
      setError({ field: "email", text: WORDS.badEmail });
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
    const body = { email, ...(invite === null ? {} : { invite }), ...(turnstileToken ? { turnstileToken } : {}) };
    setBusy(true);
    setError(null);
    // The invite's link, or none for open sign-up, so an answer that comes after another link opened leaves the page alone.
    const link = linkSecret();
    try {
      await signUpByEmail(body);
      // Open sign-up's form stays on screen when a link of another kind opens, so its busy state must clear.
      if (!linkStillOpen(link)) {
        setBusy(false);
        return;
      }
      outcomeReplacesControl();
      // The address as the server read it, trimmed and in lowercase.
      onSent(SignUpBody.safeParse(body).data?.email ?? email, link);
      forgetLinkSecret();
    } catch (err) {
      setBusy(false);
      if (!linkStillOpen(link)) return;
      const refusal = checkRefusal(err);
      if (err instanceof ApiError && err.code === "invite_gone") {
        outcomeReplacesControl();
        onGone();
      } else if (refusal) {
        setWaiting(refusal.resend);
        if (refusal.error) setError({ field: null, text: refusal.error });
        else setAsked((n) => n + 1);
      } else setError(emailError(err));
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

  // The check usually solves itself within a second or two, so the
  // address goes out without a second press, and a wait that can never
  // end, for a check that could not load, settles.
  useEffect(() => {
    if (waiting && !busy && checkSend(challenged, turnstile).kind !== "wait") go();
  }, [waiting, busy, turnstile.token, turnstile.failed]);

  return (
    <section aria-labelledby="sign-up-title" style={card()}>
      <h1 id="sign-up-title" style={pageHeading}>
        Sign up
      </h1>
      {config.sso !== null && (invite !== null || config.sso.newAccounts) && <SignInWithProvider config={config} sso={config.sso} from="/signup" next="/" />}
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(4) }}>
        <TextField id="email" label="Email" autoComplete="email" {...emailInput} value={email} onChange={(e) => setEmail(e.target.value)} error={error} inputRef={emailRef} />
        {challenged && (
          <div style={{ display: "flex", flexDirection: "column", gap: space(2), minWidth: 0 }}>
            <p ref={checkRef} tabIndex={-1} style={{ ...muted, color: color.text, outline: "none" }}>
              {WORDS.checkSignUp}
            </p>
            {turnstile.widget}
          </div>
        )}
        <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
        {/* It refuses every tap while the check is out, and a check that fails ends the wait, in the effect on `turnstile.failed` above, so nobody gets stuck. */}
        <Foot>
          <Button kind="main" type="submit" aria-busy={busy || waiting || undefined}>
            Send sign-up link
          </Button>
        </Foot>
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

function InviteForm({ invite, config, onGone }: { invite: string; config: ServerConfig; onGone: () => void }) {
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
    const link = linkSecret();
    try {
      const ticket = signInTicket();
      const made = await signUpWithInvite(body);
      // The answer signed this device in, whatever link is open now.
      signedIn(made.account, ticket);
      if (!linkStillOpen(link)) {
        setBusy(false);
        return;
      }
      forgetLinkSecret();
      openAfterPress("/", { replace: true });
    } catch (err) {
      setBusy(false);
      if (!linkStillOpen(link)) return;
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
      {config.sso !== null && <SignInWithProvider config={config} sso={config.sso} from="/signup" next="/" />}
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(4) }}>
        <TextField id="email" label="Email" autoComplete="email" {...emailInput} value={email} onChange={(e) => setEmail(e.target.value)} error={error} inputRef={emailRef} />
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

/**
 * Sign up to join a campaign: the campaign's name above the form, which on
 * a server with email takes the address alone and mails the link that
 * makes the account and joins it, and on one without makes the account,
 * signs in and joins from one form, then opens the campaign. Closed
 * sign-up takes existing accounts only, so it offers Sign in, which comes
 * back to Join with the invite, both on a server closed when the tab read
 * its settings and on one that closes before the form is sent. An invite
 * the server says no longer works is dropped, as Join drops one, so
 * nothing checks it again.
 */
function CampaignSignUp({ config, joining, onSent, onGone }: { config: ServerConfig; joining: HeldInvite; onSent: (email: string, from: LinkSecret | null) => void; onGone: (from: LinkSecret | null) => void }) {
  // The tab reads the server's settings once, so a server that closed since says so in its answer.
  const [closed, setClosed] = useState(false);
  const signIn = (
    <NoticeActions>
      <Link href={signInPath("/join")} style={linkAlone}>
        Sign in to join
      </Link>
    </NoticeActions>
  );
  if (config.signup === "closed" || closed) return <Notice title="Sign up" text={INVITE_WORDS.closed}>{signIn}</Notice>;
  if (!config.passwordLogin) return <ProviderSignUp config={config} next="/join" campaign={joining.preview.campaign.name} />;
  return (
    <CampaignForm
      config={config}
      joining={joining}
      onSent={onSent}
      onGone={(from) => {
        outcomeReplacesControl();
        onGone(from);
        dropHeldInvite(joining);
      }}
      onClosed={() => {
        outcomeReplacesControl();
        setClosed(true);
      }}
    />
  );
}

function CampaignForm({
  config,
  joining,
  onSent,
  onGone,
  onClosed,
}: {
  config: ServerConfig;
  joining: HeldInvite;
  onSent: (email: string, from: LinkSecret | null) => void;
  onGone: (from: LinkSecret | null) => void;
  onClosed: () => void;
}) {
  const name = joining.preview.campaign.name;
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  // Cloudflare's check, for a code once the server asks for one, as Join shows it.
  const [challenged, setChallenged] = useState(false);
  const [pending, setPending] = useState(false);
  // Moves focus to the check's words once they show, which the first ask only draws on the next render, as on Join.
  const [asked, setAsked] = useState(0);
  const checkRef = useRef<HTMLParagraphElement>(null);
  const turnstile = useTurnstile(joining.source.kind === "code" ? config.turnstileSiteKey : null, checkRef);
  useEffect(() => {
    if (asked > 0) checkRef.current?.focus();
  }, [asked]);
  const emailRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { email: emailRef, displayName: nameRef, password: passwordRef }, statusRef);
  useOutcomeFocus(emailRef);

  /** The bodies as the routes take them, with the invite as Join held it: the address alone with email, the whole form without. */
  const byEmail = (turnstileToken?: string) => ({ email, ...inviteFields(joining.source), ...(turnstileToken ? { turnstileToken } : {}) });
  const atOnce = (turnstileToken?: string) => ({ ...byEmail(turnstileToken), displayName, password, campaignId: joining.preview.campaign.id });

  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const checked = config.email ? SignUpBody.safeParse(byEmail()) : InviteSignUpBody.safeParse(atOnce());
    if (!checked.success) {
      setPending(false);
      setError(fieldError(String(checked.error.issues[0]?.path[0] ?? "")));
      return;
    }
    go();
  }

  function go() {
    const action = checkSend(challenged, turnstile);
    setPending(false);
    if (action.kind === "send") void send(action.turnstileToken);
    else if (action.kind === "wait") {
      setError(null);
      setPending(true);
    } else setError({ field: null, text: WORDS.checkUnavailable });
  }

  async function send(turnstileToken: string | undefined) {
    setBusy(true);
    setError(null);
    // The link the tab holds as the request goes, which binds its outcome: a code's sign-up can leave an older link of another kind in the tab.
    const from = linkSecret();
    try {
      if (config.email) {
        const sent = byEmail(turnstileToken);
        await signUpByEmail(sent);
        setBusy(false);
        if (!stillHeld(joining)) return;
        outcomeReplacesControl();
        // The address as the server read it, trimmed and in lowercase.
        onSent(SignUpBody.safeParse(sent).data?.email ?? email, from);
      } else {
        const ticket = signInTicket();
        const made = await signUpWithInvite(atOnce(turnstileToken));
        // The answer signed this device in, whatever the tab shows now.
        signedIn(made.account, ticket);
        if (!stillHeld(joining)) {
          setBusy(false);
          return;
        }
        outcomeReplacesControl();
        openAfterPress(`/c/${made.campaignId ?? joining.preview.campaign.id}`, { replace: true });
      }
      dropHeldInvite(joining);
    } catch (err) {
      setBusy(false);
      if (!stillHeld(joining)) return;
      const refusal = checkRefusal(err);
      if (err instanceof ApiError && err.code === "invite_gone") onGone(from);
      else if (err instanceof ApiError && err.code === "signup_closed") onClosed();
      else if (refusal) {
        setChallenged(true);
        setPending(refusal.resend);
        if (refusal.error) setError({ field: null, text: refusal.error });
        else setAsked((n) => n + 1);
      } else setError(campaignSignUpError(err, name));
    } finally {
      // A token works once, so every answer gets a fresh check.
      if (turnstileToken) turnstile.reset();
    }
  }

  // The check usually solves itself in a second or two, so a press that waited for it goes on by itself.
  useEffect(() => {
    if (pending && !busy && checkSend(challenged, turnstile).kind !== "wait") go();
  }, [pending, busy, challenged, turnstile.token, turnstile.failed]);

  return (
    <section aria-labelledby="sign-up-title" style={card()}>
      <h1 id="sign-up-title" style={pageHeading}>
        Sign up
      </h1>
      <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{signUpToJoinWords(name)}</p>
      {config.sso !== null && <SignInWithProvider config={config} sso={config.sso} from="/signup" next="/join" />}
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(4) }}>
        <TextField id="email" label="Email" autoComplete="email" {...emailInput} value={email} onChange={(e) => setEmail(e.target.value)} error={error} inputRef={emailRef} />
        {!config.email && (
          <>
            <TextField id="displayName" label="Display name" autoComplete="nickname" value={displayName} onChange={(e) => setDisplayName(e.target.value)} error={error} inputRef={nameRef} />
            <NewPasswordField id="password" label="Password" value={password} onChange={setPassword} error={error} inputRef={passwordRef} />
          </>
        )}
        {challenged && (
          <div style={{ display: "flex", flexDirection: "column", gap: space(2), minWidth: 0 }}>
            <p ref={checkRef} role="status" tabIndex={-1} style={{ ...muted, color: color.text, outline: "none" }}>
              {INVITE_WORDS.checkCode}
            </p>
            {turnstile.widget}
          </div>
        )}
        <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
        {/* It refuses every tap while the check is out, and a check that fails ends the wait, in the effect on `turnstile.failed` above, so nobody gets stuck. */}
        <Foot>
          <Button kind="main" type="submit" aria-busy={busy || pending || undefined}>
            {config.email ? "Send sign-up link" : "Create account"}
          </Button>
        </Foot>
      </form>
    </section>
  );
}

/** The words for a refused sign-up from a campaign invite, beside milestone 1's for the address, the name and the password. */
function campaignSignUpError(err: unknown, name: string): FormError {
  if (!(err instanceof ApiError)) return { field: null, text: commonWords(err) };
  switch (err.code) {
    case "campaign_full":
      return { field: null, text: fullAtSignUpWords(name, err) };
    case "email_taken":
      // Sign in comes back to Join, which still holds the invite.
      return {
        field: "email",
        text: WORDS.emailTaken,
        action: (
          <Link href={signInPath("/join")} style={linkTarget}>
            Sign in
          </Link>
        ),
      };
    case "rate_limited": {
      const limit = err.detail.limit;
      if (limit === "invite:ip" || limit === "invite:site" || limit === "join:ip" || limit === "join:campaign") return { field: null, text: joinSlowedWords(err) };
      return { field: null, text: signUpSlowedWords(limit, err.retryAfter) };
    }
    default:
      return signUpError(err);
  }
}
