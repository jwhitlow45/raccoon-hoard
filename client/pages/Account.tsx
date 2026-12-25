import { Fragment, useCallback, useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode, type Ref } from "react";
import { newPasswordTooShort, normalizeEmail, type Account as AccountData, type AccountSso, type SensitiveChange, type ServerConfig } from "#shared/accounts.ts";
import type { OnlyDmCampaign } from "#shared/campaigns.ts";
import { AskStep } from "../components/AskStep.tsx";
import { Button } from "../components/Button.tsx";
import { Fold, FoldCard } from "../components/Folds.tsx";
import { Foot } from "../components/Foot.tsx";
import { Link } from "../components/Link.tsx";
import { OrLine, SsoButton, useTrip } from "../components/SsoButton.tsx";
import { breaksAnywhere, card, cardHeading, cardRow, emailInput, type FormError, formFields, linkAlone, muted, NewPasswordField, StatusLine, TextField, useFocusOnError } from "../components/Form.tsx";
import { LookSettings } from "../components/LookSettings.tsx";
import { LostLine } from "../components/LostLine.tsx";
import { openAfterPress } from "../components/openAfterPress.ts";
import { PageColumn, PageTitle } from "../components/PageColumn.tsx";
import { usePressGuard } from "../components/rowsInPlace.ts";
import { guardDoubleTap } from "../components/doubleTap.ts";
import { TryAgain } from "../components/TryAgain.tsx";
import { changeSent, changeWaiting, commonWords, emailChangeSlowed, onlyDmWords, PASSWORD_REASONS, passwordWords, reauthSlowedWords, splitLastCharacter, WORDS } from "../lib/accountWords.ts";
import { onlyDmCampaignsOf } from "../lib/campaignWords.ts";
import { ApiError, changeEmail, changeName, changePassword, deleteAccount, endSession, getAccountSso, getSessions, signOutOthers, unlinkSso } from "../lib/api.ts";
import { deviceRows, type DeviceRow } from "../lib/deviceRows.ts";
import { useOpenLines } from "../lib/navigation.ts";
import { focusWaits, outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { useRowsBusy } from "../lib/rowsBusy.ts";
import { accountChanged, accountFieldsChanged, sessionGeneration, signedOut, signOutFailed } from "../lib/session.ts";
import { accountDeleted, signOutRotated } from "../lib/signOut.ts";
import { screenSession, type ScreenSession } from "../lib/pageSession.ts";
import { accountNotice, clearAccountNotice, confirmAtProvider, linkAtProvider, type AccountNotice } from "../lib/ssoTrip.ts";
import { canForgot, confirmWith, linkedNow, linkedTo, linkOffer, noWayWords, proofFor, SSO_WORDS, staysLinked, tripError, type Proof } from "../lib/ssoWords.ts";
import { color, font, gap, leading, touch, weight } from "../lib/theme.ts";
import { DOING } from "../lib/working.ts";

/**
 * The Account page, `/account` (docs/design/m1-accounts.md, sections 4.4,
 * 4.6 and 7, Appendix F): the address and **Change email**, the display
 * name, the password, **Single sign-on** and **Signed-in devices**, each a
 * line of one card that says what it holds and opens its own form, then
 * **Look** (docs/design/m6-players.md, section 5.12), which saves as it is
 * used and is always open, so whoever needs larger letters finds it, and
 * **Delete account** apart from both. The browser's Back shuts an open line
 * before it leaves the page (lib/navigation.ts). A session that ended
 * elsewhere while the page was open signs this device out, so the next
 * screen is Sign in.
 *
 * Every request names the session the page began under, and the server
 * refuses it once another account signed in here (D-261223-615 of
 * docs/design/m6-players.md). App.tsx then stops the page: what it shows is
 * the account before.
 *
 * On a server with single sign-on (docs/design/sso.md, section 9) a line
 * links the provider and unlinks it, and an account whose password doesn't
 * count confirms each sensitive change with a fresh sign-in there. That
 * trip leaves the page, and comes back to the line it was for, opened.
 */
export function Account({ account, narrow, config }: { account: AccountData; narrow: boolean; config: ServerConfig }) {
  const { email } = config;
  const [session] = useState(screenSession);
  const link = useLink(session, config.sso !== null);
  // Read in the first render and dropped after it, so a later visit starts plain.
  const [notice] = useState(accountNotice);
  useEffect(clearAccountNotice, []);
  const proving = (change: SensitiveChange): Proving => ({ session, change, proof: proofFor(change, account, config, link.sso), unread: link.error !== null, account, config, notice: notice?.card === change ? notice : null, reload: link.reload });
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
  const { isOpen, toggle } = useOpenLines();
  const line = (id: string): Line => ({
    id: `account-${id}`,
    level: 2,
    whole: true,
    open: isOpen(id),
    toggle: () => {
      // What stands under it comes up to where the second tap of the same finger lands.
      if (isOpen(id)) guardDoubleTap();
      toggle(id);
    },
  });
  return (
    <PageColumn narrow={narrow} width="form">
      <PageTitle>Account</PageTitle>
      <FoldCard>
        <EmailLine line={line("email")} account={account} email={email} proving={proving("email")} onChanged={devicesChanged} passwordChanges={passwordChanges} />
        <NameLine line={line("name")} account={account} session={session} />
        <PasswordLine line={line("password")} proving={proving("password")} link={link.sso?.link ?? null} onChanged={passwordChanged} />
        {config.sso !== null && <SsoLine line={line("sso")} session={session} account={account} config={config} name={config.sso.name} link={link} notice={notice?.card === "sso" ? notice : null} onUnlinked={devicesChanged} />}
        <DevicesLine line={line("devices")} session={session} version={devicesVersion} />
      </FoldCard>
      <Card id="account-look" title="Look">
        <LookSettings session={session} />
      </Card>
      <DeleteCard proving={proving("delete")} />
    </PageColumn>
  );
}

/** What a line of the card knows of itself (components/Folds.tsx). */
type Line = { id: string; level: 2; whole: true; open: boolean; toggle: () => void };

/** What stands in an open line, clear of the raised fill that its line has under a mouse. */
const linePart: CSSProperties = { ...formFields, paddingTop: gap.line };

/** What a line said of its last change goes as the line shuts, so it opens plain. */
function useShut(line: Line, forget: () => void): void {
  useEffect(() => {
    if (!line.open) forget();
  }, [line.open]);
}

/** The way out of a line's form, which shuts the line and drops what was typed. */
function LineCancel({ line, drop }: { line: Line; drop: () => void }) {
  return (
    <Button
      kind="leave"
      onClick={() => {
        drop();
        line.toggle();
      }}
    >
      Cancel
    </Button>
  );
}

/**
 * The end of a line's form: its main step, **Cancel**, and the word that
 * says it worked, whose whole sentence a screen reader hears. `about` is
 * the id of the words above the form, which the step says with its own. What
 * takes a sentence to say stands under them, so neither button moves.
 */
function LineFoot({ line, busy, guard, act, about, drop, worked, error, words = null, statusRef }: { line: Line; busy: boolean; guard?: ReturnType<typeof usePressGuard>; act: string; about?: string; drop: () => void; worked: { word: string; sentence: string | null; shown: boolean }; error: FormError | null; words?: string | null; statusRef: Ref<HTMLParagraphElement> }) {
  return (
    <>
      <Foot leave={<LineCancel line={line} drop={drop} />} said={{ word: worked.word, shown: worked.shown }}>
        <Button {...guard} kind="main" type="submit" aria-describedby={about} aria-busy={busy || undefined} doing={DOING.save}>
          {act}
        </Button>
      </Foot>
      <StatusLine message={error?.text ?? words ?? (worked.shown ? worked.sentence : null)} drawn={error ? error.field === null : words !== null} tone={error ? "error" : "info"} statusRef={statusRef} />
    </>
  );
}

/** An address that is too long for its line breaks before its "@" where it can. */
function Address({ email }: { email: string }) {
  const at = email.lastIndexOf("@");
  return (
    <>
      {email.slice(0, at)}
      <wbr />
      {email.slice(at)}
    </>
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
function useLink(session: ScreenSession, asked: boolean): LinkState {
  const [state, setState] = useState<{ sso: AccountSso | null; error: unknown }>({ sso: null, error: null });
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!asked) return;
    let current = true;
    const since = sessionGeneration();
    session.run(getAccountSso).then(
      (sso) => current && setState({ sso, error: null }),
      (error: unknown) => {
        if (current && !signedOutHere(error, since)) setState({ sso: null, error });
      },
    );
    return () => {
      current = false;
    };
  }, [session, asked, version]);
  const reload = useCallback(() => setVersion((n) => n + 1), []);
  return { ...state, reload };
}

