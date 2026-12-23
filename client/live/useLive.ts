import { useEffect, useRef, useState } from "react";
import { BANNER_MS, livePath } from "#shared/live/limits.ts";
import { askLive } from "../lib/api.ts";
import { pageSession } from "../lib/pageSession.ts";
import { browserEnv, connectLive, liveUrl, type LiveFull, type LiveState } from "./connection.ts";

/** What the campaign's screens show of the live connection. */
export type LiveView = {
  status: LiveState["status"];
  /** Whether the banner shows: 3 seconds or more without a connection (docs/design/m5-coediting.md, section 8). */
  banner: boolean;
  /** While it connects: whose cap refuses the tab's sockets, once the question said so, which the banner says in place of reconnecting. */
  full: LiveFull | null;
};

/** One tab's ID for the page's life, which every `hello` names. */
const TAB = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : "";

/**
 * The tab's live socket while a campaign is open (docs/design/m5-coediting.md,
 * section 5.1): opened as the campaign's screens mount, moved when the
 * campaign changes, and closed `1000` as they go. `recheck` reads the
 * account and the campaign again after a `4001`, and says whether both
 * answered. After tries that never opened, the tab asks the socket's
 * route why (`askLive`). After a `4005` the banner offers **Reload**, and
 * the tab never reloads by itself (client/live/reload.ts).
 */
export function useLive(campaignId: string, opts: { enabled: boolean; recheck: (signal: AbortSignal) => Promise<boolean> }): LiveView {
  const [state, setState] = useState<LiveState | null>(null);
  const [, setTick] = useState(0);
  const recheck = useRef(opts.recheck);
  recheck.current = opts.recheck;

  useEffect(() => {
    if (!opts.enabled) {
      setState(null);
      return;
    }
    const connection = connectLive({
      url: liveUrl(livePath(campaignId)),
      session: pageSession,
      recheck: (signal) => recheck.current(signal),
      ask: (signal) => askLive(campaignId, signal),
      onState: setState,
      env: browserEnv(),
      ...(TAB ? { tab: TAB } : {}),
    });
    setState(connection.state());
    return () => connection.dispose();
  }, [campaignId, opts.enabled]);

  // The banner waits out its 3 seconds from the moment the connection went.
  const down = state?.status === "connecting" ? state.down : null;
  const due = down === null ? null : down + BANNER_MS;
  useEffect(() => {
    if (due === null) return;
    const wait = due - Date.now();
    if (wait <= 0) return;
    const timer = setTimeout(() => setTick((n) => n + 1), wait);
    return () => clearTimeout(timer);
  }, [due]);

  if (state === null) return { status: "connecting", banner: false, full: null };
  return { status: state.status, banner: due !== null && Date.now() >= due, full: state.status === "connecting" ? state.full : null };
}
