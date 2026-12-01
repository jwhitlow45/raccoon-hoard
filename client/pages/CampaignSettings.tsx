import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { campaignNameProblem, typedNameMatches, type Campaign, type Role } from "#shared/campaigns.ts";
import { Button } from "../components/Button.tsx";
import { breaksAnywhere, card, muted, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { commonWords } from "../lib/accountWords.ts";
import { ApiError, archiveCampaign, deleteCampaign, renameCampaign, reopenCampaign } from "../lib/api.ts";
import { campaignDeleted } from "../lib/campaignNotice.ts";
import { CAMPAIGN_WORDS, deleteWarning, nameProblemWords } from "../lib/campaignWords.ts";
import { forgetCampaign } from "../lib/lastCampaign.ts";
import { navigate } from "../lib/navigation.ts";
import { outcomeReplacesControl } from "../lib/outcomeFocus.ts";
import { parseRoute } from "../lib/router.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { font, leading, space, weight } from "../lib/theme.ts";

type Change = (send: () => Promise<Campaign>) => Promise<Campaign>;

/**
 * A campaign's **Settings**, `/c/<id>/settings` (docs/design/m2-campaigns.md,
 * sections 5.1 and 8, Appendix F): the name, **Archive campaign** or
 * **Reopen campaign**, and **Delete campaign**, one card each, each with
 * its own primary action. Only a DM changes them, and only an open
 * campaign's name changes. Everyone else sees the name. **Leave campaign**
 * joins them with members' roles and leaving.
 *
 * Each change goes through the shell's `change`, so its answer shows at
 * once in the header, the index and the banner. A refusal that means the
 * campaign moved on, archived by another DM or this account no longer a
 * DM, makes the shell ask again, and the page redraws for what it finds.
 */
export function CampaignSettings({ campaign, role, narrow, change, retry }: { campaign: Campaign; role: Role; narrow: boolean; change: Change; retry: () => void }) {
  const dm = role === "dm";
  return (
    <div style={{ boxSizing: "border-box", padding: narrow ? `${space(6)}px ${space(4)}px ${space(8)}px` : `${space(8)}px ${space(9)}px ${space(10)}px` }}>
      <div style={{ maxWidth: 400, display: "flex", flexDirection: "column", gap: space(4) }}>
        <h1 style={{ ...pageHeading, fontSize: font.pageTitle, letterSpacing: "-0.015em" }}>Settings</h1>
        {dm && !campaign.archived ? (
          <NameCard campaign={campaign} change={change} />
        ) : (
          <Card id="settings-name" title="Name">
            <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{campaign.name}</p>
            {dm && <p style={muted}>{CAMPAIGN_WORDS.renameArchived}</p>}
          </Card>
        )}
        {dm ? (
          <>
            <ArchiveCard campaign={campaign} change={change} />
            <DeleteCard campaign={campaign} retry={retry} />
          </>
        ) : (
          <p style={muted}>{CAMPAIGN_WORDS.settingsNotDm}</p>
        )}
      </div>
    </div>
  );
}

function Card({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} style={card()}>
      <h2 id={id} style={{ margin: 0, fontSize: font.heading, fontWeight: weight.bold, lineHeight: leading.tight }}>
        {title}
      </h2>
      {children}
    </section>
  );
}

/** The refusals the shell handles by showing what changed, so the card says nothing of its own. */
function shellShows(err: unknown): boolean {
  return err instanceof ApiError && (err.code === "no_session" || err.code === "not_found" || err.code === "dm_only");
}

function NameCard({ campaign, change }: { campaign: Campaign; change: Change }) {
  const [name, setName] = useState(campaign.name);
  // The campaign's name the field last took, so a rename from elsewhere replaces a name the DM has not edited.
  const [given, setGiven] = useState(campaign.name);
  if (campaign.name !== given) {
    setGiven(campaign.name);
    if (name === given) setName(campaign.name);
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  // The name a save stored, whose words show only while the campaign still has it.
  const [saved, setSaved] = useState<string | null>(null);
  const savedShows = saved !== null && saved === campaign.name;
  const nameRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, { campaignName: nameRef }, statusRef);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setSaved(null);
    // Checked here first, so each way a name can be wrong has its own words, and the server checks it again.
    const problem = campaignNameProblem(name);
    if (problem !== null) {
      setError({ field: "campaignName", text: nameProblemWords(problem) });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const renamed = await change(() => renameCampaign(campaign.id, name));
      setName(renamed.name);
      setSaved(renamed.name);
    } catch (err) {
      if (shellShows(err)) return;
      // Another DM archived it meanwhile: the shell asks again, the field gives way to the name as text, and the banner's words take focus.
      if (err instanceof ApiError && err.code === "campaign_archived") outcomeReplacesControl();
      else setError(err instanceof ApiError && err.code === "invalid_body" ? { field: "campaignName", text: nameProblemWords("characters") } : { field: null, text: commonWords(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card id="settings-name" title="Name">
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(3) }}>
        <TextField id="campaignName" label="Name" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} error={error} inputRef={nameRef} />
        <StatusLine message={error?.text ?? (savedShows ? CAMPAIGN_WORDS.nameSaved : null)} drawn={error ? error.field === null : savedShows} tone={error ? "error" : "info"} statusRef={statusRef} />
        <Button kind="primary" type="submit" aria-busy={busy || undefined} style={{ alignSelf: "flex-start" }}>
          Save
        </Button>
      </form>
    </Card>
  );
}

