import type { ReactNode } from "react";
import type { Campaign, Role } from "#shared/campaigns.ts";
import { commonWords } from "../lib/accountWords.ts";
import { CAMPAIGN_WORDS, memberHomeWords } from "../lib/campaignWords.ts";
import { color, font, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { campaignHeading } from "./DayOne.tsx";
import { muted } from "./Form.tsx";
import { Link } from "./Link.tsx";

/** The main column's frame on a campaign page and the pages beside it. */
function Column({ narrow, children }: { narrow: boolean; children: ReactNode }) {
  return <div style={{ boxSizing: "border-box", padding: narrow ? `${space(6)}px ${space(4)}px ${space(8)}px` : `${space(8)}px ${space(9)}px ${space(10)}px`, display: "flex", flexDirection: "column", gap: space(3), maxWidth: 760 }}>{children}</div>;
}

/**
 * A Player's or Viewer's Home (docs/design/m2-campaigns.md, section 8,
 * Appendix F): the campaign's name and what their role reads, until
 * milestone 6 builds the homes.
 */
export function MemberHome({ campaign, role, narrow }: { campaign: Pick<Campaign, "name">; role: Exclude<Role, "dm">; narrow: boolean }) {
  return (
    <Column narrow={narrow}>
      <h1 style={campaignHeading}>{campaign.name}</h1>
      <p style={{ ...muted, color: color.text }}>{memberHomeWords(role)}</p>
      <p style={muted}>{CAMPAIGN_WORDS.nothingShared}</p>
    </Column>
  );
}

/** A campaign page whose campaign answered `404`: none such, or not this account's (Appendix F). */
export function CampaignGone({ narrow }: { narrow: boolean }) {
  return (
    <Column narrow={narrow}>
      <p role="status" style={{ margin: 0, fontSize: font.input, lineHeight: leading.body }}>
        {CAMPAIGN_WORDS.gone}
      </p>
      <Link href="/campaigns" style={buttonLink}>
        Your campaigns
      </Link>
    </Column>
  );
}

/** A campaign page waiting for its campaign, or one that could not load it, with **Try again**. */
export function CampaignLoading({ narrow, error, retry }: { narrow: boolean; error?: unknown; retry: () => void }) {
  return (
    <Column narrow={narrow}>
      <p role="status" style={muted}>
        {error === undefined ? CAMPAIGN_WORDS.loadingCampaign : commonWords(error)}
      </p>
      {error !== undefined && (
        <Button onClick={retry} style={{ alignSelf: "flex-start" }}>
          Try again
        </Button>
      )}
    </Column>
  );
}

/** A page in a campaign that waits for what it shows, or says why it cannot, with what to do next below its words. */
export function CampaignLoadingColumn({ narrow, words, children }: { narrow: boolean; words: string; children?: ReactNode }) {
  return (
    <Column narrow={narrow}>
      <p role="status" style={muted}>
        {words}
      </p>
      {children}
    </Column>
  );
}

/** A link drawn as a secondary button, for a way on that leaves the page. */
const buttonLink = {
  alignSelf: "flex-start",
  display: "inline-flex",
  alignItems: "center",
  minHeight: touch,
  padding: `0 ${space(4)}px`,
  borderRadius: radius.md,
  background: color.surfaceRaised,
  border: `1px solid ${color.border}`,
  color: color.text,
  fontSize: font.body14,
  fontWeight: weight.strong,
  textDecoration: "none",
  whiteSpace: "nowrap",
} as const;
