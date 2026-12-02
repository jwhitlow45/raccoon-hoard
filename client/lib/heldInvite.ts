import type { InvitePreview } from "#shared/campaigns.ts";
import type { JoinSource } from "./joinFlow.ts";
import { forgetLinkSecret, linkSecret } from "./linkFragment.ts";

/**
 * The campaign invite the Join page acts for, which the tab keeps while
 * the device signs in or signs up to join with it
 * (docs/design/m2-campaigns.md, sections 5.3 and 8). A link's token is
 * the one lib/linkFragment.ts holds as a `campaign_invite`, which Sign up
 * never reads as a sign-up invite. A code that showed its preview is held
 * here. Join keeps one of them at a time, by lib/joinFlow.ts's rules, and
 * a reload drops both.
 *
 * Beside the invite sits the preview Join last showed for it, so Sign up
 * names the campaign without checking the invite again. Only Join writes
 * here: Sign up reads, and forgets the invite once it is used.
 */

let code: string | null = null;

/** The preview Join last showed, and the invite it showed it for. A code's notes the link the tab held then, so Sign up can tell a link opened since. */
let shown: { key: string; preview: InvitePreview; since: number } | null = null;

/** The code the tab holds through a sign-in or a sign-up, or null. */
export function heldCode(): string | null {
  return code;
}

/** Keeps a code that showed its preview, or with null forgets the one kept. Join's flow says which. */
export function holdCode(next: string | null): void {
  code = next;
}

function keyOf(source: JoinSource): string {
  return source.kind === "link" ? `link ${source.link.opened}` : `code ${source.code}`;
}

/** The invite Join acts for: a campaign invite link the tab holds, else a code it holds, else null. */
function activeSource(): JoinSource | null {
  const link = linkSecret();
  if (link?.kind === "campaign_invite") return { kind: "link", link };
  return code === null ? null : { kind: "code", code };
}

/** Notes the preview Join shows for `source`, so Sign up can name its campaign. */
export function rememberPreview(source: JoinSource, preview: InvitePreview): void {
  shown = { key: keyOf(source), preview, since: linkSecret()?.opened ?? 0 };
}

/** The invite Join acts for, with the preview it showed for it. */
export type HeldInvite = { source: JoinSource; preview: InvitePreview; key: string };

/**
 * The invite Join acts for, once Join showed its preview, or null. A link
 * of another kind opened after a code's preview, such as an owner's
 * sign-up invite, is the newer ask, so Sign up acts on it instead. The
 * code stays held, since only Join's rules retire it.
 */
export function heldInvite(): HeldInvite | null {
  const source = activeSource();
  if (source === null || shown === null || shown.key !== keyOf(source)) return null;
  if (source.kind === "code" && (linkSecret()?.opened ?? 0) > shown.since) return null;
  return { source, preview: shown.preview, key: shown.key };
}

/** Whether `invite`, which a page read as it sent a request, is still the one the tab holds, so its answer may change the page. */
export function stillHeld(invite: HeldInvite): boolean {
  return heldInvite()?.key === invite.key;
}

/** Forgets the invite once an account is made with it: its link, or its code, and the preview. */
export function dropHeldInvite(invite: HeldInvite): void {
  if (!stillHeld(invite)) return;
  if (invite.source.kind === "link") forgetLinkSecret();
  else code = null;
  shown = null;
}

/** The invite as a sign-up body carries it: a link's token or a code. */
export function inviteFields(source: JoinSource): { campaignInvite: string } | { campaignCode: string } {
  return source.kind === "link" ? { campaignInvite: source.link.token } : { campaignCode: source.code };
}
