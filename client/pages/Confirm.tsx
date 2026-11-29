import { useRef, useState } from "react";
import type { Account, LinkInfo } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { breaksAnywhere, card, linkTarget, pageHeading, StatusLine } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { Notice, NoticeActions } from "../components/Notice.tsx";
import { commonWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, confirmEmail } from "../lib/api.ts";
import { forgetLinkSecret } from "../lib/linkFragment.ts";
import { accountChanged, sessionGeneration } from "../lib/session.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { refused, useLinkCheck, type LinkState } from "../lib/useLinkCheck.ts";

const TITLE = "Confirm email";

/**
 * Confirm email, `/confirm#token=` (docs/design/m1-accounts.md, sections
 * 4.5 and 7, Appendix F). The page shows the address the link went to
 * and acts only on a tap of **Confirm**, so a mail scanner that opens the
 * link confirms nothing. It signs nobody in, so it works on any device.
 */
export function Confirm({ account }: { account: Account | null }) {
  const { state, retry, settle } = useLinkCheck("confirm", true);
  const [confirmed, setConfirmed] = useState(false);
  if (confirmed) {
    return (
      <Notice title={TITLE} text={WORDS.emailConfirmed} tone="info">
        <NoticeActions>
          <Link href={account ? "/" : "/signin"} style={linkTarget}>
            {account ? "Back to Home" : "Sign in"}
          </Link>
        </NoticeActions>
      </Notice>
    );
  }
  switch (state.status) {
    case "checking":
      return <Notice title={TITLE} text={WORDS.checkingLink} waiting />;
    case "failed":
      return (
        <Notice title={TITLE} text={state.text}>
          <Button onClick={retry} style={{ alignSelf: "flex-start" }}>
            Try again
          </Button>
        </Notice>
      );
    case "ok":
      return <ConfirmStep token={state.token} info={state.info} account={account} settle={settle} onConfirmed={() => setConfirmed(true)} />;
    default:
      return <Notice title={TITLE} text={WORDS.confirmLinkGone} />;
  }
}

function ConfirmStep({ token, info, account, settle, onConfirmed }: { token: string; info: LinkInfo; account: Account | null; settle: (next: LinkState) => void; onConfirmed: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useOutcomeFocus(confirmRef);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    const since = sessionGeneration();
    try {
      const email = await confirmEmail(token);
      forgetLinkSecret();
      // The banner on this device goes too, when it is signed in to the account.
      if (account && account.email === email) accountChanged({ ...account, emailConfirmed: true }, since);
      outcomeReplacesControl();
      onConfirmed();
    } catch (err) {
      setBusy(false);
      if (err instanceof ApiError && err.code === "link_gone") settle(refused(err, false));
      else {
        setError(commonWords(err));
        statusRef.current?.focus();
      }
    }
  }

  return (
    <section aria-labelledby="confirm-title" style={card()}>
      <h1 id="confirm-title" style={pageHeading}>
        {TITLE}
      </h1>
      <p style={{ margin: 0, ...breaksAnywhere }}>{info.email}</p>
      <StatusLine message={error} drawn statusRef={statusRef} />
      <Button ref={confirmRef} kind="primary" aria-busy={busy || undefined} onClick={() => void confirm()} style={{ alignSelf: "flex-start" }}>
        Confirm
      </Button>
    </section>
  );
}
