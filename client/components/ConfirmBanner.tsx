import { useRef, useState } from "react";
import type { Account } from "#shared/accounts.ts";
import { commonWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, sendConfirmLink } from "../lib/api.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { color, leading, radius, space } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { breaksAnywhere, StatusLine } from "./Form.tsx";

/**
 * The confirm banner (docs/design/m1-accounts.md, section 4.5, Appendix F),
 * at the top of every signed-in page while the account's address is
 * unconfirmed on a server with email. With address-first sign-up, those
 * are the accounts made before the server had SMTP (D-261129-21). **Send
 * link** mails a confirmation link to the address, on the account's own
 * allowance of 5 an hour (D-261129-27).
 */
export function ConfirmBanner({ account, narrow }: { account: Account; narrow: boolean }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: "error" | "info" } | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);

  async function send() {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    const since = sessionGeneration();
    try {
      await sendConfirmLink();
      setMessage({ text: WORDS.linkSent, tone: "info" });
    } catch (err) {
      if (err instanceof ApiError && err.code === "no_session") {
        signedOut(since);
        return;
      }
      const text = err instanceof ApiError && err.code === "rate_limited" ? WORDS.linksSlowed : commonWords(err);
      setMessage({ text, tone: "error" });
      statusRef.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label="Confirm your email"
      style={{
        margin: narrow ? `${space(4)}px ${space(4)}px 0` : `${space(6)}px ${space(9)}px 0`,
        maxWidth: 400,
        padding: space(4),
        borderRadius: radius.lg,
        background: color.surfaceRaised,
        border: `1px solid ${color.border}`,
        display: "flex",
        flexDirection: "column",
        gap: space(3),
        minWidth: 0,
      }}
    >
      <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>
        {WORDS.unconfirmed} We'll send a link to {account.email}.
      </p>
      <StatusLine message={message?.text ?? null} drawn={message !== null} tone={message?.tone ?? "info"} statusRef={statusRef} />
      <Button kind="primary" aria-busy={busy || undefined} onClick={() => void send()} style={{ alignSelf: "flex-start" }}>
        Send link
      </Button>
    </section>
  );
}
