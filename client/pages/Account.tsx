import { Fragment, useCallback, useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode, type Ref, type RefObject } from "react";
import { newPasswordTooShort, normalizeEmail, type Account as AccountData, type AccountSso, type SensitiveChange, type ServerConfig, type SessionInfo } from "#shared/accounts.ts";
import type { OnlyDmCampaign } from "#shared/campaigns.ts";
import { Button } from "../components/Button.tsx";
import { Foot } from "../components/Foot.tsx";
import { Link } from "../components/Link.tsx";
import { OrLine, SsoButton, useTrip } from "../components/SsoButton.tsx";
import { breaksAnywhere, card, cardHeading, cardRow, emailInput, type FormError, formFields, linkAlone, muted, NewPasswordField, StatusLine, TextField, useFocusOnError } from "../components/Form.tsx";
import { LookSettings } from "../components/LookSettings.tsx";
import { PageColumn, PageTitle } from "../components/PageColumn.tsx";
import { usePressGuard } from "../components/rowsInPlace.ts";
import { changeSent, changeWaiting, commonWords, emailChangeSlowed, onlyDmWords, PASSWORD_REASONS, passwordWords, reauthSlowedWords, splitLastCharacter, WORDS } from "../lib/accountWords.ts";
import { onlyDmCampaignsOf } from "../lib/campaignWords.ts";
import { ApiError, changeEmail, changeName, changePassword, deleteAccount, endSession, getAccountSso, getSessions, signOutOthers, unlinkSso } from "../lib/api.ts";
import { navigate } from "../lib/navigation.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { accountChanged, accountFieldsChanged, sessionGeneration, signedOut, signOutFailed } from "../lib/session.ts";
import { accountDeleted, signOutRotated } from "../lib/signOut.ts";
import { screenSession, useSignInTakenOver, type ScreenSession } from "../lib/pageSession.ts";
import { PAGE_WORDS } from "../lib/pageWords.ts";
import { accountNotice, clearAccountNotice, confirmAtProvider, linkAtProvider, type AccountNotice } from "../lib/ssoTrip.ts";
import { canForgot, confirmWith, linkedNow, linkedTo, linkOffer, noWayWords, proofFor, SSO_WORDS, staysLinked, tripError, type Proof } from "../lib/ssoWords.ts";
import { color, font, gap, leading, touch, weight } from "../lib/theme.ts";
import { DOING } from "../lib/working.ts";

/**
 * The Account page, `/account` (docs/design/m1-accounts.md, sections 4.4,
 * 4.6 and 7, Appendix F): the address and **Change email**, the display
 * name, **Look** (docs/design/m6-players.md, section 5.12), the password,
 * **Signed-in devices** and **Delete account**, one card each, each with its
 * own primary action but for Look, which saves as it is used. A session
 * that ended elsewhere while the page was open signs this device out, so
 * the next screen is Sign in.
 *
 * The name and the look ask for no password, so each change of them names
 * the session the page began under, and the server refuses it once another
 * account signed in here. The page then stops, as a campaign's screens do
 * (docs/design/m3-pages.md, D-261202-34): what it shows is the account
 * before.
 *
 * On a server with single sign-on (docs/design/sso.md, section 9) a card
 * links the provider and unlinks it, and an account whose password doesn't
 * count confirms each sensitive change with a fresh sign-in there. That
 * trip leaves the page, and comes back to the card it was for.
 */
export function Account({ account, narrow, config }: { account: AccountData; narrow: boolean; config: ServerConfig }) {
  const { email } = config;
  const [session] = useState(screenSession);
  const takenOver = useSignInTakenOver();
  const link = useLink(config.sso !== null);
  // Read in the first render and dropped after it, so a later visit starts plain.
  const [notice] = useState(accountNotice);
  useEffect(clearAccountNotice, []);
  const proving = (change: SensitiveChange): Proving => ({ change, proof: proofFor(change, account, config, link.sso), unread: link.error !== null, account, config, notice: notice?.card === change ? notice : null, reload: link.reload });
  const [devicesVersion, setDevicesVersion] = useState(0);
  const devicesChanged = useCallback(() => setDevicesVersion((n) => n + 1), []);
  // A password change voids the account's email change links, so no change waits any more.
  const [passwordChanges, setPasswordChanges] = useState(0);
  const passwordChanged = useCallback(() => {
    asked = null;
    linksVoided++;
    setPasswordChanges((n) => n + 1);
    devicesChanged();
  }, [devicesChanged]);
  if (takenOver) {
    return (
      <PageColumn narrow={narrow} width="form">
        <PageTitle>Account</PageTitle>
        <div style={card()}>
          <p role="status" style={muted}>
            {PAGE_WORDS.sessionChanged}
          </p>
          <Button onClick={() => location.reload()} style={{ alignSelf: "flex-start" }}>
            Reload
          </Button>
        </div>
      </PageColumn>
    );
  }
  return (
    <PageColumn narrow={narrow} width="form">
      <PageTitle>Account</PageTitle>
      <EmailCard account={account} email={email} proving={proving("email")} onChanged={devicesChanged} passwordChanges={passwordChanges} />
      <NameCard account={account} session={session} />
      <Card id="account-look" title="Look">
        <LookSettings session={session} />
      </Card>
      <PasswordCard proving={proving("password")} link={link.sso?.link ?? null} onChanged={passwordChanged} />
      {config.sso !== null && <SsoCard account={account} config={config} name={config.sso.name} link={link} notice={notice?.card === "sso" ? notice : null} onUnlinked={devicesChanged} />}
      <DevicesCard version={devicesVersion} />
      <DeleteCard proving={proving("delete")} />
    </PageColumn>
  );
}

