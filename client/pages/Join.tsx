import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";
import type { Account, ServerConfig } from "#shared/accounts.ts";
import { formatInviteCode } from "#shared/inviteCode.ts";
import { Button, ButtonLink } from "../components/Button.tsx";
import { Foot } from "../components/Foot.tsx";
import { breaksAnywhere, card, linkAlone, muted, pageHeading, StatusLine, TextField, type FormError } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { HANG, SIGN_INSET } from "../lib/kinds.ts";
import { useTitleStyle } from "../components/PageColumn.tsx";
import { useTurnstile } from "../components/Turnstile.tsx";
import { commonWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, checkInvite, joinCampaign } from "../lib/api.ts";
import { heldCode, holdCode, rememberPreview } from "../lib/heldInvite.ts";
import { alreadyIn, fullWords, INVITE_WORDS, invitedWords, joinSlowedWords, signedInAs, untilWords } from "../lib/inviteWords.ts";
import { anotherCode, answerJoin, leaveJoin, openLink, pressCheck, pressJoin, pressRetry, resumePending, startJoin, type JoinAnswer, type JoinEffect, type JoinFlow, type JoinRequest, type JoinStep } from "../lib/joinFlow.ts";
import { forgetLinkSecret, linkSecret, useLinkSecret } from "../lib/linkFragment.ts";
import { navigate } from "../lib/navigation.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { signInPath } from "../lib/router.ts";
import { screenSession } from "../lib/pageSession.ts";
import { reloadAccount, sessionGeneration, signedOut } from "../lib/session.ts";
import { color, font, leading, space } from "../lib/theme.ts";

/**
 * **Join**, `/join` (docs/design/m2-campaigns.md, sections 5.3 and 8,
 * Appendix F): an invite link opens it at `/join#invite=<token>`, whose
 * token main.tsx has already taken out of the address as a campaign
 * invite, and without one it asks for the code. Either way it shows the
 * preview, the campaign's name, who invited you and as what, and until
 * when, before anything is joined. Signed in, **Join campaign** joins
 * and opens the campaign. Signed out, it offers **Sign up to join** and
 * **Sign in to join**, or only Sign in when the server takes no new
 * accounts, and Sign in comes back here with the invite still in the
 * tab's memory (lib/heldInvite.ts), to show the preview again with the
 * account it is signed in as. **Enter another code** drops the invite on
 * show for the form.
 *
 * The page acts for one invite at a time, and lib/joinFlow.ts makes every
 * choice about which, and about answers that come late. The page sends
 * what it asks, keeps what it says in the tab's memory, and words what it
 * says to show.
 *
 * Past the server's count of wrong codes, a code needs Cloudflare's check
 * once per request, so the page shows the widget when the server asks
 * and draws a fresh one after each answer, since a token works once.
 */

/**
 * Set by **Sign in to join**, which comes back here, and **Sign up to
 * join**, which uses the invite itself and comes back only through its
 * links to sign in, so leaving by either keeps the invite.
 */
let leavingToReturn = false;

/**
 * The tab's invite is dropped a moment after the page goes, unless it
 * mounts again first: React's strict mode unmounts and mounts a page once
 * more in development, and a page in one frame gives way to the same page
 * in the other when the device signs in or out.
 */
let dropTimer: ReturnType<typeof setTimeout> | null = null;

/** Marks the address as opened from a link, so a reload, which drops the link, can say so. History state outlives a reload, and holds no secret. */
const OPENED_FROM_LINK = "hoardJoinLink";

function openedFromLink(): boolean {
  return (history.state as Record<string, unknown> | null)?.[OPENED_FROM_LINK] === true;
}

/** The `opened` number of the campaign invite the tab holds now, or null. */
function linkNow(): number | null {
  const now = linkSecret();
  return now?.kind === "campaign_invite" ? now.opened : null;
}

/** A plain click, which follows the link in this tab, not one that opens it in another. */
function plainClick(e: MouseEvent): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

