import { useRef, useState } from "react";
import type { Campaign, Role } from "#shared/campaigns.ts";
import { commonWords } from "../lib/accountWords.ts";
import { ApiError, reopenCampaign } from "../lib/api.ts";
import { CAMPAIGN_WORDS } from "../lib/campaignWords.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { screenSession } from "../lib/pageSession.ts";
import { leading } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { Foot } from "./Foot.tsx";
import { StatusLine } from "./Form.tsx";
import { Banner } from "./PageColumn.tsx";
import { guardDoubleTap } from "./doubleTap.ts";

/** The banner's words, which describe what is off because the campaign is archived. */
export const ARCHIVED_ID = "campaign-archived";

/**
 * The archived banner at the top of every page of an archived campaign
 * (docs/design/m2-campaigns.md, section 8, Appendix F): read only for
 * everyone, with **Reopen** for a DM, and for everyone else the words
 * that a DM can reopen it. After its own **Reopen** it says "Campaign
 * reopened." in its place, with focus on the words, until the page moves,
 * since the button that had focus is gone. A rename refused because
 * another DM archived the campaign meanwhile moves focus to the banner's
 * words as it appears, for the same reason.
 */
export function ArchivedBanner({ campaign, role, narrow, change }: { campaign: Pick<Campaign, "id" | "archived">; role: Role; narrow: boolean; change: (send: () => Promise<Campaign>) => Promise<Campaign> }) {
  const [session] = useState(screenSession);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [reopened, setReopened] = useState(false);
  const textRef = useRef<HTMLParagraphElement>(null);
  const doneRef = useRef<HTMLParagraphElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useOutcomeFocus(textRef, campaign.archived);
  useOutcomeFocus(doneRef, reopened && !campaign.archived);

  async function reopen() {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    try {
      await change(() => session.run((id) => reopenCampaign(id, campaign.id)));
      outcomeReplacesControl();
      guardDoubleTap();
      setReopened(true);
    } catch (err) {
      // The page shows what changed: a sign-out, a campaign that is gone, or a role without Reopen.
      if (err instanceof ApiError && (err.code === "no_session" || err.code === "not_found" || err.code === "dm_only")) return;
      setFailed(commonWords(err));
      statusRef.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  if (!campaign.archived && !reopened) return null;
  return (
    <Banner label="Archived" narrow={narrow}>
      {campaign.archived ? (
        <>
          <p id={ARCHIVED_ID} ref={textRef} tabIndex={-1} style={{ margin: 0, lineHeight: leading.body, outline: "none" }}>
            {CAMPAIGN_WORDS.archivedBanner}
            {role !== "dm" && ` ${CAMPAIGN_WORDS.archivedOthers}`}
          </p>
          {role === "dm" && (
            <>
              <StatusLine message={failed} drawn={failed !== null} statusRef={statusRef} />
              <Foot>
                <Button kind="main" aria-busy={busy || undefined} onClick={() => void reopen()}>
                  Reopen
                </Button>
              </Foot>
            </>
          )}
        </>
      ) : (
        <p ref={doneRef} role="status" tabIndex={-1} style={{ margin: 0, lineHeight: leading.body, outline: "none" }}>
          {CAMPAIGN_WORDS.reopened}
        </p>
      )}
    </Banner>
  );
}
