import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { Campaign, Role } from "#shared/campaigns.ts";
import type { PageListRow, PageSort } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { AudienceWord } from "../components/Audience.tsx";
import { Button, ButtonLink } from "../components/Button.tsx";
import { CoverAvatar } from "../components/coverAvatar.ts";
import { Choose, type Choice } from "../components/Choose.tsx";
import { GoArrow, goRow } from "../components/GoRow.tsx";
import { Icon } from "../components/Icon.tsx";
import { visuallyHidden } from "../components/Index.tsx";
import { Link } from "../components/Link.tsx";
import { MarkedName } from "../components/MarkedName.tsx";
import { ShowMore } from "../components/OpenButton.tsx";
import { PageColumn, PageTitle } from "../components/PageColumn.tsx";
import { usePressGuard } from "../components/rowsInPlace.ts";
import { TryAgain } from "../components/TryAgain.tsx";
import { Words } from "../components/Words.tsx";
import { ApiError, listPages } from "../lib/api.ts";
import { audienceInWords, audienceLook } from "../lib/audienceWords.ts";
import { makesPages } from "../lib/newPage.ts";
import { AVATAR } from "../lib/coverView.ts";
import { DOT } from "../lib/dot.ts";
import { ReadDropped, viewerRead } from "../lib/preview.ts";
import { changedWords, emptyListWords, markOf, newOfTypeWords, PAGE_WORDS, pageCountWords, pageReadWords, pageRefusal, statusWords } from "../lib/pageWords.ts";
import { screenSession } from "../lib/pageSession.ts";
import { statusSeen } from "../lib/pageStatus.ts";
import { newPagePath, pagePath } from "../lib/router.ts";
import type { Section } from "../lib/sections.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { audience, color, font, gap, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { undoDelete, useTrashing, type Trashing } from "../lib/trashing.ts";
import { backWords, inTrashWords, movingWords, TRASH_WORDS } from "../lib/trashWords.ts";

type Listed = { status: "loading" } | { status: "failed"; error: unknown } | { status: "ready"; rows: PageListRow[]; after: string | null; more: "idle" | "loading" | { error: unknown } } | { status: "stopped" };

/**
 * A type's list (docs/design/m3-pages.md, sections 5.9 and 8, Appendix G):
 * its pages 100 at a time, by name or by last change, each with its Status
 * mark, its first Other name and when it last changed, and **New person**,
 * the type's own word, as the area's primary action for a writer. Empty,
 * it says what goes there to a DM and "Nothing in this section is shared
 * with you yet." to anyone else (`emptyListWords()`). `retry` asks for the campaign again, for a refusal that means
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
export function PageList({ campaign, role, dmCount, section, type, count, narrow, retry, preview = false }: { campaign: Pick<Campaign, "id" | "archived">; role: Role; dmCount: number; section: Section; type: PageType; count: number; narrow: boolean; retry: () => void; preview?: boolean }) {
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

  // The rows that **Show more** brings come up where it was pressed, so their number counts, and not only their order.
  const guard = usePressGuard(listed.status === "ready" ? [String(listed.rows.length), ...listed.rows.map((row) => row.id)] : []);
  // A preview reads as the Player or the party, and changes nothing (docs/design/m4-audiences.md, section 5.4).
  const adds = !preview && makesPages(role, campaign.archived);
  if (listed.status === "stopped") {
    return (
      <PageColumn narrow={narrow}>
        <PageTitle>{section.label}</PageTitle>
        <p role="status" style={muted}>
          {PAGE_WORDS.sessionChanged}
        </p>
        <Button onClick={() => location.reload()} style={{ alignSelf: "flex-start" }}>
          Reload
        </Button>
      </PageColumn>
    );
  }
  const covers = listed.status === "ready" && listed.rows.some((row) => row.cover !== null);
  return (
    <PageColumn narrow={narrow}>
      <PageTitle
        narrow={narrow}
        line={pageCountWords(count)}
        action={
          adds && (
            <ButtonLink href={newPagePath(campaign.id, type)} kind="main">
              {newOfTypeWords(type)}
            </ButtonLink>
          )
        }
      >
        {section.label}
      </PageTitle>
      <Choose
        label="Order"
        value={sort}
        choices={SORTS}
        onPick={(picked) => {
          setRestarted(false);
          setSort(picked);
        }}
      />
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
          <TryAgain error={listed.error} again={(byItself) => (byItself ? void refresh() : load())} />
        </>
      ) : listed.rows.length === 0 ? (
        <p style={muted}>{emptyListWords(section.empty, role, adds)}</p>
      ) : (
        <>
          <ul {...guard} style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: gap.within }}>
            {listed.rows.map((row) => (
              <li key={row.id}>
                <Row campaignId={campaign.id} dmCount={dmCount} row={row} covers={covers} narrow={narrow} />
              </li>
            ))}
          </ul>
          {listed.after !== null && (
            <ShowMore
              edge={wordsStart(covers)}
              busy={listed.more === "loading"}
              onClick={() => {
                if (listed.more === "loading" || listed.after === null) return;
                setRestarted(false);
                load(listed.after);
              }}
            />
          )}
          {typeof listed.more === "object" && (
            <p role="status" style={{ ...muted, color: color.dangerText }}>
              {pageReadWords(listed.more.error)}
            </p>
          )}
        </>
      )}
    </PageColumn>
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
  // **Undo** comes up once the page has gone, maybe where **Delete page** was pressed.
  const guard = usePressGuard([status]);
  const words = status === "sending" ? movingWords(title) : status === "back" ? backWords(title) : status === "failed" ? pageRefusal(trashing.error, { change: true }) : inTrashWords(title);
  const refused = status === "undoFailed" ? pageRefusal(trashing.error, { change: true }) : null;
  return (
    <div {...guard} role="status" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within, padding: gap.between, borderRadius: radius.md, border: `1px solid ${color.border}`, background: color.surfaceRaised }}>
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

/** Where a row's words start, from its edge: past its type's mark, or past the covers in a list that has any. */
const ROW = { mark: 8, side: space(4), coverSide: space(2), gap: space(3) } as const;
const wordsStart = (covers: boolean) => (covers ? ROW.coverSide + AVATAR.list : ROW.side + ROW.mark) + ROW.gap;

