import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { Campaign, Role } from "#shared/campaigns.ts";
import type { PageListRow, PageSort } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { Button } from "../components/Button.tsx";
import { CoverAvatar } from "../components/coverAvatar.ts";
import { Link } from "../components/Link.tsx";
import { MarkedName } from "../components/MarkedName.tsx";
import { ApiError, listPages } from "../lib/api.ts";
import { AVATAR } from "../lib/coverView.ts";
import { ReadDropped, viewerRead } from "../lib/preview.ts";
import { changedWords, markOf, newOfTypeWords, PAGE_WORDS, pageCountWords, pageReadWords, pageRefusal, statusWords } from "../lib/pageWords.ts";
import { screenSession } from "../lib/pageSession.ts";
import { newPagePath, pagePath } from "../lib/router.ts";
import type { Section } from "../lib/sections.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { color, font, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { undoDelete, useTrashing, type Trashing } from "../lib/trashing.ts";
import { backWords, inTrashWords, movingWords, TRASH_WORDS } from "../lib/trashWords.ts";

type Listed = { status: "loading" } | { status: "failed"; error: unknown } | { status: "ready"; rows: PageListRow[]; after: string | null; more: "idle" | "loading" | { error: unknown } } | { status: "stopped" };

/**
 * A type's list (docs/design/m3-pages.md, sections 5.9 and 8, Appendix G):
 * its pages 100 at a time, by name or by last change, each with its Status
 * mark, its first Other name and when it last changed, and **New person**,
 * the type's own word, as the area's primary action for a writer. Empty,
 * it says what goes there to a writer and "Nothing is shared yet." to a
 * Viewer. `retry` asks for the campaign again, for a refusal that means
 * this account no longer reads it. The shell keys the list by the
 * account's role and the campaign's archive, so a change to either drops
 * the rows at once and reads them again, and the list is read again when
 * the tab is shown again, as many rows as it showed (M3B-SEC-01). When
 * **Show more** names a row this account can no longer read, such as one
 * deleted, or one a role narrowed before the screen read the campaign
 * again, the list starts again from the top by itself (D-261202-32). A row
 * moved to the trash keeps its place, since the cursor's place is read in
 * the trash or not. The list takes its session as it mounts, and a `409
 * session_changed` from any of its reads stops it for good: its rows and
 * cursor go at once and it says another sign-in took over, with **Reload**
 * (D-261202-34, M3B-SEC-11). After **Delete page** it says "Moving
 * Saltmere to the trash…" at once, while the page's last writes and the
 * move go, then "Saltmere is in the trash." with **Undo**, and reads its
 * rows again once the page has moved and again once it is back
 * (docs/design/m3-pages.md, section 5.10, Appendix G).
 */
