import { useEffect, useState } from "react";
import type { LinkInfo, LinkKind } from "#shared/accounts.ts";
import { commonWords } from "./accountWords.ts";
import { ApiError, checkLink } from "./api.ts";
import { useLinkSecret } from "./linkFragment.ts";
import { outcomeReplacesControl } from "./outcomeFocus.ts";

/**
 * What an email link's page knows of its link (docs/design/m1-accounts.md,
 * section 4.1). A page holds no link after a reload, since the token waits
 * in memory only. Otherwise the check is in flight, or it found the link
 * no longer works, or its invite no longer does, or it could not be made,
 * or the link works, with the address it went to.
 */
export type LinkState =
  | { status: "none" }
  | { status: "checking" }
  | { status: "gone"; invite: boolean }
  | { status: "inviteGone"; campaign?: true }
  | { status: "failed"; text: string }
  | { status: "ok"; token: string; opened: number; info: LinkInfo };

/**
 * Checks the link the page was opened from, without spending it, once
 * `ready` is true, again on `retry`, and again when a link opens in the
 * tab, the same link opened twice included, since its first opening's
 * answer may still be on its way. `opened` in the `ok` state names the
 * opening it checked, which keys the page's form. A refusal later, when the page
 * acts, is told to `settle`, so the page shows it the same way. Both
 * replace the control that asked, so what shows next takes focus. Confirm
 * email takes an email change link as well as a confirmation link, as its
 * route does.
 */
export function useLinkCheck(purpose: LinkKind, ready: boolean): { state: LinkState; retry: () => void; settle: (next: LinkState) => void } {
  const secret = useLinkSecret();
  const link = secret && (secret.kind === "token" || (purpose === "confirm" && secret.kind === "change")) ? secret : null;
  const token = link?.token ?? null;
  const opened = link?.opened ?? null;
  const [state, setState] = useState<LinkState>(token === null ? { status: "none" } : { status: "checking" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (token === null || opened === null) {
      setState({ status: "none" });
      return;
    }
    if (!ready) return;
    let current = true;
    setState({ status: "checking" });
    checkLink(token, purpose).then(
      (info) => current && setState({ status: "ok", token, opened, info }),
      (err: unknown) => current && setState(refused(err, false)),
    );
    return () => {
      current = false;
    };
  }, [token, opened, purpose, ready, attempt]);

  return {
    state,
    retry: () => {
      outcomeReplacesControl();
      setAttempt((n) => n + 1);
    },
    settle: (next) => {
      outcomeReplacesControl();
      setState(next);
    },
  };
}

/**
 * The state an answer that refused the link, or reached no server, leaves
 * the page in. `invite` says the link was known to carry one. A sign-up
 * link whose campaign invite ended says so, so its page gives the
 * campaign's words (docs/design/m2-campaigns.md, Appendix F).
 */
export function refused(err: unknown, invite: boolean): LinkState {
  if (err instanceof ApiError && err.code === "link_gone") return { status: "gone", invite };
  if (err instanceof ApiError && err.code === "invite_gone") return err.detail.campaign === true ? { status: "inviteGone", campaign: true } : { status: "inviteGone" };
  return { status: "failed", text: commonWords(err) };
}
