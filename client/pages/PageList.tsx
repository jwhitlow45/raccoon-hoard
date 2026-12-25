import { useEffect, useState, type CSSProperties } from "react";
import type { Campaign, Role } from "#shared/campaigns.ts";
import type { PageSort } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { Button, ButtonLink } from "../components/Button.tsx";
import { Choose, type Choice } from "../components/Choose.tsx";
import { ShowMore } from "../components/OpenButton.tsx";
import { PageColumn, PageTitle } from "../components/PageColumn.tsx";
import { PageRows, wordsStart } from "../components/PageRows.tsx";
import { usePressGuard } from "../components/rowsInPlace.ts";
import { TryAgain } from "../components/TryAgain.tsx";
import { makesPages } from "../lib/newPage.ts";
import { emptyListWords, newOfTypeWords, PAGE_WORDS, pageCountWords, pageReadWords, pageRefusal } from "../lib/pageWords.ts";
import { newPagePath } from "../lib/router.ts";
import type { Section } from "../lib/sections.ts";
import { color, gap, leading, radius } from "../lib/theme.ts";
import { undoDelete, useTrashing, type Trashing } from "../lib/trashing.ts";
import { backWords, inTrashWords, movingWords, TRASH_WORDS } from "../lib/trashWords.ts";
import { usePageRows } from "../lib/usePageRows.ts";

/**
 * A type's list (docs/design/m3-pages.md, sections 5.9 and 8, Appendix G):
 * its pages 100 at a time, by name or by last change, each with its Status
 * mark, its first Other name and when it last changed, and **New person**,
 * the type's own word, as the area's primary action for a writer. Empty,
 * it says what goes there to a DM and "Nothing in this section is shared
 * with you yet." to anyone else (`emptyListWords()`). `retry` asks for the
 * campaign again, for a refusal that means this account no longer reads
 * it. The shell keys the list by the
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
  const { listed, restarted, setRestarted, session, load, refresh } = usePageRows({ campaignId: campaign.id, type, sort, retry });
  const trashing = useTrashing(campaign.id, type);
  const moved = trashing?.status === "trashed" || trashing?.status === "back" ? `${trashing.pageId}:${trashing.status}` : null;
  useEffect(() => {
    if (moved !== null) void refresh();
  }, [moved]);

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
        <p style={muted}>{emptyListWords(section.empty, role, { archived: campaign.archived, adds })}</p>
      ) : (
        <>
          <PageRows campaignId={campaign.id} dmCount={dmCount} rows={listed.rows} narrow={narrow} guard={guard} />
          {listed.after !== null && (
            <ShowMore
              edge={wordsStart(listed.rows)}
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

/** The orders a list reads in. */
const SORTS: ReadonlyArray<Choice<PageSort>> = [
  { value: "name", label: "Name" },
  { value: "changed", label: "Last changed" },
];

const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body };
