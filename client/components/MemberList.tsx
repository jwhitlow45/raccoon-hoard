import { useCallback, useEffect, useId, useRef, useState, type RefObject } from "react";
import { sharedInvite, type Campaign, type CampaignInvite, type CampaignMember, type HeldSeat, type Role } from "#shared/campaigns.ts";
import { commonWords } from "../lib/accountWords.ts";
import { ApiError, changeMemberRole, freeHeldSeat, getMembers, removeMember } from "../lib/api.ts";
import { roleWord } from "../lib/campaignWords.ts";
import { INVITE_WORDS } from "../lib/inviteWords.ts";
import { HANG } from "../lib/kinds.ts";
import { memberRows, type MemberRow } from "../lib/memberRows.ts";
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
  roleSays,
  seatFreedWords,
} from "../lib/memberWords.ts";
import { focusWaits } from "../lib/outcomeFocus.ts";
import type { ScreenSession } from "../lib/pageSession.ts";
import { useRowsBusy } from "../lib/rowsBusy.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { color, font, gap, leading, touch, weight } from "../lib/theme.ts";
import { shortDayWords } from "../lib/trashWords.ts";
import { DOING } from "../lib/working.ts";
import { AskStep } from "./AskStep.tsx";
import { Button } from "./Button.tsx";
import { drawnWidth } from "./drawnWidth.ts";
import { breaksAnywhere, card, cardRow, Checkbox, muted, StatusLine } from "./Form.tsx";
import { visuallyHidden } from "./Index.tsx";
import { Menu, MenuChoice, MenuDivider, MenuLine } from "./Menu.tsx";
import { OpenButton } from "./OpenButton.tsx";
import { TryAgain } from "./TryAgain.tsx";
import { usePressGuard } from "./rowsInPlace.ts";
import { guardDoubleTap } from "./doubleTap.ts";
import { Words } from "./Words.tsx";

/** The invite list as Members holds it, which a DM's Remove counts the shared invites from. */
export type InvitesState = { status: "loading" } | { status: "ready"; invites: CampaignInvite[] } | { status: "failed"; error: unknown };

/** The confirm step open on a member's row: a role change to `to`, or a removal with the box's choice. */
type Step = { accountId: string; kind: "role"; to: Role } | { accountId: string; kind: "remove"; endShared: boolean };

/**
 * Every member, DMs first, then by name, asked for again whenever the
 * shell's count of them changes (docs/design/m2-campaigns.md, sections 5.5
 * and 8, Appendix F). For a DM each row's role is a word that opens the
 * list of roles, their own row's too, since a DM may step down while
 * another remains (D-261201-96). On each other row that list ends in
 * **Remove from campaign**. Each change opens a confirm step under its row
 * that says what it does, one at a time. Remove's step counts the shared
 * invites from the invite list and starts with its box ticked
 * (D-261201-101). A row that was changed keeps its place and says what
 * came of it, the new role or "Removed", until the page is opened again,
 * so no other row comes up under the finger (`memberRows()`). The shell
 * asks again meanwhile, so a DM who stepped down, whose page then changes
 * as a whole, reads so over the list. Below the
 * members a DM sees who left or was removed in the last 30 days and still
 * holds a seat, each with **Delete now**, whose step warns that anything
 * they kept private here is deleted for good and frees the seat
 * (docs/design/m3-pages.md, section 5.11, D-261202-30).
 */