export function Join({ config, account }: { config: ServerConfig; account: Account | null }) {
  const titleStyle = useTitleStyle(28);
  const secret = useLinkSecret();
  const link = secret?.kind === "campaign_invite" ? secret : null;
  const [start] = useState(() => startJoin(link, heldCode()));
  const [flow, setFlow] = useState<JoinFlow>(start.flow);
  const flowRef = useRef(start.flow);
  const started = useRef(false);
  const mounted = useRef(false);
  const [lost] = useState(() => link === null && heldCode() === null && openedFromLink());
  const [code, setCode] = useState("");
  const [error, setError] = useState<FormError | null>(null);
  const [checkAsked, setCheckAsked] = useState(0);
  const checkRef = useRef<HTMLParagraphElement>(null);
  const turnstile = useTurnstile(config.turnstileSiteKey, checkRef);
  const codeRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const previewRef = useRef<HTMLHeadingElement>(null);
  const view = flow.view;
  const busy = flow.awaiting !== null;
  useOutcomeFocus(previewRef, view.status === "preview", view.status === "preview" ? view.preview.campaign.id : null);
  useOutcomeFocus(codeRef, view.status === "form", view.status);

  function step(next: JoinStep, since: number = sessionGeneration()) {
    const before = flowRef.current.view;
    flowRef.current = next.flow;
    setFlow(next.flow);
    for (const effect of next.effects) apply(effect, since);
    // Sign up to join names the campaign from the preview shown here, so it never checks the invite again.
    const after = next.flow.view;
    if (after.status === "preview" && after !== before) rememberPreview(after.source, after.preview);
  }

  function apply(effect: JoinEffect, since: number) {
    switch (effect.kind) {
      case "send":
        setError(null);
        void send(effect.request);
        return;
      case "holdCode":
        holdCode(effect.code);
        return;
      case "forgetLink":
        if (linkNow() === effect.opened) forgetLinkSecret();
        return;
      case "codeGone":
        setError({ field: "code", text: INVITE_WORDS.codeGone });
        return;
      case "unavailable":
        setError({ field: null, text: WORDS.checkUnavailable });
        return;
      case "challenge":
        if (effect.refusal.error) setError({ field: null, text: effect.refusal.error });
        else setCheckAsked((n) => n + 1);
        return;
      case "restoreCode":
        setCode((typed) => typed || formatInviteCode(effect.code));
        return;
      case "full": {
        // Read from the ref: this runs when the answer comes, after the render that sent the request.
        const shown = flowRef.current.view;
        setError({ field: null, text: fullWords(shown.status === "preview" ? shown.preview.campaign.name : "", effect.err) });
        return;
      }
      case "refused":
        refused(effect.err, since);
        return;
      case "joined":
        outcomeReplacesControl();
        navigate(`/c/${effect.campaignId}`, { replace: true });
        return;
    }
  }

  async function send(request: JoinRequest) {
    const since = sessionGeneration();
    const secret = request.source.kind === "link" ? { invite: request.source.link.token } : { code: request.source.code };
    const token = request.turnstileToken ? { turnstileToken: request.turnstileToken } : {};
    let got: JoinAnswer;
    try {
      if (request.what === "check") got = { preview: await checkInvite({ ...secret, ...token }) };
      else {
        const body = { ...secret, campaignId: request.campaignId ?? "", ...token };
        // Taken here, since this page also opens for people who aren't signed in, who have no session to name. A join that
        // waited for the check takes it after that wait, which is safe: `pageSession()` only gives one of the account on
        // screen's, and the server refuses that one under another account's cookie.
        got = { joined: (await screenSession().run((id) => joinCampaign(id, body))).campaignId };
      }
    } catch (error) {
      got = { error };
    }
    // A token works once, so every answer to a request that carried one gets a fresh check.
    if (request.turnstileToken) turnstile.reset();
    // An answer after the page went, or about a sign-in that has ended, is the next page's to ask again.
    if (!mounted.current || since !== sessionGeneration()) return;
    step(answerJoin(flowRef.current, request.n, got, linkNow()), since);
  }

  /** The refusals the flow leaves to the page: the limits, the gate, a lost session and the shared words. */
  function refused(err: unknown, since: number) {
    if (err instanceof ApiError && err.code === "no_session") {
      signedOut(since);
      return;
    }
    if (err instanceof ApiError && err.code === "email_unconfirmed") {
      setError({ field: null, text: INVITE_WORDS.joinUnconfirmed });
      // The tab's copy of the account can be older than the server's, so the banner that says to confirm catches up.
      void reloadAccount(since);
    } else if (err instanceof ApiError && err.status === 429 && err.code === "rate_limited") setError({ field: null, text: joinSlowedWords(err) });
    else setError({ field: null, text: commonWords(err) });
  }

  /** A press whose check replaces the form, so focus goes to what shows next. */
  function pressed(next: JoinStep) {
    if (next.effects.some((effect) => effect.kind === "send" && effect.request.what === "check")) outcomeReplacesControl();
    step(next);
  }

  useEffect(() => {
    mounted.current = true;
    if (dropTimer !== null) clearTimeout(dropTimer);
    dropTimer = null;
    if (!started.current) {
      started.current = true;
      leavingToReturn = false;
      step(start);
    }
    return () => {
      mounted.current = false;
      dropTimer = setTimeout(() => {
        dropTimer = null;
        const keep = leavingToReturn;
        leavingToReturn = false;
        if (!keep) for (const effect of leaveJoin(flowRef.current).effects) apply(effect, sessionGeneration());
      }, 0);
    };
  }, []);

  // A link opened in this tab while the page shows is the source from now on.
  useEffect(() => {
    if (!link) return;
    try {
      history.replaceState({ ...(history.state as object | null), [OPENED_FROM_LINK]: true }, "");
    } catch {
      // A browser that refuses the state only loses the words after a reload.
    }
    if (started.current) step(openLink(flowRef.current, link));
  }, [link?.opened]);

  // The check usually solves itself in a second or two, so a press that waited for it goes on by itself.
  useEffect(() => {
    const next = resumePending(flowRef.current, code, turnstile);
    if (next) pressed(next);
  }, [flow.pending, flow.awaiting, flow.challenged, turnstile.token, turnstile.failed, turnstile.required]);

  useEffect(() => {
    if (!error) return;
    (error.field === "code" ? codeRef.current : statusRef.current)?.focus();
  }, [error]);

  useEffect(() => {
    if (checkAsked > 0) checkRef.current?.focus();
  }, [checkAsked]);

  const checkWidget = flow.challenged && (
    <div style={{ display: "flex", flexDirection: "column", gap: space(2), minWidth: 0 }}>
      <p ref={checkRef} role="status" tabIndex={-1} style={{ ...muted, color: color.text, outline: "none" }}>
        {INVITE_WORDS.checkCode}
      </p>
      {turnstile.widget}
    </div>
  );
  const status = <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />;
  // With passwords off Sign in and Sign up are the same one button, and the trip asks a new person what they want.
  const signInOnly = config.signup === "closed" || !config.passwordLogin;
  const keepOnLeave = (e: MouseEvent) => {
    if (plainClick(e)) leavingToReturn = true;
  };

  if (view.status === "checking") {
    return (
      <section aria-labelledby="join-title" style={card()}>
        <h1 id="join-title" style={pageHeading}>
          {INVITE_WORDS.joinTitle}
        </h1>
        <p role="status" style={muted}>
          {INVITE_WORDS.checking}
        </p>
      </section>
    );
  }

  if (view.status === "preview") {
    const { preview, source } = view;
    return (
      <section aria-labelledby="join-title" style={card()}>
        <h1 id="join-title" ref={previewRef} tabIndex={-1} style={{ ...titleStyle, outline: "none" }}>
          {preview.campaign.name}
        </h1>
        <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{invitedWords(preview.invitedBy, preview.role)}</p>
        <p style={muted}>{untilWords(preview.expiresAt)}</p>
        {account ? (
          <>
            <p style={{ ...muted, ...breaksAnywhere }}>{signedInAs(account)}</p>
            {preview.member !== null ? (
              <>
                <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{alreadyIn(preview.campaign.name, preview.member)}</p>
                <Foot>
                  <ButtonLink href={`/c/${preview.campaign.id}`} kind="main">
                    Open campaign
                  </ButtonLink>
                </Foot>
              </>
            ) : (
              <>
                {source.kind === "code" && checkWidget}
                {status}
                <Foot>
                  <Button kind="main" aria-busy={busy || flow.pending !== null || undefined} onClick={() => step(pressJoin(flowRef.current, turnstile))}>
                    Join campaign
                  </Button>
                </Foot>
              </>
            )}
          </>
        ) : (
          <>
            {config.signup === "closed" && <p style={muted}>{INVITE_WORDS.closed}</p>}
            <Foot>
              {signInOnly ? (
                <ButtonLink href={signInPath("/join")} onClick={keepOnLeave} kind="main">
                  Sign in to join
                </ButtonLink>
              ) : (
                <ButtonLink href="/signup" onClick={keepOnLeave} kind="main">
                  Sign up to join
                </ButtonLink>
              )}
            </Foot>
            {!signInOnly && (
              <Link href={signInPath("/join")} onClick={keepOnLeave} style={linkAlone}>
                Sign in to join
              </Link>
            )}
          </>
        )}
        <Button
          kind="leave"
          sign="arrow-left"
          data-hangs=""
          onClick={() => {
            outcomeReplacesControl();
            setCode("");
            setError(null);
            step(anotherCode(flowRef.current));
          }}
          style={{ alignSelf: "flex-start", marginLeft: -(HANG + SIGN_INSET) }}
        >
          {INVITE_WORDS.anotherCode}
        </Button>
      </section>
    );
  }

  return (
    <section aria-labelledby="join-title" style={card()}>
      <h1 id="join-title" style={pageHeading}>
        {INVITE_WORDS.joinTitle}
      </h1>
      {view.status === "gone" ? (
        <p role="status" style={{ margin: 0, lineHeight: leading.body }}>
          {INVITE_WORDS.linkGone}
        </p>
      ) : view.status === "failed" ? (
        <>
          {status}
          <Button onClick={() => pressed(pressRetry(flowRef.current))} style={{ alignSelf: "flex-start" }}>
            Try again
          </Button>
        </>
      ) : (
        lost && <p style={{ margin: 0, lineHeight: leading.body }}>{INVITE_WORDS.lost}</p>
      )}
      <form
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          pressed(pressCheck(flowRef.current, code, turnstile));
        }}
        style={{ display: "flex", flexDirection: "column", gap: space(4) }}
      >
        <TextField
          id="code"
          label={INVITE_WORDS.codeLabel}
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          error={error}
          inputRef={codeRef}
          after={<p style={{ ...muted, fontSize: font.small }}>{INVITE_WORDS.codeHint}</p>}
        />
        {checkWidget}
        {view.status !== "failed" && status}
        <Foot>
          <Button kind={view.status === "failed" ? "act" : "main"} type="submit" aria-busy={busy || flow.pending !== null || undefined}>
            Continue
          </Button>
        </Foot>
      </form>
    </section>
  );
}
