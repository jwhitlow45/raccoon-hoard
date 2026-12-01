import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, getCampaign } from "./api.ts";
import { answered, asked, type Answer, type CampaignView, type LoadState } from "./campaignLoad.ts";
import { forgetCampaign, rememberCampaign } from "./lastCampaign.ts";
import { sessionGeneration, signedOut } from "./session.ts";

/**
 * The campaign at `id`, asked for again on each move within it
 * (`pathname`) and each time the tab is shown again
 * (docs/design/m2-campaigns.md, section 5.5). A campaign shown becomes the
 * one `/` opens, and one the server answers `404` for is forgotten.
 * `retry` asks again, for a page that could not load. Once the page has
 * left the campaign, its answers change nothing: a slow answer for a
 * campaign left behind must not become the one `/` opens.
 */
export function useCampaign(id: string, pathname: string): { view: CampaignView; retry: () => void } {
  const [state, setState] = useState<LoadState | null>(null);
  const current = useRef<LoadState | null>(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const ask = useCallback(() => {
    const since = sessionGeneration();
    const next = asked(current.current, id);
    current.current = next.state;
    setState(next.state);
    const apply = (answer: Answer) => {
      // An answer from before a sign-in or sign-out is about an account no longer on screen.
      if (!mounted.current || since !== sessionGeneration() || !current.current) return;
      const after = answered(current.current, id, next.n, answer);
      if (after === current.current) return;
      current.current = after;
      setState(after);
      if ("ok" in answer) rememberCampaign(answer.ok.campaign.id);
      else if ("gone" in answer) forgetCampaign(id.toLowerCase());
    };
    getCampaign(id).then(
      (ok) => apply({ ok }),
      (err: unknown) => {
        if (err instanceof ApiError && err.code === "no_session") signedOut(since);
        else if (err instanceof ApiError && err.code === "not_found") apply({ gone: true });
        else apply({ error: err });
      },
    );
  }, [id]);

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

  return { view: state && state.id === id ? state.view : { status: "loading" }, retry: ask };
}
