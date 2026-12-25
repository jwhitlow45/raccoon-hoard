import { useRef, useState, type ReactNode } from "react";
import type { Account } from "#shared/accounts.ts";
import { commonWords } from "../lib/accountWords.ts";
import { useUnsavedPages } from "../lib/keptTyped.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { signOutDevice } from "../lib/signOut.ts";
import { color, space } from "../lib/theme.ts";
import { DOING } from "../lib/working.ts";
import { Button } from "./Button.tsx";
import { breaksAnywhere, card, linkTarget, muted, pageHeading, StatusLine } from "./Form.tsx";
import { Link } from "./Link.tsx";
import { guardDoubleTap } from "./doubleTap.ts";
import { SignOutStep, useAsks } from "./SignOutStep.tsx";

/**
 * A page that only says something, such as a link that no longer works,
 * with whatever it offers next below the words. The words are a status
 * line, so a screen reader announces them when they change. When they are
 * the outcome of an action that took away the focused control, they take
 * focus. `waiting` marks words that are not an outcome yet, such as
 * "Checking your link…".
 */
export function Notice({ title, text, tone = "muted", waiting = false, children }: { title: string; text: string; tone?: "muted" | "info"; waiting?: boolean; children?: ReactNode }) {
  const statusRef = useRef<HTMLParagraphElement>(null);
  useOutcomeFocus(statusRef, !waiting, text);
  return (
    <section aria-labelledby="notice-title" style={card()}>
      <h1 id="notice-title" style={{ ...pageHeading, ...breaksAnywhere }}>
        {title}
      </h1>
      <p ref={statusRef} role="status" tabIndex={-1} style={{ ...muted, ...(tone === "info" ? { color: color.text } : {}), ...breaksAnywhere, outline: "none" }}>
        {text}
      </p>
      {children}
    </section>
  );
}

/** A row of what a notice offers next, which wraps on a narrow screen. */
export function NoticeActions({ children }: { children: ReactNode }) {
  return <div style={{ display: "flex", flexWrap: "wrap", gap: space(2), alignItems: "center" }}>{children}</div>;
}

/**
 * What a sign-up page shows a device that is already signed in
 * (docs/design/m1-accounts.md, section 4.2): who it is, and to sign out to
 * make another account. Once it signs out, the page it is on shows itself,
 * with any link it was opened from still in hand. Reset password uses it
 * too, with its own `text`, and `afterSignOut` to go on to Sign in.
 */
export function SignedInAlready({ title, account, text, afterSignOut }: { title: string; account: Account; text?: string; afterSignOut?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  // Signing out deletes the copies of unsaved edits this device keeps, so Sign out asks first, as the account menu's does.
  const copies = useUnsavedPages(account.id);
  const [asking, setAsking] = useAsks(copies.length, busy);
  const signOut = useRef<HTMLButtonElement>(null);

  async function signOutNow(anyway: boolean) {
    if (busy) return;
    if (!anyway && copies.length > 0) {
      setAsking(!asking);
      return;
    }
    setBusy(true);
    try {
      await signOutDevice(() => {
        // The page this notice stood in for shows itself now, and it comes up under the finger.
        guardDoubleTap();
        outcomeReplacesControl();
      });
      afterSignOut?.();
    } catch (err) {
      setAsking(false);
      setFailed(commonWords(err));
      // The step goes, and the focus with it.
      signOut.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Notice title={title} text={text ?? `You're signed in as ${account.displayName} (${account.email}). To make another account, sign out first.`}>
      <NoticeActions>
        <Button ref={signOut} sign="log-out" aria-expanded={copies.length > 0 ? asking : undefined} aria-busy={busy || undefined} doing={DOING.signOut} onClick={() => void signOutNow(false)}>
          Sign out
        </Button>
        <Link href="/" style={linkTarget}>
          Back to Home
        </Link>
      </NoticeActions>
      {asking && <SignOutStep titles={copies.map((c) => c.title)} busy={busy} opener={signOut} onAnyway={() => void signOutNow(true)} onStay={() => setAsking(false)} />}
      {failed && <StatusLine message={failed} drawn />}
    </Notice>
  );
}