export function MemberList({ campaign, dm, invites, reloadInvites, session, retry }: { campaign: Campaign; dm: boolean; invites: InvitesState | null; reloadInvites: () => void; session: ScreenSession; retry: () => void }) {
  const [state, setState] = useState<{ status: "loading" } | { status: "ready"; members: MemberRow[]; heldSeats: HeldSeat[] } | { status: "failed"; error: unknown }>({ status: "loading" });
  const [step, setStep] = useState<Step | null>(null);
  // The held seat whose **Delete now** step is open, by its departure's ID. One step shows at a time, a member's or this.
  const [freeing, setFreeing] = useState<string | null>(null);
  const { busy, during } = useRowsBusy();
  const [message, setMessage] = useState<{ text: string; tone: "info" | "error" } | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  // What a screen reader hears of a new role, which everyone else reads in the row.
  const [heard, setHeard] = useState("");
  // Who was just removed, and whether the word in their row takes the focus that the step had.
  const [out, setOut] = useState<{ accountId: string; focus: boolean } | null>(null);
  const outRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (out?.focus) outRef.current?.focus();
  }, [out]);
  // The control that opened the step, which focus goes back to when it closes with Cancel.
  const opener = useRef<HTMLElement | null>(null);

  // The newest read's answer alone counts, so one that hangs until its time is up takes away no list that came since.
  const reads = useRef(0);
  const load = useCallback(() => {
    const since = sessionGeneration();
    const n = ++reads.current;
    getMembers(campaign.id).then(
      ({ members, heldSeats }) => {
        if (n === reads.current && since === sessionGeneration()) setState((was) => ({ status: "ready", members: memberRows(was.status === "ready" ? was.members : [], members), heldSeats }));
      },
      (error: unknown) => {
        if (error instanceof ApiError && error.code === "no_session") signedOut(since);
        else if (error instanceof ApiError && error.code === "not_found") retry();
        else if (n === reads.current && since === sessionGeneration()) setState({ status: "failed", error });
      },
    );
  }, [campaign.id, retry]);
  useEffect(load, [load, campaign.memberCount]);

  const members = state.status === "ready" ? state.members : [];
  const heldSeats = dm && state.status === "ready" ? state.heldSeats : [];
  const asked = step === null ? undefined : members.find((m) => m.accountId === step.accountId && !m.removed);
  const lastDm = step?.kind === "role" && asked?.role === "dm" && step.to !== "dm" && !members.some((m) => m.accountId !== asked.accountId && m.role === "dm" && !m.removed);
  // A step that opens closes the one above it, and a row that goes or the line over the rows moves them, which each put a
  // step's own **Delete for good** or another member's button where the finger aimed. So does a role another DM changed, which
  // turns the open step's question into another in place.
  const guard = usePressGuard([step !== null ? `${step.accountId} ${step.kind} ${step.kind === "role" ? `${step.to} ${asked?.role} ${lastDm}` : ""}` : (freeing ?? ""), message?.text ?? "", ...members.map((m) => m.accountId), ...heldSeats.map((seat) => seat.id)]);

  // A DM who is no longer one sees the list alone. A step has nothing to ask once another DM gave its member that role or
  // took them out, or its seat is free, and would else come up by itself if they come back.
  const settled = step !== null && !busy.has(step.accountId) && (asked === undefined || (step.kind === "role" && asked.role === step.to));
  const freed = freeing !== null && !busy.has(freeing) && !heldSeats.some((seat) => seat.id === freeing);
  if (step !== null && (!dm || (state.status === "ready" && settled))) setStep(null);
  if (freeing !== null && (!dm || (state.status === "ready" && freed))) setFreeing(null);

  function open(next: Step, from: HTMLElement) {
    opener.current = from;
    setMessage(null);
    setHeard("");
    setFreeing(null);
    setStep(next);
  }

  function openFree(seat: HeldSeat, from: HTMLElement) {
    opener.current = from;
    setMessage(null);
    setStep(null);
    setFreeing(seat.id);
  }

  function close() {
    setStep(null);
    setFreeing(null);
  }

  /** Closes the row's own step, never one another row opened while its request was out. */
  function closeStep(row: string) {
    setStep((open) => (open?.accountId === row ? null : open));
    setFreeing((open) => (open === row ? null : open));
  }

  /** One request for each row at a time, while the other rows still answer. */
  function send(row: string, work: () => Promise<void>) {
    if (!busy.has(row)) void during(row, work);
  }

  /** Taken as a request goes, what says its answer. The step and its buttons go, so the words take the focus, unless it went on to another row meanwhile. */
  function answers() {
    const waits = focusWaits();
    return (text: string, tone: "info" | "error") => {
      setMessage({ text, tone });
      if (waits()) statusRef.current?.focus();
    };
  }

  /** **Delete for good**: the seat frees at once, and the answer is the same whatever happened, so the list is read again. */
  async function free(seat: HeldSeat) {
    const say = answers();
    const since = sessionGeneration();
    try {
      await session.run((id) => freeHeldSeat(id, campaign.id, seat.id));
      if (since !== sessionGeneration()) return;
      closeStep(seat.id);
      say(seatFreedWords(seat.displayName), "info");
      load();
    } catch (err) {
      if (since !== sessionGeneration()) return;
      if (err instanceof ApiError && err.code === "no_session") {
        signedOut(since);
      } else if (err instanceof ApiError && err.code === "not_found") {
        closeStep(seat.id);
        retry();
      } else if (err instanceof ApiError && err.code === "dm_only") {
        closeStep(seat.id);
        say(MEMBER_WORDS.noLongerDm, "error");
        retry();
      } else {
        say(commonWords(err), "error");
      }
    }
  }

  async function act(member: CampaignMember, chosen: Step) {
    const say = answers();
    const waits = focusWaits();
    const role = opener.current;
    const since = sessionGeneration();
    try {
      if (chosen.kind === "role") {
        const changed = await session.run((id) => changeMemberRole(id, campaign.id, member.accountId, chosen.to));
        if (since !== sessionGeneration()) return;
        closeStep(member.accountId);
        setState((was) => (was.status === "ready" ? { ...was, members: was.members.map((m) => (m.accountId === member.accountId ? { ...m, role: changed.role } : m)) } : was));
        const words = roleDoneWords(member.displayName, changed.role, member.you);
        // A DM who stepped down sees the campaign as their new role, and a DM made something else has no invites left to list.
        if (member.you) {
          say(words, "info");
          retry();
        } else {
          setHeard(words);
          if (waits()) role?.focus();
          if (member.role === "dm") reloadInvites();
        }
      } else {
        await session.run((id) => removeMember(id, campaign.id, member.accountId, chosen.endShared));
        if (since !== sessionGeneration()) return;
        closeStep(member.accountId);
        setState((was) => (was.status === "ready" ? { ...was, members: was.members.map((m) => (m.accountId === member.accountId ? { ...m, removed: true } : m)) } : was));
        setOut({ accountId: member.accountId, focus: waits() });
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
        closeStep(member.accountId);
        say(goneMemberWords(member.displayName), "error");
        load();
        retry();
      } else if (err instanceof ApiError && err.code === "dm_only") {
        // No longer a DM: the shell asks again and the page redraws for the role it finds, with the words that say why.
        closeStep(member.accountId);
        say(MEMBER_WORDS.noLongerDm, "error");
        retry();
      } else if (err instanceof ApiError && err.code === "last_dm") {
        closeStep(member.accountId);
        say(MEMBER_WORDS.lastDm, "error");
        load();
      } else {
        say(commonWords(err), "error");
      }
    }
  }

  return (
    <section aria-label={INVITE_WORDS.membersTitle} {...guard} style={card()}>
      <StatusLine message={message?.text ?? null} drawn={message !== null} tone={message?.tone ?? "info"} statusRef={statusRef} />
      <p role="status" style={visuallyHidden}>
        {heard}
      </p>
      {state.status === "loading" && (
        // As tall as the rows that take its place, so what a DM has under the list stays where it is.
        <p role="status" style={{ ...muted, ...(dm ? { minHeight: campaign.memberCount * touch + (campaign.memberCount - 1) * (2 * gap.within + 1) } : {}) }}>
          {INVITE_WORDS.loadingMembers}
        </p>
      )}
      {state.status === "failed" && (
        <>
          <p role="status" style={muted}>
            {commonWords(state.error)}
          </p>
          <TryAgain error={state.error} again={load} />
        </>
      )}
      {state.status === "ready" && (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" }}>
          {members.map((m, i) => {
            const mine = step !== null && step.accountId === m.accountId ? step : null;
            return (
              <li key={m.accountId} style={{ display: "flex", flexDirection: "column", gap: gap.within, ...cardRow(i, members.length) }}>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within, minHeight: dm ? touch : undefined }}>
                  <Words style={{ flex: `1 1 ${nameAsks(m.displayName)}em`, fontWeight: weight.strong, ...breaksAnywhere }}>
                    {m.displayName}
                    {m.you && <span style={{ color: color.textMuted, fontWeight: weight.regular }}> (you)</span>}
                  </Words>
                  {m.removed ? (
                    <p
                      ref={out?.accountId === m.accountId ? outRef : undefined}
                      role="status"
                      tabIndex={-1}
                      style={{ margin: "0 0 0 auto", outline: "none", fontWeight: weight.strong, lineHeight: leading.body, color: color.textMuted }}
                    >
                      <span aria-hidden="true">{MEMBER_WORDS.removed}</span>
                      <span style={visuallyHidden}>{removedWords(m.displayName)}</span>
                    </p>
                  ) : dm ? (
                    <RoleMenu
                      member={m}
                      onRole={(to, from) => (to === m.role ? close() : open({ accountId: m.accountId, kind: "role", to }, from))}
                      onRemove={m.you ? null : (from) => open({ accountId: m.accountId, kind: "remove", endShared: true }, from)}
                    />
                  ) : (
                    <Words style={{ flex: "0 0 auto", color: color.textMuted, fontSize: font.small }}>{roleWord(m.role)}</Words>
                  )}
                </div>
                {dm && mine !== null && !m.removed && (
                  <ConfirmStep
                    key={mine.kind}
                    member={m}
                    step={mine}
                    lastDm={lastDm}
                    invites={invites}
                    busy={busy.has(m.accountId)}
                    opener={opener}
                    onEndShared={(endShared) => setStep({ accountId: m.accountId, kind: "remove", endShared })}
                    onAct={() => send(m.accountId, () => act(m, mine))}
                    onCancel={close}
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
                    <Button kind="remove" sign="trash-2" aria-expanded={opened} onClick={(e) => (opened ? close() : openFree(seat, e.currentTarget))} style={{ marginLeft: "auto" }}>
                      {MEMBER_WORDS.deleteNow}
                    </Button>
                  </div>
                  {opened && (
                    <AskStep
                      question={freeSeatWords(seat.displayName)}
                      opener={opener}
                      onLeave={close}
                      act={
                        <Button kind="remove" armed sign="trash-2" aria-busy={busy.has(seat.id) || undefined} doing={DOING.delete} onClick={() => send(seat.id, () => free(seat))}>
                          {MEMBER_WORDS.deleteForGood}
                        </Button>
                      }
                    />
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
 * How wide a member's name must be to stay beside the role, in its own
 * letters' size, which a reader's browser may make larger. A long
 * one gives the role the next line, and keeps as much of its own to break
 * in. A short one asks for no more than it takes, or a narrow phone would
 * put the role under it with the line half empty.
 */
const nameAsks = (name: string): number => Math.min(96, Math.floor(drawnWidth(name, { size: font.body14, heavy: weight.strong }))) / font.body14;

/**
 * A member's role, a word that opens the list of roles, each with what it
 * may do, and under them **Remove from campaign**, which the DM's own row
 * leaves out (`onRemove` null). A pick changes nothing yet: it closes the
 * list, and the step it asks for opens under the row. Both hear the word
 * that opened the list, for the focus of whoever backs out.
 */
function RoleMenu({ member, onRole, onRemove }: { member: CampaignMember; onRole: (to: Role, from: HTMLElement) => void; onRemove: ((from: HTMLElement) => void) | null }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const label = roleLabel(member.displayName);
  const pick = (then: (from: HTMLElement) => void) => {
    // The list goes from under the finger, and what lay behind it is somebody else's row or an invite's buttons.
    guardDoubleTap();
    setOpen(false);
    button.current?.focus();
    if (button.current !== null) then(button.current);
  };
  return (
    <div data-hangs="" style={{ position: "relative", flex: "0 0 auto", marginLeft: "auto", marginRight: -HANG }}>
      <OpenButton ref={button} words open={open} controls={id} aria-label={`${label}: ${roleWord(member.role)}`} onClick={() => setOpen(!open)} style={{ marginLeft: 0 }}>
        {roleWord(member.role)}
      </OpenButton>
      {open && (
        <Menu id={id} label={label} button={button} close={() => setOpen(false)}>
          {(["player", "viewer", "dm"] as const).map((role) => (
            <MenuChoice key={role} chosen={role === member.role} says={roleSays(role)} onClick={() => pick((from) => onRole(role, from))}>
              {roleWord(role)}
            </MenuChoice>
          ))}
          {onRemove !== null && (
            <>
              <MenuDivider />
              <MenuLine kind="remove" sign="log-out" wraps onClick={() => pick(onRemove)}>
                {MEMBER_WORDS.removeFrom}
              </MenuLine>
            </>
          )}
        </Menu>
      )}
    </div>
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
  opener,
  onEndShared,
  onAct,
  onCancel,
}: {
  member: CampaignMember;
  step: Step;
  lastDm: boolean;
  invites: InvitesState | null;
  busy: boolean;
  opener: RefObject<HTMLElement | null>;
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
    <AskStep
      question={question}
      opener={opener}
      onLeave={onCancel}
      act={
        step.kind === "remove" ? (
          <Button kind="remove" armed sign="log-out" aria-busy={busy || undefined} onClick={onAct}>
            {MEMBER_WORDS.remove}
          </Button>
        ) : (
          !lastDm && (
            <Button kind="main" aria-busy={busy || undefined} onClick={onAct}>
              {roleChangeAction(step.to)}
            </Button>
          )
        )
      }
    >
      {step.kind === "remove" && shared !== 0 && (
        <Checkbox id={boxId} checked={step.endShared} onChange={onEndShared}>
          {endSharedWords(shared)}
        </Checkbox>
      )}
      {step.kind === "remove" && shared !== 0 && !step.endShared && <p style={{ ...muted, ...breaksAnywhere }}>{keepSharedWords(name)}</p>}
      {step.kind === "remove" && forOne && <p style={{ ...muted, ...breaksAnywhere }}>{onePersonWords(name)}</p>}
      {step.kind === "remove" && <p style={{ ...muted, ...breaksAnywhere }}>{removePagesWords(name)}</p>}
    </AskStep>
  );
}
