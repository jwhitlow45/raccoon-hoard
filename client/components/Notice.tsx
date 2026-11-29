import { useState, type ReactNode } from "react";
import type { Account } from "#shared/accounts.ts";
import { commonWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, signOut } from "../lib/api.ts";
import { setAccount } from "../lib/session.ts";
import { color, space } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { breaksAnywhere, card, linkTarget, muted, pageHeading, StatusLine } from "./Form.tsx";
import { Link } from "./Link.tsx";

/**
 * A page that only says something, such as a link that no longer works,
 * with whatever it offers next below the words. The words are a status
 * line, so a screen reader announces them when they change.
 */
export function Notice({ title, text, tone = "muted", children }: { title: string; text: string; tone?: "muted" | "info"; children?: ReactNode }) {
  return (
    <section aria-labelledby="notice-title" style={card()}>
      <h1 id="notice-title" style={pageHeading}>
        {title}
      </h1>
      <p role="status" style={{ ...muted, ...(tone === "info" ? { color: color.text } : {}), ...breaksAnywhere }}>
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
 * with any link it was opened from still in hand.
 */
export function SignedInAlready({ title, account }: { title: string; account: Account }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <Notice title={title} text={`You're signed in as ${account.displayName} (${account.email}). To make another account, sign out first.`}>
      <NoticeActions>
        <Button
          aria-busy={busy || undefined}
          onClick={async () => {
            if (busy) return;
            setBusy(true);
            try {
              await signOut();
              setAccount(null);
            } catch (err) {
              setFailed(err instanceof ApiError ? commonWords(err) : WORDS.network);
            } finally {
              setBusy(false);
            }
          }}
        >
          Sign out
        </Button>
        <Link href="/" style={linkTarget}>
          Back to Home
        </Link>
      </NoticeActions>
      {failed && <StatusLine message={failed} drawn />}
    </Notice>
  );
}
