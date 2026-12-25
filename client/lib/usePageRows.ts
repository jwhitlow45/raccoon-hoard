import { useEffect, useRef, useState } from "react";
import type { PageListRow, PageSort } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { ApiError, listPages } from "./api.ts";
import { screenSession, type ScreenSession } from "./pageSession.ts";
import { ReadDropped, viewerRead } from "./preview.ts";
import { onShown } from "./readsAgain.ts";
import { sessionGeneration, signedOut } from "./session.ts";

export type Listed = { status: "loading" } | { status: "failed"; error: unknown } | { status: "ready"; rows: PageListRow[]; after: string | null; more: "idle" | "loading" | { error: unknown } } | { status: "stopped" };

export type PageRows = {
  listed: Listed;
  /** Whether the list started again from the top by itself, since the row that **Show more** goes on from can no longer be read. */
  restarted: boolean;
  setRestarted: (restarted: boolean) => void;
  session: ScreenSession;
  load: (after?: string) => void;
  refresh: () => Promise<void>;
};

/**
 * The rows of a list of pages (docs/design/m3-pages.md, section 5.9): a
 * type's, or without one the campaign's, `limit` at a time. They are read
 * as the screen opens and again when the tab is shown again, as many as it
 * showed (M3B-SEC-01). `retry` asks for the campaign again, for a refusal
 * that means this account no longer reads it. The list takes its session as
 * it mounts, and a `409 session_changed` from any of its reads stops it for
 * good (D-261202-34, M3B-SEC-11).
 */
export function usePageRows({ campaignId, type, sort, limit, retry }: { campaignId: string; type?: PageType | undefined; sort: PageSort; limit?: number | undefined; retry: () => void }): PageRows {
  const [listed, setListed] = useState<Listed>({ status: "loading" });
  const [restarted, setRestarted] = useState(false);
  const [session] = useState(screenSession);
  const stopped = useRef(false);
  // Each request's number, so an answer for a sort or a type left behind, or one older than the newest, changes nothing.
  const asked = useRef(0);
  const shownRows = useRef(0);
  const failure = useRef<unknown>(null);
  useEffect(() => {
    shownRows.current = listed.status === "ready" ? listed.rows.length : 0;
    failure.current = listed.status === "failed" ? listed.error : null;
  }, [listed]);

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
    viewerRead(campaignId, (as) => session.run((id) => listPages(id, campaignId, { type, sort, limit, after }, as)))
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
        const answer: { pages: PageListRow[]; after: string | null } = await viewerRead(campaignId, (as) => session.run((id) => listPages(id, campaignId, { type, sort, limit, after: from }, as)));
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
    const stop = onShown(() => void refresh(), () => failure.current);
    return () => {
      stop();
      asked.current++;
    };
    // A new type, sort or campaign starts the list again.
  }, [campaignId, type, sort]);

  return { listed, restarted, setRestarted, session, load, refresh };
}
