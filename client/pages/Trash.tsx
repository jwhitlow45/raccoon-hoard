import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { Campaign, Role } from "#shared/campaigns.ts";
import type { TrashRow } from "#shared/pages.ts";
import { AskStep } from "../components/AskStep.tsx";
import { Button } from "../components/Button.tsx";
import { Foot } from "../components/Foot.tsx";
import { StatusLine } from "../components/Form.tsx";
import { PageColumn, PageTitle } from "../components/PageColumn.tsx";
import { entryWordsStart, PageEntry } from "../components/PageEntry.tsx";
import { usePressGuard } from "../components/rowsInPlace.ts";
import { TryAgain } from "../components/TryAgain.tsx";
import { ApiError, deletePageForGood, listTrash, restorePage } from "../lib/api.ts";
import { AVATAR } from "../lib/coverView.ts";
import { fenceNow, forgetCopies, stands } from "../lib/fence.ts";
import { focusWaits } from "../lib/outcomeFocus.ts";
import { PAGE_WORDS, pageReadWords, pageRefusal } from "../lib/pageWords.ts";
import { screenSession } from "../lib/pageSession.ts";
import { onShown } from "../lib/readsAgain.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { color, gap, leading, radius, space } from "../lib/theme.ts";
import { deletedForGoodWords, deleteNowWords, notInTrashWords, restoredWords, TRASH_WORDS, trashRowWords } from "../lib/trashWords.ts";
import { useColumn } from "../lib/useColumn.ts";
import { DOING } from "../lib/working.ts";

type Listed = { status: "loading" } | { status: "failed"; error: unknown } | { status: "ready"; rows: TrashRow[] } | { status: "stopped" };

/**
 * The trash, `/c/<id>/trash` (docs/design/m3-pages.md, sections 5.9 and
 * 5.10, Appendix G): the trashed pages this account can read, newest
 * first, each with who deleted it and when it is deleted for good, and
 * **Restore** and **Delete now**, whose step says links to it become plain
 * text. In an archived campaign, and for a Viewer, it shows without its
 * buttons. Each title opens the page, read only while it is in the trash.
 * Each row's **Restore** or **Delete now** goes on its own, and only the
 * button that sent it reads as busy, so another row acts meanwhile. The
 * trash takes its session as it mounts, as every page screen does, and a
 * `409 session_changed` stops it for good (D-261202-34).
 */
