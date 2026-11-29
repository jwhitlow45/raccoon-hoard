import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { Account as AccountData, SessionInfo } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { breaksAnywhere, card, muted, NewPasswordField, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { commonWords, PASSWORD_REASONS, passwordWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, changeName, changePassword, deleteAccount, endSession, getSessions, signOutOthers } from "../lib/api.ts";
import { navigate } from "../lib/navigation.ts";
import { setAccount } from "../lib/session.ts";
import { color, font, leading, space, weight } from "../lib/theme.ts";

/**
 * The Account page, `/account` (docs/design/m1-accounts.md, sections 4.4,
 * 4.6 and 7, Appendix F): the address, the display name, the password,
 * **Signed-in devices** and **Delete account**, one card each, each with
 * its own primary action. A session that ended elsewhere while the page
 * was open signs this device out, so the next screen is Sign in.
 */
export function Account({ account, narrow }: { account: AccountData; narrow: boolean }) {
  const [devicesVersion, setDevicesVersion] = useState(0);
  const devicesChanged = useCallback(() => setDevicesVersion((n) => n + 1), []);
  return (
    <div style={{ boxSizing: "border-box", padding: narrow ? `${space(6)}px ${space(4)}px ${space(8)}px` : `${space(8)}px ${space(9)}px ${space(10)}px` }}>
      <div style={{ maxWidth: 400, display: "flex", flexDirection: "column", gap: space(4) }}>
        <h1 style={{ ...pageHeading, fontSize: font.pageTitle, letterSpacing: "-0.015em" }}>Account</h1>
        <EmailCard account={account} />
        <NameCard account={account} />
        <PasswordCard onChanged={devicesChanged} />
        <DevicesCard version={devicesVersion} />
        <DeleteCard />
      </div>
    </div>
  );
}

/** A session that ended while the page was open: this device is signed out now. */
function signedOutHere(err: unknown): boolean {
  if (err instanceof ApiError && err.code === "no_session") {
    setAccount(null);
    return true;
  }
  return false;
}

/** The words for a refusal every sensitive change can meet: a wrong current password, the limits, a full queue, no connection. */
function reauthError(err: unknown, passwordField: string): FormError {
  if (!(err instanceof ApiError)) return { field: null, text: WORDS.network };
  switch (err.code) {
    case "wrong_password":
      return { field: passwordField, text: WORDS.wrongPassword };
    case "rate_limited":
      return { field: null, text: WORDS.reauthSlowed };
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

function EmailCard({ account }: { account: AccountData }) {
  return (
    <Card id="account-email" title="Email">
      <p style={{ margin: 0, ...breaksAnywhere }}>{account.email}</p>
      <p style={muted}>{WORDS.emailPrivate}</p>
    </Card>
  );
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
    try {
      const next = await changeName(name);
      setAccount(next);
      setName(next.displayName);
      setSaved(true);
    } catch (err) {
      if (signedOutHere(err)) return;
      setError(err instanceof ApiError && err.code === "invalid_body" ? { field: "displayName", text: WORDS.badName } : { field: null, text: err instanceof ApiError ? commonWords(err) : WORDS.network });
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

function PasswordCard({ onChanged }: { onChanged: () => void }) {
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
    setBusy(true);
    setError(null);
    setChanged(false);
    try {
      setAccount(await changePassword(current, next));
      setCurrent("");
      setNext("");
      setChanged(true);
      onChanged();
    } catch (err) {
      if (signedOutHere(err)) return;
      if (err instanceof ApiError && err.code === "password_rejected") setError({ field: "newPassword", text: passwordWords(err.detail.reason) });
      else if (err instanceof ApiError && err.code === "invalid_body" && err.detail.field === "newPassword") setError({ field: "newPassword", text: PASSWORD_REASONS.too_long });
      else setError(reauthError(err, "currentPassword"));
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

  useEffect(() => {
    let current = true;
    getSessions().then(
      (list) => current && setDevices(list),
      (err: unknown) => {
        if (!current || signedOutHere(err)) return;
        setMessage({ text: err instanceof ApiError ? commonWords(err) : WORDS.network, tone: "error" });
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
    try {
      await action();
      if (done) setMessage({ text: done, tone: "info" });
    } catch (err) {
      if (signedOutHere(err)) return;
      // A device another page signed out first is gone either way, so the fresh list says enough.
      if (!(err instanceof ApiError && err.code === "not_found")) setMessage({ text: err instanceof ApiError ? commonWords(err) : WORDS.network, tone: "error" });
    } finally {
      setBusy(null);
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
                <Button aria-label={`Sign out ${d.device}, last used ${WHEN.format(new Date(d.lastUsedAt))}`} aria-busy={busy === d.id || undefined} onClick={() => void act(d.id, () => endSession(d.id), null)}>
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
      <StatusLine message={message?.text ?? null} drawn tone={message?.tone ?? "info"} />
    </Card>
  );
}

function DeleteCard() {
  const [confirming, setConfirming] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { deletePassword: passwordRef }, statusRef);

  useEffect(() => {
    if (confirming) passwordRef.current?.focus();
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
    try {
      await deleteAccount(password);
      setAccount(null);
      navigate("/signin", { replace: true });
    } catch (err) {
      setBusy(false);
      if (signedOutHere(err)) return;
      setError(reauthError(err, "deletePassword"));
    }
  }

  return (
    <Card id="account-delete" title="Delete account">
      <p style={muted}>{WORDS.deleteWarning}</p>
      {!confirming ? (
        <Button kind="danger" onClick={() => setConfirming(true)} style={{ alignSelf: "flex-start" }}>
          Delete account
        </Button>
      ) : (
        <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(3) }}>
          <TextField id="deletePassword" label="Current password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={error} inputRef={passwordRef} />
          <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
          <div style={{ display: "flex", flexWrap: "wrap", gap: space(2) }}>
            <Button kind="danger" armed type="submit" aria-busy={busy || undefined}>
              Delete my account
            </Button>
            <Button
              onClick={() => {
                setConfirming(false);
                setPassword("");
                setError(null);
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