/** A session that ended while the page was open, as an answer to a request begun under `since` found: this device is signed out now. */
function signedOutHere(err: unknown, since: number): boolean {
  if (err instanceof ApiError && err.code === "no_session") {
    signedOut(since);
    return true;
  }
  return false;
}

type LinkState = { sso: AccountSso | null; error: unknown; reload: () => void };

/** Whom the account is linked to at the provider, and the change this browser holds a fresh sign-in for. Null until the server answered, and on a server with no provider. */
function useLink(asked: boolean): LinkState {
  const [state, setState] = useState<{ sso: AccountSso | null; error: unknown }>({ sso: null, error: null });
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!asked) return;
    let current = true;
    const since = sessionGeneration();
    getAccountSso().then(
      (sso) => current && setState({ sso, error: null }),
      (error: unknown) => {
        if (current && !signedOutHere(error, since)) setState({ sso: null, error });
      },
    );
    return () => {
      current = false;
    };
  }, [asked, version]);
  const reload = useCallback(() => setVersion((n) => n + 1), []);
  return { ...state, reload };
}

/** What a sensitive change's card needs to have its person prove who they are (docs/design/sso.md, section 3.3). `unread` says the server's answer on the link failed, and `notice` is what a trip that began on this card left. */
type Proving = { change: SensitiveChange; proof: Proof; unread: boolean; account: AccountData; config: ServerConfig; notice: AccountNotice | null; reload: () => void };

/** Whether the change's form shows: once something can prove who is here. A fresh sign-in comes before it, since the trip would lose what was typed. */
const formShows = (proof: Proof) => proof === "password" || proof === "either" || proof === "confirmed";
/** What the change sends: the password, or nothing where the fresh sign-in's cookie stands in for it. */
const proofSent = (proof: Proof, password: string) => (proof === "confirmed" ? undefined : password);

/** Focuses the words a trip came back to, with their whole card in view. */
function focusInCard(words: HTMLElement | null): void {
  words?.focus({ preventScroll: true });
  words?.closest("section")?.scrollIntoView({ block: "center" });
}

/**
 * What stands above a sensitive change's form when the current password
 * alone does not settle who is here: **Confirm with {name}**, what it led
 * to, or that this account has no way yet. `lapsed` says the server no
 * longer took the fresh sign-in the form was shown for. `wordsRef` is for a
 * card that moves the focus to these words. They are one element whatever
 * they say, so the focus stays on them when the server's answer changes them.
 */
function ProveHere({ proving, lapsed, wordsRef }: { proving: Proving; lapsed: boolean; wordsRef?: RefObject<HTMLParagraphElement | null> }) {
  const { change, proof, unread, account, config, notice } = proving;
  const name = config.sso?.name ?? "";
  const ways = { password: account.hasPassword, forgot: canForgot(config) };
  const trip = useTrip({ kind: "confirm", change }, name, ways);
  const said = lapsed ? SSO_WORDS.confirmAgain : notice !== null && typeof notice.outcome === "object" ? tripError(notice.outcome.error, { kind: "confirm", change }, name, ways) : null;
  const saidRef = useRef<HTMLParagraphElement>(null);
  const ownRef = useRef<HTMLParagraphElement>(null);
  const words = wordsRef ?? ownRef;
  useEffect(() => {
    if (said !== null) focusInCard(saidRef.current);
  }, [said]);
  const arrived = notice?.outcome === "confirmed" && proof === "confirmed";
  useEffect(() => {
    if (arrived) focusInCard(words.current);
  }, [arrived]);
  // Once the change can be made again, why it could not is old news.
  const why = said !== null && proof !== "confirmed" && <StatusLine message={said} drawn statusRef={saidRef} />;
  if (proof === "password") return why;
  const confirmed = proof === "confirmed";
  const atProvider = proof === "either" || proof === "provider";
  return (
    <>
      {why}
      <p ref={words} role={confirmed ? "status" : undefined} tabIndex={-1} style={{ ...muted, ...(confirmed ? { color: color.text } : {}), ...breaksAnywhere, outline: "none" }}>
        {confirmed ? SSO_WORDS.confirmed : atProvider ? confirmWith(name) : proof === "none" ? noWayWords(canForgot(config)) : unread ? SSO_WORDS.unread : SSO_WORDS.loading}
      </p>
      {proof === "none" && <ForgotLink config={config} />}
      {atProvider && (
        <>
          {trip.status}
          <SsoButton kind={proof === "either" ? "act" : "main"} aria-busy={trip.busy || undefined} onClick={() => trip.go(() => confirmAtProvider(change))}>
            Confirm with {name}
          </SsoButton>
          {proof === "either" && <OrLine>{SSO_WORDS.orCurrentPassword}</OrLine>}
        </>
      )}
    </>
  );
}

