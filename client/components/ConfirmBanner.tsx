import { useRef, useState } from "react";
import type { Account } from "#shared/accounts.ts";
import { commonWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, sendConfirmLink } from "../lib/api.ts";
import { screenSession } from "../lib/pageSession.ts";
import { signedOut } from "../lib/session.ts";
import { leading } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { Foot } from "./Foot.tsx";
import { breaksAnywhere, StatusLine } from "./Form.tsx";
import { Banner } from "./PageColumn.tsx";
import { usePressGuard } from "./rowsInPlace.ts";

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
  const [session] = useState(screenSession);
  // Pressed again as the answer comes, it would send a second link.
  const guard = usePressGuard([message?.text ?? ""]);

  async function send() {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await session.run(sendConfirmLink);
      setMessage({ text: WORDS.linkSent, tone: "info" });
    } catch (err) {
      if (err instanceof ApiError && err.code === "no_session") {
        signedOut(session.since);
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
    <Banner label="Confirm your email" narrow={narrow}>
      <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>
        {WORDS.unconfirmed} We'll send a link to {account.email}.
      </p>
      <StatusLine message={message?.text ?? null} drawn={message !== null} tone={message?.tone ?? "info"} statusRef={statusRef} />
      <Foot>
        <Button {...guard} kind="main" aria-busy={busy || undefined} onClick={() => void send()}>
          Send link
        </Button>
      </Foot>
    </Banner>
  );
}
