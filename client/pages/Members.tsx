import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type Ref } from "react";
import { normalizeEmail } from "#shared/accounts.ts";
import { EMAIL_INVITE_DAYS, INVITE_DAYS, INVITE_USES, type Campaign, type CampaignInvite, type Role } from "#shared/campaigns.ts";
import { formatInviteCode } from "#shared/inviteCode.ts";
import { AskTwiceIcon } from "../components/AskTwice.tsx";
import { Button } from "../components/Button.tsx";
import { Choose, type Choice } from "../components/Choose.tsx";
import { Foot } from "../components/Foot.tsx";
import { Field, fieldStyle, selectStyle } from "../components/Field.tsx";
import { breaksAnywhere, card, cardHeading, cardRow, emailInput, type FormError, formFields, muted, StatusLine, TextField, useFocusOnError } from "../components/Form.tsx";
import { HeldRoom } from "../components/HeldRoom.tsx";
import { InviteLink } from "../components/InviteLink.tsx";
import { MemberList, type InvitesState } from "../components/MemberList.tsx";
import { OpenButton } from "../components/OpenButton.tsx";
import { PageColumn, PageTitle } from "../components/PageColumn.tsx";
import { usePressGuard } from "../components/rowsInPlace.ts";
import { TryAgain } from "../components/TryAgain.tsx";
import { useUnsaved } from "../live/reload.ts";
import { commonWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, listInvites, makeInvite, replaceInviteCode, revokeInvite, sendInviteByEmail } from "../lib/api.ts";
import { CAMPAIGN_WORDS, roleWord } from "../lib/campaignWords.ts";
import { codeLine, emailHint, emailSent, emailSlowedWords, INVITE_WORDS, inviteCodeWords, inviteMadeBy, inviteRefusal, inviteSummary, madeWords, newCodeSays, revokeLabel, roleHint } from "../lib/inviteWords.ts";
import { InviteRefresh } from "../lib/inviteRefresh.ts";
import { inviteRows, type InviteRow } from "../lib/inviteRows.ts";
import { forgetInvite, forgetMissing, heldInviteIds, rememberMadeInvite, rememberNewCode, useInvitesOnScreen, useMadeInvites } from "../lib/madeInvites.ts";
import { navigate, useOpenLines } from "../lib/navigation.ts";
import { focusWaits } from "../lib/outcomeFocus.ts";
import { screenSession, type ScreenSession } from "../lib/pageSession.ts";
import { onShown } from "../lib/readsAgain.ts";
import { RowTurns, useRowsBusy } from "../lib/rowsBusy.ts";
import { layoutBox } from "../lib/scale.ts";
import { INVITE_LINE } from "../lib/sections.ts";
import { sessionGeneration, useSession } from "../lib/session.ts";
import { color, font, gap, leading, touch, weight, wholeLine } from "../lib/theme.ts";

/**
 * A campaign's **Members**, `/c/<id>/members` (docs/design/m2-campaigns.md,
 * sections 5.2 and 8, Appendix F): every member sees the list, DMs first.
 * For a DM **Invite people** beside the title opens the invite panel over
 * it, which makes an invite of a role, for a number of people and days, and
 * shows its link and code once. It comes open by itself for a DM who is
 * alone in the campaign, and while the tab still holds an invite it made,
 * since its link shows nowhere else. Under the list stand the invites that
 * still work, each with **New code** and **Revoke**. On a server with email
 * the panel also has **Send by email**. An archived campaign makes no
 * invite, while its DMs still revoke them. A DM also changes roles and
 * removes members from the list (`MemberList`).
 */
