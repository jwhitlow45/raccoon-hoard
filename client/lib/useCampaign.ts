import { useCallback, useEffect, useRef, useState } from "react";
import type { Campaign } from "#shared/campaigns.ts";
import type { PageCounts } from "#shared/pages.ts";
import { PAGE_TYPE_KEYS } from "#shared/pageTypes.ts";
import { ApiError, getCampaign } from "./api.ts";
import { answered, asked, type Answer, type CampaignView, type LoadState } from "./campaignLoad.ts";
import { fenceNow, forgetCopies, forgetDmCopies, stands } from "./fence.ts";
import { typedAs } from "./keptTyped.ts";
import { previewOf, ReadDropped, viewerRead } from "./preview.ts";
import { forgetCampaign, rememberCampaign } from "./lastCampaign.ts";
import { sessionGeneration, signedOut } from "./session.ts";

/**
 * The campaign at `id`, asked for again on each move within it
 * (`pathname`) and each time the tab is shown again
 * (docs/design/m2-campaigns.md, section 5.5). A campaign shown becomes the
 * one `/` opens, and one the server answers `404` for is forgotten.
 * `retry` asks again, for a page that could not load, and `change` sends a
 * DM's change to the campaign, such as a rename, whose answer the page
 * then shows. Once the page has left the campaign, its answers change
 * nothing: a slow answer for a campaign left behind must not become the
 * one `/` opens. While `stopped`, as once another sign-in took this tab's
 * over (docs/design/m3-pages.md, D-261202-34, M3B-SEC-12), it drops what it
 * read, the index's counts included, asks nothing and answers loading.
 *
 * While the tab previews the campaign (docs/design/m4-audiences.md,
 * section 5.4), each ask is a previewed read (client/lib/preview.ts), whose
 * answer is the viewer's and changes only the preview's view: it is not
 * the campaign `/` opens, and its `404` forgets neither the campaign nor a
 * copy, since only answers sent without the header move what the tab
 * keeps (OPUS-27). The screens around it start again at each start and end
 * of a preview, so an answer of the other side's is dropped (OPUS-24).
 */
export function useCampaign(id: string, pathname: string, stopped = false): { view: CampaignView; retry: () => void; change: (send: () => Promise<Campaign>) => Promise<Campaign> } {
  const [state, setState] = useState<LoadState | null>(null);
  const current = useRef<LoadState | null>(null);
  const mounted = useRef(false);
  const halted = useRef(stopped);
  halted.current = stopped;

  useEffect(() => {
    if (!stopped) return;
    current.current = null;
    setState(null);
  }, [stopped]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** A new request's number, with the page's state moved on to it. */
  const reserve = useCallback((): number => {
    const next = asked(current.current, id);
    current.current = next.state;
    setState(next.state);
    return next.n;
  }, [id]);

  /** Request `n`'s answer, for a request made under the sign-in `since`, previewed or not. Answers whether it was taken: one older than the answer shown was not (NL-09). */
  const settle = useCallback(
    (n: number, since: number, answer: Answer, previewed = false): boolean => {
      // An answer from before a sign-in or sign-out is about an account no longer on screen.
      if (!mounted.current || halted.current || since !== sessionGeneration() || !current.current) return false;
      const after = answered(current.current, id, n, answer);
      if (after === current.current) return false;
      current.current = after;
      setState(after);
      if (previewed) return true;
      if ("ok" in answer) rememberCampaign(answer.ok.campaign.id);
      else if ("gone" in answer) forgetCampaign(id.toLowerCase());
      return true;
    },
    [id],
  );

  const ask = useCallback(() => {
    // A change that answers after the page went asks again from here, for a campaign no longer on screen.
    if (!mounted.current || halted.current) return;
    const since = sessionGeneration();
    // A campaign this account can no longer read takes its pages' copies on this device with it, those of the sign-in
    // that asked while its fence stands (docs/design/m3-pages.md, section 5.6, M3D-ASTRA-18).
    const fence = fenceNow();
    const previewed = previewOf(id) !== null;
    const n = reserve();
    viewerRead(id, (as) => getCampaign(id, as)).then(
      (ok) => {
        // An account that is no DM here any more loses its copies of the campaign's DM pages, whatever they hold, and
        // keeps its own only-me pages' (docs/design/m4-audiences.md, section 5.7, D-261206-42). A previewed answer names
        // the viewer's role, not the DM's (OPUS-27).
        if (!settle(n, since, { ok }, previewed) || previewed) return;
        if (stands(fence)) typedAs(id, ok.role);
        if (ok.role !== "dm") forgetDmCopies(id, fence);
      },
      (err: unknown) => {
        if (err instanceof ReadDropped) return;
        if (err instanceof ApiError && err.code === "no_session") signedOut(since);
        else if (err instanceof ApiError && err.code === "not_found") {
          if (settle(n, since, { gone: true }, previewed) && !previewed) forgetCopies({ campaign: id }, fence);
        } else settle(n, since, { error: err }, previewed);
      },
    );
  }, [id, reserve, settle]);

  // A change is numbered as one more request when it is sent, so its
  // answer, the campaign as the change left it, shows unless the answer
  // to a request made after it already has, as a load's answer does. That
  // request can carry the campaign from before the change, read while the
  // change waited on the campaign's lock, so a change that went through
  // asks again, and the newest answer wins. Numbering the change's answer
  // when it arrives instead would let a late one hide a newer 404.
  const change = useCallback(
    async (send: () => Promise<Campaign>): Promise<Campaign> => {
      const since = sessionGeneration();
      const fence = fenceNow();
      const n = reserve();
      try {
        const campaign = await send();
        // Only a DM's change answers with the campaign, so the account was a DM when it ran. The
        // counts stay those shown until the next answer, since a change to the campaign changes no page.
        const shown = current.current?.view.status === "ready" ? current.current.view.membership : null;
        settle(n, since, { ok: { campaign, role: "dm", pageCounts: shown?.pageCounts ?? emptyCounts(), dmCount: shown?.dmCount ?? 1, onlyMePages: shown?.onlyMePages ?? 0 } });
        ask();
        return campaign;
      } catch (err) {
        if (err instanceof ApiError && err.code === "no_session") signedOut(since);
        else if (err instanceof ApiError && err.code === "not_found") {
          if (settle(n, since, { gone: true })) forgetCopies({ campaign: id }, fence);
        }
        // A DM made a Player, or the campaign archived by another DM, since the page last asked: ask again, so the page shows it.
        else if (err instanceof ApiError && (err.code === "dm_only" || err.code === "campaign_archived")) ask();
        throw err;
      }
    },
    [reserve, settle, ask],
  );

  useEffect(() => {
    ask();
  }, [ask, pathname]);

  useEffect(() => {
    const shown = () => {
      if (document.visibilityState === "visible") ask();
    };
    document.addEventListener("visibilitychange", shown);
    return () => document.removeEventListener("visibilitychange", shown);
  }, [ask]);

  return { view: !stopped && state && state.id === id ? state.view : { status: "loading" }, retry: ask, change };
}

/** No pages of any type, for a change that answers before any load has shown the counts. */
function emptyCounts(): PageCounts {
  return Object.fromEntries(PAGE_TYPE_KEYS.map((t) => [t, 0])) as PageCounts;
}
