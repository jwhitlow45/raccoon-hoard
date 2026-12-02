import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { normalizeEmail } from "#shared/accounts.ts";
import { EMAIL_INVITE_DAYS, INVITE_DAYS, INVITE_USES, type Campaign, type CampaignInvite, type CampaignMember, type Role } from "#shared/campaigns.ts";
import { Button } from "../components/Button.tsx";
import { Field, fieldStyle } from "../components/Field.tsx";
import { breaksAnywhere, card, emailInput, muted, pageHeading, StatusLine, TextField, useFocusOnError, type FormError } from "../components/Form.tsx";
import { InviteLink } from "../components/InviteLink.tsx";
import { commonWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, listInvites, listMembers, makeInvite, replaceInviteCode, revokeInvite, sendInviteByEmail } from "../lib/api.ts";
import { CAMPAIGN_WORDS, roleWord } from "../lib/campaignWords.ts";
import { codeLine, emailHint, emailSent, emailSlowedWords, INVITE_WORDS, inviteCodeWords, inviteMadeBy, inviteRefusal, inviteSummary, madeWords, newCodeWords, roleHint } from "../lib/inviteWords.ts";
import { InviteRefresh, onShown } from "../lib/inviteRefresh.ts";
import { forgetInvite, forgetMissing, heldInviteIds, rememberMadeInvite, rememberNewCode, useMadeInvites } from "../lib/madeInvites.ts";
import { sessionGeneration, signedOut, useSession } from "../lib/session.ts";
import { color, font, leading, space, touch, weight } from "../lib/theme.ts";

/**
 * A campaign's **Members**, `/c/<id>/members` (docs/design/m2-campaigns.md,
 * sections 5.2 and 8, Appendix F): every member sees the list, DMs first.
 * A DM also sees the invite panel, which makes an invite of a role, for a
 * number of people and days, and shows its link and code once, and the
 * invites that still work, each with **New code** and **Revoke**. On a
 * server with email the panel also has **Send by email**. An archived
 * campaign makes no invite, while its DMs still revoke them. Role changes
 * and removal join the list later (commit 8).
 */