export function Members({ campaign, role, narrow, retry }: { campaign: Campaign; role: Role; narrow: boolean; retry: () => void }) {
  const dm = role === "dm";
  const [screen] = useState(screenSession);
  const [invites, setInvites] = useState<InvitesState>({ status: "loading" });
  const [rows, setRows] = useState<readonly InviteRow[]>([]);
  const panel = useOpenLines();
  const open = panel.isOpen(INVITE_LINE);
  // What was typed or chosen in the panel stays while it is shut.
  const [opened, setOpened] = useState(false);
  if (open && !opened) setOpened(true);
  const panelId = useId();
  const { made } = useMadeInvites(campaign.id);
  const byItself = dm && !campaign.archived && (campaign.memberCount === 1 || made !== null);
  // As the page opens and never later, so nothing moves once somebody reads it.
  const first = useRef(byItself);
  useLayoutEffect(() => {
    if (first.current) navigate(location.pathname + location.search, { replace: true, line: INVITE_LINE });
    first.current = false;
  }, []);
  const loadRef = useRef<() => void>(() => undefined);
  const [refresh] = useState(() => new InviteRefresh(() => loadRef.current()));

  const loadInvites = useCallback(() => {
    if (!dm) return;
    const since = sessionGeneration();
    const asked = heldInviteIds(campaign.id);
    const n = refresh.ask();
    listInvites(campaign.id).then(
      (list) => {
        // Only the newest request's answer counts, so an older list that answers late never hides a newer one.
        if (since !== sessionGeneration() || !refresh.isLatest(n)) return;
        // An invite on show that another DM revoked, that was used up or that ended is no longer in the list, and its link no longer opens anything.
        forgetMissing(campaign.id, asked, list, since);
        setInvites({ status: "ready", invites: list });
        setRows((shown) => inviteRows(shown, list));
      },
      (error: unknown) => {
        if (!refresh.isLatest(n)) return;
        if (inviteRefusal(error, since, retry) !== null && since === sessionGeneration()) setInvites({ status: "failed", error });
      },
    );
  }, [campaign.id, dm, retry, refresh]);

  // Live only while mounted, so a send answered after the DM left asks for nothing. A remount, as StrictMode makes in development, starts it again.
  useEffect(() => {
    refresh.start();
    return () => refresh.stop();
  }, [refresh]);
  useEffect(() => {
    loadRef.current = loadInvites;
    loadInvites();
  }, [loadInvites]);
  const failure = useRef<unknown>(null);
  useEffect(() => {
    failure.current = invites.status === "failed" ? invites.error : null;
  }, [invites]);
  useEffect(() => onShown(() => loadRef.current(), () => failure.current), []);
  // The panel's new invite while it can be made, and each row's new code.
  useInvitesOnScreen(campaign.id, (shown) => dm && ((!campaign.archived && shown.made !== null) || shown.codes.size > 0));

  return (
    <PageColumn narrow={narrow} width="form">
      <PageTitle
        narrow={narrow}
        line={dm && campaign.archived ? CAMPAIGN_WORDS.inviteArchived : undefined}
        action={
          dm &&
          !campaign.archived && (
            <OpenButton open={open} controls={panelId} onClick={() => panel.toggle(INVITE_LINE)}>
              {INVITE_WORDS.panelTitle}
            </OpenButton>
          )
        }
      >
        {INVITE_WORDS.membersTitle}
      </PageTitle>
      {dm && !campaign.archived && (
        <section id={panelId} aria-label={INVITE_WORDS.panelTitle} style={{ ...card(), display: open ? "flex" : "none" }}>
          {opened && <InvitePanel campaign={campaign} screen={screen} retry={retry} made={loadInvites} sent={() => refresh.sent()} />}
        </section>
      )}
      <MemberList campaign={campaign} dm={dm} invites={dm ? invites : null} reloadInvites={loadInvites} session={screen} retry={retry} />
      {dm && (
        <section aria-labelledby="live-invites" style={card()}>
          <h2 id="live-invites" style={cardHeading}>
            {INVITE_WORDS.liveTitle}
          </h2>
          <LiveInvites
            campaign={campaign}
            screen={screen}
            state={invites}
            rows={rows}
            end={(id, ended) => setRows((shown) => shown.map((row) => (row.id === id ? { ...row, ended } : row)))}
            reload={loadInvites}
            retry={retry}
          />
        </section>
      )}
    </PageColumn>
  );
}

/** The roles in the order the panel offers them (Appendix F). */
const ROLES: ReadonlyArray<Choice<Role>> = (["player", "viewer", "dm"] as const).map((role) => ({ value: role, label: roleWord(role) }));
const DAY_CHOICES = Array.from({ length: INVITE_DAYS.max - INVITE_DAYS.min + 1 }, (_, i) => INVITE_DAYS.min + i);

