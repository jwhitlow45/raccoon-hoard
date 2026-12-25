import { useCallback, useEffect, useRef, useState } from "react";
import type { CampaignListing } from "#shared/campaigns.ts";
import { ButtonLink } from "../components/Button.tsx";
import { breaksAnywhere, muted } from "../components/Form.tsx";
import { Crest } from "../components/Index.tsx";
import { GoArrow, goRow } from "../components/GoRow.tsx";
import { Link } from "../components/Link.tsx";
import { PageColumn, PageTitle } from "../components/PageColumn.tsx";
import { TryAgain } from "../components/TryAgain.tsx";
import { Words } from "../components/Words.tsx";
import { commonWords } from "../lib/accountWords.ts";
import { ApiError, listCampaigns } from "../lib/api.ts";
import { campaignNotice, campaignNoticeShown } from "../lib/campaignNotice.ts";
import { CAMPAIGN_WORDS, roleWord } from "../lib/campaignWords.ts";
import { useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { color, font, gap, leading, space, touch, weight, wholeLine } from "../lib/theme.ts";

/**
 * **Your campaigns**, `/campaigns` (docs/design/m2-campaigns.md, section
 * 8, Appendix F): a row for each campaign with its crest, its name and the
 * account's role, archived ones under "Archived", **New campaign**, and
 * **Enter invite code**, which opens Join.
 * After **Delete campaign** or **Leave campaign** it first says which
 * campaign is deleted or left, once, with focus on the words, since the
 * button that acted is gone.
 */
export function Campaigns({ narrow }: { narrow: boolean }) {
  const [notice] = useState(campaignNotice);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  useEffect(campaignNoticeShown, []);
  useOutcomeFocus(noticeRef, notice !== null);
  const [state, setState] = useState<{ status: "loading" } | { status: "ready"; campaigns: CampaignListing[] } | { status: "failed"; error: unknown }>({ status: "loading" });

  // The newest read's answer alone counts, so one that hangs until its time is up takes away no list that came since.
  const asked = useRef(0);
  const load = useCallback((byItself: boolean) => {
    const since = sessionGeneration();
    const n = ++asked.current;
    if (!byItself) setState({ status: "loading" });
    listCampaigns().then(
      (campaigns) => {
        if (n === asked.current && since === sessionGeneration()) setState({ status: "ready", campaigns });
      },
      (error: unknown) => {
        if (error instanceof ApiError && error.code === "no_session") signedOut(since);
        else if (n === asked.current && since === sessionGeneration()) setState({ status: "failed", error });
      },
    );
  }, []);

  useEffect(() => load(false), [load]);

  const open = state.status === "ready" ? state.campaigns.filter((c) => !c.archived) : [];
  const archived = state.status === "ready" ? state.campaigns.filter((c) => c.archived) : [];
  return (
    <PageColumn narrow={narrow} width="form">
      <PageTitle
        narrow={narrow}
        action={
          <ButtonLink href="/campaigns/new" kind="main">
            New campaign
          </ButtonLink>
        }
      >
        Your campaigns
      </PageTitle>
      {notice !== null && (
        <p ref={noticeRef} role="status" tabIndex={-1} style={{ ...muted, color: color.text, outline: "none", ...breaksAnywhere }}>
          {notice}
        </p>
      )}
      {state.status === "loading" && (
        <p role="status" style={muted}>
          {CAMPAIGN_WORDS.loadingCampaigns}
        </p>
      )}
      {state.status === "failed" && (
        <>
          <p role="status" style={muted}>
            {commonWords(state.error)}
          </p>
          <TryAgain error={state.error} again={load} />
        </>
      )}
      {state.status === "ready" && state.campaigns.length === 0 && <p style={muted}>{CAMPAIGN_WORDS.empty}</p>}
      {open.length > 0 && <CampaignList campaigns={open} label="Your campaigns" narrow={narrow} />}
      {archived.length > 0 && (
        <section aria-labelledby="campaigns-archived" style={{ display: "flex", flexDirection: "column", gap: gap.within, marginTop: gap.section - gap.between }}>
          <h2 id="campaigns-archived" style={{ margin: 0, fontSize: font.heading, fontWeight: weight.bold }}>
            {CAMPAIGN_WORDS.archived}
          </h2>
          <CampaignList campaigns={archived} label={CAMPAIGN_WORDS.archived} narrow={narrow} />
        </section>
      )}
      {state.status === "ready" && (
        <ButtonLink href="/join" style={{ alignSelf: "flex-start" }}>
          Enter invite code
        </ButtonLink>
      )}
    </PageColumn>
  );
}

function CampaignList({ campaigns, label, narrow }: { campaigns: CampaignListing[]; label: string; narrow: boolean }) {
  return (
    <ul aria-label={label} style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: gap.within }}>
      {campaigns.map((c) => (
        <li key={c.id}>
          <Link href={`/c/${c.id}`} {...goRow({ minHeight: touch + space(3), paddingInlineStart: space(3.5) })}>
            <Crest name={c.name} />
            <Words style={{ flex: 1, fontSize: font.input, fontWeight: weight.strong, ...(narrow ? { overflowWrap: "anywhere", lineHeight: wholeLine(font.input, leading.tight) } : { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }) }}>{c.name}</Words>
            <Words style={{ flex: "0 0 auto", color: color.textMuted, fontSize: font.small }}>{roleWord(c.role)}</Words>
            <GoArrow />
          </Link>
        </li>
      ))}
    </ul>
  );
}
