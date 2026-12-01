import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import type { CampaignListing } from "#shared/campaigns.ts";
import { Button } from "../components/Button.tsx";
import { breaksAnywhere, muted, pageHeading } from "../components/Form.tsx";
import { Crest } from "../components/Index.tsx";
import { Link } from "../components/Link.tsx";
import { commonWords } from "../lib/accountWords.ts";
import { ApiError, listCampaigns } from "../lib/api.ts";
import { deletedCampaign, deletedCampaignShown } from "../lib/campaignNotice.ts";
import { CAMPAIGN_WORDS, deletedWords, roleWord } from "../lib/campaignWords.ts";
import { useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { color, font, radius, space, touch, weight } from "../lib/theme.ts";

/**
 * **Your campaigns**, `/campaigns` (docs/design/m2-campaigns.md, section
 * 8, Appendix F): a row for each campaign with its crest, its name and the
 * account's role, archived ones under "Archived", **New campaign**, and
 * **Enter invite code**, which opens Join.
 * After **Delete campaign** it first says which campaign is deleted, once,
 * with focus on the words, since the button that deleted it is gone.
 */
export function Campaigns({ narrow }: { narrow: boolean }) {
  const [deleted] = useState(deletedCampaign);
  const deletedRef = useRef<HTMLParagraphElement>(null);
  useEffect(deletedCampaignShown, []);
  useOutcomeFocus(deletedRef, deleted !== null);
  const [state, setState] = useState<{ status: "loading" } | { status: "ready"; campaigns: CampaignListing[] } | { status: "failed"; error: unknown }>({ status: "loading" });

  const load = useCallback(() => {
    const since = sessionGeneration();
    setState({ status: "loading" });
    listCampaigns().then(
      (campaigns) => {
        if (since === sessionGeneration()) setState({ status: "ready", campaigns });
      },
      (error: unknown) => {
        if (error instanceof ApiError && error.code === "no_session") signedOut(since);
        else if (since === sessionGeneration()) setState({ status: "failed", error });
      },
    );
  }, []);

  useEffect(load, [load]);

  const open = state.status === "ready" ? state.campaigns.filter((c) => !c.archived) : [];
  const archived = state.status === "ready" ? state.campaigns.filter((c) => c.archived) : [];
  return (
    <div style={{ boxSizing: "border-box", padding: narrow ? `${space(6)}px ${space(4)}px ${space(8)}px` : `${space(8)}px ${space(9)}px ${space(10)}px` }}>
      <div style={{ maxWidth: 560, display: "flex", flexDirection: "column", gap: space(4) }}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: space(3) }}>
          <h1 style={{ ...pageHeading, fontSize: font.pageTitle, letterSpacing: "-0.015em" }}>Your campaigns</h1>
          <Link href="/campaigns/new" style={primaryLink}>
            New campaign
          </Link>
        </div>
        {deleted !== null && (
          <p ref={deletedRef} role="status" tabIndex={-1} style={{ ...muted, color: color.text, outline: "none", ...breaksAnywhere }}>
            {deletedWords(deleted)}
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
            <Button onClick={load} style={{ alignSelf: "flex-start" }}>
              Try again
            </Button>
          </>
        )}
        {state.status === "ready" && state.campaigns.length === 0 && <p style={muted}>{CAMPAIGN_WORDS.empty}</p>}
        {open.length > 0 && <CampaignList campaigns={open} label="Your campaigns" />}
        {archived.length > 0 && (
          <section aria-labelledby="campaigns-archived" style={{ display: "flex", flexDirection: "column", gap: space(2) }}>
            <h2 id="campaigns-archived" style={{ margin: 0, fontSize: font.heading, fontWeight: weight.bold }}>
              {CAMPAIGN_WORDS.archived}
            </h2>
            <CampaignList campaigns={archived} label={CAMPAIGN_WORDS.archived} />
          </section>
        )}
        {state.status === "ready" && (
          <Link href="/join" style={secondaryLink}>
            Enter invite code
          </Link>
        )}
      </div>
    </div>
  );
}

function CampaignList({ campaigns, label }: { campaigns: CampaignListing[]; label: string }) {
  return (
    <ul aria-label={label} style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: space(1.5) }}>
      {campaigns.map((c) => (
        <li key={c.id}>
          <Link href={`/c/${c.id}`} style={row}>
            <Crest name={c.name} />
            <span style={{ flex: 1, minWidth: 0, fontWeight: weight.strong, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.name}</span>
            <span style={{ flex: "0 0 auto", color: color.textMuted, fontSize: font.small }}>{roleWord(c.role)}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

const row: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: space(3),
  minHeight: touch + space(2),
  padding: `0 ${space(3.5)}px`,
  borderRadius: radius.lg,
  background: color.surface,
  border: `1px solid ${color.border}`,
  color: color.text,
  textDecoration: "none",
};

/** **Enter invite code**, a link drawn as a secondary button. */
const secondaryLink: CSSProperties = {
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
};

/** **New campaign**, the page's one primary action, a link drawn as the crest-yellow button. */
const primaryLink: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  minHeight: touch,
  padding: `0 ${space(4)}px`,
  borderRadius: radius.md,
  background: color.crest,
  color: color.ink,
  fontSize: font.body14,
  fontWeight: weight.bold,
  textDecoration: "none",
  whiteSpace: "nowrap",
};
