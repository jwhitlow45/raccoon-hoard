import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { Campaign, Role } from "#shared/campaigns.ts";
import type { TrashRow } from "#shared/pages.ts";
import { PAGE_TYPES } from "#shared/pageTypes.ts";
import { Button } from "../components/Button.tsx";
import { CoverAvatar } from "../components/coverAvatar.ts";
import { StatusLine } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { ApiError, deletePageForGood, listTrash, restorePage } from "../lib/api.ts";
import { AVATAR } from "../lib/coverView.ts";
import { fenceNow, forgetCopies, stands } from "../lib/fence.ts";
import { PAGE_WORDS, pageReadWords, pageRefusal } from "../lib/pageWords.ts";
import { screenSession } from "../lib/pageSession.ts";
import { pagePath } from "../lib/router.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { color, font, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { deletedForGoodWords, deleteNowWords, notInTrashWords, restoredWords, TRASH_WORDS, trashRowWords } from "../lib/trashWords.ts";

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
  const questionRef = useRef<HTMLParagraphElement>(null);
  const stopped = useRef(false);
  // Each read's number, so only the newest answer shows.
  const asked = useRef(0);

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
    const again = () => {
      if (document.visibilityState === "visible") load();
    };
    document.addEventListener("visibilitychange", again);
    return () => {
      document.removeEventListener("visibilitychange", again);
      asked.current++;
    };
  }, [campaign.id]);

  useEffect(() => {
    if (step !== null) questionRef.current?.focus();
  }, [step]);

  function say(text: string, tone: "info" | "error") {
    setMessage({ text, tone });
    // The row and its buttons may go, so focus waits on the words.
    statusRef.current?.focus();
  }

  async function act(row: TrashRow, kind: "restore" | "delete") {
    if (busy.has(row.id)) return;
    setBusy((b) => new Map(b).set(row.id, kind));
    setMessage(null);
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
  const column: CSSProperties = { boxSizing: "border-box", padding: narrow ? `${space(6)}px ${space(4)}px ${space(8)}px` : `${space(8)}px ${space(9)}px ${space(10)}px`, display: "flex", flexDirection: "column", gap: space(4), maxWidth: 760 };
  const heading = <h1 style={{ margin: 0, fontSize: font.pageTitle, fontWeight: weight.bold, letterSpacing: "-0.015em", lineHeight: leading.tight }}>{TRASH_WORDS.title}</h1>;
  if (listed.status === "stopped") {
    return (
      <div style={column}>
        {heading}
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
      <div style={{ display: "flex", flexDirection: "column", gap: space(1) }}>
        {heading}
        <p style={muted}>{TRASH_WORDS.intro}</p>
      </div>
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
          <Button onClick={load} style={{ alignSelf: "flex-start" }}>
            Try again
          </Button>
        </>
      ) : listed.rows.length === 0 ? (
        <p style={muted}>{TRASH_WORDS.empty}</p>
      ) : (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: space(2) }}>
          {listed.rows.map((row) => (
            <li key={row.id} style={{ display: "flex", flexDirection: "column", gap: space(2), padding: `${space(2)}px ${space(3)}px`, borderRadius: radius.md, background: color.surface, border: `1px solid ${color.border}`, minWidth: 0 }}>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: `${space(2)}px ${space(3)}px` }}>
                <div style={{ flex: "1 1 200px", minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
                  <Link href={pagePath(campaign.id, row.id)} style={{ display: "flex", alignItems: "center", gap: space(2), minHeight: touch, minWidth: 0, color: color.text, fontWeight: weight.strong, textDecoration: "none" }}>
                    <CoverAvatar campaignId={campaign.id} type={row.type} cover={row.cover} size={AVATAR.trash} />
                    <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{row.title}</span>
                    <span style={{ flex: "0 0 auto", color: color.textMuted, fontSize: font.small, fontWeight: weight.regular }}>{PAGE_TYPES[row.type].label}</span>
                  </Link>
                  <span style={{ fontSize: font.small, color: color.textMuted, lineHeight: leading.body, overflowWrap: "anywhere" }}>{trashRowWords(row)}</span>
                </div>
                {acts && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: space(2), flex: "0 0 auto" }}>
                    <Button aria-busy={busy.get(row.id) === "restore" || undefined} onClick={() => void act(row, "restore")}>
                      {TRASH_WORDS.restore}
                    </Button>
                    <Button kind="danger" aria-expanded={step === row.id} onClick={() => setStep(step === row.id ? null : row.id)}>
                      {TRASH_WORDS.deleteNow}
                    </Button>
                  </div>
                )}
              </div>
              {acts && step === row.id && (
                <div style={{ display: "flex", flexDirection: "column", gap: space(3), padding: space(3), borderRadius: radius.md, background: color.surfaceRaised, border: `1px solid ${color.border}` }}>
                  <p ref={questionRef} tabIndex={-1} style={{ margin: 0, lineHeight: leading.body, outline: "none", overflowWrap: "anywhere" }}>
                    {deleteNowWords(row.title)}
                  </p>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: space(2) }}>
                    <Button kind="danger" armed aria-busy={busy.get(row.id) === "delete" || undefined} onClick={() => void act(row, "delete")}>
                      {TRASH_WORDS.deleteForGood}
                    </Button>
                    <Button onClick={() => setStep(null)}>Cancel</Button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body };