/**
 * The invite panel: "Join as" **Player**, **Viewer** or **DM**, "How many
 * people", "Works for", and **Make invite**, starting at Player, 6 people
 * and 7 days (D-261201-9). A DM invite works for one person, so its
 * number is fixed at 1. The new invite's link and code show here once.
 * **Send by email** below takes the role the panel shows.
 */
function InvitePanel({ campaign, screen, retry, made, sent }: { campaign: Campaign; screen: ScreenSession; retry: () => void; made: () => void; sent: () => void }) {
  const session = useSession();
  const email = session.status === "ready" && session.config.email;
  const { made: held, code } = useMadeInvites(campaign.id);
  const [role, setRole] = useState<Role>("player");
  // The role is chosen by buttons, which the field check can't read, and is sent only by **Make invite** (M5A1-ASTRA-15, H-M5A1-05).
  useUnsaved({ unsaved: () => role !== "player" });
  const [uses, setUses] = useState(String(INVITE_USES.default));
  const [days, setDays] = useState<number>(INVITE_DAYS.default);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field: "uses" | null; text: string } | null>(null);
  const usesRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const madeRef = useRef<HTMLParagraphElement>(null);
  // **Make invite** stays where it is, so pressed twice it would make two, the first with a link nobody ever saw.
  const guard = usePressGuard([held?.invite.id ?? ""]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const people = role === "dm" ? 1 : Number(uses);
    if (!Number.isInteger(people) || people < INVITE_USES.min || people > INVITE_USES.max) {
      setError({ field: "uses", text: `Use ${INVITE_USES.min} to ${INVITE_USES.max} people.` });
      usesRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    const since = sessionGeneration();
    try {
      const fresh = await screen.run((id) => makeInvite(id, campaign.id, { role, uses: people, days }));
      if (since !== sessionGeneration()) return;
      rememberMadeInvite(campaign.id, fresh, since);
      made();
      // The button stays, so focus goes to the words that say what the new invite does.
      requestAnimationFrame(() => madeRef.current?.focus());
    } catch (err) {
      const words = inviteRefusal(err, since, retry);
      if (words !== null) {
        setError({ field: null, text: words });
        statusRef.current?.focus();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form noValidate onSubmit={submit} style={formFields}>
        <div style={{ display: "flex", flexDirection: "column", gap: gap.line, minWidth: 0 }}>
          <span id="invite-role-label" style={{ fontSize: font.small, color: color.textMuted }}>
            {INVITE_WORDS.roleLabel}
          </span>
          <Choose labelledBy="invite-role-label" value={role} choices={ROLES} onPick={setRole} />
          <HeldRoom room={ROLES.map((r) => roleHint(r.value))} style={{ ...muted, fontSize: font.small, lineHeight: wholeLine(font.small, leading.body) }}>
            {roleHint(role)}
          </HeldRoom>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: gap.between, alignItems: "flex-start" }}>
          <Field id="invite-uses" label={INVITE_WORDS.usesLabel} style={{ flex: "1 1 140px" }}>
            <input
              id="invite-uses"
              ref={usesRef}
              type="number"
              inputMode="numeric"
              min={INVITE_USES.min}
              max={INVITE_USES.max}
              value={role === "dm" ? "1" : uses}
              disabled={role === "dm"}
              aria-invalid={error?.field === "uses" || undefined}
              aria-describedby={error?.field === "uses" ? "invite-uses-error" : undefined}
              onChange={(e) => setUses(e.target.value)}
              style={{ ...fieldStyle, borderColor: error?.field === "uses" ? color.dangerText : color.controlBorder, ...(role === "dm" ? { color: color.textMuted } : {}) }}
            />
            {error?.field === "uses" && (
              <p id="invite-uses-error" style={{ margin: 0, color: color.dangerText, lineHeight: leading.body }}>
                {error.text}
              </p>
            )}
          </Field>
          <Field id="invite-days" label={INVITE_WORDS.daysLabel} style={{ flex: "1 1 140px" }}>
            <select id="invite-days" value={days} onChange={(e) => setDays(Number(e.target.value))} style={selectStyle}>
              {DAY_CHOICES.map((d) => (
                <option key={d} value={d}>
                  {d === 1 ? "1 day" : `${d} days`}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
        <Foot>
          <Button {...guard} kind="main" type="submit" aria-busy={busy || undefined}>
            Make invite
          </Button>
        </Foot>
      </form>
      {held && (
        <div style={{ ...formFields, paddingTop: gap.between, borderTop: `1px solid ${color.border}` }}>
          <p ref={madeRef} role="status" tabIndex={-1} style={{ margin: 0, lineHeight: leading.body, outline: "none" }}>
            {madeWords(held.invite, code !== null)}
          </p>
          <InviteLink
            made={held}
            code={code}
            label="Invite link"
            campaignName={campaign.name}
            primaryCopy={false}
            below={code !== null && <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{codeLine(code)}</p>}
          />
        </div>
      )}
      {email && <EmailInvite campaign={campaign} screen={screen} role={role} retry={retry} sent={sent} />}
    </>
  );
}

/**
 * **Send by email**, on a server with email (docs/design/m2-campaigns.md,
 * section 5.4, Appendix F): an address, and an invite for one person of
 * the role the panel shows, for 7 days, which the server makes when the
 * email's turn comes, so `sent` has the list asked for over the next 2
 * minutes (client/lib/inviteRefresh.ts). It says "Invite sent to
 * dana@example.com." for any address, since the server answers alike
 * whether or not it has an account, and keeps no address, so the list says
 * "Sent by email" alone.
 */
function EmailInvite({ campaign, screen, role, retry, sent }: { campaign: Campaign; screen: ScreenSession; role: Role; retry: () => void; sent: () => void }) {
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  // Pressed again as the answer empties the field, it would say that the empty one is no address.
  const guard = usePressGuard([done ?? ""]);
  useFocusOnError(error, { "invite-email": fieldRef }, statusRef);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setDone(null);
    const to = normalizeEmail(address);
    if (to === null) {
      setError({ field: "invite-email", text: WORDS.badEmail });
      return;
    }
    setBusy(true);
    setError(null);
    const since = sessionGeneration();
    try {
      await screen.run((id) => sendInviteByEmail(id, campaign.id, { email: to, role }));
      if (since !== sessionGeneration()) return;
      setAddress("");
      setDone(emailSent(to));
      sent();
      // The field empties and the button stays, so focus goes to the words that say where it went.
      requestAnimationFrame(() => statusRef.current?.focus());
    } catch (err) {
      const slowed = err instanceof ApiError ? emailSlowedWords(err) : null;
      if (slowed !== null) {
        if (since === sessionGeneration()) setError({ field: slowed.field ? "invite-email" : null, text: slowed.text });
      } else if (err instanceof ApiError && err.code === "invalid_body") {
        if (since === sessionGeneration()) setError({ field: "invite-email", text: WORDS.badEmail });
      } else {
        const words = inviteRefusal(err, since, retry);
        if (words !== null && since === sessionGeneration()) setError({ field: null, text: words });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form noValidate onSubmit={submit} aria-labelledby="invite-email-title" style={{ ...formFields, paddingTop: gap.between, borderTop: `1px solid ${color.border}` }}>
      <h3 id="invite-email-title" style={{ ...cardHeading, fontSize: font.body }}>
        {INVITE_WORDS.emailTitle}
      </h3>
      <HeldRoom room={ROLES.map((r) => emailHint(r.value, EMAIL_INVITE_DAYS))} style={{ ...muted, fontSize: font.small, lineHeight: wholeLine(font.small, leading.body) }}>
        {emailHint(role, EMAIL_INVITE_DAYS)}
      </HeldRoom>
      <TextField id="invite-email" label={INVITE_WORDS.emailLabel} autoComplete="off" {...emailInput} value={address} onChange={(e) => setAddress(e.target.value)} error={error} inputRef={fieldRef} />
      {/* Every error reaches the status line, drawn there only when it belongs to no field, so a refusal is announced when focus is already in the field. */}
      <StatusLine message={error?.text ?? done} drawn={error ? error.field === null : done !== null} tone={error ? "error" : "info"} statusRef={statusRef} />
      <Foot>
        <Button {...guard} kind="main" type="submit" aria-busy={busy || undefined}>
          Send invite
        </Button>
      </Foot>
    </form>
  );
}

/**
 * The invites that still work, newest first: each one's role and uses,
 * until when and who made it, and whether its code still works or it went
 * by email, never a secret. **New code**, for a Player or Viewer invite,
 * puts the new code in the place of those last words, and turns into **Copy
 * code** in its own. **Revoke** is a bin that asks on its own spot, since a
 * new invite takes one tap. An invite that ended keeps its row until the
 * page is opened again, with the word that says so where its buttons were
 * (`inviteRows()`). Each row waits for itself, and a **Revoke** answered
 * while the row's new code is out goes after it.
 */
function LiveInvites({
  campaign,
  screen,
  state,
  rows,
  end,
  reload,
  retry,
}: {
  campaign: Campaign;
  screen: ScreenSession;
  state: InvitesState;
  rows: readonly InviteRow[];
  end: (id: string, ended: "revoked" | "gone") => void;
  reload: () => void;
  retry: () => void;
}) {
  const { codes } = useMadeInvites(campaign.id);
  const { busy, during } = useRowsBusy();
  const [turns] = useState(() => new RowTurns());
  const [message, setMessage] = useState<string | null>(null);
  // The invite that was just ended here, and whether the word in its buttons' place takes the focus that one of them had.
  const [ended, setEnded] = useState<{ id: string; focus: boolean } | null>(null);
  const endedRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (ended?.focus) endedRef.current?.focus();
  }, [ended]);
  const statusRef = useRef<HTMLParagraphElement>(null);
  // Words over the list, and an invite that comes in at its top, move the rows under the finger.
  const guard = usePressGuard([message ?? "", String(rows.length)]);

  function act(invite: CampaignInvite, what: "code" | "revoke") {
    if (busy.has(`${invite.id} ${what}`) || busy.has(`${invite.id} revoke`)) return;
    const waits = focusWaits();
    const since = sessionGeneration();
    void during(`${invite.id} ${what}`, () =>
      turns.next(
        invite.id,
        () => since === sessionGeneration(),
        () => send(invite, what, since, waits),
      ),
    );
  }

  /** Says in the row that the invite ended. An invite on show in the panel goes from there too. */
  function gone(invite: CampaignInvite, how: "revoked" | "gone", since: number, waits: () => boolean) {
    forgetInvite(campaign.id, invite.id, since);
    end(invite.id, how);
    setEnded({ id: invite.id, focus: waits() });
  }

  async function send(invite: CampaignInvite, what: "code" | "revoke", since: number, waits: () => boolean) {
    setMessage(null);
    try {
      if (what === "revoke") {
        await screen.run((id) => revokeInvite(id, campaign.id, invite.id));
        if (since !== sessionGeneration()) return;
        gone(invite, "revoked", since, waits);
      } else {
        const fresh = await screen.run((id) => replaceInviteCode(id, campaign.id, invite.id));
        if (since !== sessionGeneration()) return;
        rememberNewCode(campaign.id, fresh.invite, fresh.code, since);
      }
      reload();
    } catch (err) {
      const missing = err instanceof ApiError && err.code === "not_found";
      if (missing || (err instanceof ApiError && err.code === "invite_gone")) {
        if (since !== sessionGeneration()) return;
        gone(invite, "gone", since, waits);
        reload();
        // The invite was deleted, with its maker's account, or the campaign or this DM's place in it went: the shell asks which.
        if (missing) retry();
        return;
      }
      const words = inviteRefusal(err, since, retry);
      if (words !== null) setMessage(words);
      if (waits()) statusRef.current?.focus();
    }
  }

  return (
    <>
      <StatusLine message={message} drawn={message !== null} statusRef={statusRef} />
      {state.status === "loading" && <p style={muted}>{INVITE_WORDS.loadingInvites}</p>}
      {state.status === "failed" && (
        <>
          <p style={muted}>{commonWords(state.error)}</p>
          <TryAgain error={state.error} again={reload} />
        </>
      )}
      {state.status === "ready" && rows.length === 0 && <p style={muted}>{INVITE_WORDS.noInvites}</p>}
      {state.status === "ready" && rows.length > 0 && (
        <ul {...guard} style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" }}>
          {rows.map((row, i) => (
            <li key={row.id} style={cardRow(i, rows.length)}>
              <InviteLine
                invite={row}
                code={codes.get(row.id)}
                canCode={row.role !== "dm" && !row.byEmail && !campaign.archived}
                making={busy.has(`${row.id} code`)}
                revoking={busy.has(`${row.id} revoke`)}
                act={(what) => act(row, what)}
                endedRef={ended?.id === row.id ? endedRef : undefined}
              />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** One of those invites. Its buttons stand beside its words, or on a phone under them, **Revoke** at the right end. */
function InviteLine({
  invite,
  code,
  canCode,
  making,
  revoking,
  act,
  endedRef,
}: {
  invite: InviteRow;
  code: string | undefined;
  canCode: boolean;
  making: boolean;
  revoking: boolean;
  act: (what: "code" | "revoke") => void;
  endedRef?: Ref<HTMLParagraphElement> | undefined;
}) {
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  // "Revoke?" is wider than its bin. Where it lies over the button before it, that one goes from sight, or it would show at its edge.
  const [covered, setCovered] = useState(false);
  const codeButton = useRef<HTMLButtonElement>(null);
  // Pressed again as the new code comes, it would copy what nobody has read yet.
  const guard = usePressGuard([code ?? ""]);

  function make() {
    setCopied(null);
    act("code");
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(formatInviteCode(code!));
      setCopied("copied");
    } catch {
      setCopied("failed");
    }
  }

  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within }}>
      {/* A thousand times as much of the room that is left goes to the words, so beside them the buttons keep their size, and on a line of their own they fill it. */}
      <div style={{ flex: "1000 1 240px", minWidth: 0, display: "flex", flexDirection: "column" }}>
        <span style={{ fontWeight: weight.strong, lineHeight: leading.body }}>{inviteSummary(invite)}</span>
        <span style={{ ...muted, ...breaksAnywhere }}>{inviteMadeBy(invite)}</span>
        <span role="status" style={{ ...muted, ...breaksAnywhere }}>
          {code === undefined || invite.ended !== null ? (
            inviteCodeWords(invite)
          ) : (
            <>
              <strong style={{ fontWeight: weight.strong, color: color.text, whiteSpace: "nowrap" }}>{formatInviteCode(code)}</strong>, {newCodeSays(copied)}
            </>
          )}
        </span>
      </div>
      <div style={{ flex: "1 0 auto", maxWidth: "100%", display: "grid", alignItems: "center" }}>
        {/* The buttons hold their room once they are gone, so the row stays as tall and the rows under it where they are. */}
        <div style={{ gridArea: "1 / 1", display: "flex", alignItems: "center", gap: gap.between, minHeight: touch, visibility: invite.ended === null ? undefined : "hidden" }}>
          {canCode && (
            <Button {...guard} ref={codeButton} widest="Copy code" aria-busy={making || undefined} onClick={() => (code === undefined ? make() : void copy())} style={covered ? { visibility: "hidden" } : undefined}>
              {code === undefined ? "New code" : "Copy code"}
            </Button>
          )}
          <span style={{ marginLeft: "auto", display: "inline-flex" }}>
            <AskTwiceIcon
              label={revokeLabel(invite)}
              word="Revoke"
              of="this invite"
              busy={revoking}
              onAct={() => act("revoke")}
              onAsk={(over) => {
                const before = codeButton.current;
                setCovered(over !== null && before !== null && layoutBox(over.getBoundingClientRect()).left < layoutBox(before.getBoundingClientRect()).right + gap.line);
              }}
            />
          </span>
        </div>
        {invite.ended !== null && (
          <p ref={endedRef} role="status" tabIndex={-1} style={{ gridArea: "1 / 1", justifySelf: "end", margin: 0, outline: "none", fontWeight: weight.strong, lineHeight: leading.body, color: color.textMuted }}>
            {invite.ended === "revoked" ? INVITE_WORDS.revoked : INVITE_WORDS.gone}
          </p>
        )}
      </div>
    </div>
  );
}