/** Below the words for an account with neither a password nor a link at this provider, such as after the owner changed the provider. */
function ForgotLink({ config }: { config: ServerConfig }) {
  if (!canForgot(config)) return null;
  return (
    <Link href="/forgot" style={linkAlone}>
      Forgot password
    </Link>
  );
}

/** The words for a refusal every sensitive change can meet: a wrong current password, the limits, a full queue, no connection. `forgot` says whether **Forgot password** gives a link here. */
function reauthError(err: unknown, passwordField: string, forgot: boolean): FormError {
  if (!(err instanceof ApiError)) return { field: null, text: commonWords(err) };
  switch (err.code) {
    case "wrong_password":
      return { field: passwordField, text: WORDS.wrongPassword };
    case "rate_limited":
      return { field: null, text: reauthSlowedWords(forgot) };
    case "invalid_body":
      return { field: passwordField, text: PASSWORD_REASONS.too_long };
    default:
      return { field: null, text: commonWords(err) };
  }
}

/** Whether the server no longer takes the fresh sign-in, or none was there: the card then asks for another. */
function confirmLapsed(err: unknown): boolean {
  return err instanceof ApiError && err.code === "sso_confirm_needed";
}

function Card({ id, title, titleRef, children }: { id: string; title: string; titleRef?: Ref<HTMLHeadingElement>; children: ReactNode }) {
  return (
    <section aria-labelledby={id} style={card()}>
      <h2 id={id} ref={titleRef} tabIndex={titleRef ? -1 : undefined} style={{ ...cardHeading, outline: "none" }}>
        {title}
      </h2>
      {children}
    </section>
  );
}

/**
 * The email change this device last asked for, while its link may still
 * be on its way. It is kept in memory only, as links are, so "Waiting for
 * you to confirm" outlasts a visit to another page but not a reload. The
 * server cannot say whether a change waits: with email its answer is the
 * same whether or not the address has an account, and only a link to a
 * free address is stored (section 4.8).
 */
let asked: { accountId: string; email: string; since: number } | null = null;

/**
 * Counts this device's password changes, each of which voids the email
 * change links sent before it. An email change whose `202` lands after one
 * asked for a link that already no longer works, so nothing waits on it.
 * Kept beside `asked`, since that answer can land after the page has gone.
 */
let linksVoided = 0;

/** The address a change of this account waits on, from this device, or null. A move that already happened, or a sign-in since, ends the wait. */
function waitingFor(account: AccountData): string | null {
  return asked && asked.accountId === account.id && asked.since === sessionGeneration() && asked.email !== account.email ? asked.email : null;
}

/**
 * The address, and **Change email**. With email the account keeps its
 * address until the link sent to the new one is confirmed, and every other
 * device is signed out then. Without email the change is made at once, and
 * every other device is signed out now. `passwordChanges` counts this
 * page's password changes, each of which voids a change still waiting.
 */
