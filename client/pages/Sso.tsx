import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { DisplayName, type Account, type ServerConfig } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { Foot } from "../components/Foot.tsx";
import { breaksAnywhere, card, formFields, linkAlone, muted, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { Notice, NoticeActions, SignedInAlready } from "../components/Notice.tsx";
import { guardDoubleTap } from "../components/doubleTap.ts";
import { OrLine, SsoButton, useTrip } from "../components/SsoButton.tsx";
import { useTurnstile } from "../components/Turnstile.tsx";
import { commonWords, fullAtSignUpWords, signUpSlowedWords, signUpToJoinWords, WORDS } from "../lib/accountWords.ts";
import { ApiError } from "../lib/api.ts";
import { checkRefusal, checkSend } from "../lib/challenge.ts";
import { INVITE_WORDS, joinSlowedWords } from "../lib/inviteWords.ts";
import { navigate } from "../lib/navigation.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { signInPath } from "../lib/router.ts";
import { leaveSignInHint } from "../lib/signInHint.ts";
import { useMaybeAtProvider } from "../lib/signOut.ts";
import { closeQuestion, finishTrip, linkPerson, makeAccount, pageLeft, tryAgain, useAnotherPerson, useSsoView, type SsoView } from "../lib/ssoTrip.ts";
import { againWords, finishingWords, hasPasswordInstead, LINK_BY_OWNER, linkQuestion, nobodyWords, notVerifiedWords, onTheWay, orSignOutAt, signInToLink, signInWith, signsUpByAddress, signUpToLink, someoneElse, SSO_WORDS, stillAtProvider, takenWords, tripError, useAnother, willUse } from "../lib/ssoWords.ts";
import { color, gap, leading } from "../lib/theme.ts";
import { DOING } from "../lib/working.ts";

type Asking = Extract<SsoView, { status: "asking" }>;

/**
 * `/sso`, where the sign-in provider sends the browser back
 * (docs/design/sso.md, sections 3 and 9). It hands what the provider sent
 * to the server, and goes on: into the app, back to the Account page, or
 * to a question. Whoever nobody here is linked to is asked before an
 * account is made, and a link before it is saved, since a shared
 * browser's provider answers for whoever is signed in there. Opened with
 * nothing to finish and nothing to ask, it says so.
 */
export function Sso({ config, account }: { config: ServerConfig; account: Account | null }) {
  const view = useSsoView();
  useEffect(() => {
    if (view.status === "returned") void finishTrip();
  }, [view.status]);
  useEffect(() => pageLeft, []);
  // Each answer brings the next of these screens, or the page it goes on to, under the finger that gave it.
  useLayoutEffect(() => guardDoubleTap, [view.status]);
  const name = config.sso?.name ?? "the sign-in provider";
  // Somebody who opens this page on a server with no provider has none to name.
  const title = config.sso === null ? "Sign in" : signInWith(name);
  if (view.status === "returned" || view.status === "finishing") return <Notice title={title} text={finishingWords(view.trip.what, name)} waiting />;
  if (account !== null && (view.status === "leaving" || (view.status === "asking" && view.asks.kind === "ask_new"))) {
    // Somebody signed in here in another tab since, who may not be the person it asks about. Signing out ends the question too, so its page is over and the one the trip began on follows.
    const { from } = view.trip;
    return (
      <SignedInAlready
        title={title}
        account={account}
        afterSignOut={() => {
          outcomeReplacesControl();
          navigate(from, { replace: true });
        }}
      />
    );
  }
  if (view.status === "leaving") return <Leaving config={config} title={title} name={name} from={view.trip.from} />;
  if (view.status === "asking") {
    if (view.asks.kind === "ask_new") return <NewPerson key={view.asks.state} config={config} name={name} view={view} />;
    // Another account signed in here since is not the one the question is about, and the server would refuse its answer.
    if (account !== null && account.id === view.trip.question?.account) return <LinkPerson key={view.asks.state} name={name} account={account} view={view} />;
  }
  return <Over config={config} title={title} name={name} view={view} account={account} />;
}

/** On the way to the provider for **Use another account**. Nothing tells the page that its person stopped the load, so it offers the ways on from there too. */
function Leaving({ config, title, name, from }: { config: ServerConfig; title: string; name: string; from: string }) {
  const trip = useTrip({ kind: "sign_in" }, name, { password: hasPasswordInstead(config, from), forgot: false });
  return (
    <Notice title={title} text={onTheWay(name)} tone="info">
      {trip.status}
      <Foot leave={<Button kind="leave" onClick={() => closeQuestion()}>Cancel</Button>}>
        <Button kind="main" {...trip.waiting} onClick={() => trip.go(tryAgain)}>
          Try again
        </Button>
      </Foot>
    </Notice>
  );
}

/** A trip that is over with nothing to show for it: why, and the way to begin another. */
function Over({ config, title, name, view, account }: { config: ServerConfig; title: string; name: string; view: SsoView; account: Account | null }) {
  const failed = view.status === "failed" ? view : null;
  const what = failed?.trip.what ?? { kind: "sign_in" as const };
  const ways = { password: hasPasswordInstead(config, failed?.trip.from ?? "/signin"), forgot: false };
  const trip = useTrip(what, name, ways);
  const taken = failed?.error instanceof ApiError && failed.error.code === "sso_email_taken" && failed.email !== null ? failed.email : null;
  const text = taken !== null ? takenWords(taken, name, config.passwordLogin) : failed ? tripError(failed.error, what, name, ways) : SSO_WORDS.expired;
  // A link's or a confirm's trip starts again from its card, and somebody signed in has nothing to sign in to.
  const again = config.sso !== null && taken === null && (failed?.resend != null || (account === null && what.kind === "sign_in"));
  const still = useMaybeAtProvider();
  return (
    <Notice title={title} text={text} tone="info">
      {again && still && <StatusLine message={stillAtProvider(name)} drawn tone="info" />}
      {trip.status}
      {again && (
        <Foot>
          <Button kind="main" {...trip.waiting} onClick={() => trip.go(tryAgain)}>
            Try again
          </Button>
        </Foot>
      )}
      <NoticeActions>
        {account !== null ? (
          <Link href={what.kind === "sign_in" ? "/" : "/account"} style={linkAlone}>
            {what.kind === "sign_in" ? "Back to Home" : "Back to Account"}
          </Link>
        ) : (
          <Link href={taken !== null ? linkAfter(failed?.trip.next ?? "/") : (failed?.trip.from ?? "/signin")} onClick={() => taken !== null && config.passwordLogin && leaveSignInHint({ email: taken, notice: signInToLink(name), line: "sso" })} style={linkAlone}>
            {failed?.trip.from.startsWith("/signup") && taken === null ? "Back to Sign up" : "Back to Sign in"}
          </Link>
        )}
      </NoticeActions>
    </Notice>
  );
}

/** Sign in, then where the person was going, with an invite they opened among them, or else the Account page, whose **Single sign-on** links the provider. */
function linkAfter(next: string): string {
  return signInPath(next === "/" ? "/account" : next);
}

/**
 * The question for a person nobody here is linked to (D-261223-508): they
 * may have an account already, want a new one, or be somebody else. **Make
 * a new account** shows to whoever could make one without the provider,
 * and only with an address the provider calls verified.
 */
function NewPerson({ config, name, view }: { config: ServerConfig; name: string; view: Asking }) {
  const { asks, trip } = view;
  const another = useTrip({ kind: "sign_in" }, name, { password: hasPasswordInstead(config, trip.from), forgot: false });
  const [making, setMaking] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  useOutcomeFocus(titleRef);
  const { invite } = trip;
  // One that ended while the question waited is gone from the trip, and its form may be too, so the page says why here.
  const [had] = useState(invite);
  const inviteEnded = had !== null && invite === null ? inviteEndedWords(had) : null;
  const allowed = invite?.kind === "signup" || (invite?.kind === "campaign" && config.signup !== "closed") || config.sso?.newAccounts === true;
  const byAddress = signsUpByAddress(config);
  const canMake = allowed && asks.email !== null;
  return (
    <section aria-labelledby="sso-title" style={card()}>
      <h1 id="sso-title" ref={titleRef} tabIndex={-1} style={{ ...pageHeading, ...breaksAnywhere, outline: "none" }}>
        {signInWith(name)}
      </h1>
      {asks.again && <p role="status" style={{ ...words, color: color.text }}>{againWords(asks.label, name)}</p>}
      <p style={words}>{nobodyWords(asks.label)}</p>
      {config.passwordLogin ? (
        // The main step where no account can be made, since it is then the way in.
        <Foot>
          <Button
            kind={canMake ? "act" : "main"}
            onClick={() => {
              if (making) return;
              leaveSignInHint({ email: "", notice: signInToLink(name), line: "sso" });
              closeQuestion(linkAfter(trip.next));
            }}
          >
            {SSO_WORDS.haveAccount}
          </Button>
        </Foot>
      ) : (
        <p style={words}>{LINK_BY_OWNER}</p>
      )}
      {!allowed ? (
        <>
          {(inviteEnded !== null || !byAddress) && (
            <p role="status" style={words}>
              {inviteEnded ?? (config.signup === "closed" ? WORDS.closed : SSO_WORDS.needsInvite)}
            </p>
          )}
          {byAddress && (
            <>
              <p style={words}>{signUpToLink(name)}</p>
              <Button onClick={() => closeQuestion("/signup")} style={{ alignSelf: "flex-start" }}>
                Sign up
              </Button>
            </>
          )}
        </>
      ) : asks.email === null ? (
        <p style={words}>{notVerifiedWords(name)}</p>
      ) : (
        <NewAccount config={config} view={view} inviteEnded={inviteEnded} email={asks.email} suggested={asks.kind === "ask_new" ? asks.name : ""} blocked={another.starting} onBusy={setMaking} />
      )}
      <OrLine>or</OrLine>
      <div style={{ display: "flex", flexDirection: "column", gap: gap.within }}>
        <SsoButton {...another.waiting} onClick={() => !making && another.go(useAnotherPerson)}>
          {useAnother(name)}
        </SsoButton>
        <p style={{ ...muted, ...breaksAnywhere }}>{orSignOutAt(name)}</p>
        {another.status}
      </div>
      <Foot
        leave={
          <Button kind="leave" onClick={() => !making && closeQuestion()}>
            Cancel
          </Button>
        }
      />
    </section>
  );
}

const words = { margin: 0, lineHeight: leading.body, ...breaksAnywhere } as const;

/**
 * **Make a new account**: the display name other members will see, with the
 * provider's suggested, and the address the account gets. A campaign
 * invite's code may ask for Cloudflare's check, as on Sign up.
 */
function NewAccount({ config, view, inviteEnded, email, suggested, blocked, onBusy }: { config: ServerConfig; view: Asking; inviteEnded: string | null; email: string; suggested: string; blocked: () => boolean; onBusy: (busy: boolean) => void }) {
  const { invite } = view.trip;
  const joining = invite?.kind === "campaign" ? invite : null;
  const [displayName, setDisplayName] = useState(suggested);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [challenged, setChallenged] = useState(false);
  const [pending, setPending] = useState(false);
  // Moves focus to the check's words once they show, as on Sign up.
  const [asked, setAsked] = useState(0);
  const checkRef = useRef<HTMLParagraphElement>(null);
  const turnstile = useTurnstile(joining !== null && "code" in joining.by ? config.turnstileSiteKey : null, checkRef);
  useEffect(() => {
    if (asked > 0) checkRef.current?.focus();
  }, [asked]);
  const nameRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { displayName: nameRef }, statusRef);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || blocked()) return;
    if (!DisplayName.safeParse(displayName).success) {
      setPending(false);
      setError({ field: "displayName", text: WORDS.badName });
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
    onBusy(true);
    setError(null);
    try {
      await makeAccount(displayName, turnstileToken);
    } catch (err) {
      const refusal = checkRefusal(err);
      if (refusal) {
        setChallenged(true);
        setPending(refusal.resend);
        if (refusal.error) setError({ field: null, text: refusal.error });
        else setAsked((n) => n + 1);
      } else if (err instanceof ApiError && err.code === "invite_gone") setError(null);
      else setError(newAccountError(err, joining?.preview.campaign.name ?? null));
    } finally {
      setBusy(false);
      onBusy(false);
      // A token works once, so every answer gets a fresh check.
      if (turnstileToken) turnstile.reset();
    }
  }

  // The check usually solves itself in a second or two, so a press that waited for it goes on by itself.
  useEffect(() => {
    if (pending && !busy && checkSend(challenged, turnstile).kind !== "wait") go();
  }, [pending, busy, challenged, turnstile.token, turnstile.failed]);

  return (
    <form noValidate onSubmit={submit} style={formFields}>
      {joining !== null && <p style={words}>{signUpToJoinWords(joining.preview.campaign.name)}</p>}
      {inviteEnded !== null && (
        <p role="status" style={{ ...words, color: color.dangerText }}>
          {inviteEnded}
        </p>
      )}
      <TextField id="displayName" label="Display name" autoComplete="nickname" value={displayName} onChange={(e) => setDisplayName(e.target.value)} error={error} inputRef={nameRef} />
      <p style={{ ...muted, ...breaksAnywhere }}>{willUse(email)}</p>
      {challenged && (
        <div style={{ display: "flex", flexDirection: "column", gap: gap.within, minWidth: 0 }}>
          <p ref={checkRef} role="status" tabIndex={-1} style={{ ...muted, color: color.text, outline: "none" }}>
            {INVITE_WORDS.checkCode}
          </p>
          {turnstile.widget}
        </div>
      )}
      <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
      <Foot>
        <Button kind="main" type="submit" aria-busy={busy || pending || undefined}>
          Make a new account
        </Button>
      </Foot>
    </form>
  );
}

