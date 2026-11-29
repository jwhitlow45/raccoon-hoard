import { useRef, useState } from "react";
import type { Account, LinkInfo } from "#shared/accounts.ts";
import { Button } from "../components/Button.tsx";
import { breaksAnywhere, card, linkTarget, pageHeading, StatusLine } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { Notice, NoticeActions } from "../components/Notice.tsx";
import { commonWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, confirmEmail } from "../lib/api.ts";
import { forgetLinkSecret, linkSecret, linkStillOpen, useLinkOutcome, useLinkSecret, type LinkSecret } from "../lib/linkFragment.ts";
import { accountChanged, reloadAccount, sessionGeneration } from "../lib/session.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { refused, useLinkCheck, type LinkState } from "../lib/useLinkCheck.ts";

const TITLE = "Confirm email";

/** What a tap of **Confirm** ended in: an address confirmed, an account moved to it, or an address another account took first. */
type Outcome = "confirmed" | "moved" | "taken";

const OUTCOME_WORDS: Record<Outcome, string> = { confirmed: WORDS.emailConfirmed, moved: WORDS.emailMoved, taken: WORDS.moveTaken };

/**
 * Confirm email, `/confirm#token=` for a confirmation link and
 * `/confirm#change=` for an email change link (docs/design/m1-accounts.md,
 * sections 4.5, 4.6 and 7, Appendix F). The page shows the address the
 * link went to and acts only on a tap of **Confirm**, so a mail scanner
 * that opens the link changes nothing. It signs nobody in, so it works on
 * any device. A change link's kind comes from its fragment, since the
 * server answers every refused link alike, and only the kind says why a
 * change link stopped working.
 */
export function Confirm({ account }: { account: Account | null }) {
  const { state, retry, settle } = useLinkCheck("confirm", true);
  const change = useLinkSecret()?.kind === "change";
  const [outcome, setOutcome] = useLinkOutcome<Outcome>();
  if (outcome) {
    return (
      <Notice title={TITLE} text={OUTCOME_WORDS[outcome]} tone={outcome === "taken" ? "muted" : "info"}>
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
      // Keyed by the link's opening, so a link opened in the tab, the same one again included, gets a step of its own, not one still waiting for the last opening's answer.
      return <ConfirmStep key={state.opened} token={state.token} info={state.info} change={change} account={account} settle={settle} onDone={setOutcome} />;
    default:
      return <Notice title={TITLE} text={change ? WORDS.changeLinkGone : WORDS.confirmLinkGone} />;
  }
}

function ConfirmStep({
  token,
  info,
  change,
  account,
  settle,
  onDone,
}: {
  token: string;
  info: LinkInfo;
  change: boolean;
  account: Account | null;
  settle: (next: LinkState) => void;
  onDone: (outcome: Outcome, from: LinkSecret | null) => void;
}) {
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
    const link = linkSecret();
    try {
      const email = await confirmEmail(token);
      // A move signs out every device of the account but the one that
      // asked, which may or may not be this one, so the server says who
      // this device is now. A confirmation only takes the banner away.
      // Both are about the account, so they hold even when another link
      // has opened in the tab since.
      if (change) void reloadAccount(since);
      else if (account && account.email === email) accountChanged({ ...account, emailConfirmed: true }, since);
      if (!linkStillOpen(link)) {
        setBusy(false);
        return;
      }
      forgetLinkSecret();
      outcomeReplacesControl();
      onDone(change ? "moved" : "confirmed", link);
    } catch (err) {
      setBusy(false);
      if (!linkStillOpen(link)) return;
      if (err instanceof ApiError && err.code === "link_gone") settle(refused(err, false));
      else if (err instanceof ApiError && err.code === "email_taken") {
        forgetLinkSecret();
        outcomeReplacesControl();
        onDone("taken", link);
      } else {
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