function EmailCard({ account, email, proving, onChanged, passwordChanges }: { account: AccountData; email: boolean; proving: Proving; onChanged: () => void; passwordChanges: number }) {
  const { proof } = proving;
  const [lapsed, setLapsed] = useState(false);
  const [next, setNext] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(() => waitingFor(account));
  const nextRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { newEmail: nextRef, emailPassword: passwordRef }, statusRef);
  const pending = waiting !== null && waiting !== account.email ? waiting : null;
  useEffect(() => {
    if (passwordChanges === 0) return;
    setWaiting(null);
    // "Check your email" too, since the link it sent no longer works.
    setDone((shown) => (shown === WORDS.emailChanged ? shown : null));
  }, [passwordChanges]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const to = normalizeEmail(next);
    // Checked here first, since the server checks the current password
    // before it can answer, which would spend one of the account's checks.
    if (to === null || to === account.email) {
      setError({ field: "newEmail", text: to === null ? WORDS.badEmail : WORDS.sameEmail });
      return;
    }
    if (proof !== "confirmed" && password === "") {
      setError({ field: "emailPassword", text: WORDS.noPassword });
      return;
    }
    setBusy(true);
    setError(null);
    setDone(null);
    setLapsed(false);
    const since = sessionGeneration();
    const voided = linksVoided;
    try {
      const moved = await changeEmail(proofSent(proof, password), to);
      // The device signed out or in since it asked, so nothing here is about the screen's account any more.
      if (sessionGeneration() !== since) return;
      setNext("");
      setPassword("");
      proving.reload();
      if (moved) {
        accountFieldsChanged(moved.id, { email: moved.email, emailConfirmed: moved.emailConfirmed }, since);
        setDone(WORDS.emailChanged);
        onChanged();
      } else if (linksVoided === voided) {
        // Otherwise a password change since voided the link this sent, so there is nothing to wait for or look for.
        asked = { accountId: account.id, email: to, since };
        setWaiting(to);
        setDone(changeSent(to));
      }
    } catch (err) {
      if (signedOutHere(err, since)) return;
      if (confirmLapsed(err)) {
        setLapsed(true);
        proving.reload();
      } else setError(emailChangeError(err, canForgot(proving.config)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card id="account-email" title="Email">
      <div>
        <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{account.email}</p>
        <p style={muted}>{WORDS.emailPrivate}</p>
      </div>
      {pending && <p style={{ ...muted, ...breaksAnywhere }}>{changeWaiting(pending)}</p>}
      <ProveHere proving={proving} lapsed={lapsed} />
      {formShows(proof) ? (
        <form noValidate onSubmit={submit} style={formFields}>
          <TextField id="newEmail" label="New email" autoComplete="email" {...emailInput} value={next} onChange={(e) => setNext(e.target.value)} error={error} inputRef={nextRef} />
          {proof !== "confirmed" && <TextField id="emailPassword" label="Current password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={error} inputRef={passwordRef} />}
          <StatusLine message={error?.text ?? done} drawn={error ? error.field === null : done !== null} tone={error ? "error" : "info"} statusRef={statusRef} />
          <Button kind="main" type="submit" aria-busy={busy || undefined} doing={DOING.save} style={{ alignSelf: "flex-start" }}>
            Change email
          </Button>
        </form>
      ) : (
        <StatusLine message={done} drawn={done !== null} tone="info" />
      )}
    </Card>
  );
}

/**
 * The words for a refused email change: the address's own refusals under
 * its field, a spent mail budget as emailChangeSlowed() places it, and the
 * rest as every sensitive change says them.
 */
function emailChangeError(err: unknown, forgot: boolean): FormError {
  if (err instanceof ApiError) {
    if (err.code === "email_taken") return { field: "newEmail", text: WORDS.emailTaken };
    // The account moved to this address since the page last heard, such as from a link opened on another device.
    if (err.code === "invalid_body" && err.detail.field === "email") return { field: "newEmail", text: WORDS.sameEmail };
    const slowed = err.code === "rate_limited" ? emailChangeSlowed(err.detail.limit, err.retryAfter) : null;
    if (slowed) return slowed;
  }
  return reauthError(err, "emailPassword", forgot);
}

function NameCard({ account, session }: { account: AccountData; session: ScreenSession }) {
  const [name, setName] = useState(account.displayName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [saved, setSaved] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { displayName: nameRef }, statusRef);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    const { since } = session;
    try {
      const next = await session.run((id) => changeName(id, name));
      accountFieldsChanged(next.id, { displayName: next.displayName }, since);
      setName(next.displayName);
      setSaved(true);
    } catch (err) {
      if (signedOutHere(err, since)) return;
      setError(err instanceof ApiError && err.code === "invalid_body" ? { field: "displayName", text: WORDS.badName } : { field: null, text: commonWords(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card id="account-name" title="Display name">
      <form noValidate onSubmit={submit} style={formFields}>
        <TextField id="displayName" label="Display name" autoComplete="nickname" value={name} onChange={(e) => setName(e.target.value)} error={error} inputRef={nameRef} />
        <StatusLine message={error?.text ?? (saved ? WORDS.nameSaved : null)} drawn={error ? error.field === null : saved} tone={error ? "error" : "info"} statusRef={statusRef} />
        <Button kind="main" type="submit" aria-busy={busy || undefined} doing={DOING.save} style={{ alignSelf: "flex-start" }}>
          Save
        </Button>
      </form>
    </Card>
  );
}

/**
 * A password change rotates this device's session, and its answer sets the
 * new token's cookie. When that answer comes after this device signed out
 * or in again, the cookie the answer just set can hold a live session the
 * screen does not show: the sign-out went with the old token, which ends
 * the session only within 2 minutes of the change (D-261129-40). Sign out
 * once more with it (D-261129-38). The cookie that was there before the
 * answer is gone either way, so the screen shows this device signed out.
 * If that sign-out fails, the browser still holds `changed`'s session, so
 * the screen shows that account signed in, with the failure and **Sign
 * out** again. A sign-out that succeeds deletes the device's copies of
 * unsaved edits, and says so (D-261202-36).
 */
async function signOutLate(changed: AccountData): Promise<void> {
  const since = sessionGeneration();
  try {
    await signOutRotated();
  } catch (err) {
    // The screen it shows next is a new one, whose words take focus.
    outcomeReplacesControl();
    signOutFailed(changed, commonWords(err), since);
    return;
  }
  signedOut(since);
}

function PasswordCard({ proving, link, onChanged }: { proving: Proving; link: AccountSso["link"]; onChanged: () => void }) {
  const { proof, config } = proving;
  const { hasPassword } = proving.account;
  const [lapsed, setLapsed] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [changed, setChanged] = useState<string | null>(null);
  const currentRef = useRef<HTMLInputElement>(null);
  const nextRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { currentPassword: currentRef, newPassword: nextRef }, statusRef);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (proof !== "confirmed" && current === "") {
      setError({ field: "currentPassword", text: WORDS.noPassword });
      return;
    }
    // A short new password is refused here, since the server checks the
    // current one first, which would spend one of the account's 30 checks
    // an hour and a hash on a change that cannot pass.
    if (newPasswordTooShort(next)) {
      setError({ field: "newPassword", text: PASSWORD_REASONS.too_short });
      return;
    }
    setBusy(true);
    setError(null);
    setChanged(null);
    setLapsed(false);
    const since = sessionGeneration();
    try {
      const changed = await changePassword(proofSent(proof, current), next);
      if (sessionGeneration() !== since) {
        await signOutLate(changed);
        return;
      }
      accountChanged(changed, since);
      setCurrent("");
      setNext("");
      setChanged(hasPassword ? WORDS.passwordChanged : WORDS.passwordSet);
      proving.reload();
      onChanged();
    } catch (err) {
      if (signedOutHere(err, since)) return;
      if (confirmLapsed(err)) {
        setLapsed(true);
        proving.reload();
      } else if (err instanceof ApiError && err.code === "password_rejected") setError({ field: "newPassword", text: passwordWords(err.detail.reason) });
      else if (err instanceof ApiError && err.code === "invalid_body" && err.detail.field === "newPassword") setError({ field: "newPassword", text: PASSWORD_REASONS.too_long });
      else setError(reauthError(err, "currentPassword", canForgot(config)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card id="account-password" title="Password">
      <ProveHere proving={proving} lapsed={lapsed} />
      {formShows(proof) && (
        <form noValidate onSubmit={submit} style={formFields}>
          {proof !== "confirmed" && <TextField id="currentPassword" label="Current password" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} error={error} inputRef={currentRef} />}
          <NewPasswordField id="newPassword" label="New password" value={next} onChange={setNext} error={error} inputRef={nextRef} />
          <StatusLine message={error?.text ?? changed} drawn={error ? error.field === null : changed !== null} tone={error ? "error" : "info"} statusRef={statusRef} />
          {/* A thief's link outlasts the password change, so the change points at it. With passwords off only a reset removes one. */}
          {changed !== null && link !== null && config.passwordLogin && <p style={{ ...muted, ...breaksAnywhere }}>{staysLinked(link.label, config.sso?.name ?? "")}</p>}
          <Button kind="main" type="submit" aria-busy={busy || undefined} doing={DOING.save} style={{ alignSelf: "flex-start" }}>
            {hasPassword ? "Change password" : "Set password"}
          </Button>
        </form>
      )}
    </Card>
  );
}

/**
 * **Single sign-on** (docs/design/sso.md, sections 3.2 and 9): links the
 * account to its person at the provider, or unlinks it. Either takes the
 * current password, so a borrowed open session cannot add a way in. An
 * account whose link is its only way in cannot unlink it.
 */
function SsoCard({ account, config, name, link, notice, onUnlinked }: { account: AccountData; config: ServerConfig; name: string; link: LinkState; notice: AccountNotice | null; onUnlinked: () => void }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [done, setDone] = useState(notice?.outcome === "linked" ? linkedNow(name) : null);
  const ways = { password: account.hasPassword && config.passwordLogin, forgot: canForgot(config) };
  const [came] = useState(notice !== null && typeof notice.outcome === "object" ? tripError(notice.outcome.error, { kind: "link" }, name, ways) : null);
  const trip = useTrip({ kind: "link" }, name, ways);
  const passwordRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  useFocusOnError(error, { ssoPassword: passwordRef }, statusRef);
  const linked = link.sso?.link ?? null;
  const ready = link.sso !== null;
  useEffect(() => {
    if (notice !== null && ready) focusInCard(notice.outcome === "back" ? titleRef.current : statusRef.current);
  }, [ready]);
  useOutcomeFocus(statusRef, ready, link.sso);

  /** Reads the link again. When that turns one form into the other, the words of what was just done stay on the card and take the focus. */
  function reread() {
    outcomeReplacesControl();
    link.reload();
  }

  /** Whether the password was typed, which both forms ask for. */
  function typed(): boolean {
    setDone(null);
    setError(password === "" ? { field: "ssoPassword", text: WORDS.noPassword } : null);
    return password !== "";
  }

  function startLink(e: FormEvent) {
    e.preventDefault();
    if (trip.starting() || !typed()) return;
    const since = sessionGeneration();
    trip.go(
      () => linkAtProvider(password),
      (err) => {
        if (signedOutHere(err, since)) return true;
        // Linked from another tab or device since the page read it. The trip's own line goes with the form.
        if (err instanceof ApiError && err.code === "sso_linked") {
          setError({ field: null, text: tripError(err, { kind: "link" }, name, ways) });
          reread();
          return true;
        }
        const words = reauthError(err, "ssoPassword", ways.forgot);
        const own = err instanceof ApiError && (err.code === "wrong_password" || err.code === "rate_limited" || err.code === "invalid_body");
        if (own) setError(words);
        return own;
      },
    );
  }

  async function startUnlink(e: FormEvent) {
    e.preventDefault();
    if (busy || !typed()) return;
    setBusy(true);
    const since = sessionGeneration();
    try {
      await unlinkSso(password);
      if (sessionGeneration() !== since) return;
      setPassword("");
      setDone(SSO_WORDS.unlinked);
      reread();
      onUnlinked();
    } catch (err) {
      if (signedOutHere(err, since)) return;
      if (err instanceof ApiError && err.code === "sso_only_way_in") {
        setError({ field: null, text: SSO_WORDS.onlyWayIn });
        reread();
      } else setError(reauthError(err, "ssoPassword", ways.forgot));
    } finally {
      setBusy(false);
    }
  }

  const words = error?.text ?? done ?? came;
  const status = <StatusLine message={words} drawn={error ? error.field === null : words !== null} tone={error || (done === null && came !== null) ? "error" : "info"} statusRef={statusRef} />;
  const field = <TextField id="ssoPassword" label="Current password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={error} inputRef={passwordRef} />;
  return (
    <Card id="account-sso" title={SSO_WORDS.cardTitle} titleRef={titleRef}>
      {link.sso === null ? (
        link.error === null ? (
          <p style={muted}>{SSO_WORDS.loading}</p>
        ) : (
          <>
            <StatusLine message={commonWords(link.error)} drawn />
            <Button onClick={link.reload} style={{ alignSelf: "flex-start" }}>
              Try again
            </Button>
          </>
        )
      ) : linked !== null ? (
        <>
          <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{linkedTo(linked.label, name)}</p>
          {!config.passwordLogin || !account.hasPassword ? (
            <>
              <p style={muted}>{config.passwordLogin ? SSO_WORDS.onlyWayIn : SSO_WORDS.linkAnother}</p>
              {status}
            </>
          ) : (
            <form noValidate onSubmit={(e) => void startUnlink(e)} style={formFields}>
              <p style={muted}>{SSO_WORDS.unlinks}</p>
              {field}
              {status}
              <Button type="submit" aria-busy={busy || undefined} style={{ alignSelf: "flex-start" }}>
                Unlink
              </Button>
            </form>
          )}
        </>
      ) : account.hasPassword ? (
        <form noValidate onSubmit={startLink} style={formFields}>
          <p style={{ ...muted, ...breaksAnywhere }}>{linkOffer(name, config.passwordLogin)}</p>
          {field}
          {status}
          {trip.status}
          <SsoButton kind="main" type="submit" aria-busy={trip.busy || undefined}>
            Link {name}
          </SsoButton>
        </form>
      ) : (
        <>
          {status}
          <p style={muted}>{noWayWords(canForgot(config))}</p>
          <ForgotLink config={config} />
        </>
      )}
    </Card>
  );
}

const WHEN = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function DevicesCard({ version }: { version: number }) {
  const [devices, setDevices] = useState<SessionInfo[] | null>(null);
  const [message, setMessage] = useState<{ text: string; tone: "error" | "info" } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const statusRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    let current = true;
    const since = sessionGeneration();
    getSessions().then(
      (list) => current && setDevices(list),
      (err: unknown) => {
        if (!current || signedOutHere(err, since)) return;
        setMessage({ text: commonWords(err), tone: "error" });
      },
    );
    return () => {
      current = false;
    };
  }, [version, reload]);

  async function act(key: string, action: () => Promise<void>, done: string | null) {
    if (busy) return;
    setBusy(key);
    setMessage(null);
    const since = sessionGeneration();
    try {
      await action();
      if (done) setMessage({ text: done, tone: "info" });
    } catch (err) {
      if (signedOutHere(err, since)) return;
      // A device another page signed out first is gone either way, so the fresh list says enough.
      if (!(err instanceof ApiError && err.code === "not_found")) setMessage({ text: commonWords(err), tone: "error" });
    } finally {
      setBusy(null);
      // The button that acted goes with its row, or with the last other
      // device, once the list reloads, so focus waits on the status line
      // rather than dropping to the page.
      statusRef.current?.focus();
      setReload((n) => n + 1);
    }
  }

  const others = devices?.filter((d) => !d.current) ?? [];
  // A device signed out leaves its place to the next one's **Sign out**, or on a phone to **Sign out all other devices**.
  const guard = usePressGuard(devices?.map((d) => d.id) ?? []);
  return (
    <Card id="account-devices" title="Signed-in devices">
      {devices === null && message === null && <p style={muted}>Loading your devices…</p>}
      {devices && (
        <ul {...guard} style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" }}>
          {devices.map((d, i) => (
            <li key={d.id} style={{ display: "flex", alignItems: "center", gap: gap.within, ...cardRow(i, devices.length) }}>
              <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
                <span style={{ fontWeight: weight.strong, ...breaksAnywhere }}>{d.device}</span>
                <span style={{ color: color.textMuted, fontSize: font.small }}>{d.current ? "This device" : `Last used ${WHEN.format(new Date(d.lastUsedAt))}`}</span>
              </div>
              {!d.current && (
                <Button sign="log-out" aria-label={`Sign out ${d.device}, last used ${WHEN.format(new Date(d.lastUsedAt))}`} aria-busy={busy === d.id || undefined} onClick={() => void act(d.id, () => endSession(d.id), WORDS.deviceSignedOut)}>
                  Sign out
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {others.length > 0 && (
        <Button {...guard} sign="log-out" aria-busy={busy === "others" || undefined} onClick={() => void act("others", signOutOthers, WORDS.othersSignedOut)} style={{ alignSelf: "flex-start" }}>
          Sign out all other devices
        </Button>
      )}
      <StatusLine message={message?.text ?? null} drawn tone={message?.tone ?? "info"} statusRef={statusRef} />
    </Card>
  );
}

function DeleteCard({ proving }: { proving: Proving }) {
  const { proof } = proving;
  const [lapsed, setLapsed] = useState(false);
  // A trip that confirmed it, or failed to, comes back to the step it left.
  const [confirming, setConfirming] = useState(proving.notice !== null);
  const proveRef = useRef<HTMLParagraphElement>(null);
  // Set by a press of Delete account, so a return from the provider keeps its focus on what the trip led to.
  const pressed = useRef(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  // The campaigns this account is the only DM of, from a refusal, which names each with a link to its Settings.
  const [onlyDm, setOnlyDm] = useState<OnlyDmCampaign[] | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const onlyDmRef = useRef<HTMLParagraphElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  // Set by Cancel only, so the first render leaves focus where it is.
  const cancelled = useRef(false);
  useFocusOnError(error, { deletePassword: passwordRef }, statusRef);
  useEffect(() => {
    if (onlyDm) onlyDmRef.current?.focus();
  }, [onlyDm]);

  useEffect(() => {
    if (confirming) {
      if (pressed.current) (proof === "password" ? passwordRef.current : proveRef.current)?.focus();
      pressed.current = false;
    }
    // Cancel unmounts the form that holds focus, so focus goes back to the button that opened it.
    else if (cancelled.current) openRef.current?.focus();
    cancelled.current = false;
  }, [confirming]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (proof !== "confirmed" && password === "") {
      setError({ field: "deletePassword", text: WORDS.noPassword });
      return;
    }
    setBusy(true);
    setError(null);
    setOnlyDm(null);
    setLapsed(false);
    const since = sessionGeneration();
    try {
      await deleteAccount(proofSent(proof, password));
      // The epoch and every copy of unsaved edits go with the account (docs/design/m3-pages.md, section 5.6).
      await accountDeleted();
      navigate("/signin", { replace: true });
    } catch (err) {
      setBusy(false);
      if (signedOutHere(err, since)) return;
      const campaigns = onlyDmCampaignsOf(err);
      if (campaigns) setOnlyDm(campaigns);
      else if (confirmLapsed(err)) {
        setLapsed(true);
        proving.reload();
      } else setError(reauthError(err, "deletePassword", canForgot(proving.config)));
    }
  }

  return (
    <Card id="account-delete" title="Delete account">
      <p style={muted}>{WORDS.deleteWarning}</p>
      {!confirming ? (
        <Button
          ref={openRef}
          kind="remove"
          sign="trash-2"
          onClick={() => {
            pressed.current = true;
            setConfirming(true);
          }}
          style={{ alignSelf: "flex-start" }}
        >
          Delete account
        </Button>
      ) : (
        <>
          <ProveHere proving={proving} lapsed={lapsed} wordsRef={proveRef} />
          <form noValidate onSubmit={submit} style={formFields}>
            {formShows(proof) && proof !== "confirmed" && (
              <TextField id="deletePassword" label="Current password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={error} inputRef={passwordRef} />
            )}
            <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
            {onlyDm && <OnlyDmWords campaigns={onlyDm} wordsRef={onlyDmRef} />}
            <Foot
              leave={
                <Button
                  kind="leave"
                  onClick={() => {
                    cancelled.current = true;
                    setConfirming(false);
                    setPassword("");
                    setError(null);
                    setOnlyDm(null);
                    setLapsed(false);
                  }}
                >
                  Cancel
                </Button>
              }
            >
              {formShows(proof) && (
                <Button kind="remove" armed sign="trash-2" type="submit" aria-busy={busy || undefined} doing={DOING.delete}>
                  Delete my account
                </Button>
              )}
            </Foot>
          </form>
        </>
      )}
    </Card>
  );
}

/**
 * Why the account cannot be deleted yet, `onlyDmWords()`, with each
 * campaign's name a link to its Settings, a box at least 44 px each way
 * (D-261201-115), so the lines that hold a link grow taller.
 */
function OnlyDmWords({ campaigns, wordsRef }: { campaigns: OnlyDmCampaign[]; wordsRef: Ref<HTMLParagraphElement> }) {
  const parts = onlyDmWords(campaigns);
  const sentence: ReactNode[] = [];
  // Words after a link start where its punctuation ends, since that goes inside the link.
  let from = 0;
  parts.forEach((part, i) => {
    if (typeof part === "string") {
      sentence.push(<Fragment key={i}>{part.slice(from)}</Fragment>);
      from = 0;
      return;
    }
    // The comma or full stop after a name goes inside the link's box, joined to the name's last character so no line break parts them. Outside the box, a line could break before the mark and leave it alone at the start of the next line. A mark grouped beside the box sat by a wrapped name's first line (OPUS9-R2-1).
    const next = parts[i + 1];
    const punctuation = typeof next === "string" ? (/^\S*/.exec(next)?.[0] ?? "") : "";
    from = punctuation.length;
    const [head, last] = punctuation ? splitLastCharacter(part.name) : [part.name, ""];
    sentence.push(
      <Link key={part.id} href={`/c/${part.id}/settings`} style={inlineTarget}>
        <span>
          {head && <span style={underlined}>{head}</span>}
          {punctuation && (
            <span style={{ whiteSpace: "nowrap" }}>
              <span style={underlined}>{last}</span>
              <span style={{ color: color.dangerText }}>{punctuation}</span>
            </span>
          )}
        </span>
      </Link>,
    );
  });
  return (
    <p ref={wordsRef} role="status" tabIndex={-1} style={{ ...muted, color: color.dangerText, outline: "none", ...breaksAnywhere }}>
      {sentence}
    </p>
  );
}

/**
 * A link inside a sentence as a box of its own, at least 44 px each way,
 * with its name, and the mark after it, centred as one and sitting on the
 * sentence's baseline. Padding on an inline link left a short name such
 * as "Oz" a target narrower than 44 px, and let a link reach into the
 * lines above and below it, where a tap could open another campaign's
 * Settings. A name too long for the rest of a line starts on the next,
 * and one too long for a whole line wraps inside its box. Only the name
 * is underlined, so the box has no underline of its own.
 */
const inlineTarget: CSSProperties = { display: "inline-flex", alignItems: "center", justifyContent: "center", minWidth: touch, minHeight: touch, maxWidth: "100%", color: color.link, textDecoration: "none" };

const underlined: CSSProperties = { textDecoration: "underline" };