export function Trash({ campaign, role, narrow, retry }: { campaign: Pick<Campaign, "id" | "archived">; role: Role; narrow: boolean; retry: () => void }) {
  const [listed, setListed] = useState<Listed>({ status: "loading" });
  const [session] = useState(screenSession);
  const [step, setStep] = useState<string | null>(null);
  // The rows whose Restore or Delete now is out, and which of the two.
  const [busy, setBusy] = useState<ReadonlyMap<string, "restore" | "delete">>(() => new Map());
  const [message, setMessage] = useState<{ text: string; tone: "info" | "error" } | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  // The row's button that opened the step, which Cancel gives the focus back to.
  const opener = useRef<HTMLButtonElement | null>(null);
  const stopped = useRef(false);
  // Each read's number, so only the newest answer shows.
  const asked = useRef(0);
  const failure = useRef<unknown>(null);
  useEffect(() => {
    failure.current = listed.status === "failed" ? listed.error : null;
  }, [listed]);

  /** Stops the screen for good once another sign-in took this tab's over. True when it stopped. */
  function stopsOn(error: unknown): boolean {
    if (!(error instanceof ApiError && error.code === "session_changed")) return false;
    stopped.current = true;
    asked.current++;
    setListed({ status: "stopped" });
    return true;
  }

  function load() {
    if (stopped.current) return;
    const n = ++asked.current;
    const since = sessionGeneration();
    session
      .run((id) => listTrash(id, campaign.id))
      .then(
        (rows) => {
          if (n === asked.current && !stopped.current) setListed({ status: "ready", rows });
        },
        (error: unknown) => {
          if (stopped.current || stopsOn(error) || n !== asked.current) return;
          if (error instanceof ApiError && error.code === "no_session") signedOut(since);
          else if (error instanceof ApiError && error.code === "not_found") retry();
          // A failure keeps rows already shown, which were right a moment ago.
          else setListed((l) => (l.status === "ready" ? l : { status: "failed", error }));
        },
      );
  }

  useEffect(() => {
    load();
    const stop = onShown(load, () => failure.current);
    return () => {
      stop();
      asked.current++;
    };
  }, [campaign.id]);

  // Its page is deleted, or restored on another screen: nothing left to ask, now or if it comes back to the trash.
  if (step !== null && listed.status === "ready" && !busy.has(step) && !listed.rows.some((row) => row.id === step)) setStep(null);

  // A step that opens or closes, a row that goes and the line over the rows each put another row's **Restore** or
  // **Delete for good** where the finger aimed.
  const guard = usePressGuard([step ?? "", message?.text ?? "", ...(listed.status === "ready" ? listed.rows.map((row) => row.id) : [])]);

  async function act(row: TrashRow, kind: "restore" | "delete") {
    if (busy.has(row.id)) return;
    setBusy((b) => new Map(b).set(row.id, kind));
    setMessage(null);
    const waits = focusWaits();
    const say = (text: string, tone: "info" | "error") => {
      setMessage({ text, tone });
      // The row and its buttons may go, so focus waits on the words.
      if (waits()) statusRef.current?.focus();
    };
    // A page this account can no longer read takes its copies on this device with it as the request that met the `404`
    // is answered, those of the sign-in it began under, while its fence stands (docs/design/m3-pages.md, section 5.6).
    const fence = fenceNow();
    try {
      if (kind === "restore") await session.run((id) => restorePage(id, campaign.id, row.id));
      else await session.run((id) => deletePageForGood(id, campaign.id, row.id));
      if (!stands(fence)) return;
      closeStep(row);
      say(kind === "restore" ? restoredWords(row.title) : deletedForGoodWords(row.title), "info");
      // A restored page counts in the index again.
      if (kind === "restore") retry();
    } catch (err) {
      if (err instanceof ApiError && err.code === "not_found") forgetCopies({ page: row.id }, fence);
      if (!stands(fence) || stopsOn(err)) return;
      closeStep(row);
      if (err instanceof ApiError && err.code === "no_session") {
        signedOut(fence.since);
        return;
      }
      if (err instanceof ApiError && err.code === "not_in_trash") say(notInTrashWords(row.title), "error");
      else if (err instanceof ApiError && err.code === "not_found") say(PAGE_WORDS.notAvailable, "error");
      else say(pageRefusal(err, { change: true }), "error");
      // An archive or a role that no longer writes shows in the campaign's own answer.
      if (err instanceof ApiError && (err.code === "campaign_archived" || err.code === "read_only")) retry();
    } finally {
      setBusy((b) => {
        const next = new Map(b);
        next.delete(row.id);
        return next;
      });
    }
    load();
  }

  /** Closes the row's own step, never one another row opened while its request was out. */
  function closeStep(row: TrashRow) {
    setStep((open) => (open === row.id ? null : open));
  }

  const acts = role !== "viewer" && !campaign.archived;
  if (listed.status === "stopped") {
    return (
      <PageColumn narrow={narrow}>
        <PageTitle>{TRASH_WORDS.title}</PageTitle>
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
      <PageTitle line={TRASH_WORDS.intro}>{TRASH_WORDS.title}</PageTitle>
      <StatusLine message={message?.text ?? null} drawn={message !== null} tone={message?.tone ?? "info"} statusRef={statusRef} />
      {listed.status === "loading" ? (
        <p role="status" style={muted}>
          {TRASH_WORDS.loading}
        </p>
      ) : listed.status === "failed" ? (
        <>
          <p role="status" style={muted}>
            {pageReadWords(listed.error)}
          </p>
          <TryAgain error={listed.error} again={load} />
        </>
      ) : listed.rows.length === 0 ? (
        <p style={muted}>{TRASH_WORDS.empty}</p>
      ) : (
        <ul {...guard} style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: gap.within }}>
          {listed.rows.map((row) => (
            <li key={row.id} style={{ display: "flex", flexDirection: "column", gap: gap.within, padding: `${space(2)}px ${space(3)}px`, borderRadius: radius.md, background: color.surface, border: `1px solid ${color.border}`, minWidth: 0 }}>
              <WordsAndActs
                narrow={narrow}
                wordsStart={entryWordsStart(AVATAR.trash, covers)}
                words={(style) => <PageEntry campaignId={campaign.id} pageId={row.id} type={row.type} cover={row.cover} size={AVATAR.trash} title={row.title} lines={trashRowWords(row).map((words) => <span key={words}>{words}</span>)} go="line" covers={covers} style={style} />}
                acts={
                  acts && (
                    <Foot
                      far={
                        <Button
                          kind="remove"
                          sign="trash-2"
                          aria-expanded={step === row.id}
                          onClick={(e) => {
                            opener.current = e.currentTarget;
                            setStep(step === row.id ? null : row.id);
                          }}
                        >
                          {TRASH_WORDS.deleteNow}
                        </Button>
                      }
                    >
                      <Button aria-busy={busy.get(row.id) === "restore" || undefined} doing={DOING.restore} onClick={() => void act(row, "restore")}>
                        {TRASH_WORDS.restore}
                      </Button>
                    </Foot>
                  )
                }
              />
              {acts && step === row.id && (
                <AskStep
                  key={row.id}
                  question={deleteNowWords(row.title)}
                  opener={opener}
                  onLeave={() => setStep(null)}
                  act={
                    <Button kind="remove" armed sign="trash-2" aria-busy={busy.get(row.id) === "delete" || undefined} doing={DOING.delete} onClick={() => void act(row, "delete")}>
                      {TRASH_WORDS.deleteForGood}
                    </Button>
                  }
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </PageColumn>
  );
}

/**
 * A trashed page's words and its buttons. They share a line where the list
 * is wide, so a row is as tall as its words. In a narrow column the buttons
 * stand under the words, **Restore** on the words' edge and **Delete now** at
 * the row's end, or from the row's edge where they don't fit from there.
 */
function WordsAndActs({ narrow, wordsStart, words, acts }: { narrow: boolean; wordsStart: number; words: (style: CSSProperties) => ReactNode; acts: ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const under = useColumn(row, narrow);
  return (
    <div ref={row} style={{ display: "flex", flexDirection: under ? "column" : "row", alignItems: under ? "stretch" : "center", gap: under ? gap.within : space(3), minWidth: 0 }}>
      {words(under ? {} : { flex: "1 1 0" })}
      {acts && (
        // The empty part is as high as nothing, so a line it has for itself is not seen.
        <div style={{ display: "flex", flexWrap: "wrap", flex: "0 0 auto", minWidth: 0 }}>
          {under && <span style={{ flex: `0 0 ${wordsStart}px` }} />}
          <div style={{ flex: "1 1 auto", minWidth: 0 }}>{acts}</div>
        </div>
      )}
    </div>
  );
}

const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body };