/** What a sensitive change's form needs to have its person prove who they are (docs/design/sso.md, section 3.3), with the page's session, which each change names. `unread` says the server's answer on the link failed, and `notice` is what a trip that began on this form left. */
type Proving = { session: ScreenSession; change: SensitiveChange; proof: Proof; unread: boolean; account: AccountData; config: ServerConfig; notice: AccountNotice | null; reload: () => void };

/** Whether the change's form shows: once something can prove who is here. A fresh sign-in comes before it, since the trip would lose what was typed. */
const formShows = (proof: Proof) => proof === "password" || proof === "either" || proof === "confirmed";
/** What the change sends: the password, or nothing where the fresh sign-in's cookie stands in for it. */
const proofSent = (proof: Proof, password: string) => (proof === "confirmed" ? undefined : password);

/** Whether the focus stands in the form under `words`, or fell to the page as that form went, or its button in Safari, which gives a pressed button none. */
function focusWasInForm(words: HTMLElement | null): boolean {
  const at = document.activeElement;
  return at === null || at === document.body || words?.closest("section")?.querySelector("form")?.contains(at) === true;
}

/** Focuses the words a trip came back to, with their whole line or card in view. */
function focusInCard(words: HTMLElement | null): void {
  words?.focus({ preventScroll: true });
  words?.closest("section")?.scrollIntoView({ block: "center" });
}