/**
 * A row, the whole of which goes to the page: its cover or its type's
 * mark, then the title with its Status mark, and under it who sees a page
 * that is not the party's, which only a DM is told, its Status word, with
 * a lock or an eye where only some see that Status, and its first Other name.
 * When it changed stands before the arrow, or on a phone after the rest,
 * where the title takes a second line too. In a list with a cover in it
 * every row keeps the cover's slot, so the names line up
 * (docs/design/m4b-covers.md, section 5.3).
 */
function Row({ campaignId, dmCount, row, covers, narrow }: { campaignId: string; dmCount: number; row: PageListRow; covers: boolean; narrow: boolean }) {
  const status = statusWords(row.type, row.status);
  const also = row.otherName === null ? null : `also ${row.otherName}`;
  const changed = <span style={{ ...(narrow ? { minWidth: 0 } : { flex: "0 0 auto", whiteSpace: "nowrap" }), fontSize: font.small, color: color.textMuted }}>{changedWords(row.updatedAt)}</span>;
  const size = covers ? AVATAR.list : ROW.mark;
  return (
    <Link href={pagePath(campaignId, row.id)} {...goRow({ gap: ROW.gap, minHeight: touch + space(3), paddingBlock: covers ? space(1.5) : space(2), paddingInlineStart: (covers ? ROW.coverSide : ROW.side) - 1 })}>
      {/* Level with the title, or a cover's middle with the middle of the row's first two lines. */}
      <span style={{ flex: "0 0 auto", display: "flex", alignSelf: "flex-start", marginTop: covers ? 0 : (TITLE_LINE - size) / 2 }}>
        <CoverAvatar campaignId={campaignId} type={row.type} cover={row.cover} size={size} />
      </span>
      <span style={{ flex: "1 1 0", display: "flex", flexDirection: "column", justifyContent: "center", gap: 2, minWidth: 0, ...(covers ? { minHeight: size } : {}) }}>
        <MarkedName title={row.title} mark={markOf(row.type, row.status)} whole={narrow} style={{ fontWeight: weight.strong, lineHeight: `${TITLE_LINE}px` }} />
        <span style={{ display: "flex", flexWrap: "wrap", columnGap: space(3), fontSize: font.small, lineHeight: 18 / 13, color: color.textMuted, minWidth: 0 }}>
          {row.audience !== undefined && (
            <AudienceWord kind={audienceLook(row.audience.kind)} quiet>
              {audienceInWords(row.audience, dmCount)}
            </AudienceWord>
          )}
          {(status !== null || also !== null) && (
            <span style={{ minWidth: 0, ...(narrow ? { overflowWrap: "anywhere" } : { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }) }}>
              {status !== null && <Status words={status} {...statusSeen(row.audience ?? PARTYS, row.statusAudience, dmCount)} />}
              {status !== null && also !== null && DOT}
              {also}
            </span>
          )}
          {narrow && changed}
        </span>
      </span>
      {!narrow && changed}
      <GoArrow />
    </Link>
  );
}

/** Who sees a page whose row doesn't say. */
const PARTYS = { kind: "party" } as const;

/** The height of a row's title. */
const TITLE_LINE = 20;

/** A Status, with the sign and the color of who sees it where only some do, so the list never says it as if everybody knew. */
function Status({ words, look, heard }: { words: string } & ReturnType<typeof statusSeen>) {
  if (look === null) return <>{words}</>;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: space(1.5), color: audience[look].text }}>
      <Icon name={audience[look].icon} size={12} />
      <Words>{words}</Words>
      <span style={visuallyHidden}>{heard}</span>
    </span>
  );
}

/** The orders a list reads in. */
const SORTS: ReadonlyArray<Choice<PageSort>> = [
  { value: "name", label: "Name" },
  { value: "changed", label: "Last changed" },
];

const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body };