function ArchiveCard({ campaign, change }: { campaign: Campaign; change: Change }) {
  const [busy, setBusy] = useState(false);
  // The card's words, with whether the campaign was archived when they were
  // true. They go for good once the campaign leaves that state, as when the
  // banner reopens it. Until a change's own answer shows, they wait hidden.
  const [message, setMessage] = useState<{ text: string; tone: "error" | "info"; archived: boolean } | null>(null);
  const [archived, setArchived] = useState(campaign.archived);
  if (campaign.archived !== archived) {
    setArchived(campaign.archived);
    if (message !== null && message.archived !== campaign.archived) setMessage(null);
  }
  const shown = message?.archived === campaign.archived ? message : null;
  const statusRef = useRef<HTMLParagraphElement>(null);

  async function act(archive: boolean) {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await change(() => (archive ? archiveCampaign(campaign.id) : reopenCampaign(campaign.id)));
      setMessage({ text: archive ? CAMPAIGN_WORDS.archiveDone : CAMPAIGN_WORDS.reopened, tone: "info", archived: archive });
      // The button that acted gives way to the other one, so focus waits on the words.
      statusRef.current?.focus();
    } catch (err) {
      if (shellShows(err)) return;
      setMessage({ text: commonWords(err), tone: "error", archived: !archive });
      statusRef.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card id="settings-archive" title="Archive">
      {!campaign.archived && <p style={muted}>{CAMPAIGN_WORDS.archiveHint}</p>}
      <StatusLine message={shown?.text ?? null} drawn={shown !== null} tone={shown?.tone ?? "info"} statusRef={statusRef} />
      {campaign.archived ? (
        <Button kind="primary" aria-busy={busy || undefined} onClick={() => void act(false)} style={{ alignSelf: "flex-start" }}>
          Reopen campaign
        </Button>
      ) : (
        <Button kind="primary" aria-busy={busy || undefined} onClick={() => void act(true)} style={{ alignSelf: "flex-start" }}>
          Archive campaign
        </Button>
      )}
    </Card>
  );
}

/** Whether this tab still shows the campaign, at any of its paths, so a deletion that answers late moves only a page that was on it. */
function stillOn(campaignId: string): boolean {
  const route = parseRoute(location.pathname, location.search);
  return route.name === "campaign" && route.id.toLowerCase() === campaignId;
}

/**
 * **Delete campaign**: a danger button whose step asks for the campaign's
 * name typed, then **Delete for everyone** deletes it with everything in
 * it (D-261201-18). The page goes to Your campaigns, which says it is
 * deleted, and this device no longer opens it from `/`.
 */
function DeleteCard({ campaign, retry }: { campaign: Campaign; retry: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const typedRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  // Set by Cancel only, so the first render leaves focus where it is.
  const cancelled = useRef(false);
  useFocusOnError(error, { deleteName: typedRef }, statusRef);

  useEffect(() => {
    if (confirming) typedRef.current?.focus();
    // Cancel unmounts the form that holds focus, so focus goes back to the button that opened it.
    else if (cancelled.current) openRef.current?.focus();
    cancelled.current = false;
  }, [confirming]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!typedNameMatches(typed, campaign.name)) {
      setError({ field: "deleteName", text: CAMPAIGN_WORDS.wrongName });
      return;
    }
    setBusy(true);
    setError(null);
    const since = sessionGeneration();
    try {
      await deleteCampaign(campaign.id, typed);
    } catch (err) {
      setBusy(false);
      if (err instanceof ApiError && err.code === "no_session") {
        signedOut(since);
        return;
      }
      // Gone already, or no longer this account's to delete: the shell asks again and shows which.
      if (err instanceof ApiError && (err.code === "not_found" || err.code === "dm_only")) {
        retry();
        return;
      }
      // Renamed by another DM meanwhile: the shell asks again, and the warning names the new name.
      if (err instanceof ApiError && err.code === "name_mismatch") {
        retry();
        setError({ field: "deleteName", text: CAMPAIGN_WORDS.wrongName });
        return;
      }
      setError({ field: null, text: commonWords(err) });
      return;
    }
    forgetCampaign(campaign.id);
    if (since !== sessionGeneration() || !stillOn(campaign.id)) return;
    campaignDeleted(campaign.name);
    outcomeReplacesControl();
    navigate("/campaigns", { replace: true });
  }

  return (
    <Card id="settings-delete" title="Delete campaign">
      <p style={{ ...muted, ...breaksAnywhere }}>{deleteWarning(campaign.name)}</p>
      {!confirming ? (
        <Button ref={openRef} kind="danger" onClick={() => setConfirming(true)} style={{ alignSelf: "flex-start" }}>
          Delete campaign
        </Button>
      ) : (
        <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(3) }}>
          <TextField id="deleteName" label={CAMPAIGN_WORDS.confirmName} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} error={error} inputRef={typedRef} />
          <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
          <div style={{ display: "flex", flexWrap: "wrap", gap: space(2) }}>
            <Button kind="danger" armed type="submit" aria-busy={busy || undefined}>
              Delete for everyone
            </Button>
            <Button
              onClick={() => {
                cancelled.current = true;
                setConfirming(false);
                setTyped("");
                setError(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
