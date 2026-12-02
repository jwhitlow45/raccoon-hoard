import { Fragment, useCallback, useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode, type Ref } from "react";
import { newPasswordTooShort, normalizeEmail, type Account as AccountData, type SessionInfo } from "#shared/accounts.ts";
import type { OnlyDmCampaign } from "#shared/campaigns.ts";
import { Button } from "../components/Button.tsx";
import { Link } from "../components/Link.tsx";
import { breaksAnywhere, card, emailInput, muted, NewPasswordField, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { changeSent, changeWaiting, commonWords, emailChangeSlowed, onlyDmWords, PASSWORD_REASONS, passwordWords, reauthSlowedWords, splitLastCharacter, WORDS } from "../lib/accountWords.ts";
import { onlyDmCampaignsOf } from "../lib/campaignWords.ts";
import { ApiError, changeEmail, changeName, changePassword, deleteAccount, endSession, getSessions, signOutOthers } from "../lib/api.ts";
import { navigate } from "../lib/navigation.ts";
import { outcomeReplacesControl } from "../lib/outcomeFocus.ts";
import { accountChanged, accountFieldsChanged, sessionGeneration, signedOut, signOutFailed } from "../lib/session.ts";
import { accountDeleted, signOutRotated } from "../lib/signOut.ts";
import { color, font, leading, space, touch, weight } from "../lib/theme.ts";

/**
 * The Account page, `/account` (docs/design/m1-accounts.md, sections 4.4,
 * 4.6 and 7, Appendix F): the address and **Change email**, the display
 * name, the password, **Signed-in devices** and **Delete account**, one
 * card each, each with its own primary action. A session that ended
 * elsewhere while the page was open signs this device out, so the next
 * screen is Sign in.
 */
export function Account({ account, narrow, email }: { account: AccountData; narrow: boolean; email: boolean }) {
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
  return (
    <div style={{ boxSizing: "border-box", padding: narrow ? `${space(6)}px ${space(4)}px ${space(8)}px` : `${space(8)}px ${space(9)}px ${space(10)}px` }}>
      <div style={{ maxWidth: 400, display: "flex", flexDirection: "column", gap: space(4) }}>
        <h1 style={{ ...pageHeading, fontSize: font.pageTitle, letterSpacing: "-0.015em" }}>Account</h1>
        <EmailCard account={account} email={email} onChanged={devicesChanged} passwordChanges={passwordChanges} />
        <NameCard account={account} />
        <PasswordCard onChanged={passwordChanged} email={email} />
        <DevicesCard version={devicesVersion} />
        <DeleteCard email={email} />
      </div>
    </div>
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

/** The words for a refusal every sensitive change can meet: a wrong current password, the limits, a full queue, no connection. */
function reauthError(err: unknown, passwordField: string, email: boolean): FormError {
  if (!(err instanceof ApiError)) return { field: null, text: commonWords(err) };
  switch (err.code) {
    case "wrong_password":
      return { field: passwordField, text: WORDS.wrongPassword };
    case "rate_limited":
      return { field: null, text: reauthSlowedWords(email) };
    case "invalid_body":
      return { field: passwordField, text: PASSWORD_REASONS.too_long };
    default:
      return { field: null, text: commonWords(err) };
  }
}

function Card({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} style={card()}>
      <h2 id={id} style={{ margin: 0, fontSize: font.heading, fontWeight: weight.bold, lineHeight: leading.tight }}>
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
function EmailCard({ account, email, onChanged, passwordChanges }: { account: AccountData; email: boolean; onChanged: () => void; passwordChanges: number }) {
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
    if (password === "") {
      setError({ field: "emailPassword", text: WORDS.noPassword });
      return;
    }
    setBusy(true);
    setError(null);
    setDone(null);
    const since = sessionGeneration();
    const voided = linksVoided;
    try {
      const moved = await changeEmail(password, to);
      // The device signed out or in since it asked, so nothing here is about the screen's account any more.
      if (sessionGeneration() !== since) return;
      setNext("");
      setPassword("");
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
      setError(emailChangeError(err, email));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card id="account-email" title="Email">
      <p style={{ margin: 0, ...breaksAnywhere }}>{account.email}</p>
      <p style={muted}>{WORDS.emailPrivate}</p>
      {pending && <p style={{ ...muted, ...breaksAnywhere }}>{changeWaiting(pending)}</p>}
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(3) }}>
        <TextField id="newEmail" label="New email" autoComplete="email" {...emailInput} value={next} onChange={(e) => setNext(e.target.value)} error={error} inputRef={nextRef} />
        <TextField id="emailPassword" label="Current password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={error} inputRef={passwordRef} />
        <StatusLine message={error?.text ?? done} drawn={error ? error.field === null : done !== null} tone={error ? "error" : "info"} statusRef={statusRef} />
        <Button kind="primary" type="submit" aria-busy={busy || undefined} style={{ alignSelf: "flex-start" }}>
          Change email
        </Button>
      </form>
    </Card>
  );
}

/**
 * The words for a refused email change: the address's own refusals under
 * its field, a spent mail budget as emailChangeSlowed() places it, and the
 * rest as every sensitive change says them.
 */
function emailChangeError(err: unknown, email: boolean): FormError {
  if (err instanceof ApiError) {
    if (err.code === "email_taken") return { field: "newEmail", text: WORDS.emailTaken };
    // The account moved to this address since the page last heard, such as from a link opened on another device.
    if (err.code === "invalid_body" && err.detail.field === "email") return { field: "newEmail", text: WORDS.sameEmail };
    const slowed = err.code === "rate_limited" ? emailChangeSlowed(err.detail.limit, err.retryAfter) : null;
    if (slowed) return slowed;
  }
  return reauthError(err, "emailPassword", email);
}

function NameCard({ account }: { account: AccountData }) {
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
    const since = sessionGeneration();
    try {
      const next = await changeName(name);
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
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(3) }}>
        <TextField id="displayName" label="Display name" autoComplete="nickname" value={name} onChange={(e) => setName(e.target.value)} error={error} inputRef={nameRef} />
        <StatusLine message={error?.text ?? (saved ? WORDS.nameSaved : null)} drawn={error ? error.field === null : saved} tone={error ? "error" : "info"} statusRef={statusRef} />
        <Button kind="primary" type="submit" aria-busy={busy || undefined} style={{ alignSelf: "flex-start" }}>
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

function PasswordCard({ onChanged, email }: { onChanged: () => void; email: boolean }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [changed, setChanged] = useState(false);
  const currentRef = useRef<HTMLInputElement>(null);
  const nextRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { currentPassword: currentRef, newPassword: nextRef }, statusRef);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (current === "") {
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
    setChanged(false);
    const since = sessionGeneration();
    try {
      const changed = await changePassword(current, next);
      if (sessionGeneration() !== since) {
        await signOutLate(changed);
        return;
      }
      accountChanged(changed, since);
      setCurrent("");
      setNext("");
      setChanged(true);
      onChanged();
    } catch (err) {
      if (signedOutHere(err, since)) return;
      if (err instanceof ApiError && err.code === "password_rejected") setError({ field: "newPassword", text: passwordWords(err.detail.reason) });
      else if (err instanceof ApiError && err.code === "invalid_body" && err.detail.field === "newPassword") setError({ field: "newPassword", text: PASSWORD_REASONS.too_long });
      else setError(reauthError(err, "currentPassword", email));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card id="account-password" title="Password">
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(3) }}>
        <TextField id="currentPassword" label="Current password" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} error={error} inputRef={currentRef} />
        <NewPasswordField id="newPassword" label="New password" value={next} onChange={setNext} error={error} inputRef={nextRef} />
        <StatusLine message={error?.text ?? (changed ? WORDS.passwordChanged : null)} drawn={error ? error.field === null : changed} tone={error ? "error" : "info"} statusRef={statusRef} />
        <Button kind="primary" type="submit" aria-busy={busy || undefined} style={{ alignSelf: "flex-start" }}>
          Change password
        </Button>
      </form>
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
  return (
    <Card id="account-devices" title="Signed-in devices">
      {devices === null && message === null && <p style={muted}>Loading your devices…</p>}
      {devices && (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" }}>
          {devices.map((d, i) => (
            <li key={d.id} style={{ display: "flex", alignItems: "center", gap: space(3), padding: `${space(2.5)}px 0`, borderTop: i === 0 ? 0 : `1px solid ${color.border}` }}>
              <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
                <span style={{ fontWeight: weight.strong, ...breaksAnywhere }}>{d.device}</span>
                <span style={{ color: color.textMuted, fontSize: font.small }}>{d.current ? "This device" : `Last used ${WHEN.format(new Date(d.lastUsedAt))}`}</span>
              </div>
              {!d.current && (
                <Button aria-label={`Sign out ${d.device}, last used ${WHEN.format(new Date(d.lastUsedAt))}`} aria-busy={busy === d.id || undefined} onClick={() => void act(d.id, () => endSession(d.id), WORDS.deviceSignedOut)}>
                  Sign out
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {others.length > 0 && (
        <Button aria-busy={busy === "others" || undefined} onClick={() => void act("others", signOutOthers, WORDS.othersSignedOut)} style={{ alignSelf: "flex-start" }}>
          Sign out all other devices
        </Button>
      )}
      <StatusLine message={message?.text ?? null} drawn tone={message?.tone ?? "info"} statusRef={statusRef} />
    </Card>
  );
}

function DeleteCard({ email }: { email: boolean }) {
  const [confirming, setConfirming] = useState(false);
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
    if (confirming) passwordRef.current?.focus();
    // Cancel unmounts the form that holds focus, so focus goes back to the button that opened it.
    else if (cancelled.current) openRef.current?.focus();
    cancelled.current = false;
  }, [confirming]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (password === "") {
      setError({ field: "deletePassword", text: WORDS.noPassword });
      return;
    }
    setBusy(true);
    setError(null);
    setOnlyDm(null);
    const since = sessionGeneration();
    try {
      await deleteAccount(password);
      // The epoch and every copy of unsaved edits go with the account (docs/design/m3-pages.md, section 5.6).
      await accountDeleted();
      navigate("/signin", { replace: true });
    } catch (err) {
      setBusy(false);
      if (signedOutHere(err, since)) return;
      const campaigns = onlyDmCampaignsOf(err);
      if (campaigns) setOnlyDm(campaigns);
      else setError(reauthError(err, "deletePassword", email));
    }
  }

  return (
    <Card id="account-delete" title="Delete account">
      <p style={muted}>{WORDS.deleteWarning}</p>
      {!confirming ? (
        <Button ref={openRef} kind="danger" onClick={() => setConfirming(true)} style={{ alignSelf: "flex-start" }}>
          Delete account
        </Button>
      ) : (
        <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(3) }}>
          <TextField id="deletePassword" label="Current password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={error} inputRef={passwordRef} />
          <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
          {onlyDm && <OnlyDmWords campaigns={onlyDm} wordsRef={onlyDmRef} />}
          <div style={{ display: "flex", flexWrap: "wrap", gap: space(2) }}>
            <Button kind="danger" armed type="submit" aria-busy={busy || undefined}>
              Delete my account
            </Button>
            <Button
              onClick={() => {
                cancelled.current = true;
                setConfirming(false);
                setPassword("");
                setError(null);
                setOnlyDm(null);
              }}
            >
              Cancel
            </Button>
          </div>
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
