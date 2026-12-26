import { useEffect, useRef, useState, type FormEvent } from "react";
import { campaignNameProblem } from "#shared/campaigns.ts";
import { Button } from "../components/Button.tsx";
import { Foot } from "../components/Foot.tsx";
import { card, muted, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { backAfterPress, openAfterPress } from "../components/openAfterPress.ts";
import { PageColumn, PageTitle } from "../components/PageColumn.tsx";
import { commonWords } from "../lib/accountWords.ts";
import { ApiError, createCampaign } from "../lib/api.ts";
import { CAMPAIGN_WORDS, campaignLimitWords, nameProblemWords, newCampaignsSpentWords } from "../lib/campaignWords.ts";
import { screenSession } from "../lib/pageSession.ts";
import { reloadAccount, sessionGeneration, signedOut } from "../lib/session.ts";
import { DOING } from "../lib/working.ts";

/**
 * **New campaign**, `/campaigns/new` (docs/design/m2-campaigns.md,
 * sections 5.1 and 8, Appendix F): the name only, then **Create campaign**
 * opens the new campaign on Day one, and **Cancel** goes back to where the
 * person came from and drops the name. The name is checked here first, so
 * each way it can be wrong has its own words, and the server checks it
 * again. Whether the address is confirmed is the server's to say: this
 * tab's copy of the account can be older than a confirmation made in
 * another tab.
 */
export function NewCampaign({ narrow }: { narrow: boolean }) {
  const [session] = useState(screenSession);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  // Whether this visit to the form is still on screen: once the person left it, it sends nothing more, and an answer opens nothing and says nothing.
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  useFocusOnError(error, { campaignName: nameRef }, statusRef);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !shown.current) return;
    const problem = campaignNameProblem(name);
    if (problem !== null) {
      setError({ field: "campaignName", text: nameProblemWords(problem) });
      return;
    }
    setBusy(true);
    setError(null);
    const since = sessionGeneration();
    try {
      const campaign = await session.run((id) => createCampaign(id, name));
      if (since === sessionGeneration() && shown.current) openAfterPress(`/c/${campaign.id}`);
    } catch (err) {
      if (shown.current) setBusy(false);
      if (err instanceof ApiError && err.code === "no_session") {
        signedOut(since);
        return;
      }
      // This tab's copy of the account is older than the server's, so ask again, and the confirm banner catches up.
      if (err instanceof ApiError && err.code === "email_unconfirmed") void reloadAccount(since);
      if (shown.current) setError(createError(err));
    }
  }

  /** Leaves the form at once, since the browser's step back takes a moment, in which an answer or another press may come. */
  function leave() {
    shown.current = false;
    backAfterPress("/campaigns");
  }

  return (
    <PageColumn narrow={narrow} width="form">
      <PageTitle>New campaign</PageTitle>
      <form noValidate onSubmit={submit} style={card()}>
        <TextField
          id="campaignName"
          label="Name"
          autoComplete="off"
          value={name}
          onChange={(e) => setName(e.target.value)}
          error={error}
          inputRef={nameRef}
          aria-describedby={error?.field === "campaignName" ? "campaignName-error campaignName-hint" : "campaignName-hint"}
          after={
            <p id="campaignName-hint" style={muted}>
              {CAMPAIGN_WORDS.nameHint}
            </p>
          }
        />
        <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
        <Foot
          leave={
            <Button kind="leave" onClick={leave}>
              Cancel
            </Button>
          }
        >
          <Button kind="main" type="submit" aria-busy={busy || undefined} doing={DOING.create}>
            Create campaign
          </Button>
        </Foot>
      </form>
    </PageColumn>
  );
}

/** The words for a refusal of **Create campaign**, under the name when it is the name's. */
function createError(err: unknown): FormError {
  if (!(err instanceof ApiError)) return { field: null, text: commonWords(err) };
  if (err.code === "invalid_body") return { field: "campaignName", text: nameProblemWords("characters") };
  if (err.code === "email_unconfirmed") return { field: null, text: CAMPAIGN_WORDS.unconfirmed };
  if (err.code === "campaign_limit") return { field: null, text: campaignLimitWords(err) };
  if (err.code === "rate_limited" && err.detail.limit === "campaigns:new") return { field: null, text: newCampaignsSpentWords(err) };
  return { field: null, text: commonWords(err) };
}