function inviteEndedWords(invite: NonNullable<Asking["trip"]["invite"]>): string {
  if (invite.kind === "signup") return WORDS.inviteGone;
  return "code" in invite.by ? INVITE_WORDS.codeGone : INVITE_WORDS.linkGone;
}

/** The refusals that leave the question for another try: sign-up's own, in its words (SignUp.tsx). */
function newAccountError(err: unknown, campaign: string | null): FormError {
  if (!(err instanceof ApiError)) return { field: null, text: commonWords(err) };
  switch (err.code) {
    case "campaign_full":
      return { field: null, text: fullAtSignUpWords(campaign ?? "", err) };
    case "invalid_body":
      return { field: "displayName", text: WORDS.badName };
    case "signup_closed":
      return { field: null, text: WORDS.closed };
    case "rate_limited": {
      const { limit } = err.detail;
      const joins = limit === "invite:ip" || limit === "invite:site" || limit === "join:ip" || limit === "join:campaign";
      return { field: null, text: joins ? joinSlowedWords(err) : signUpSlowedWords(limit, err.retryAfter) };
    }
    default:
      return { field: null, text: commonWords(err) };
  }
}

/** The question before a link is saved: whom the provider named, for the account on this device. */
function LinkPerson({ name, account, view }: { name: string; account: Account; view: Asking }) {
  const { asks } = view;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  useOutcomeFocus(titleRef);
  useFocusOnError(error, {}, statusRef);

  async function link() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await linkPerson();
    } catch (err) {
      setError({ field: null, text: tripError(err, { kind: "link" }, name, { password: false, forgot: false }) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="sso-title" style={card()}>
      <h1 id="sso-title" ref={titleRef} tabIndex={-1} style={{ ...pageHeading, ...breaksAnywhere, outline: "none" }}>
        {linkQuestion(asks.label)}
      </h1>
      <dl style={{ ...formFields, margin: 0 }}>
        <Address of="This account" email={account.email} />
        {asks.email !== null && <Address of={`On ${name}`} email={asks.email} />}
      </dl>
      <p style={{ ...muted, ...breaksAnywhere }}>{someoneElse(name)}</p>
      <StatusLine message={error?.text ?? null} drawn={error !== null} statusRef={statusRef} />
      <Foot
        leave={
          <Button kind="leave" onClick={() => !busy && closeQuestion()}>
            Cancel
          </Button>
        }
      >
        <Button kind="main" aria-busy={busy || undefined} doing={DOING.link} onClick={() => void link()}>
          Link
        </Button>
      </Foot>
    </section>
  );
}

function Address({ of, email }: { of: string; email: string }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.line, ...breaksAnywhere }}>
      <dt style={{ color: color.textMuted }}>{of}</dt>
      <dd style={{ margin: 0 }}>{email}</dd>
    </div>
  );
}
