import { useCallback, useEffect, useRef, useState, type ChangeEvent, type RefObject } from "react";
import { ROLES, sharedInvite, type Campaign, type CampaignInvite, type CampaignMember, type HeldSeat, type Role } from "#shared/campaigns.ts";
import { commonWords } from "../lib/accountWords.ts";
import { ApiError, changeMemberRole, freeHeldSeat, getMembers, removeMember } from "../lib/api.ts";
import { roleWord } from "../lib/campaignWords.ts";
import { INVITE_WORDS } from "../lib/inviteWords.ts";
import {
  endSharedWords,
  freeSeatWords,
  goneMemberWords,
  heldSeatsWords,
  heldSeatWords,
  keepSharedWords,
  MEMBER_WORDS,
  onePersonWords,
  removedWords,
  removePagesWords,
  removeWords,
  roleChangeAction,
  roleChangeWords,
  roleDoneWords,
  roleLabel,
  seatFreedWords,
} from "../lib/memberWords.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { color, font, gap, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { shortDayWords } from "../lib/trashWords.ts";
import { Button } from "./Button.tsx";
import { Foot } from "./Foot.tsx";
import { selectStyle } from "./Field.tsx";
import { breaksAnywhere, card, cardRow, Checkbox, muted, StatusLine } from "./Form.tsx";
import { usePressGuard } from "./rowsInPlace.ts";

/** The invite list as Members holds it, which a DM's Remove counts the shared invites from. */
export type InvitesState = { status: "loading" } | { status: "ready"; invites: CampaignInvite[] } | { status: "failed"; error: unknown };

/** The ID of the question in a member's confirm step, which describes the role picker that opened it. */
function questionId(accountId: string): string {
  return `step-question-${accountId}`;
}

/** The confirm step open on a member's row: a role change to `to`, or a removal with the box's choice. */
type Step = { accountId: string; kind: "role"; to: Role } | { accountId: string; kind: "remove"; endShared: boolean };

/**
 * Every member, DMs first, then by name, asked for again whenever the
 * shell's count of them changes (docs/design/m2-campaigns.md, sections 5.5
 * and 8, Appendix F). A DM also sees a role picker on each row, their own
 * included, since a DM may step down while another remains (D-261201-96),
 * and **Remove** on each other row. Each change opens a confirm step under
 * its row that says what it does, one at a time. Remove's step counts the
 * shared invites from the invite list and starts with its box ticked
 * (D-261201-101). A change that answers shows its words in the list's
 * status line, which takes focus, and the shell asks again, so a DM who
 * stepped down, or a count that changed, redraws at once. Below the
 * members a DM sees the seats held for members who left or were removed in
 * the last 30 days, each with **Free this seat now**, whose step warns
 * that anything they kept private here is deleted for good
 * (docs/design/m3-pages.md, section 5.11, D-261202-30).
 */
