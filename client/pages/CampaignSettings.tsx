import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { campaignNameProblem, typedNameMatches, type Campaign, type CampaignMember, type Role } from "#shared/campaigns.ts";
import { AskStep } from "../components/AskStep.tsx";
import { Button } from "../components/Button.tsx";
import { Field, selectStyle } from "../components/Field.tsx";
import { Foot } from "../components/Foot.tsx";
import { breaksAnywhere, card, cardHeading, Checkbox, type FormError, formFields, muted, StatusLine, TextField, useFocusOnError } from "../components/Form.tsx";
import { LostLine } from "../components/LostLine.tsx";
import { openAfterPress } from "../components/openAfterPress.ts";
import { PageColumn, PageTitle } from "../components/PageColumn.tsx";
import { usePressGuard } from "../components/rowsInPlace.ts";
import { TryAgain } from "../components/TryAgain.tsx";
import { commonWords } from "../lib/accountWords.ts";
import { ApiError, archiveCampaign, deleteCampaign, leaveCampaign, listMembers, renameCampaign, reopenCampaign } from "../lib/api.ts";
import { campaignDeleted, campaignLeft } from "../lib/campaignNotice.ts";
import { CAMPAIGN_WORDS, deleteCampaignQuestion, deleteWarning, nameProblemWords } from "../lib/campaignWords.ts";
import { campaignEnded, fenceNow } from "../lib/fence.ts";
import { forgetCampaign } from "../lib/lastCampaign.ts";
import { leavePagesWords, leaveWords, MEMBER_WORDS } from "../lib/memberWords.ts";
import { hasFocus, outcomeReplacesControl } from "../lib/outcomeFocus.ts";
import { screenSession, type ScreenSession } from "../lib/pageSession.ts";
import { parseRoute } from "../lib/router.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { color, leading } from "../lib/theme.ts";
import { DOING } from "../lib/working.ts";

type Change = (send: () => Promise<Campaign>) => Promise<Campaign>;

