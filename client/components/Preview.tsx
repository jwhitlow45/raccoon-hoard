import { useEffect, useState } from "react";
import type { CampaignMember } from "#shared/campaigns.ts";
import { commonWords } from "../lib/accountWords.ts";
import { ApiError, getMembers } from "../lib/api.ts";
import { DOT } from "../lib/dot.ts";
import { endPreview, startPreview, type PreviewAs } from "../lib/preview.ts";
import { bannerWords, PREVIEW_WORDS, rowName } from "../lib/previewWords.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { color, gap, leading, space, weight } from "../lib/theme.ts";
import { useNarrow } from "../lib/useNarrow.ts";
import { Button } from "./Button.tsx";
import { Icon } from "./Icon.tsx";
import { MenuLine, MenuWords } from "./Menu.tsx";
import { PageNews } from "./PageColumn.tsx";

/*
 * **Preview as**'s screens (docs/design/m4-audiences.md, sections 5.4 and
 * 8, Appendix C): the list in a DM's page menu, and the banner fixed under
 * the header on every campaign screen while a preview lasts.
 */

/**
 * The banner, with **Back to DM view**, the area's one primary action. It
 * stays in view as the page scrolls, so the DM always sees whose eyes the
 * screen shows.
 */
export function PreviewBanner({ as }: { as: PreviewAs }) {
  const narrow = useNarrow();
  return (
    <section
      aria-label="Preview"
      style={{
        position: "sticky",
        top: 0,
        zIndex: 2,
        boxSizing: "border-box",
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: gap.within,
        padding: narrow ? `${space(3)}px ${space(4)}px` : `${space(3)}px ${space(9)}px`,
        background: color.surfaceRaised,
        borderBottom: `1px solid ${color.crest}`,
        minWidth: 0,
      }}
    >
      <span aria-hidden="true" style={{ flex: "0 0 auto", display: "inline-flex", color: color.crest }}>
        <Icon name="user" size={18} />
      </span>
      <p role="status" data-words="" style={{ margin: 0, flex: "1 1 220px", minWidth: 0, lineHeight: leading.body, overflowWrap: "anywhere" }}>
        {bannerWords(as)}
      </p>
      <Button kind="main" onClick={() => endPreview()} style={{ flex: "0 0 auto", whiteSpace: "nowrap" }}>
        {PREVIEW_WORDS.back}
      </Button>
    </section>
  );
}

/** The Players the list offers, read when it opens. */
type Players = { status: "loading" } | { status: "ready"; players: CampaignMember[] } | { status: "failed"; error: unknown };

/**
 * **Preview as** in a DM's page menu, a line that opens the list right
 * under itself: each Player by display name, then **A Viewer** for what the
 * party sees, all alike, since nobody is chosen yet. The Players come from
 * the members route, read again each time the list opens, as the audience
 * picker reads them. Choosing one puts the tab in preview, on the screen it
 * shows. `disabled` holds it while a copy of the page is under way, which
 * would otherwise be made during the preview (section 5.4).
 */
export function PreviewAsMenu({ campaignId, chosen, disabled = false }: { campaignId: string; chosen: () => void; disabled?: boolean }) {
  const [asked, setAsked] = useState(false);
  const open = asked && !disabled;
  return (
    <>
      <MenuLine sign="user" end={<Icon name={open ? "chevron-up" : "chevron-down"} size={16} />} aria-expanded={open} aria-controls="preview-as" disabled={disabled} onClick={() => setAsked(!open)}>
        {PREVIEW_WORDS.menu}
      </MenuLine>
      {open && <PreviewAsList campaignId={campaignId} chosen={chosen} />}
    </>
  );
}

function PreviewAsList({ campaignId, chosen }: { campaignId: string; chosen: () => void }) {
  const [players, setPlayers] = useState<Players>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    const since = sessionGeneration();
    setPlayers({ status: "loading" });
    getMembers(campaignId).then(
      ({ members }) => {
        if (live) setPlayers({ status: "ready", players: members.filter((m) => m.role === "player") });
      },
      (error: unknown) => {
        if (!live) return;
        if (error instanceof ApiError && error.code === "no_session") signedOut(since);
        setPlayers({ status: "failed", error });
      },
    );
    return () => {
      live = false;
    };
  }, [campaignId, attempt]);

  const rows: PreviewAs[] = players.status === "ready" ? [...players.players.map((p): PreviewAs => ({ kind: "player", id: p.accountId, name: p.displayName })), { kind: "party" }] : [];
  const choose = (as: PreviewAs) => {
    chosen();
    startPreview(campaignId, as);
    window.scrollTo(0, 0);
  };
  return (
    <div id="preview-as" role="group" aria-label={PREVIEW_WORDS.menu} style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
      {players.status === "loading" && <MenuWords>{PREVIEW_WORDS.loading}</MenuWords>}
      {players.status === "failed" && (
        <>
          <MenuWords tone="refused">{commonWords(players.error)}</MenuWords>
          <MenuLine sign={null} onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </MenuLine>
        </>
      )}
      {players.status === "ready" && players.players.length === 0 && <MenuWords>{PREVIEW_WORDS.noPlayers}</MenuWords>}
      {players.status === "ready" && (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", minWidth: 0 }}>
          {rows.map((as) => (
            <li key={as.kind === "party" ? "party" : as.id} style={{ minWidth: 0 }}>
              {/* A long name ends in an ellipsis, and the button's name keeps it whole. */}
              <MenuLine sign={null} end={<Icon name="chevron-right" size={16} />} wraps={as.kind === "party"} aria-label={rowName(as)} onClick={() => choose(as)}>
                {as.kind === "party" ? (
                  <>
                    {PREVIEW_WORDS.viewer}
                    <span style={{ color: color.textMuted, fontWeight: weight.regular }}>{DOT}{PREVIEW_WORDS.viewerDetail}</span>
                  </>
                ) : (
                  as.name
                )}
              </MenuLine>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The line over the DM's view once the server ended a preview, as when its Player left, until the page moves. */
export function PreviewEnded({ words, narrow }: { words: string; narrow: boolean }) {
  return <PageNews narrow={narrow}>{words}</PageNews>;
}