export function MemberList({ campaign, dm, invites, reloadInvites, retry }: { campaign: Campaign; dm: boolean; invites: InvitesState | null; reloadInvites: () => void; retry: () => void }) {
  const [state, setState] = useState<{ status: "loading" } | { status: "ready"; members: CampaignMember[]; heldSeats: HeldSeat[] } | { status: "failed"; error: unknown }>({ status: "loading" });
  const [step, setStep] = useState<Step | null>(null);
  // The held seat whose **Free this seat now** step is open, by its departure's ID. One step shows at a time, a member's or this.
  const [freeing, setFreeing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: "info" | "error" } | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const questionRef = useRef<HTMLParagraphElement>(null);
  // The control that opened the step, which focus goes back to when it closes with Cancel.
  const opener = useRef<HTMLElement | null>(null);
  const cancelled = useRef(false);

  const load = useCallback(() => {
    const since = sessionGeneration();
    getMembers(campaign.id).then(
      ({ members, heldSeats }) => {
        if (since === sessionGeneration()) setState({ status: "ready", members, heldSeats });
      },
      (error: unknown) => {
        if (error instanceof ApiError && error.code === "no_session") signedOut(since);
        else if (error instanceof ApiError && error.code === "not_found") retry();
        else if (since === sessionGeneration()) setState({ status: "failed", error });
      },
    );
  }, [campaign.id, retry]);
  useEffect(load, [load, campaign.memberCount]);

  const stepKey = step !== null ? `${step.accountId} ${step.kind}` : freeing !== null ? `${freeing} free` : null;
  useEffect(() => {
    // A role picker keeps focus as its step opens, since a select's change that moved focus would pull it off the picker
    // at the first arrow key, so its question reaches it as the picker's description. Remove's and Free's buttons move focus to it.
    if (step?.kind === "remove" || freeing !== null) questionRef.current?.focus();
    else if (stepKey === null && cancelled.current && opener.current?.isConnected) opener.current.focus();
    cancelled.current = false;
  }, [stepKey]);

  const members = state.status === "ready" ? state.members : [];
  const heldSeats = dm && state.status === "ready" ? state.heldSeats : [];
  // A step that opens closes the one above it, and a row that goes or the line over the rows moves them, which each put a
  // step's own **Free seat** or another member's button where the finger aimed.
  const guard = usePressGuard([stepKey ?? "", message?.text ?? "", ...members.map((m) => m.accountId), ...heldSeats.map((seat) => seat.id)]);

  // A DM who is no longer one sees the list alone.
  if (!dm && (step !== null || freeing !== null)) {
    setStep(null);
    setFreeing(null);
  }

  function open(next: Step, from: HTMLElement) {
    opener.current = from;
    setMessage(null);
    setFreeing(null);
    setStep(next);
  }

  function openFree(seat: HeldSeat, from: HTMLElement) {
    opener.current = from;
    setMessage(null);
    setStep(null);
    setFreeing(seat.id);
  }

  function cancel() {
    cancelled.current = true;
    setStep(null);
    setFreeing(null);
  }

  function say(text: string, tone: "info" | "error") {
    setMessage({ text, tone });
    // The step and its buttons go, so focus waits on the words.
    statusRef.current?.focus();
  }

  /** **Free seat**: the seat frees at once, and the answer is the same whatever happened, so the list is read again. */
  async function free(seat: HeldSeat) {
    if (busy) return;
    setBusy(true);
    const since = sessionGeneration();
    try {
      await freeHeldSeat(campaign.id, seat.id);
      if (since !== sessionGeneration()) return;
      setFreeing(null);
      say(seatFreedWords(seat.displayName), "info");
      load();
    } catch (err) {
      if (since !== sessionGeneration()) return;
      if (err instanceof ApiError && err.code === "no_session") {
        signedOut(since);
      } else if (err instanceof ApiError && err.code === "not_found") {
        setFreeing(null);
        retry();
      } else if (err instanceof ApiError && err.code === "dm_only") {
        setFreeing(null);
        say(MEMBER_WORDS.noLongerDm, "error");
        retry();
      } else {
        say(commonWords(err), "error");
      }
    } finally {
      setBusy(false);
    }
  }

  async function act(member: CampaignMember, chosen: Step) {
    if (busy) return;
    setBusy(true);
    const since = sessionGeneration();
    try {
      if (chosen.kind === "role") {
        const changed = await changeMemberRole(campaign.id, member.accountId, chosen.to);
        if (since !== sessionGeneration()) return;
        setStep(null);
        say(roleDoneWords(member.displayName, changed.role, member.you), "info");
        // A DM who stepped down sees the campaign as their new role, and a DM made something else has no invites left to list.
        if (member.you) retry();
        else if (member.role === "dm") reloadInvites();
      } else {
        await removeMember(campaign.id, member.accountId, chosen.endShared);
        if (since !== sessionGeneration()) return;
        setStep(null);
        say(removedWords(member.displayName), "info");
        // The shared invites it ended, and the member count in the shell.
        reloadInvites();
        retry();
      }
      load();
    } catch (err) {
      if (since !== sessionGeneration()) return;
      if (err instanceof ApiError && err.code === "no_session") {
        signedOut(since);
      } else if (err instanceof ApiError && err.code === "not_found") {
        // The member left or was removed meanwhile, or this account or the campaign is gone, which the shell shows when it asks again.
        setStep(null);
        say(goneMemberWords(member.displayName), "error");
        load();
        retry();
      } else if (err instanceof ApiError && err.code === "dm_only") {
        // No longer a DM: the shell asks again and the page redraws for the role it finds, with the words that say why.
        setStep(null);
        say(MEMBER_WORDS.noLongerDm, "error");
        retry();
      } else if (err instanceof ApiError && err.code === "last_dm") {
        setStep(null);
        say(MEMBER_WORDS.lastDm, "error");
        load();
      } else {
        say(commonWords(err), "error");
      }
    } finally {
      setBusy(false);
    }
  }

  const otherDm = (m: CampaignMember) => members.some((o) => o.accountId !== m.accountId && o.role === "dm");

  return (
    <section aria-label={INVITE_WORDS.membersTitle} {...guard} style={card()}>
      <StatusLine message={message?.text ?? null} drawn={message !== null} tone={message?.tone ?? "info"} statusRef={statusRef} />
      {state.status === "loading" && (
        <p role="status" style={muted}>
          {INVITE_WORDS.loadingMembers}
        </p>
      )}
      {state.status === "failed" && (
        <>
          <p role="status" style={muted}>
            {commonWords(state.error)}
          </p>
          <Button onClick={load} style={{ alignSelf: "flex-start" }}>
            Try again
          </Button>
        </>
      )}
      {state.status === "ready" && (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" }}>
          {members.map((m, i) => {
            const mine = step !== null && step.accountId === m.accountId ? step : null;
            return (
              <li key={m.accountId} style={{ display: "flex", flexDirection: "column", gap: gap.within, ...cardRow(i, members.length) }}>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within, minHeight: dm ? touch : undefined }}>
                  <span style={{ flex: "999 1 160px", minWidth: 0, fontWeight: weight.strong, ...breaksAnywhere }}>
                    {m.displayName}
                    {m.you && <span style={{ color: color.textMuted, fontWeight: weight.regular }}> (you)</span>}
                  </span>
                  {dm ? (
                    // On a line of its own on a phone, which it fills, so Remove stands at the far end there too.
                    <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: space(2), flex: "1 0 auto", maxWidth: "100%" }}>
                      <select
                        aria-label={roleLabel(m.displayName)}
                        aria-describedby={mine?.kind === "role" ? questionId(m.accountId) : undefined}
                        value={mine?.kind === "role" ? mine.to : m.role}
                        onChange={(e: ChangeEvent<HTMLSelectElement>) => {
                          const to = e.target.value as Role;
                          if (to === m.role) setStep(null);
                          else open({ accountId: m.accountId, kind: "role", to }, e.currentTarget);
                        }}
                        style={{ ...selectStyle, width: "auto" }}
                      >
                        {ROLES.map((r) => (
                          <option key={r} value={r}>
                            {roleWord(r)}
                          </option>
                        ))}
                      </select>
                      {!m.you && (
                        <Button kind="remove" sign="log-out" aria-expanded={mine?.kind === "remove"} onClick={(e) => open({ accountId: m.accountId, kind: "remove", endShared: true }, e.currentTarget)}>
                          {MEMBER_WORDS.remove}
                        </Button>
                      )}
                    </div>
                  ) : (
                    <span style={{ flex: "0 0 auto", color: color.textMuted, fontSize: font.small }}>{roleWord(m.role)}</span>
                  )}
                </div>
                {dm && mine !== null && (
                  <ConfirmStep
                    member={m}
                    step={mine}
                    lastDm={mine.kind === "role" && m.role === "dm" && mine.to !== "dm" && !otherDm(m)}
                    invites={invites}
                    busy={busy}
                    questionRef={questionRef}
                    onEndShared={(endShared) => setStep({ accountId: m.accountId, kind: "remove", endShared })}
                    onAct={() => void act(m, mine)}
                    onCancel={cancel}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {heldSeats.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: gap.between, paddingTop: gap.between, borderTop: `1px solid ${color.border}` }}>
          <p style={{ ...muted, ...breaksAnywhere }}>{heldSeatsWords(heldSeats.length)}</p>
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" }}>
            {heldSeats.map((seat, i) => {
              const opened = freeing === seat.id;
              return (
                <li key={seat.id} style={{ display: "flex", flexDirection: "column", gap: gap.within, ...cardRow(i, heldSeats.length) }}>
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within, minHeight: touch }}>
                    <span style={{ flex: "1 1 160px", minWidth: 0, ...breaksAnywhere }}>{heldSeatWords(seat.displayName, shortDayWords(seat.until))}</span>
                    <Button kind="remove" sign="log-out" aria-expanded={opened} onClick={(e) => (opened ? cancel() : openFree(seat, e.currentTarget))}>
                      {MEMBER_WORDS.freeSeatNow}
                    </Button>
                  </div>
                  {opened && (
                    <div style={{ display: "flex", flexDirection: "column", gap: gap.between, padding: gap.between, borderRadius: radius.md, background: color.surfaceRaised, border: `1px solid ${color.border}` }}>
                      <p id={questionId(seat.id)} ref={questionRef} tabIndex={-1} style={{ margin: 0, lineHeight: leading.body, outline: "none", ...breaksAnywhere }}>
                        {freeSeatWords(seat.displayName)}
                      </p>
                      <Foot
                        leave={
                          <Button kind="leave" onClick={cancel}>
                            Cancel
                          </Button>
                        }
                      >
                        <Button kind="remove" armed sign="log-out" aria-busy={busy || undefined} onClick={() => void free(seat)}>
                          {MEMBER_WORDS.freeSeat}
                        </Button>
                      </Foot>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}

/**
 * The step under a row that says what a change does before it happens
 * (Appendix F). A role change's action is crest yellow, **Make DM** or
 * **Change role**, and the last DM's own row says a campaign needs a DM
 * in its place. Remove's is the danger **Remove**, with the box that ends
 * the shared invites whenever the campaign may have any, and the words
 * for an invite for one person while it may have one of those.
 */
function ConfirmStep({
  member,
  step,
  lastDm,
  invites,
  busy,
  questionRef,
  onEndShared,
  onAct,
  onCancel,
}: {
  member: CampaignMember;
  step: Step;
  lastDm: boolean;
  invites: InvitesState | null;
  busy: boolean;
  questionRef: RefObject<HTMLParagraphElement | null>;
  onEndShared: (endShared: boolean) => void;
  onAct: () => void;
  onCancel: () => void;
}) {
  const name = member.displayName;
  // Until the list loads, the counts are unknown, so the box and the words for one person both show.
  const listed = invites?.status === "ready" ? invites.invites : null;
  const shared = listed === null ? null : listed.filter(sharedInvite).length;
  const forOne = listed === null || listed.some((i) => !sharedInvite(i));
  const question = step.kind === "remove" ? removeWords(name) : lastDm ? MEMBER_WORDS.lastDm : roleChangeWords(name, member.role, step.to, member.you);
  const boxId = `end-shared-${member.accountId}`;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.between, padding: gap.between, borderRadius: radius.md, background: color.surfaceRaised, border: `1px solid ${color.border}` }}>
      <p id={questionId(member.accountId)} ref={questionRef} tabIndex={-1} style={{ margin: 0, lineHeight: leading.body, outline: "none", ...breaksAnywhere }}>
        {question}
      </p>
      {step.kind === "remove" && shared !== 0 && (
        <Checkbox id={boxId} checked={step.endShared} onChange={onEndShared}>
          {endSharedWords(shared)}
        </Checkbox>
      )}
      {step.kind === "remove" && shared !== 0 && !step.endShared && <p style={{ ...muted, ...breaksAnywhere }}>{keepSharedWords(name)}</p>}
      {step.kind === "remove" && forOne && <p style={{ ...muted, ...breaksAnywhere }}>{onePersonWords(name)}</p>}
      {step.kind === "remove" && <p style={{ ...muted, ...breaksAnywhere }}>{removePagesWords(name)}</p>}
      <Foot
        leave={
          <Button kind="leave" onClick={onCancel}>
            Cancel
          </Button>
        }
      >
        {step.kind === "remove" ? (
          <Button kind="remove" armed sign="log-out" aria-busy={busy || undefined} onClick={onAct}>
            {MEMBER_WORDS.remove}
          </Button>
        ) : (
          !lastDm && (
            // A screen reader does not read the description the picker gained while it held focus, so the question describes the action too.
            <Button kind="main" aria-busy={busy || undefined} aria-describedby={questionId(member.accountId)} onClick={onAct}>
              {roleChangeAction(step.to)}
            </Button>
          )
        )}
      </Foot>
    </div>
  );
}
