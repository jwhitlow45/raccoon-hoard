import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { campaignNameProblem, typedNameMatches, type Campaign, type CampaignMember, type Role } from "#shared/campaigns.ts";
import { Button } from "../components/Button.tsx";
import { Field, fieldStyle } from "../components/Field.tsx";
import { breaksAnywhere, card, Checkbox, muted, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { commonWords } from "../lib/accountWords.ts";
import { ApiError, archiveCampaign, deleteCampaign, leaveCampaign, listMembers, renameCampaign, reopenCampaign } from "../lib/api.ts";
import { campaignDeleted, campaignLeft } from "../lib/campaignNotice.ts";
import { CAMPAIGN_WORDS, deleteWarning, nameProblemWords } from "../lib/campaignWords.ts";
import { fenceNow, forgetCopies } from "../lib/fence.ts";
import { forgetCampaign } from "../lib/lastCampaign.ts";
import { leavePagesWords, MEMBER_WORDS } from "../lib/memberWords.ts";
import { navigate } from "../lib/navigation.ts";
import { outcomeReplacesControl } from "../lib/outcomeFocus.ts";
import { parseRoute } from "../lib/router.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { color, font, leading, space, weight } from "../lib/theme.ts";

type Change = (send: () => Promise<Campaign>) => Promise<Campaign>;

/**
 * A campaign's **Settings**, `/c/<id>/settings` (docs/design/m2-campaigns.md,
 * sections 5.1 and 8, Appendix F): the name, **Archive campaign** or
 * **Reopen campaign**, and **Delete campaign**, one card each, each with
 * its own primary action. Only a DM changes them, and only an open
 * campaign's name changes. Everyone else sees the name. Every member sees
 * **Leave campaign**, which for the last DM picks who runs it next, and
 * for anyone who owns only-me pages here says what becomes of them, with
 * a box that deletes them at once (docs/design/m3-pages.md, section 5.11).
 *
 * Each change goes through the shell's `change`, so its answer shows at
 * once in the header, the index and the banner. A refusal that means the
 * campaign moved on, archived by another DM or this account no longer a
 * DM, makes the shell ask again, and the page redraws for what it finds.
 */
export function CampaignSettings({ campaign, role, onlyMePages, narrow, change, retry }: { campaign: Campaign; role: Role; onlyMePages: number; narrow: boolean; change: Change; retry: () => void }) {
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
            <LeaveCard campaign={campaign} dm={dm} onlyMePages={onlyMePages} retry={retry} />
            <DeleteCard campaign={campaign} retry={retry} />
          </>
        ) : (
          <>
            <p style={muted}>{CAMPAIGN_WORDS.settingsNotDm}</p>
            <LeaveCard campaign={campaign} dm={dm} onlyMePages={onlyMePages} retry={retry} />
          </>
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
  // The action waiting for its answer, and whether the page has shown the
  // campaign in the state it asks for and then out of it again, as when the
  // shell reads the archive and then another DM's reopen. A done answer
  // after that describes a state the campaign has left, so its words are
  // dropped, where they would otherwise wait hidden and show if the
  // campaign came back to it. A refusal's words describe the state the
  // page shows again then, so they still show.
  const acting = useRef<{ archive: boolean; reached: boolean; left: boolean } | null>(null);
  useLayoutEffect(() => {
    const action = acting.current;
    if (action === null) return;
    if (campaign.archived === action.archive) action.reached = true;
    else if (action.reached) action.left = true;
  }, [campaign.archived]);

  async function act(archive: boolean) {
    if (busy) return;
    const action = { archive, reached: false, left: false };
    acting.current = action;
    setBusy(true);
    setMessage(null);
    try {
      await change(() => (archive ? archiveCampaign(campaign.id) : reopenCampaign(campaign.id)));
      if (action.left) return;
      setMessage({ text: archive ? CAMPAIGN_WORDS.archiveDone : CAMPAIGN_WORDS.reopened, tone: "info", archived: archive });
      // The button that acted gives way to the other one, so focus waits on the words.
      statusRef.current?.focus();
    } catch (err) {
      if (shellShows(err)) return;
      setMessage({ text: commonWords(err), tone: "error", archived: !archive });
      statusRef.current?.focus();
    } finally {
      if (acting.current === action) acting.current = null;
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
 * **Leave campaign** (docs/design/m2-campaigns.md, section 5.5, Appendix
 * F): a danger button whose step leaves at once. The last DM's step picks
 * who runs it next, among the other members, and **Make DM and leave**
 * does both in one change (D-261201-19). The only member has no one to
 * hand it to, so the card says to delete it instead. A DM reads the
 * members to know which step to show, asked for again whenever the
 * shell's count of them changes, and a refusal that means they changed
 * asks again. A read that fails while the step is open says so, with
 * **Try again**, since the step cannot show the picker without it. Once
 * it has left, the page goes to Your campaigns, which says so, and this
 * device no longer opens the campaign from `/`. Anyone who owns only-me
 * pages here, a Player made a DM included, reads in the step that they stay
 * for up to 30 days, with a box, unticked, "Delete my private pages here
 * now", which frees their seat as they go, so the next purge deletes them
 * (docs/design/m3-pages.md, section 5.11, D-261202-30).
 */
function LeaveCard({ campaign, dm, onlyMePages, retry }: { campaign: Campaign; dm: boolean; onlyMePages: number; retry: () => void }) {
  const [members, setMembers] = useState<CampaignMember[] | null>(null);
  // The shell's member count when the members shown were asked for.
  const [readAt, setReadAt] = useState<number | null>(null);
  // The latest read of the members failed: shown in the step, which keeps the list it read before, if any.
  const [readFailed, setReadFailed] = useState<{ error: unknown } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [heir, setHeir] = useState("");
  const [deletePages, setDeletePages] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const heirRef = useRef<HTMLSelectElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const actRef = useRef<HTMLButtonElement>(null);
  const aloneRef = useRef<HTMLParagraphElement>(null);
  const cancelled = useRef(false);
  const retried = useRef(false);
  useFocusOnError(error, { leaveHeir: heirRef }, statusRef);

  const load = useCallback(() => {
    if (!dm) return;
    const since = sessionGeneration();
    const count = campaign.memberCount;
    listMembers(campaign.id).then(
      (list) => {
        if (since !== sessionGeneration()) return;
        setMembers(list);
        setReadAt(count);
        setReadFailed(null);
      },
      (err: unknown) => {
        if (err instanceof ApiError && err.code === "no_session") signedOut(since);
        else if (err instanceof ApiError && err.code === "not_found") retry();
        else if (since === sessionGeneration()) setReadFailed({ error: err });
      },
    );
  }, [campaign.id, campaign.memberCount, dm, retry]);
  useEffect(load, [load]);

  const others = members?.filter((m) => !m.you) ?? [];
  const lastDm = dm && members !== null && !others.some((m) => m.role === "dm");
  // A list with no one else wins over the shell's count, which a member who left meanwhile has not changed,
  // but only a list read at that count: one from before a join says nothing of the member who joined.
  const alone = dm && (campaign.memberCount <= 1 || (members !== null && readAt === campaign.memberCount && others.length === 0));
  // A picked member who has left since is no choice.
  const picked = others.some((m) => m.accountId === heir) ? heir : "";
  // A last_dm refusal's words stand until the picker shows, which says the same above it.
  const shown = lastDm && error?.field === null && error.text === MEMBER_WORDS.lastDmLeave ? null : error;

  useEffect(() => {
    if (confirming) (lastDm ? heirRef.current : actRef.current)?.focus();
    // Cancel unmounts the step that holds focus, so focus goes back to the button that opened it.
    else if (cancelled.current) openRef.current?.focus();
    cancelled.current = false;
  }, [confirming]);
  // The picker shows once the members say this account is the last DM, as after a refusal.
  useEffect(() => {
    if (confirming && lastDm) heirRef.current?.focus();
  }, [lastDm]);
  // Try again goes once a read answers, so focus moves to what the step now asks for.
  useEffect(() => {
    if (readFailed !== null || !retried.current) return;
    retried.current = false;
    (lastDm ? heirRef.current : actRef.current)?.focus();
  }, [readFailed]);
  // Every other member left while the step was open: the step goes, and focus waits on the words that say why.
  useEffect(() => {
    if (!alone || !confirming) return;
    setConfirming(false);
    setHeir("");
    setError(null);
    aloneRef.current?.focus();
  }, [alone]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (lastDm && picked === "") {
      setError({ field: "leaveHeir", text: MEMBER_WORDS.pickHeir });
      return;
    }
    setBusy(true);
    setError(null);
    const since = sessionGeneration();
    const fence = fenceNow();
    try {
      // The box counts only while its words show, so a count that fell to 0 sends nothing a hidden box said.
      await leaveCampaign(campaign.id, lastDm ? picked : undefined, deletePages && onlyMePages > 0);
    } catch (err) {
      setBusy(false);
      if (err instanceof ApiError && err.code === "no_session") {
        signedOut(since);
        return;
      }
      // Gone already: the shell asks again and shows it.
      if (err instanceof ApiError && err.code === "not_found") {
        retry();
        return;
      }
      // The other DMs left, or the member picked did, so the step asks again who is left and says what that means.
      // A last_dm says so from the answer itself, whatever the list holds, until the picker shows and takes focus.
      if (err instanceof ApiError && (err.code === "last_dm" || err.code === "invalid_hand_to")) {
        load();
        retry();
        setError({ field: null, text: err.code === "last_dm" ? MEMBER_WORDS.lastDmLeave : MEMBER_WORDS.membersChanged });
        return;
      }
      setError({ field: null, text: commonWords(err) });
      return;
    }
    forgetCampaign(campaign.id);
    // The account can no longer read the campaign, so its pages' copies on this device go now, as a `404` takes them
    // (M3D-SEC-05): the copies of the sign-in that left, and only while its fence stands (M3D-SEC-08).
    forgetCopies({ campaign: campaign.id }, fence);
    if (since !== sessionGeneration() || !stillOn(campaign.id)) return;
    campaignLeft(campaign.name);
    outcomeReplacesControl();
    navigate("/campaigns", { replace: true });
  }

  return (
    <Card id="settings-leave" title={MEMBER_WORDS.leaveTitle}>
      {alone ? (
        <p ref={aloneRef} tabIndex={-1} style={{ ...muted, outline: "none" }}>
          {MEMBER_WORDS.onlyMember}
        </p>
      ) : (
        <>
          <p style={muted}>{MEMBER_WORDS.leaveHint}</p>
          {!confirming ? (
            <Button
              ref={openRef}
              kind="danger"
              onClick={() => {
                setConfirming(true);
                // Whom a last DM can hand it to may have changed since the page read the members.
                load();
              }}
              style={{ alignSelf: "flex-start" }}
            >
              {MEMBER_WORDS.leaveTitle}
            </Button>
          ) : (
            <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(3) }}>
              {lastDm && (
                <>
                  <p style={{ margin: 0, lineHeight: leading.body }}>{MEMBER_WORDS.lastDmLeave}</p>
                  <Field id="leaveHeir" label={MEMBER_WORDS.heirLabel}>
                    <select
                      id="leaveHeir"
                      ref={heirRef}
                      value={picked}
                      aria-invalid={error?.field === "leaveHeir" || undefined}
                      aria-describedby={error?.field === "leaveHeir" ? "leaveHeir-error" : undefined}
                      onChange={(e) => {
                        setHeir(e.target.value);
                        setError(null);
                      }}
                      style={{ ...fieldStyle, borderColor: error?.field === "leaveHeir" ? color.dangerText : color.controlBorder }}
                    >
                      <option value="" disabled>
                        {MEMBER_WORDS.heirPlaceholder}
                      </option>
                      {others.map((m) => (
                        <option key={m.accountId} value={m.accountId}>
                          {m.displayName}
                        </option>
                      ))}
                    </select>
                    {error?.field === "leaveHeir" && (
                      <p id="leaveHeir-error" style={{ margin: 0, color: color.dangerText, lineHeight: leading.body }}>
                        {error.text}
                      </p>
                    )}
                  </Field>
                </>
              )}
              {onlyMePages > 0 && (
                <>
                  <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{leavePagesWords(onlyMePages)}</p>
                  <Checkbox id="leave-delete-pages" checked={deletePages} onChange={setDeletePages}>
                    {MEMBER_WORDS.deletePrivatePages}
                  </Checkbox>
                </>
              )}
              {readFailed !== null && (
                <>
                  <p role="status" style={muted}>
                    {commonWords(readFailed.error)}
                  </p>
                  <Button
                    onClick={() => {
                      retried.current = true;
                      load();
                    }}
                    style={{ alignSelf: "flex-start" }}
                  >
                    Try again
                  </Button>
                </>
              )}
              <StatusLine message={shown?.text ?? null} drawn={shown?.field === null} statusRef={statusRef} />
              <div style={{ display: "flex", flexWrap: "wrap", gap: space(2) }}>
                <Button ref={actRef} kind="danger" armed type="submit" aria-busy={busy || undefined}>
                  {lastDm ? MEMBER_WORDS.handOver : MEMBER_WORDS.leave}
                </Button>
                <Button
                  onClick={() => {
                    cancelled.current = true;
                    setConfirming(false);
                    setHeir("");
                    setDeletePages(false);
                    setError(null);
                  }}
                >
                  Cancel
                </Button>
              </div>
            </form>
          )}
        </>
      )}
    </Card>
  );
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
    const fence = fenceNow();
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
    forgetCopies({ campaign: campaign.id }, fence);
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
