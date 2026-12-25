import type { ReactNode } from "react";
import type { Campaign, Role } from "#shared/campaigns.ts";
import { commonWords } from "../lib/accountWords.ts";
import { CAMPAIGN_WORDS, memberHomeWords } from "../lib/campaignWords.ts";
import { PAGE_WORDS } from "../lib/pageWords.ts";
import { color, font, leading } from "../lib/theme.ts";
import { KEEPS_BAR } from "../editor/useBarFocus.ts";
import { useReloadPress } from "../live/tabReload.ts";
import { Button, ButtonLink } from "./Button.tsx";
import { muted } from "./Form.tsx";
import { pressing, pressWords, ReloadQuestion, useReloadFocus } from "./LiveBanner.tsx";
import { Link } from "./Link.tsx";
import { PageColumn, PageTitle } from "./PageColumn.tsx";
import { TryAgain } from "./TryAgain.tsx";

/**
 * A Player's or Viewer's Home (docs/design/m2-campaigns.md, section 8,
 * Appendix F): the campaign's name, what their role reads and where, until
 * milestone 6 builds the homes. `pages` is how many pages they can read,
 * their own included, so only none at all says that nothing is shared.
 * `adds` says whether they can add pages here, as nobody can in a preview.
 */
export function MemberHome({ campaign, role, adds, dmCount, pages, narrow }: { campaign: Pick<Campaign, "name" | "archived">; role: Exclude<Role, "dm">; adds: boolean; dmCount: number; pages: number; narrow: boolean }) {
  return (
    <PageColumn narrow={narrow}>
      <PageTitle>{campaign.name}</PageTitle>
      <p style={{ ...muted, color: color.text }}>{memberHomeWords(role, { narrow, adds, dmCount })}</p>
      {pages === 0 && <p style={muted}>{campaign.archived ? CAMPAIGN_WORDS.nothingSharedArchived : CAMPAIGN_WORDS.nothingShared}</p>}
    </PageColumn>
  );
}

/** A campaign page whose campaign answered `404`: none such, or not this account's (Appendix F). */
export function CampaignGone({ narrow }: { narrow: boolean }) {
  return (
    <PageColumn narrow={narrow} width="form">
      <p role="status" style={{ margin: 0, fontSize: font.input, lineHeight: leading.body }}>
        {CAMPAIGN_WORDS.gone}
      </p>
      <ButtonLink href="/campaigns" style={{ alignSelf: "flex-start" }}>
        Your campaigns
      </ButtonLink>
    </PageColumn>
  );
}

/** A campaign page waiting for its campaign, or one that could not load it, with **Try again**. */
export function CampaignLoading({ narrow, error, retry }: { narrow: boolean; error?: unknown; retry: () => void }) {
  return (
    <PageColumn narrow={narrow} width="form">
      <p role="status" style={muted}>
        {error === undefined ? CAMPAIGN_WORDS.loadingCampaign : commonWords(error)}
      </p>
      {error !== undefined && <TryAgain error={error} again={retry} />}
    </PageColumn>
  );
}

/**
 * What stands in a page's place once another sign-in took this tab's over (docs/design/m3-pages.md, D-261202-34): what
 * the page showed is the account's before. Its **Reload** presses as the live banner's does, so a save still on its
 * way, or text a closing page has yet to keep on the device, is waited for or asked about rather than dropped
 * (docs/design/m5-coediting.md, section 5.1).
 */
export function TakenOver({ narrow }: { narrow: boolean }) {
  const reload = useReloadPress();
  const button = useReloadFocus(reload.view);
  return (
    <CampaignLoadingColumn narrow={narrow} words={[PAGE_WORDS.sessionChanged, ...pressWords(reload.view)].join(" ")}>
      <Button ref={button} {...KEEPS_BAR} aria-busy={pressing(reload.view) || undefined} onClick={reload.press} style={{ alignSelf: "flex-start" }}>
        Reload
      </Button>
      {(reload.view === "asking" || reload.view === "rechecking") && (
        <ReloadQuestion question={reload.question} busy={reload.view === "rechecking"} answer={reload.answer} stay="Wait" />
      )}
    </CampaignLoadingColumn>
  );
}

/** A page in a campaign that waits for what it shows, or says why it cannot, with what to do next below its words. */
export function CampaignLoadingColumn({ narrow, words, children }: { narrow: boolean; words: string; children?: ReactNode }) {
  return (
    <PageColumn narrow={narrow} width="form">
      <p role="status" style={muted}>
        {words}
      </p>
      {children}
    </PageColumn>
  );
}