/**
 * What stands above a sensitive change's form when the current password
 * alone does not settle who is here: **Confirm with {name}**, what it led
 * to, or that this account has no way yet. `lapsed` says the server no
 * longer took the fresh sign-in the form was shown for, and `leave` is the
 * way out where that sign-in is all there is to do yet. `open` is false
 * while the form is kept in a line that is shut. The words are one element
 * whatever they say, so the focus stays on them when the server's answer
 * changes them.
 */
function ProveHere({ proving, open, lapsed, leave }: { proving: Proving; open: boolean; lapsed: boolean; leave?: ReactNode }) {
  const { session, change, proof, unread, account, config, notice } = proving;
  const name = config.sso?.name ?? "";
  const ways = { password: account.hasPassword, forgot: canForgot(config) };
  const trip = useTrip({ kind: "confirm", change }, name, ways, open);
  const said = lapsed ? SSO_WORDS.confirmAgain : notice !== null && typeof notice.outcome === "object" ? tripError(notice.outcome.error, { kind: "confirm", change }, name, ways) : null;
  // Once the change can be made again, why it could not is old news.
  const drawn = proof === "confirmed" ? null : said;
  const saidRef = useRef<HTMLParagraphElement>(null);
  const words = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    // In a line shut meanwhile the words can't take the focus, and the page stays where its person is, as it does for somebody who went on to another line.
    if (drawn !== null && open && focusWasInForm(saidRef.current)) focusInCard(saidRef.current);
  }, [drawn]);
  const arrived = notice?.outcome === "confirmed" && proof === "confirmed";
  useEffect(() => {
    if (arrived) focusInCard(words.current);
  }, [arrived]);
  const why = drawn !== null && <StatusLine message={drawn} drawn statusRef={saidRef} />;
  if (proof === "password") return why;
  const confirmed = proof === "confirmed";
  const atProvider = proof === "either" || proof === "provider";
  return (
    <>
      {why}
      <p ref={words} id={`${change}-proof`} role={confirmed ? "status" : undefined} tabIndex={-1} style={{ ...muted, ...(confirmed ? { color: color.text } : {}), ...breaksAnywhere, outline: "none" }}>
        {confirmed ? SSO_WORDS.confirmed : atProvider ? confirmWith(name) : proof === "none" ? noWayWords(canForgot(config)) : unread ? SSO_WORDS.unread : SSO_WORDS.loading}
      </p>
      {proof === "none" && <ForgotLink config={config} />}
      {atProvider && (
        <>
          {trip.status}
          {/* Beside the current password it only stands in for the field. The form's own button is the main step. */}
          <Foot leave={proof === "provider" && leave}>
            <SsoButton kind={proof === "either" ? "act" : "main"} aria-describedby={`${change}-proof`} {...trip.waiting} onClick={() => trip.go(() => confirmAtProvider(session, change))}>
              Confirm with {name}
            </SsoButton>
          </Foot>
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

/** Whether the server no longer takes the fresh sign-in, or none was there: the form then asks for another. */
function confirmLapsed(err: unknown): boolean {
  return err instanceof ApiError && err.code === "sso_confirm_needed";
}

function Card({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} style={card()}>
      <h2 id={id} style={cardHeading}>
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
function EmailLine({ line, account, email, proving, onChanged, passwordChanges }: { line: Line; account: AccountData; email: boolean; proving: Proving; onChanged: () => void; passwordChanges: number }) {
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
  // Pressed again as the answer empties the fields, it would refuse the empty ones where it says what it did.
  const guard = usePressGuard([done ?? ""]);
  useFocusOnError(error, { newEmail: nextRef, emailPassword: passwordRef }, statusRef);
  useOutcomeFocus(statusRef, done !== null && !formShows(proof));
  const pending = waiting !== null && waiting !== account.email ? waiting : null;
  useEffect(() => {
    if (passwordChanges === 0) return;
    setWaiting(null);
    // "Check your email" too, since the link it sent no longer works.
    setDone((shown) => (shown === WORDS.emailChanged ? shown : null));
  }, [passwordChanges]);
  useShut(line, () => setDone(null));

  function drop() {
    setNext("");
    setPassword("");
    setError(null);
    setLapsed(false);
  }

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
      const moved = await proving.session.run((id) => changeEmail(id, proofSent(proof, password), to));
      // The device signed out or in since it asked, so nothing here is about the screen's account any more.
      if (sessionGeneration() !== since) return;
      setNext("");
      setPassword("");
      // The spent sign-in was this account's only proof, so the form goes, with the button that was pressed.
      if (!proving.account.hasPassword) outcomeReplacesControl();
      confirmSpent(proving);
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
    <Fold {...line} title="Email" value={<Address email={account.email} />} under={pending && !line.open ? changeWaiting(pending) : undefined} types>
      <div style={linePart}>
        <p id="email-about" style={muted}>
          {WORDS.emailPrivate}
        </p>
        {pending && <p style={{ ...muted, ...breaksAnywhere }}>{changeWaiting(pending)}.</p>}
        <ProveHere proving={proving} open={line.open} lapsed={lapsed} leave={<LineCancel line={line} drop={drop} />} />
        {formShows(proof) ? (
          <form noValidate onSubmit={submit} style={formFields}>
            <TextField id="newEmail" label="New email" autoComplete="email" {...emailInput} value={next} onChange={(e) => setNext(e.target.value)} error={error} inputRef={nextRef} />
            {proof !== "confirmed" && <TextField id="emailPassword" label="Current password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={error} inputRef={passwordRef} />}
            <LineFoot line={line} busy={busy} guard={guard} act="Change email" about="email-about" drop={drop} worked={{ word: "Changed", sentence: done, shown: done === WORDS.emailChanged }} error={error} words={done === WORDS.emailChanged ? null : done} statusRef={statusRef} />
          </form>
        ) : (
          <StatusLine message={done} drawn={done !== null} tone="info" statusRef={statusRef} />
        )}
      </div>
    </Fold>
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

/** The change went out with the fresh sign-in, which is spent, so the form gives way to what asks for another. */
function confirmSpent({ proof, reload }: Proving): void {
  if (proof === "confirmed") guardDoubleTap();
  reload();
}

function NameLine({ line, account, session }: { line: Line; account: AccountData; session: ScreenSession }) {
  const [name, setName] = useState(account.displayName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [saved, setSaved] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { displayName: nameRef }, statusRef);
  useShut(line, () => setSaved(false));

  function drop() {
    setName(account.displayName);
    setError(null);
  }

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
    <Fold {...line} title="Display name" value={account.displayName} types>
      <form noValidate onSubmit={submit} style={linePart}>
        <TextField id="displayName" label="New name" autoComplete="nickname" value={name} onChange={(e) => setName(e.target.value)} error={error} inputRef={nameRef} />
        <LineFoot line={line} busy={busy} act="Save" drop={drop} worked={{ word: "Saved", sentence: WORDS.nameSaved, shown: saved }} error={error} statusRef={statusRef} />
      </form>
    </Fold>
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

/**
 * **Password**. An account that had none says that one is set and no more
 * until the line is opened again, since the form then asks for it.
 */
function PasswordLine({ line, proving, link, onChanged }: { line: Line; proving: Proving; link: AccountSso["link"]; onChanged: () => void }) {
  const { proof, config } = proving;
  const { hasPassword } = proving.account;
  const [lapsed, setLapsed] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [changed, setChanged] = useState<string | null>(null);
  // As it was before the change that the line still tells of.
  const [had, setHad] = useState(hasPassword);
  if (changed === null && had !== hasPassword) setHad(hasPassword);
  const currentRef = useRef<HTMLInputElement>(null);
  const nextRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  // As **Change email**'s is.
  const guard = usePressGuard([changed ?? ""]);
  useFocusOnError(error, { currentPassword: currentRef, newPassword: nextRef }, statusRef);
  useOutcomeFocus(statusRef, changed !== null);
  useShut(line, () => setChanged(null));

  function drop() {
    setCurrent("");
    setNext("");
    setError(null);
    setLapsed(false);
  }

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
      const changed = await proving.session.run((id) => changePassword(id, proofSent(proof, current), next));
      if (sessionGeneration() !== since) {
        await signOutLate(changed);
        return;
      }
      accountChanged(changed, since);
      setCurrent("");
      setNext("");
      if (!had) outcomeReplacesControl();
      setChanged(had ? WORDS.passwordChanged : WORDS.passwordSet);
      confirmSpent(proving);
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
    <Fold {...line} title="Password" value={hasPassword ? undefined : WORDS.noPasswordYet} types>
      <div style={linePart}>
        {!had && changed !== null ? (
          <StatusLine message={changed} drawn tone="info" statusRef={statusRef} />
        ) : (
          <>
            <ProveHere proving={proving} open={line.open} lapsed={lapsed} leave={<LineCancel line={line} drop={drop} />} />
            {formShows(proof) && (
              <form noValidate onSubmit={submit} style={formFields}>
                {proof !== "confirmed" && <TextField id="currentPassword" label="Current password" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} error={error} inputRef={currentRef} />}
                <NewPasswordField id="newPassword" label="New password" value={next} onChange={setNext} error={error} inputRef={nextRef} />
                <LineFoot line={line} busy={busy} guard={guard} act={had ? "Change password" : "Set password"} drop={drop} worked={{ word: "Changed", sentence: changed, shown: changed !== null }} error={error} statusRef={statusRef} />
              </form>
            )}
          </>
        )}
        {/* A thief's link outlasts the password change, so the change points at it. With passwords off only a reset removes one. */}
        {changed !== null && link !== null && config.passwordLogin && <p style={{ ...muted, ...breaksAnywhere }}>{staysLinked(link.label, config.sso?.name ?? "")}</p>}
      </div>
    </Fold>
  );
}

/**
 * **Single sign-on** (docs/design/sso.md, sections 3.2 and 9): links the
 * account to its person at the provider, or unlinks it. Either takes the
 * current password, so a borrowed open session cannot add a way in. An
 * account whose link is its only way in cannot unlink it. **Unlink** needs
 * the password above it, so the opened line is already the step that asks.
 *
 * What was just done stands alone until the line is opened again, so the
 * other form's button never comes up where this one's was.
 */
function SsoLine({ line, session, account, config, name, link, notice, onUnlinked }: { line: Line; session: ScreenSession; account: AccountData; config: ServerConfig; name: string; link: LinkState; notice: AccountNotice | null; onUnlinked: () => void }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [done, setDone] = useState<"linked" | "unlinked" | null>(notice?.outcome === "linked" ? "linked" : null);
  const ways = { password: account.hasPassword && config.passwordLogin, forgot: canForgot(config) };
  const [came, setCame] = useState(notice !== null && typeof notice.outcome === "object" ? tripError(notice.outcome.error, { kind: "link" }, name, ways) : null);
  const trip = useTrip({ kind: "link" }, name, ways, line.open);
  const passwordRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const lineRef = useRef<HTMLButtonElement>(null);
  useFocusOnError(error, { ssoPassword: passwordRef }, statusRef);
  const ready = link.sso !== null;
  // The server's answer says so too, a moment later.
  const linked = done === "unlinked" ? null : (link.sso?.link ?? null);
  // Another tab's change turns one form into the other, and the other's button comes up under the finger, or links
  // somebody else, whom **Unlink** then speaks of.
  const guard = usePressGuard([linked === null ? "link" : `unlink ${linked.label}`]);
  // "Linked." shows at once, before the server says with whom.
  const shown = ready || done !== null;
  useEffect(() => {
    if (notice !== null && shown) focusInCard(notice.outcome === "back" ? lineRef.current : statusRef.current);
  }, [shown]);
  useOutcomeFocus(statusRef, ready, done ?? link.sso);
  useShut(line, () => {
    setDone(null);
    setCame(null);
  });

  function drop() {
    setPassword("");
    setError(null);
  }

  /** Reads the link again. When that turns one form into the other, the words that say why stay and take the focus. */
  function reread() {
    setPassword("");
    outcomeReplacesControl();
    link.reload();
  }

  /** Whether the password was typed, which both forms ask for. */
  function typed(): boolean {
    setCame(null);
    setError(password === "" ? { field: "ssoPassword", text: WORDS.noPassword } : null);
    return password !== "";
  }

  function startLink(e: FormEvent) {
    e.preventDefault();
    if (trip.starting() || !typed()) return;
    const since = sessionGeneration();
    trip.go(
      () => linkAtProvider(session, password),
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
      await session.run((id) => unlinkSso(id, password));
      if (sessionGeneration() !== since) return;
      guardDoubleTap();
      setDone("unlinked");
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

  const words = error?.text ?? (done === "linked" ? linkedNow(name) : done === "unlinked" ? SSO_WORDS.unlinked : came);
  const status = <StatusLine message={words} drawn={error ? error.field === null : words !== null} tone={done === null ? "error" : "info"} statusRef={statusRef} />;
  const field = <TextField id="ssoPassword" label="Current password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={error} inputRef={passwordRef} />;
  const leave = <LineCancel line={line} drop={drop} />;
  const person = linked !== null && <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{linkedTo(linked.label, name)}</p>;
  return (
    <Fold {...line} lineRef={lineRef} title={SSO_WORDS.cardTitle} value={ready ? (linked === null ? SSO_WORDS.notLinked : linked.label) : undefined} cuts types={linked === null}>
      <div style={linePart}>
        {link.sso === null && done === null ? (
          link.error === null ? (
            <p style={muted}>{SSO_WORDS.loading}</p>
          ) : (
            <>
              <StatusLine message={commonWords(link.error)} drawn />
              <TryAgain error={link.error} again={link.reload} />
            </>
          )
        ) : done !== null ? (
          <>
            {person}
            {status}
          </>
        ) : linked !== null && (!config.passwordLogin || !account.hasPassword) ? (
          <>
            {person}
            <p style={muted}>{config.passwordLogin ? SSO_WORDS.onlyWayIn : SSO_WORDS.linkAnother}</p>
            {status}
          </>
        ) : linked !== null ? (
          <form noValidate onSubmit={(e) => void startUnlink(e)} style={formFields}>
            {person}
            <p id="sso-about" style={muted}>
              {SSO_WORDS.unlinks}
            </p>
            {field}
            <Foot leave={leave}>
              <Button {...guard} kind="remove" armed sign="unlink" type="submit" aria-describedby="sso-about" aria-busy={busy || undefined} doing={DOING.unlink}>
                Unlink
              </Button>
            </Foot>
            {status}
          </form>
        ) : account.hasPassword ? (
          <form noValidate onSubmit={startLink} style={formFields}>
            <p id="sso-about" style={{ ...muted, ...breaksAnywhere }}>
              {linkOffer(name, config.passwordLogin)}
            </p>
            {field}
            <Foot leave={leave}>
              <SsoButton {...guard} kind="main" type="submit" aria-describedby="sso-about" {...trip.waiting}>
                Link {name}
              </SsoButton>
            </Foot>
            {status}
            {trip.status}
          </form>
        ) : (
          <>
            {status}
            <p style={muted}>{noWayWords(canForgot(config))}</p>
            <ForgotLink config={config} />
          </>
        )}
      </div>
    </Fold>
  );
}

const WHEN = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** What stands for every device but this one, where a device's id would. */
const OTHERS = "others";

/**
 * **Signed-in devices**: every device the account is signed in on, each but
 * this one with **Sign out**. A device signed out keeps its row, with
 * "Signed out" where its button was, until the page is opened again, so no
 * other device's button comes up under the finger.
 */
function DevicesLine({ line, session, version }: { line: Line; session: ScreenSession; version: number }) {
  const [devices, setDevices] = useState<DeviceRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { busy, during } = useRowsBusy();
  const [reload, setReload] = useState(0);
  // The device just signed out, or OTHERS, and whether the words in its button's place take the focus that the button had.
  const [ended, setEnded] = useState<{ which: string; focus: boolean } | null>(null);
  const endedRef = useRef<HTMLParagraphElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    let current = true;
    const since = sessionGeneration();
    session.run(getSessions).then(
      (list) => current && setDevices((shown) => deviceRows(shown ?? [], list)),
      (err: unknown) => {
        if (!current || signedOutHere(err, since)) return;
        setError(commonWords(err));
      },
    );
    return () => {
      current = false;
    };
  }, [session, version, reload]);
  useEffect(() => {
    if (ended?.focus) endedRef.current?.focus();
  }, [ended]);

  function act(which: string, action: (session: string) => Promise<void>) {
    if (!busy.has(which)) void during(which, () => send(which, action));
  }

  async function send(which: string, action: (session: string) => Promise<void>) {
    const waits = focusWaits();
    setError(null);
    const since = sessionGeneration();
    try {
      await session.run(action);
    } catch (err) {
      if (signedOutHere(err, since)) return;
      // A device another page signed out first is gone either way.
      if (!(err instanceof ApiError && err.code === "not_found")) {
        setError(commonWords(err));
        if (waits()) statusRef.current?.focus();
        setReload((n) => n + 1);
        return;
      }
    }
    setDevices((shown) => shown?.map((d) => (d.id === which || (which === OTHERS && !d.current) ? { ...d, ended: true } : d)) ?? null);
    setEnded({ which, focus: waits() });
    setReload((n) => n + 1);
  }

  const signedIn = devices?.filter((d) => !d.ended);
  const said = (which: string, style: CSSProperties, text: string) => (
    <p ref={ended?.which === which ? endedRef : undefined} role={ended?.which === which ? "status" : undefined} tabIndex={-1} style={{ margin: 0, outline: "none", lineHeight: leading.body, ...style }}>
      {text}
    </p>
  );
  return (
    <Fold {...line} title="Signed-in devices" value={signedIn && String(signedIn.length)}>
      <div style={linePart}>
        {devices === null && error === null && <p style={muted}>Loading your devices…</p>}
        {devices && (
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" }}>
            {devices.map((d, i) => (
              <li key={d.id} style={{ display: "flex", alignItems: "center", gap: gap.within, ...cardRow(i, devices.length) }}>
                <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
                  <span style={{ fontWeight: weight.strong, ...breaksAnywhere }}>{d.device}</span>
                  <span style={{ color: color.textMuted, fontSize: font.small }}>{d.current ? "This device" : `Last used ${WHEN.format(new Date(d.lastUsedAt))}`}</span>
                </div>
                {!d.current && (
                  // The button holds its room once its words are gone, so the row stays as wide and as tall as it was.
                  <span data-wraps="" style={{ display: "grid", alignItems: "center", minWidth: 0 }}>
                    <span data-wraps="" style={{ gridArea: "1 / 1", display: "flex", minWidth: 0, visibility: d.ended ? "hidden" : undefined }}>
                      <Button sign="log-out" aria-label={`Sign out ${d.device}, last used ${WHEN.format(new Date(d.lastUsedAt))}`} aria-busy={(!d.ended && busy.has(d.id)) || undefined} onClick={() => act(d.id, (id) => endSession(id, d.id))}>
                        Sign out
                      </Button>
                    </span>
                    {d.ended && said(d.id, { gridArea: "1 / 1", color: color.textMuted, fontWeight: weight.strong }, WORDS.deviceSignedOut)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        {devices?.some((d) => !d.current) && (
          <div style={{ minHeight: touch, display: "flex", alignItems: "center" }}>
            {devices.some((d) => !d.current && !d.ended) ? (
              <Button data-wraps="" sign="log-out" aria-busy={busy.has(OTHERS) || undefined} onClick={() => act(OTHERS, signOutOthers)}>
                Sign out all other devices
              </Button>
            ) : (
              said(OTHERS, {}, WORDS.othersSignedOut)
            )}
          </div>
        )}
        <StatusLine message={error} drawn={error !== null} statusRef={statusRef} />
      </div>
    </Fold>
  );
}

function DeleteCard({ proving }: { proving: Proving }) {
  const { proof } = proving;
  const [lapsed, setLapsed] = useState(false);
  // A trip that confirmed it, or failed to, comes back to the step it left, where the focus is for what the trip led to.
  const [confirming, setConfirming] = useState<"asked" | "back" | null>(proving.notice !== null ? "back" : null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  // The campaigns this account is the only DM of, from a refusal, which names each with a link to its Settings.
  const [onlyDm, setOnlyDm] = useState<OnlyDmCampaign[] | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const onlyDmRef = useRef<HTMLParagraphElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  useFocusOnError(error, { deletePassword: passwordRef }, statusRef);
  useEffect(() => {
    if (onlyDm) onlyDmRef.current?.focus();
  }, [onlyDm]);

  // **Delete my account** comes where the step's own **Cancel** or a sign-in's button stood, once it is known what proves
  // who this is, as when a trip for it ends in another tab.
  const guard = usePressGuard([formShows(proof) ? proof : ""]);

  function close() {
    // The page can grow shorter than where it was scrolled to, so what stands over the step comes down under the finger.
    guardDoubleTap();
    setConfirming(null);
    setPassword("");
    setError(null);
    setOnlyDm(null);
    setLapsed(false);
  }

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
      await proving.session.run((id) => deleteAccount(id, proofSent(proof, password)));
      // The epoch and every copy of unsaved edits go with the account (docs/design/m3-pages.md, section 5.6).
      await accountDeleted();
      openAfterPress("/signin", { replace: true });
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
      <LostLine lost={WORDS.deleteWarning}>
        <Button ref={openRef} kind="remove" sign="trash-2" aria-expanded={confirming !== null} onClick={() => (confirming !== null ? close() : setConfirming("asked"))}>
          Delete account
        </Button>
      </LostLine>
      {confirming !== null && (
        <form noValidate onSubmit={submit}>
          <AskStep
            question={proof === "password" ? WORDS.deleteQuestion : WORDS.deleteAsk}
            opener={openRef}
            takesFocus={confirming === "asked"}
            onLeave={close}
            act={
              formShows(proof) && (
                <Button {...guard} kind="remove" armed sign="trash-2" type="submit" aria-busy={busy || undefined} doing={DOING.delete}>
                  Delete my account
                </Button>
              )
            }
          >
            <ProveHere proving={proving} open lapsed={lapsed} />
            {formShows(proof) && proof !== "confirmed" && (
              <TextField id="deletePassword" label="Current password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={error} inputRef={passwordRef} />
            )}
            <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
            {onlyDm && <OnlyDmWords campaigns={onlyDm} wordsRef={onlyDmRef} />}
          </AskStep>
        </form>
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
