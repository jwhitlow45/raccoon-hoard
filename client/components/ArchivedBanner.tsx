import { useRef, useState } from "react";
import type { Campaign, Role } from "#shared/campaigns.ts";
import { commonWords } from "../lib/accountWords.ts";
import { ApiError, reopenCampaign } from "../lib/api.ts";
import { CAMPAIGN_WORDS } from "../lib/campaignWords.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { color, leading, radius, space } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { StatusLine } from "./Form.tsx";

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
      await change(() => reopenCampaign(campaign.id));
      outcomeReplacesControl();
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
    <section
      aria-label="Archived"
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
      {campaign.archived ? (
        <>
          <p ref={textRef} tabIndex={-1} style={{ margin: 0, lineHeight: leading.body, outline: "none" }}>
            {CAMPAIGN_WORDS.archivedBanner}
            {role !== "dm" && ` ${CAMPAIGN_WORDS.archivedOthers}`}
          </p>
          {role === "dm" && (
            <>
              <StatusLine message={failed} drawn={failed !== null} statusRef={statusRef} />
              <Button kind="primary" aria-busy={busy || undefined} onClick={() => void reopen()} style={{ alignSelf: "flex-start" }}>
                Reopen
              </Button>
            </>
          )}
        </>
      ) : (
        <p ref={doneRef} role="status" tabIndex={-1} style={{ margin: 0, lineHeight: leading.body, outline: "none" }}>
          {CAMPAIGN_WORDS.reopened}
        </p>
      )}
    </section>
  );
}