export function PageList({ campaign, role, section, type, count, narrow, retry, preview = false }: { campaign: Pick<Campaign, "id" | "archived">; role: Role; section: Section; type: PageType; count: number; narrow: boolean; retry: () => void; preview?: boolean }) {
  const [sort, setSort] = useState<PageSort>("name");
  const [listed, setListed] = useState<Listed>({ status: "loading" });
  const [restarted, setRestarted] = useState(false);
  const [session] = useState(screenSession);
  const stopped = useRef(false);
  // Each request's number, so an answer for a sort or a type left behind, or one older than the newest, changes nothing.
  const asked = useRef(0);
  const shownRows = useRef(0);
  useEffect(() => {
    shownRows.current = listed.status === "ready" ? listed.rows.length : 0;
  }, [listed]);
  const trashing = useTrashing(campaign.id, type);
  const moved = trashing?.status === "trashed" || trashing?.status === "back" ? `${trashing.pageId}:${trashing.status}` : null;
  useEffect(() => {
    if (moved !== null) void refresh();
  }, [moved]);

  /**
   * Stops the list for good on `session_changed`, from any of its reads,
   * the newest or not, so an older read's refusal is never dropped as
   * stale: its rows and cursor go at once, and every answer still out is
   * ignored (M3B-ASTRA-18, M3B-SEC-11). True when it stopped.
   */
  function stopsOn(error: unknown): boolean {
    if (!(error instanceof ApiError && error.code === "session_changed")) return false;
    stopped.current = true;
    asked.current++;
    setListed({ status: "stopped" });
    return true;
  }

  /** A refusal this list answers itself, true when it did. */
  function settled(error: unknown, since: number): boolean {
    if (error instanceof ApiError && error.code === "no_session") {
      signedOut(since);
      return true;
    }
    if (error instanceof ApiError && error.code === "not_found") {
      retry();
      return true;
    }
    if (error instanceof ApiError && error.code === "invalid_body" && error.detail.field === "after") {
      setRestarted(true);
      load();
      return true;
    }
    return false;
  }

  function load(after?: string) {
    if (stopped.current) return;
    const n = ++asked.current;
    const since = sessionGeneration();
    if (after === undefined) setListed({ status: "loading" });
    else setListed((l) => (l.status === "ready" ? { ...l, more: "loading" } : l));
    // The header and the read generation are the tab's as the list asks, not as the session binds (OPUS-2).
    viewerRead(campaign.id, (as) => session.run((id) => listPages(id, campaign.id, type, sort, after, as)))
      .then(
        (answer) => {
          if (n !== asked.current || stopped.current) return;
          setListed((l) => ({ status: "ready", rows: after !== undefined && l.status === "ready" ? [...l.rows, ...answer.pages] : answer.pages, after: answer.after, more: "idle" }));
        },
        (error: unknown) => {
          if (error instanceof ReadDropped || stopped.current || stopsOn(error) || n !== asked.current || settled(error, since)) return;
          setListed((l) => (after !== undefined && l.status === "ready" ? { ...l, more: { error } } : { status: "failed", error }));
        },
      );
  }

  /** The list read again from the top, as many rows as it shows, which stay until the answer replaces them. */
  async function refresh() {
    if (stopped.current) return;
    const n = ++asked.current;
    const since = sessionGeneration();
    const want = shownRows.current;
    let rows: PageListRow[] = [];
    let after: string | null = null;
    try {
      do {
        const from: string | undefined = after ?? undefined;
        const answer: { pages: PageListRow[]; after: string | null } = await viewerRead(campaign.id, (as) => session.run((id) => listPages(id, campaign.id, type, sort, from, as)));
        if (n !== asked.current || stopped.current) return;
        rows = [...rows, ...answer.pages];
        after = answer.after;
      } while (after !== null && rows.length < want);
    } catch (error) {
      // A failure keeps the rows shown, which were right a moment ago, as the campaign's own read does.
      if (error instanceof ReadDropped || stopped.current || stopsOn(error)) return;
      if (n === asked.current && !settled(error, since)) setListed((l) => (l.status === "ready" ? { ...l, more: "idle" } : { status: "failed", error }));
      return;
    }
    setListed({ status: "ready", rows, after, more: "idle" });
  }

  useEffect(() => {
    load();
    const again = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", again);
    return () => {
      document.removeEventListener("visibilitychange", again);
      asked.current++;
    };
    // A new type, sort or campaign starts the list again.
  }, [campaign.id, type, sort]);

  // A preview reads as the Player or the party, and changes nothing (docs/design/m4-audiences.md, section 5.4).
  const writer = role !== "viewer" && !preview;
  const column: CSSProperties = { boxSizing: "border-box", padding: narrow ? `${space(6)}px ${space(4)}px ${space(8)}px` : `${space(8)}px ${space(9)}px ${space(10)}px`, display: "flex", flexDirection: "column", gap: space(4), maxWidth: 760 };
  if (listed.status === "stopped") {
    return (
      <div style={column}>
        <h1 style={{ margin: 0, fontSize: font.pageTitle, fontWeight: weight.bold, letterSpacing: "-0.015em", lineHeight: leading.tight }}>{section.label}</h1>
        <p role="status" style={muted}>
          {PAGE_WORDS.sessionChanged}
        </p>
        <Button onClick={() => location.reload()} style={{ alignSelf: "flex-start" }}>
          Reload
        </Button>
      </div>
    );
  }
  return (
    <div style={column}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-end", justifyContent: "space-between", gap: space(3) }}>
        <div style={{ display: "flex", flexDirection: "column", gap: space(1), minWidth: 0 }}>
          <h1 style={{ margin: 0, fontSize: font.pageTitle, fontWeight: weight.bold, letterSpacing: "-0.015em", lineHeight: leading.tight }}>{section.label}</h1>
          <p style={{ margin: 0, color: color.textMuted }}>{pageCountWords(count)}</p>
        </div>
        {writer && !campaign.archived && (
          <Link href={newPagePath(campaign.id, type)} style={primaryLink}>
            {newOfTypeWords(type)}
          </Link>
        )}
      </div>
      <div role="group" aria-label="Order" style={{ display: "flex", gap: space(2) }}>
        {(["name", "changed"] as const).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={sort === s}
            onClick={() => {
              setRestarted(false);
              setSort(s);
            }}
            style={sortButton(sort === s)}
          >
            {s === "name" ? "Name" : "Last changed"}
          </button>
        ))}
      </div>
      {trashing !== null && !preview && <TrashNotice trashing={trashing} undo={() => void undoDelete(session, retry)} />}
      {restarted && (
        <p role="status" style={muted}>
          {PAGE_WORDS.listChanged}
        </p>
      )}
      {listed.status === "loading" ? (
        <p role="status" style={muted}>
          {PAGE_WORDS.loadingList}
        </p>
      ) : listed.status === "failed" ? (
        <>
          <p role="status" style={muted}>
            {pageReadWords(listed.error)}
          </p>
          <Button onClick={() => load()} style={{ alignSelf: "flex-start" }}>
            Try again
          </Button>
        </>
      ) : listed.rows.length === 0 ? (
        <p style={muted}>{writer ? section.empty : PAGE_WORDS.nothingShared}</p>
      ) : (
        <>
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 2 }}>
            {listed.rows.map((row) => (
              <li key={row.id}>
                <Row campaignId={campaign.id} row={row} />
              </li>
            ))}
          </ul>
          {listed.after !== null && (
            <Button
              aria-busy={listed.more === "loading" || undefined}
              onClick={() => {
                if (listed.more === "loading" || listed.after === null) return;
                setRestarted(false);
                load(listed.after);
              }}
              style={{ alignSelf: "flex-start" }}
            >
              Show more
            </Button>
          )}
          {typeof listed.more === "object" && (
            <p role="status" style={{ ...muted, color: color.dangerText }}>
              {pageReadWords(listed.more.error)}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/**
 * What **Delete page** does (section 5.10, Appendix G): "Moving Saltmere to
 * the trash…" from the moment the list opens, since the page's writes and
 * the move can take seconds, then "Saltmere is in the trash." with
 * **Undo**, then "Saltmere is back.", or why either was refused.
 */
function TrashNotice({ trashing, undo }: { trashing: Trashing; undo: () => void }) {
  const { status, title } = trashing;
  const words = status === "sending" ? movingWords(title) : status === "back" ? backWords(title) : status === "failed" ? pageRefusal(trashing.error, { change: true }) : inTrashWords(title);
  const refused = status === "undoFailed" ? pageRefusal(trashing.error, { change: true }) : null;
  return (
    <div role="status" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: space(3), padding: space(3), borderRadius: radius.md, border: `1px solid ${color.border}`, background: color.surfaceRaised }}>
      <p style={{ margin: 0, flex: "1 1 200px", lineHeight: leading.body, overflowWrap: "anywhere", ...(status === "failed" ? { color: color.dangerText } : {}) }}>
        {words}
        {refused !== null && <span style={{ display: "block", color: color.dangerText }}>{refused}</span>}
      </p>
      {(status === "trashed" || status === "undoing" || status === "undoFailed") && (
        <Button aria-busy={status === "undoing" || undefined} onClick={undo}>
          {TRASH_WORDS.undo}
        </Button>
      )}
    </div>
  );
}

