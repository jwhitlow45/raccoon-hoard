import { useEffect, useState, type CSSProperties } from "react";
import type { CampaignMember } from "#shared/campaigns.ts";
import { commonWords } from "../lib/accountWords.ts";
import { ApiError, getMembers } from "../lib/api.ts";
import { endPreview, startPreview, type PreviewAs } from "../lib/preview.ts";
import { bannerWords, PREVIEW_WORDS, rowName } from "../lib/previewWords.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { color, font, gap, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { useNarrow } from "../lib/useNarrow.ts";
import { Button } from "./Button.tsx";
import { Icon } from "./Icon.tsx";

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
        <Icon name="eye" size={18} />
      </span>
      <p role="status" style={{ margin: 0, flex: "1 1 220px", minWidth: 0, lineHeight: leading.body, overflowWrap: "anywhere" }}>
        {bannerWords(as)}
      </p>
      <Button kind="primary" onClick={() => endPreview()} style={{ flex: "0 0 auto", whiteSpace: "nowrap" }}>
        {PREVIEW_WORDS.back}
      </Button>
    </section>
  );
}

/** The Players the list offers, read when it opens. */
type Players = { status: "loading" } | { status: "ready"; players: CampaignMember[] } | { status: "failed"; error: unknown };

/**
 * **Preview as…** in a DM's page menu, which opens the list: each Player
 * by display name, then **A Viewer** for what the party sees, the row under
 * the pointer or the keyboard's focus drawn as the area's primary action.
 * The Players come from the members route, read again each time the list
 * opens, as the audience picker reads them. Choosing one puts the tab in
 * preview, on the screen it shows. `disabled` holds it while a copy of the
 * page is under way, which would otherwise be made during the preview
 * (section 5.4).
 */
export function PreviewAsMenu({ campaignId, chosen, disabled = false }: { campaignId: string; chosen: () => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: space(2), minWidth: 0 }}>
      <Button aria-expanded={open && !disabled} aria-controls="preview-as" disabled={disabled} onClick={() => setOpen(!open)} style={{ alignSelf: "flex-start" }}>
        {PREVIEW_WORDS.menu}
      </Button>
      {open && !disabled && <PreviewAsList campaignId={campaignId} chosen={chosen} />}
    </div>
  );
}

function PreviewAsList({ campaignId, chosen }: { campaignId: string; chosen: () => void }) {
  const [players, setPlayers] = useState<Players>({ status: "loading" });
  const [lit, setLit] = useState(0);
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
    <div id="preview-as" role="group" aria-labelledby="preview-as-title" style={{ display: "flex", flexDirection: "column", gap: gap.line, minWidth: 0 }}>
      <h2 id="preview-as-title" style={{ margin: 0, fontSize: font.small, fontWeight: weight.strong, color: color.textMuted }}>
        {PREVIEW_WORDS.list}
      </h2>
      {players.status === "loading" && (
        <p role="status" style={muted}>
          {PREVIEW_WORDS.loading}
        </p>
      )}
      {players.status === "failed" && (
        <>
          <p role="status" style={{ ...muted, color: color.dangerText }}>
            {commonWords(players.error)}
          </p>
          <Button onClick={() => setAttempt((n) => n + 1)} style={{ alignSelf: "flex-start" }}>
            Try again
          </Button>
        </>
      )}
      {players.status === "ready" && players.players.length === 0 && <p style={muted}>{PREVIEW_WORDS.noPlayers}</p>}
      {players.status === "ready" && (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
          {rows.map((as, i) => (
            <li key={as.kind === "party" ? "party" : as.id} style={{ minWidth: 0 }}>
              <button type="button" aria-label={rowName(as)} onClick={() => choose(as)} onMouseEnter={() => setLit(i)} onFocus={() => setLit(i)} style={row(i === lit)}>
                {as.kind === "party" ? (
                  <span style={label}>
                    {PREVIEW_WORDS.viewer}
                    <span style={{ color: i === lit ? color.ink : color.textMuted }}> · {PREVIEW_WORDS.viewerDetail}</span>
                  </span>
                ) : (
                  <span style={label}>{as.name}</span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body, overflowWrap: "anywhere" };

/** A row's name keeps to one line, a long one ending in an ellipsis, and the button's name keeps it whole. */
const label: CSSProperties = { display: "block", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };

function row(lit: boolean): CSSProperties {
  return {
    cursor: "pointer",
    display: "flex",
    alignItems: "center",
    width: "100%",
    boxSizing: "border-box",
    minHeight: touch,
    padding: `0 ${space(3)}px`,
    borderRadius: radius.md,
    border: `1px solid ${lit ? color.crest : color.border}`,
    background: lit ? color.crest : color.surface,
    color: lit ? color.ink : color.text,
    fontFamily: "inherit",
    fontSize: "inherit",
    fontWeight: lit ? weight.strong : weight.regular,
    textAlign: "left",
    minWidth: 0,
  };
}

/** The line over the DM's view once the server ended a preview, as when its Player left, until the page moves. */
export function PreviewEnded({ words, narrow }: { words: string; narrow: boolean }) {
  return (
    <p role="status" style={{ ...muted, color: color.text, margin: narrow ? `${space(4)}px ${space(4)}px 0` : `${space(6)}px ${space(9)}px 0` }}>
      {words}
    </p>
  );
}