/**
 * A campaign's **Settings**, `/c/<id>/settings` (docs/design/m2-campaigns.md,
 * sections 5.1 and 8, Appendix F): the name, **Archive campaign** or
 * **Reopen campaign**, and **Delete campaign**, one card each, with at
 * most one yellow button. **Archive campaign** has none, since it asks
 * nothing and **Reopen campaign** undoes it. Only a DM changes them, and only an open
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
  const [session] = useState(screenSession);
  return (
    <PageColumn narrow={narrow} width="form">
      <PageTitle>Settings</PageTitle>
      {dm && !campaign.archived ? (
        <NameCard campaign={campaign} session={session} change={change} />
      ) : (
        <Card id="settings-name" title="Name">
          <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{campaign.name}</p>
          {dm && <p style={muted}>{CAMPAIGN_WORDS.renameArchived}</p>}
        </Card>
      )}
      {dm ? (
        <>
          <ArchiveCard campaign={campaign} session={session} change={change} />
          <LeaveCard campaign={campaign} session={session} dm={dm} onlyMePages={onlyMePages} retry={retry} />
          <DeleteCard campaign={campaign} session={session} retry={retry} />
        </>
      ) : (
        <>
          <p style={muted}>{CAMPAIGN_WORDS.settingsNotDm}</p>
          <LeaveCard campaign={campaign} session={session} dm={dm} onlyMePages={onlyMePages} retry={retry} />
        </>
      )}
    </PageColumn>
  );
}

function Card({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} style={card()}>
      <h2 id={id} style={cardHeading}>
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

function NameCard({ campaign, session, change }: { campaign: Campaign; session: ScreenSession; change: Change }) {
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
      const renamed = await change(() => session.run((id) => renameCampaign(id, campaign.id, name)));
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
      <form noValidate onSubmit={submit} style={formFields}>
        <TextField id="campaignName" label="Name" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} error={error} inputRef={nameRef} />
        <StatusLine message={error?.text ?? (savedShows ? CAMPAIGN_WORDS.nameSaved : null)} drawn={error ? error.field === null : savedShows} tone={error ? "error" : "info"} statusRef={statusRef} />
        <Foot>
          <Button kind="main" type="submit" aria-busy={busy || undefined} doing={DOING.save}>
            Save
          </Button>
        </Foot>
      </form>
    </Card>
  );
}

function ArchiveCard({ campaign, session, change }: { campaign: Campaign; session: ScreenSession; change: Change }) {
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
  // Each button gives its place to the one that undoes it.
  const guard = usePressGuard([String(campaign.archived)]);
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
      await change(() => session.run((id) => (archive ? archiveCampaign(id, campaign.id) : reopenCampaign(id, campaign.id))));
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
      {/* A plain box both ways. The banner over an archived campaign's page has the main **Reopen**, and the same step twice in yellow reads as two. */}
      <Foot>
        <Button {...guard} aria-busy={busy || undefined} onClick={() => void act(!campaign.archived)}>
          {campaign.archived ? "Reopen campaign" : "Archive campaign"}
        </Button>
      </Foot>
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
function LeaveCard({ campaign, session, dm, onlyMePages, retry }: { campaign: Campaign; session: ScreenSession; dm: boolean; onlyMePages: number; retry: () => void }) {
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
  const questionRef = useRef<HTMLParagraphElement>(null);
  const aloneRef = useRef<HTMLParagraphElement>(null);
  const retried = useRef(false);
  const tryAgain = useRef<HTMLButtonElement>(null);
  useFocusOnError(error, { leaveHeir: heirRef }, statusRef);

  // The newest read's answer alone counts, so one that hangs until its time is up says nothing over a newer one's.
  const asked = useRef(0);
  const load = useCallback(() => {
    if (!dm) return;
    const since = sessionGeneration();
    const n = ++asked.current;
    const count = campaign.memberCount;
    listMembers(campaign.id).then(
      (list) => {
        if (n !== asked.current || since !== sessionGeneration()) return;
        if (hasFocus(tryAgain)) retried.current = true;
        setMembers(list);
        setReadAt(count);
        setReadFailed(null);
      },
      (err: unknown) => {
        if (err instanceof ApiError && err.code === "no_session") signedOut(since);
        else if (err instanceof ApiError && err.code === "not_found") retry();
        else if (n === asked.current && since === sessionGeneration()) setReadFailed({ error: err });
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
  // A last_dm refusal's words stand until the picker shows, under a question that says the same.
  const shown = lastDm && error?.field === null && error.text === MEMBER_WORDS.lastDmLeave ? null : error;

  // Who else is a DM, whom it can go to and what of the reader's own goes with them each turn the step's question or its
  // button into another in place.
  const guard = usePressGuard([lastDm ? `last DM ${others.map((m) => m.accountId).join()}` : "", String(onlyMePages), readFailed === null ? "" : "failed", shown?.text ?? ""]);

  // The question changes once the members say this account is the last DM, as after a refusal, so it is asked again.
  useEffect(() => {
    if (confirming && lastDm) questionRef.current?.focus();
  }, [lastDm]);
  // Try again goes once a read answers, and the focus with it. A read that began by itself takes nobody else's.
  useEffect(() => {
    if (readFailed !== null || !retried.current) return;
    retried.current = false;
    if (document.activeElement === null || document.activeElement === document.body) questionRef.current?.focus();
  }, [readFailed]);
  // Every other member left while the step was open: the step goes, and focus waits on the words that say why.
  useEffect(() => {
    if (!alone || !confirming) return;
    setConfirming(false);
    setHeir("");
    setError(null);
    aloneRef.current?.focus();
  }, [alone]);

  function close() {
    setConfirming(false);
    setHeir("");
    setDeletePages(false);
    setError(null);
  }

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
      await session.run((id) => leaveCampaign(id, campaign.id, lastDm ? picked : undefined, deletePages && onlyMePages > 0));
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
      // A last_dm says so from the answer itself, whatever the list holds, until the question says it and takes the focus.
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
    campaignEnded(campaign.id, fence);
    if (since !== sessionGeneration() || !stillOn(campaign.id)) return;
    campaignLeft(campaign.name);
    outcomeReplacesControl();
    openAfterPress("/campaigns", { replace: true });
  }

  return (
    <Card id="settings-leave" title={MEMBER_WORDS.leaveTitle}>
      {alone ? (
        <p ref={aloneRef} tabIndex={-1} style={{ ...muted, outline: "none" }}>
          {MEMBER_WORDS.onlyMember}
        </p>
      ) : (
        <>
          <LostLine lost={MEMBER_WORDS.leaveHint}>
            <Button
              ref={openRef}
              kind="remove"
              sign="log-out"
              aria-expanded={confirming}
              onClick={() => {
                if (confirming) return close();
                setConfirming(true);
                // Whom a last DM can hand it to may have changed since the page read the members.
                load();
              }}
            >
              {MEMBER_WORDS.leaveTitle}
            </Button>
          </LostLine>
          {confirming && (
            <form noValidate onSubmit={submit} {...guard}>
              <AskStep
                question={leaveWords(campaign.name, lastDm)}
                questionRef={questionRef}
                opener={openRef}
                onLeave={close}
                act={
                  <Button kind="remove" armed sign="log-out" type="submit" aria-busy={busy || undefined}>
                    {lastDm ? MEMBER_WORDS.handOver : MEMBER_WORDS.leave}
                  </Button>
                }
              >
                {lastDm && (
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
                      style={{ ...selectStyle, borderColor: error?.field === "leaveHeir" ? color.dangerText : color.controlBorder }}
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
                    <TryAgain
                      ref={tryAgain}
                      error={readFailed.error}
                      again={(byItself) => {
                        retried.current = !byItself;
                        load();
                      }}
                    />
                  </>
                )}
                <StatusLine message={shown?.text ?? null} drawn={shown?.field === null} statusRef={statusRef} />
              </AskStep>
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
function DeleteCard({ campaign, session, retry }: { campaign: Campaign; session: ScreenSession; retry: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const typedRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  useFocusOnError(error, { deleteName: typedRef }, statusRef);

  function close() {
    setConfirming(false);
    setTyped("");
    setError(null);
  }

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
      await session.run((id) => deleteCampaign(id, campaign.id, typed));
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
    campaignEnded(campaign.id, fence);
    if (since !== sessionGeneration() || !stillOn(campaign.id)) return;
    campaignDeleted(campaign.name);
    outcomeReplacesControl();
    openAfterPress("/campaigns", { replace: true });
  }

  return (
    <Card id="settings-delete" title="Delete campaign">
      <LostLine lost={deleteWarning(campaign.name)}>
        <Button ref={openRef} kind="remove" sign="trash-2" aria-expanded={confirming} onClick={() => (confirming ? close() : setConfirming(true))}>
          Delete campaign
        </Button>
      </LostLine>
      {confirming && (
        <form noValidate onSubmit={submit}>
          <AskStep
            question={deleteCampaignQuestion(campaign.name)}
            opener={openRef}
            onLeave={close}
            act={
              <Button kind="remove" armed sign="trash-2" type="submit" aria-busy={busy || undefined} doing={DOING.delete}>
                Delete for everyone
              </Button>
            }
          >
            <TextField id="deleteName" label={CAMPAIGN_WORDS.confirmName} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} error={error} inputRef={typedRef} />
            <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
          </AskStep>
        </form>
      )}
    </Card>
  );
}