/**
 * A row: the page's cover, or its type's mark in the cover's slot, so the
 * names line up (docs/design/m4b-covers.md, section 5.3), then the title
 * with its Status mark, its Status word and first Other name, and when it
 * changed.
 */
function Row({ campaignId, row }: { campaignId: string; row: PageListRow }) {
  const status = statusWords(row.type, row.status);
  const details = [status, row.otherName === null ? null : `also ${row.otherName}`].filter((d): d is string => d !== null);
  return (
    <Link
      href={pagePath(campaignId, row.id)}
      style={{ display: "flex", alignItems: "center", gap: space(3), minHeight: touch, padding: `${space(2)}px ${space(3)}px`, borderRadius: radius.md, background: color.surface, border: `1px solid ${color.border}`, color: color.text, textDecoration: "none", minWidth: 0 }}
    >
      <CoverAvatar campaignId={campaignId} type={row.type} cover={row.cover} size={AVATAR.list} />
      <span style={{ flex: "1 1 auto", display: "flex", flexDirection: "column", justifyContent: "center", gap: 2, minWidth: 0 }}>
        <MarkedName title={row.title} mark={markOf(row.type, row.status)} style={{ fontWeight: weight.strong }} />
        <span style={{ display: "flex", flexWrap: "wrap", columnGap: space(3), fontSize: font.small, color: color.textMuted, minWidth: 0 }}>
          {details.length > 0 && <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{details.join(" · ")}</span>}
          <span style={{ whiteSpace: "nowrap" }}>{changedWords(row.updatedAt)}</span>
        </span>
      </span>
    </Link>
  );
}

const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body };

/** A link drawn as the area's primary button, crest yellow. */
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

function sortButton(on: boolean): CSSProperties {
  return {
    cursor: "pointer",
    minHeight: touch,
    padding: `0 ${space(3)}px`,
    borderRadius: radius.pill,
    border: `1px solid ${on ? color.crest : color.border}`,
    background: on ? color.surfaceRaised : color.bg,
    color: color.text,
    fontSize: font.body14,
    fontWeight: on ? weight.strong : weight.regular,
    whiteSpace: "nowrap",
  };
}