export function Members({ campaign, role, narrow, retry }: { campaign: Campaign; role: Role; narrow: boolean; retry: () => void }) {
  const dm = role === "dm";
  const [invites, setInvites] = useState<{ status: "loading" } | { status: "ready"; invites: CampaignInvite[] } | { status: "failed"; error: unknown }>({ status: "loading" });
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
  useEffect(() => onShown(document, () => loadRef.current()), []);

  return (
    <div style={{ boxSizing: "border-box", padding: narrow ? `${space(6)}px ${space(4)}px ${space(8)}px` : `${space(8)}px ${space(9)}px ${space(10)}px` }}>
      <div style={{ maxWidth: 560, display: "flex", flexDirection: "column", gap: space(4) }}>
        <h1 style={{ ...pageHeading, fontSize: font.pageTitle, letterSpacing: "-0.015em" }}>{INVITE_WORDS.membersTitle}</h1>
        <MemberList campaign={campaign} retry={retry} />
        {dm && (
          <>
            <Card id="invite-panel" title={INVITE_WORDS.panelTitle}>
              {campaign.archived ? <p style={muted}>{CAMPAIGN_WORDS.inviteArchived}</p> : <InvitePanel campaign={campaign} retry={retry} made={loadInvites} sent={() => refresh.sent()} />}
            </Card>
            <Card id="live-invites" title={INVITE_WORDS.liveTitle}>
              <LiveInvites campaign={campaign} state={invites} reload={loadInvites} retry={retry} />
            </Card>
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

/** Every member, DMs first, then by name, asked for again whenever the shell's count of them changes. */
function MemberList({ campaign, retry }: { campaign: Campaign; retry: () => void }) {
  const [state, setState] = useState<{ status: "loading" } | { status: "ready"; members: CampaignMember[] } | { status: "failed"; error: unknown }>({ status: "loading" });
  const load = useCallback(() => {
    const since = sessionGeneration();
    listMembers(campaign.id).then(
      (members) => {
        if (since === sessionGeneration()) setState({ status: "ready", members });
      },
      (error: unknown) => {
        if (error instanceof ApiError && error.code === "no_session") signedOut(since);
        else if (error instanceof ApiError && error.code === "not_found") retry();
        else if (since === sessionGeneration()) setState({ status: "failed", error });
      },
    );
  }, [campaign.id, retry]);
  useEffect(load, [load, campaign.memberCount]);

  return (
    <section aria-label={INVITE_WORDS.membersTitle} style={card()}>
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
          {state.members.map((m, i) => (
            <li key={m.accountId} style={{ display: "flex", alignItems: "center", gap: space(3), minHeight: touch, borderTop: i === 0 ? 0 : `1px solid ${color.border}` }}>
              <span style={{ flex: 1, minWidth: 0, fontWeight: weight.strong, ...breaksAnywhere }}>
                {m.displayName}
                {m.you && <span style={{ color: color.textMuted, fontWeight: weight.regular }}> (you)</span>}
              </span>
              <span style={{ flex: "0 0 auto", color: color.textMuted, fontSize: font.small }}>{roleWord(m.role)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The roles in the order the panel offers them (Appendix F). */
const ROLE_CHOICES: readonly Role[] = ["player", "viewer", "dm"];
const DAY_CHOICES = Array.from({ length: INVITE_DAYS.max - INVITE_DAYS.min + 1 }, (_, i) => INVITE_DAYS.min + i);

/**
 * The invite panel: "Join as" **Player**, **Viewer** or **DM**, "How many
 * people", "Works for", and **Make invite**, starting at Player, 6 people
 * and 7 days (D-261201-9). A DM invite works for one person, so its
 * number is fixed at 1. The new invite's link and code show here once.
 * **Send by email** below takes the role the panel shows.
 */
function InvitePanel({ campaign, retry, made, sent }: { campaign: Campaign; retry: () => void; made: () => void; sent: () => void }) {
  const session = useSession();
  const email = session.status === "ready" && session.config.email;
  const { made: held, code } = useMadeInvites(campaign.id);
  const [role, setRole] = useState<Role>("player");
  const [uses, setUses] = useState(String(INVITE_USES.default));
  const [days, setDays] = useState<number>(INVITE_DAYS.default);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field: "uses" | null; text: string } | null>(null);
  const usesRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const madeRef = useRef<HTMLParagraphElement>(null);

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
      const fresh = await makeInvite(campaign.id, { role, uses: people, days });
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
      <form noValidate onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: space(4) }}>
        {/* Toggle buttons rather than radios, so each choice is a whole 44 px target with its name on it. */}
        <div role="group" aria-labelledby="invite-role-label" style={{ display: "flex", flexDirection: "column", gap: space(1.5), minWidth: 0 }}>
          <span id="invite-role-label" style={{ fontSize: font.small, color: color.textMuted }}>
            {INVITE_WORDS.roleLabel}
          </span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: space(2) }}>
            {ROLE_CHOICES.map((r) => (
              <Button
                key={r}
                aria-pressed={role === r}
                onClick={() => setRole(r)}
                // The whole border each time: a border color alone, once dropped, leaves the shorthand's color reset to the text's.
                style={role === r ? { border: `1px solid ${color.crest}`, boxShadow: `inset 0 0 0 1px ${color.crest}` } : { border: `1px solid ${color.border}`, background: color.bg, fontWeight: weight.regular }}
              >
                {roleWord(r)}
              </Button>
            ))}
          </div>
          <p style={{ ...muted, fontSize: font.small }}>{roleHint(role)}</p>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: space(3), alignItems: "flex-start" }}>
          <Field id="invite-uses" label={INVITE_WORDS.usesLabel} style={{ flex: "1 1 140px", maxWidth: 200 }}>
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
          <Field id="invite-days" label={INVITE_WORDS.daysLabel} style={{ flex: "1 1 140px", maxWidth: 200 }}>
            <select id="invite-days" value={days} onChange={(e) => setDays(Number(e.target.value))} style={fieldStyle}>
              {DAY_CHOICES.map((d) => (
                <option key={d} value={d}>
                  {d === 1 ? "1 day" : `${d} days`}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <StatusLine message={error?.text ?? null} drawn={error?.field === null} statusRef={statusRef} />
        <Button kind="primary" type="submit" aria-busy={busy || undefined} style={{ alignSelf: "flex-start" }}>
          Make invite
        </Button>
      </form>
      {held && (
        <div style={{ display: "flex", flexDirection: "column", gap: space(3), paddingTop: space(4), borderTop: `1px solid ${color.border}` }}>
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
      {email && <EmailInvite campaign={campaign} role={role} retry={retry} sent={sent} />}
    </>
  );
}

/**
 * **Send by email**, on a server with email (docs/design/m2-campaigns.md,
 * section 5.4, Appendix F): an address, and an invite for one person of
 * the role the panel shows, for 7 days, which the server makes when the
 * email's turn comes, so `sent` has the list asked for over the next 2
 * minutes (client/lib/inviteRefresh.ts). It says "Invite sent to dana@example.com."
 * for any address, since the server answers alike whether or not it has
 * an account, and keeps no address, so the list says "Sent by email"
 * alone.
 */
function EmailInvite({ campaign, role, retry, sent }: { campaign: Campaign; role: Role; retry: () => void; sent: () => void }) {
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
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
      await sendInviteByEmail(campaign.id, { email: to, role });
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
    <form noValidate onSubmit={submit} aria-labelledby="invite-email-title" style={{ display: "flex", flexDirection: "column", gap: space(3), paddingTop: space(4), borderTop: `1px solid ${color.border}` }}>
      <h3 id="invite-email-title" style={{ margin: 0, fontSize: font.body, fontWeight: weight.bold, lineHeight: leading.tight }}>
        {INVITE_WORDS.emailTitle}
      </h3>
      <p style={{ ...muted, fontSize: font.small }}>{emailHint(role, EMAIL_INVITE_DAYS)}</p>
      <TextField id="invite-email" label={INVITE_WORDS.emailLabel} autoComplete="off" {...emailInput} value={address} onChange={(e) => setAddress(e.target.value)} error={error} inputRef={fieldRef} />
      {/* Every error reaches the status line, drawn there only when it belongs to no field, so a refusal is announced when focus is already in the field. */}
      <StatusLine message={error?.text ?? done} drawn={error ? error.field === null : done !== null} tone={error ? "error" : "info"} statusRef={statusRef} />
      <Button kind="primary" type="submit" aria-busy={busy || undefined} style={{ alignSelf: "flex-start" }}>
        Send invite
      </Button>
    </form>
  );
}

/**
 * The invites that still work, newest first: each one's role and uses,
 * until when and who made it, and whether its code still works or it went
 * by email, never a secret, with **New code** for a Player or Viewer
 * invite and **Revoke**. A new code shows in its row once.
 */
function LiveInvites({ campaign, state, reload, retry }: { campaign: Campaign; state: { status: "loading" } | { status: "ready"; invites: CampaignInvite[] } | { status: "failed"; error: unknown }; reload: () => void; retry: () => void }) {
  const { codes } = useMadeInvites(campaign.id);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; tone: "info" | "error" } | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);

  async function act(invite: CampaignInvite, what: "code" | "revoke") {
    if (busy !== null) return;
    setBusy(`${invite.id} ${what}`);
    setMessage(null);
    const since = sessionGeneration();
    try {
      if (what === "revoke") {
        await revokeInvite(campaign.id, invite.id);
        if (since !== sessionGeneration()) return;
        forgetInvite(campaign.id, invite.id, since);
        setMessage({ text: INVITE_WORDS.revoked, tone: "info" });
        // The row and its buttons go, so focus waits on the words.
        statusRef.current?.focus();
      } else {
        const fresh = await replaceInviteCode(campaign.id, invite.id);
        if (since !== sessionGeneration()) return;
        rememberNewCode(campaign.id, fresh.invite, fresh.code, since);
      }
      reload();
    } catch (err) {
      if (err instanceof ApiError && err.code === "invite_gone") {
        forgetInvite(campaign.id, invite.id, since);
        setMessage({ text: INVITE_WORDS.newCodeGone, tone: "error" });
        reload();
      } else if (err instanceof ApiError && err.code === "not_found") {
        // The invite was deleted, with its maker's account, or the campaign or this DM's place in it went: the list says which, and the shell asks again.
        forgetInvite(campaign.id, invite.id, since);
        setMessage({ text: INVITE_WORDS.inviteMissing, tone: "error" });
        reload();
        retry();
      } else {
        const words = inviteRefusal(err, since, retry);
        if (words !== null) setMessage({ text: words, tone: "error" });
      }
      statusRef.current?.focus();
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <StatusLine message={message?.text ?? null} drawn={message !== null} tone={message?.tone ?? "info"} statusRef={statusRef} />
      {state.status === "loading" && <p style={muted}>{INVITE_WORDS.loadingInvites}</p>}
      {state.status === "failed" && (
        <>
          <p style={muted}>{commonWords(state.error)}</p>
          <Button onClick={reload} style={{ alignSelf: "flex-start" }}>
            Try again
          </Button>
        </>
      )}
      {state.status === "ready" && state.invites.length === 0 && <p style={muted}>{INVITE_WORDS.noInvites}</p>}
      {state.status === "ready" && state.invites.length > 0 && (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" }}>
          {state.invites.map((invite, i) => {
            const fresh = codes.get(invite.id);
            const canCode = invite.role !== "dm" && !invite.byEmail && !campaign.archived;
            return (
              <li key={invite.id} style={{ display: "flex", flexDirection: "column", gap: space(2), padding: `${space(3)}px 0`, borderTop: i === 0 ? 0 : `1px solid ${color.border}` }}>
                <span style={{ fontWeight: weight.strong }}>{inviteSummary(invite)}</span>
                <span style={{ ...muted, ...breaksAnywhere }}>{inviteMadeBy(invite)}</span>
                <span style={muted}>{inviteCodeWords(invite)}</span>
                {fresh !== undefined && <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{newCodeWords(fresh)}</p>}
                <div style={{ display: "flex", flexWrap: "wrap", gap: space(2) }}>
                  {canCode && (
                    <Button aria-busy={busy === `${invite.id} code` || undefined} onClick={() => void act(invite, "code")}>
                      New code
                    </Button>
                  )}
                  <Button kind="danger" aria-busy={busy === `${invite.id} revoke` || undefined} onClick={() => void act(invite, "revoke")}>
                    Revoke
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
