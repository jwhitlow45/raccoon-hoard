import type { Account, AccountSso, FinishSignUpInput, InviteSignUpInput, LinkInfo, LinkKind, Look, ServerConfig, SessionInfo, SignedOut, SignedUp, SignInInput, SignUpInput, SsoAnswered, SsoAnswerInput, SsoFinished, SsoFinishInput, SsoStartInput } from "#shared/accounts.ts";
import { isApiErrorCode, type ApiErrorCode } from "#shared/apiErrors.ts";
import type { Campaign, CampaignInvite, CampaignListing, CampaignMember, InviteByEmailInput, InvitePreview, InvitePreviewInput, JoinCampaignInput, MadeInvite, MembersAnswer, NewInviteInput, Role } from "#shared/campaigns.ts";
import type { SaveBodyAnswer, SaveBodyInput } from "#shared/editor/save.ts";
import { spliceDocument } from "#shared/editor/secrets.ts";
import type { ImageAnswer, ImageFacts, ImageFetchBody } from "#shared/images.ts";
import { livePath } from "#shared/live/limits.ts";
import { PAGE_SESSION_HEADER, type AudienceAnswer, type AudienceInput, type CoverAnswer, type HistoryAnswer, type LinkedFromAnswer, type LinkMap, type MatchAnswer, type MatchInput, type NewPageInput, type Page, type PageCounts, type PageListRow, type PagePreview, type PageProperties, type PageSort, type PropertiesInput, type TrashRow } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";
import type { KnowsEntriesAnswer, KnowsMembersAnswer } from "#shared/whoKnows.ts";
import { previewHeaders } from "./preview.ts";

/**
 * Typed calls to the HTTP routes of docs/design/m1-accounts.md, section 3.
 *
 * Every call is a same-origin fetch with the session cookie. The cookie is
 * SameSite=Strict and every route that changes anything requires
 * same-origin and JSON (section 3), so `mode` and `credentials` are pinned
 * to same-origin and a body always says `application/json`.
 *
 * The shape of raccoon-vtt's client/lib/api.ts at commit d2768be0258d:
 * `ApiError`, `toApiError` and `request`, cut down to JSON bodies.
 */

/** A code from the server's list, or "network" when no answer arrived. */
export type ApiErrorCodeOrNetwork = ApiErrorCode | "network";

export class ApiError extends Error {
  readonly status: number;
  /** The server's code when it sent one from its list, "network" when nothing arrived, else undefined. */
  readonly code: ApiErrorCodeOrNetwork | undefined;
  /** From a Retry-After header, in seconds. */
  readonly retryAfter: number | null;
  /** The answer's other fields, such as `field` on `invalid_body` and `reason` on `password_rejected`. */
  readonly detail: Readonly<Record<string, unknown>>;
  readonly #met = performance.now();

  constructor(status: number, code: ApiErrorCodeOrNetwork | undefined, retryAfter: number | null, detail: Readonly<Record<string, unknown>> = {}) {
    super(code ?? `status ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.detail = detail;
  }

  /** How much longer the server asked to wait before another try, in ms, 0 once that is over or where it named no time. */
  get waits(): number {
    return this.retryAfter === null ? 0 : Math.max(0, this.#met + this.retryAfter * 1000 - performance.now());
  }
}

/** Seconds, or an HTTP date, per RFC 9110. Null when absent or unreadable. */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | null {
  if (value === null) return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - now) / 1000));
}

async function toApiError(res: Response): Promise<ApiError> {
  let code: ApiErrorCode | undefined;
  let detail: Record<string, unknown> = {};
  try {
    const body: unknown = await res.json();
    if (body && typeof body === "object") {
      detail = body as Record<string, unknown>;
      if (isApiErrorCode(detail.error)) code = detail.error;
    }
  } catch (err) {
    // One cut off or aborted after its headers is no answer, as `sent()` says. With no JSON body, the status says enough.
    if (!(err instanceof SyntaxError)) return new ApiError(0, "network", null);
  }
  return new ApiError(res.status, code, parseRetryAfter(res.headers.get("retry-after")), detail);
}

/** Requests out that may change something on the server: every one but a `GET`. */
let changesOut = 0;
const changesListeners = new Set<() => void>();

/**
 * Counts `send` while it is out, for **Reload**'s check
 * (client/live/reload.ts): a save, an upload or an invite on its way may
 * still land, and its answer may hold what can't be had again, as a new
 * invite's link. The count goes down a task after the answer, so whatever
 * the caller does with it in that answer's own microtasks, as keeping the
 * invite's link, is in place before a check sees the request gone.
 */
async function counted<T>(send: () => Promise<T>): Promise<T> {
  changesOut++;
  try {
    return await send();
  } finally {
    setTimeout(() => {
      changesOut--;
      for (const listener of [...changesListeners]) listener();
    }, 0);
  }
}

/** How many requests that may change something are out now. */
export function changesOutNow(): number {
  return changesOut;
}

/**
 * Settles once no request that may change something is out, or as
 * `signal` aborts, which takes the wait away, so a request that never
 * answers leaves no wait behind for each press that gave up on it
 * (H-M5A1-10).
 */
export function changesLanded(signal?: AbortSignal): Promise<void> {
  if (changesOut === 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      changesListeners.delete(listener);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const listener = () => {
      if (changesOut === 0) done();
    };
    changesListeners.add(listener);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** How many waits for the requests out are registered, for the test that a wait given up on goes. */
export function changesWaitsNow(): number {
  return changesListeners.size;
}

/** How long a write of a page, or a read of one that shows already, waits for its answer before it counts as one that met none. */
export const ANSWER_MS = 30_000;

/** `send` with a signal that aborts as `signal` does, or after `ANSWER_MS`, so a request whose answer never comes holds back no write behind it for good (WYS-SOL-13, NEVER-OPUS-5). */
async function inTime<T>(send: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const abort = new AbortController();
  const stop = () => abort.abort();
  const late = setTimeout(stop, ANSWER_MS);
  signal?.addEventListener("abort", stop);
  if (signal?.aborted) stop();
  try {
    return await send(abort.signal);
  } finally {
    clearTimeout(late);
    signal?.removeEventListener("abort", stop);
  }
}

function request<T>(method: string, path: string, json?: unknown, extra: Record<string, string> = {}, signal?: AbortSignal): Promise<T> {
  const send = () => sent<T>(method, path, json, extra, signal);
  return method === "GET" ? send() : counted(send);
}

async function sent<T>(method: string, path: string, json: unknown, extra: Record<string, string>, signal: AbortSignal | undefined): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json", ...extra };
  if (json !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json), mode: "same-origin", credentials: "same-origin", ...(signal ? { signal } : {}) });
  } catch {
    throw new ApiError(0, "network", null);
  }
  if (!res.ok) throw await toApiError(res);
  if (res.status === 204) return undefined as T;
  try {
    return (await res.json()) as T;
  } catch (err) {
    // An answer that is not JSON throws as it is, which autosave tells from a refusal (savePageBody()). Only a body
    // cut off or aborted after its headers is no answer, as a lost connection is (M5A1-OPUS-30).
    if (err instanceof SyntaxError) throw err;
    throw new ApiError(0, "network", null);
  }
}

/**
 * What a call that acts for the account names: `session`, the session its
 * screen began under (pageSession.ts). The server refuses one that is not
 * the cookie's with `409 session_changed`, so a tab left open never acts
 * for the account signed in since (docs/design/m3-pages.md, D-261202-34,
 * and docs/design/m6-players.md, D-261223-615 and D-261223-619).
 */
function bound(session: string): Record<string, string> {
  return { [PAGE_SESSION_HEADER]: session };
}

export function getConfig(): Promise<ServerConfig> {
  return request("GET", "/api/config");
}

/** The signed-in account, or null when this device is signed out. */
export async function getAccount(): Promise<Account | null> {
  return (await getSignedIn())?.account ?? null;
}

/** The signed-in account with the ID of the session the cookie names, or null when this device is signed out. */
export async function getSignedIn(signal?: AbortSignal): Promise<{ account: Account; sessionId: string | null } | null> {
  try {
    const { account, sessionId } = await request<{ account: Account; sessionId?: string }>("GET", "/api/account", undefined, {}, signal);
    return { account, sessionId: typeof sessionId === "string" ? sessionId : null };
  } catch (err) {
    if (err instanceof ApiError && err.code === "no_session") return null;
    throw err;
  }
}

/** The signed-in account's ID and the ID of the session the cookie names, which every request that acts for the account carries (D-261202-34, D-261223-619). */
export async function getSessionBinding(signal?: AbortSignal): Promise<{ accountId: string; sessionId: string }> {
  const { account, sessionId } = await request<{ account: Account; sessionId: string }>("GET", "/api/account", undefined, {}, signal);
  return { accountId: account.id, sessionId };
}

export async function signIn(body: SignInInput): Promise<Account> {
  return (await request<{ account: Account }>("POST", "/api/sign-in", body)).account;
}

/** Whether the account it signed out is linked at the sign-in provider, whose own session goes on. */
export async function signOut(): Promise<boolean> {
  return (await request<SignedOut | undefined>("DELETE", "/api/session")) !== undefined;
}

/** Whether a sign-up invite still works, without spending it. */
export async function inviteWorks(invite: string): Promise<boolean> {
  try {
    await request("POST", "/api/sign-up-invites/check", { invite });
    return true;
  } catch (err) {
    if (err instanceof ApiError && err.code === "invite_gone") return false;
    throw err;
  }
}

/** Sign-up on a server without email, from a sign-up invite or a campaign invite, which signs this device in, and for a campaign invite joins it. */
export function signUpWithInvite(body: InviteSignUpInput): Promise<SignedUp> {
  return request("POST", "/api/sign-up/invite", body);
}

/** Sign-up on a server with email: the address, and the invite when there is one. The answer is the same whether or not the address has an account. */
export function signUpByEmail(body: SignUpInput): Promise<void> {
  return request("POST", "/api/sign-up", body);
}

/** Makes the account from a sign-up link, and signs this device in. A link from a campaign invite also joins its campaign. */
export function finishSignUp(body: FinishSignUpInput): Promise<SignedUp> {
  return request("POST", "/api/sign-up/finish", body);
}

/** Whether an email link still works for its page, without spending it: its address, or the refusal as an ApiError. */
export function checkLink(token: string, purpose: LinkKind): Promise<LinkInfo> {
  return request("POST", "/api/email-links/check", { token, purpose });
}

/** **Forgot password**. The answer is the same whether or not an account uses the address. */
export function forgotPassword(email: string): Promise<void> {
  return request("POST", "/api/password/forgot", { email });
}

/** Sets a new password from a reset link. Every device is signed out, this one included, but on a server with passwords off, where the owner's link signs this one in and this answers the account. */
export async function resetPassword(token: string, password: string): Promise<Account | null> {
  return (await request<{ account: Account } | undefined>("POST", "/api/password/reset", { token, password }))?.account ?? null;
}

/** Confirms the address a confirmation link went to. */
export async function confirmEmail(token: string): Promise<string> {
  return (await request<{ email: string }>("POST", "/api/email/confirm", { token })).email;
}

/** The confirm banner's **Send link**. */
export function sendConfirmLink(session: string): Promise<void> {
  return request("POST", "/api/email/confirm/send", {}, bound(session));
}

export async function changeName(session: string, displayName: string): Promise<Account> {
  return (await request<{ account: Account }>("POST", "/api/account/name", { displayName }, bound(session))).account;
}

/** How every device of the account draws the app (docs/design/m6-players.md, section 5.12). */
export function changeLook(session: string, look: Look): Promise<{ look: Look }> {
  return request("POST", "/api/account/look", look, bound(session));
}

/** What a sensitive change sends to prove who is here: the current password, or undefined for the fresh sign-in this browser holds a cookie for (docs/design/sso.md, section 3.3). */
export type CurrentPassword = string | undefined;

/** A new password. This device gets a new session token with it, and every other device is signed out. */
export async function changePassword(session: string, password: CurrentPassword, newPassword: string): Promise<Account> {
  return (await request<{ account: Account }>("POST", "/api/account/password", { password, newPassword }, bound(session))).account;
}

/**
 * A new address. On a server with email the answer is the same whether or
 * not the address has an account, and a link goes to it, so this answers
 * null. Without email the account moves at once, and this answers it.
 */
export async function changeEmail(session: string, password: CurrentPassword, email: string): Promise<Account | null> {
  return (await request<{ account?: Account }>("POST", "/api/account/email", { password, email }, bound(session))).account ?? null;
}

export function deleteAccount(session: string, password: CurrentPassword): Promise<void> {
  return request("DELETE", "/api/account", { password }, bound(session));
}

/** Begins a trip to the sign-in provider, whose address this answers (docs/design/sso.md, section 3). A trip that links or confirms acts for the account, so it names its `session`, and a sign-in has none. `signal` gives it up. */
export async function startSso(body: SsoStartInput, signal: AbortSignal, session?: string): Promise<string> {
  return (await request<{ url: string }>("POST", "/api/sso/start", body, session === undefined ? {} : bound(session), signal)).url;
}

/** Ends the trip this browser began, with what the provider sent back. */
export function finishSso(returned: SsoFinishInput): Promise<SsoFinished> {
  return request("POST", "/api/sso/finish", returned);
}

/** Answers the question a trip ended in. **Cancel** gets no body back. */
export function answerSso(body: SsoAnswerInput): Promise<SsoAnswered | undefined> {
  return request("POST", "/api/sso/answer", body);
}

export function getAccountSso(session: string): Promise<AccountSso> {
  return request("GET", "/api/account/sso", undefined, bound(session));
}

/** Ends the account's link, and signs its other devices out. */
export function unlinkSso(session: string, password: string): Promise<void> {
  return request("DELETE", "/api/account/sso", { password }, bound(session));
}

export async function getSessions(session: string): Promise<SessionInfo[]> {
  return (await request<{ sessions: SessionInfo[] }>("GET", "/api/sessions", undefined, bound(session))).sessions;
}

/** Signs out one of this account's other devices. */
export function endSession(session: string, id: string): Promise<void> {
  return request("DELETE", `/api/sessions/${encodeURIComponent(id)}`, undefined, bound(session));
}

export function signOutOthers(session: string): Promise<void> {
  return request("POST", "/api/sessions/sign-out-others", {}, bound(session));
}

/** The account's campaigns, by name with archived ones last. */
export async function listCampaigns(): Promise<CampaignListing[]> {
  return (await request<{ campaigns: CampaignListing[] }>("GET", "/api/campaigns")).campaigns;
}

/** A new campaign with this account as its only DM. */
export async function createCampaign(session: string, name: string): Promise<Campaign> {
  return (await request<{ campaign: Campaign }>("POST", "/api/campaigns", { name }, bound(session))).campaign;
}

/**
 * One campaign and this account's role in it, with the index's counts of
 * the pages it can read, how many DMs the campaign has and how many
 * only-me pages the account owns here, the trash included. A campaign it
 * is not a member of answers `404 not_found`, as a missing one does.
 *
 * `as`, here and on each read of page content below, is the preview's
 * header, a Player's account ID or `party`, which only the read helpers
 * of client/lib/preview.ts pass (docs/design/m4-audiences.md, section
 * 5.4): the answer is then that viewer's, with the viewer's role and no
 * only-me pages.
 */
export function getCampaign(id: string, as: string | null = null, signal?: AbortSignal): Promise<{ campaign: Campaign; role: Role; pageCounts: PageCounts; dmCount: number; onlyMePages: number }> {
  return request("GET", `/api/campaigns/${encodeURIComponent(id)}`, undefined, previewHeaders(as), signal);
}

/** The live socket's question's answer: its status, and the code and the cap its body named, if any. */
export type LiveAnswer = { status: number; error: ApiErrorCode | null; cap: string | null };

/**
 * The live socket's question (docs/design/m5-coediting.md, section 5.1): a
 * plain GET of the socket's route, which a browser sends with no Origin,
 * and which answers `204` when an upgrade would pass the server's checks
 * now, or the code that refuses it. It never carries the preview's header,
 * even while the tab previews, since the server refuses that before it
 * checks anything. Throws `ApiError` "network" when no answer came.
 */
export async function askLive(campaignId: string, signal?: AbortSignal): Promise<LiveAnswer> {
  let res: Response;
  try {
    res = await fetch(livePath(campaignId), { method: "GET", headers: { accept: "application/json" }, mode: "same-origin", credentials: "same-origin", cache: "no-store", ...(signal ? { signal } : {}) });
  } catch {
    throw new ApiError(0, "network", null);
  }
  if (res.ok) return { status: res.status, error: null, cap: null };
  const err = await toApiError(res);
  if (err.code === "network") throw err;
  return { status: err.status, error: err.code ?? null, cap: typeof err.detail.cap === "string" ? err.detail.cap : null };
}

/** A DM's new name for an open campaign. An archived one answers `409 campaign_archived`. */
export async function renameCampaign(session: string, id: string, name: string): Promise<Campaign> {
  return (await request<{ campaign: Campaign }>("POST", `/api/campaigns/${encodeURIComponent(id)}/name`, { name }, bound(session))).campaign;
}

/** Makes the campaign read only for everyone until a DM reopens it. */
export async function archiveCampaign(session: string, id: string): Promise<Campaign> {
  return (await request<{ campaign: Campaign }>("POST", `/api/campaigns/${encodeURIComponent(id)}/archive`, {}, bound(session))).campaign;
}

export async function reopenCampaign(session: string, id: string): Promise<Campaign> {
  return (await request<{ campaign: Campaign }>("POST", `/api/campaigns/${encodeURIComponent(id)}/reopen`, {}, bound(session))).campaign;
}

/** Deletes the campaign for everyone once `name` is its name as typed, else `400 name_mismatch`. */
export function deleteCampaign(session: string, id: string, name: string): Promise<void> {
  return request("DELETE", `/api/campaigns/${encodeURIComponent(id)}`, { name }, bound(session));
}

/** The campaign's members, DMs first, then by name. Every member reads them. */
export async function listMembers(campaignId: string): Promise<CampaignMember[]> {
  return (await getMembers(campaignId)).members;
}

/**
 * The campaign's members, and for a DM the seats members who left or were
 * removed still hold (docs/design/m3-pages.md, section 5.11), empty for
 * anyone else.
 */
export async function getMembers(campaignId: string): Promise<MembersAnswer> {
  const answer = await request<{ members: CampaignMember[]; heldSeats?: MembersAnswer["heldSeats"] }>("GET", `/api/campaigns/${encodeURIComponent(campaignId)}/members`);
  return { members: answer.members, heldSeats: answer.heldSeats ?? [] };
}

/**
 * Members' **Delete now**: a DM frees a held seat at once, and the next
 * purge deletes that account's only-me pages here (D-261202-30). It
 * answers the same whatever happened, a seat already freed included.
 */
export function freeHeldSeat(session: string, campaignId: string, departureId: string): Promise<void> {
  return request("DELETE", `/api/campaigns/${encodeURIComponent(campaignId)}/held-seats/${encodeURIComponent(departureId)}`, undefined, bound(session));
}

/** A DM changes a member's role, their own included. The member as they now are. */
export async function changeMemberRole(session: string, campaignId: string, accountId: string, role: Role): Promise<CampaignMember> {
  return (await request<{ member: CampaignMember }>("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/members/${encodeURIComponent(accountId)}/role`, { role }, bound(session))).member;
}

/** A DM removes another member, and with `endSharedInvites` ends every shared invite that still works. */
export function removeMember(session: string, campaignId: string, accountId: string, endSharedInvites: boolean): Promise<void> {
  return request("DELETE", `/api/campaigns/${encodeURIComponent(campaignId)}/members/${encodeURIComponent(accountId)}`, { endSharedInvites }, bound(session));
}

/**
 * Leaves the campaign. The last DM names the member who runs it next, and
 * `deletePrivatePages`, Leave's box, frees the seat at once, so the next
 * purge deletes the leaver's only-me pages here (section 5.11).
 */
export function leaveCampaign(session: string, campaignId: string, handTo?: string, deletePrivatePages = false): Promise<void> {
  return request("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/leave`, { ...(handTo === undefined ? {} : { handTo }), ...(deletePrivatePages ? { deletePrivatePages: true } : {}) }, bound(session));
}

/** A DM's list of the campaign's invites that still work, with no link or code. */
export async function listInvites(campaignId: string): Promise<CampaignInvite[]> {
  return (await request<{ invites: CampaignInvite[] }>("GET", `/api/campaigns/${encodeURIComponent(campaignId)}/invites`)).invites;
}

/** A new invite, with its link and code, which this answer alone carries. */
export function makeInvite(session: string, campaignId: string, body: NewInviteInput): Promise<MadeInvite> {
  return request("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/invites`, body, bound(session));
}

/** A fresh code for a Player or Viewer invite, which voids its old one. */
export function replaceInviteCode(session: string, campaignId: string, inviteId: string): Promise<{ invite: CampaignInvite; code: string }> {
  return request("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/invites/${encodeURIComponent(inviteId)}/code`, {}, bound(session));
}

/** Sends an invite for one person by email, made when the server sends it. The answer is the same whether or not the address has an account. */
export function sendInviteByEmail(session: string, campaignId: string, body: InviteByEmailInput): Promise<void> {
  return request("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/invites/email`, body, bound(session));
}

export function revokeInvite(session: string, campaignId: string, inviteId: string): Promise<void> {
  return request("DELETE", `/api/campaigns/${encodeURIComponent(campaignId)}/invites/${encodeURIComponent(inviteId)}`, undefined, bound(session));
}

/** What an invite is, before joining with it. One that does not work answers `410 invite_gone`, whatever the reason. */
export function checkInvite(body: InvitePreviewInput): Promise<InvitePreview> {
  return request("POST", "/api/campaign-invites/check", body);
}

/** Joins the campaign the invite's preview showed, with the invite's own role. */
export function joinCampaign(session: string, body: JoinCampaignInput): Promise<{ campaignId: string; role: Role }> {
  return request("POST", "/api/campaign-invites/join", body, bound(session));
}

/**
 * A page answer as every screen and the device's copies hold it: its
 * readable secrets spliced into its public body at their indexes, so `body`
 * is the one document its reader reads or a DM edits, secret nodes and all
 * (docs/design/m4-audiences.md, section 5.9). This is the one place a page
 * answer becomes that document, so the editor, the read-only body, the
 * page store's compare of bodies and each copy see the same one, and a
 * save sends it back whole. `secrets` stays beside it, for each secret's
 * audience by its ID.
 */
export function asDocument(page: Page): Page {
  return { ...page, body: spliceDocument(page.body, page.secrets ?? []) };
}

/** A type's list, or without one the campaign's, `limit` pages at a time or else 100, by name or last change, after the last page shown. */
export function listPages(session: string, campaignId: string, { type, sort, after, limit }: { type?: PageType | undefined; sort: PageSort; after?: string | undefined; limit?: number | undefined }, as: string | null = null): Promise<{ pages: PageListRow[]; after: string | null }> {
  const query = new URLSearchParams({ ...(type === undefined ? {} : { type }), sort, ...(after === undefined ? {} : { after }), ...(limit === undefined ? {} : { limit: String(limit) }) });
  return request("GET", `/api/campaigns/${encodeURIComponent(campaignId)}/pages?${query.toString()}`, undefined, { ...bound(session), ...previewHeaders(as) });
}

/** A new page of the writer's audience, with an empty body. */
export async function createPage(session: string, campaignId: string, body: NewPageInput): Promise<Page> {
  return asDocument((await request<{ page: Page }>("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/pages`, body, bound(session))).page);
}

/** **Duplicate**: a copy of a page its writer writes, of their narrowest audience (docs/design/m4-audiences.md, section 5.6). */
export async function duplicatePage(session: string, campaignId: string, pageId: string): Promise<Page> {
  return asDocument((await request<{ page: Page }>("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/pages/${encodeURIComponent(pageId)}/duplicate`, {}, bound(session))).page);
}

/**
 * One page as this account may read it. One it cannot read answers
 * `404 not_found`, as a missing one does. With `shown`, for a page that
 * shows already or one the sender of kept copies reads, the answer has
 * `ANSWER_MS`. A page's first read waits as long as it takes, so it opens
 * on a slow line too. `signal` ends one that is waited for no more.
 */
export async function getPage(session: string, campaignId: string, pageId: string, as: string | null = null, shown = false, signal?: AbortSignal): Promise<Page> {
  const read = (ends?: AbortSignal) => request<{ page: Page }>("GET", `/api/campaigns/${encodeURIComponent(campaignId)}/pages/${encodeURIComponent(pageId)}`, undefined, { ...bound(session), ...previewHeaders(as) }, ends);
  return asDocument((await (shown ? inTime(read, signal) : read(signal))).page);
}

/** A writer's change to the title, Other names or fields, which answers the properties and the link map. */
export function setPageProperties(session: string, campaignId: string, pageId: string, body: PropertiesInput, signal?: AbortSignal): Promise<{ properties: PageProperties; links: LinkMap; labels?: Record<string, string> }> {
  return inTime((late) => request("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/pages/${encodeURIComponent(pageId)}/properties`, body, bound(session), late), signal);
}

/**
 * A page's cover (docs/design/m4b-covers.md, section 5.1): set, moved or
 * described, or removed with null, answered with the cover as the page
 * answer carries it and the page's `updatedAt`. `sawAlias` says whether
 * the screen showed an alias, which decides the face the write is for,
 * sent only when it did, since the server reads none as none
 * (docs/design/m4-audiences.md, section 5.10, B3-FABLE-17).
 */
export function setPageCover(session: string, campaignId: string, pageId: string, cover: { image: string; x: number; y: number; description: string } | null, sawAlias: boolean): Promise<CoverAnswer> {
  return inTime((late) => request("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/pages/${encodeURIComponent(pageId)}/cover`, sawAlias ? { cover, sawAlias } : { cover }, bound(session), late));
}

/** **Change type**, which answers the fields it dropped beside the properties. */
export function changePageType(session: string, campaignId: string, pageId: string, type: PageType): Promise<{ properties: PageProperties; links: LinkMap; labels?: Record<string, string>; dropped: string[] }> {
  return inTime((late) => request("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/pages/${encodeURIComponent(pageId)}/type`, { type }, bound(session), late));
}

/**
 * A body save (docs/design/m3-pages.md, section 5.5), which answers the
 * body's new revision and the page's link map. An answer that is not JSON
 * throws as it is, not as an ApiError, so autosave can tell it from a
 * refusal and send the save again.
 */
export function savePageBody(session: string, campaignId: string, pageId: string, body: SaveBodyInput, signal?: AbortSignal): Promise<SaveBodyAnswer> {
  return inTime((late) => request("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/pages/${encodeURIComponent(pageId)}/body`, body, bound(session), late), signal);
}

/**
 * An image's upload for a page (docs/design/m4b-images.md, sections 4 and
 * 5.2): the picture's bytes as the browser prepared them, sent as they
 * are with their type, which the server never trusts, answered with the
 * image's facts. A request that ends with no answer, as when the
 * connection drops or `signal` aborts it, throws as `network`.
 */
export function uploadImage(session: string, campaignId: string, pageId: string, picture: Blob, signal?: AbortSignal): Promise<ImageFacts> {
  return counted(() => sentImage(session, campaignId, pageId, picture, signal));
}

async function sentImage(session: string, campaignId: string, pageId: string, picture: Blob, signal: AbortSignal | undefined): Promise<ImageFacts> {
  let res: Response;
  try {
    res = await fetch(`/api/campaigns/${encodeURIComponent(campaignId)}/pages/${encodeURIComponent(pageId)}/images`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": picture.type, ...bound(session) },
      body: picture,
      mode: "same-origin",
      credentials: "same-origin",
      ...(signal ? { signal } : {}),
    });
  } catch {
    throw new ApiError(0, "network", null);
  }
  if (!res.ok) throw await toApiError(res);
  return ((await res.json()) as ImageAnswer).image;
}

/**
 * An image added from its address for a page (docs/design/m4b-images.md,
 * section 5.5): the server fetches it through its egress proxy and answers
 * as an upload does. The address goes in the body, so it never reaches a
 * proxy's log. A request that ends with no answer throws as `network`.
 */
export async function fetchImage(session: string, campaignId: string, pageId: string, url: string, signal?: AbortSignal): Promise<ImageFacts> {
  const body: ImageFetchBody = { url };
  return (await request<ImageAnswer>("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/pages/${encodeURIComponent(pageId)}/images/fetch`, body, bound(session), signal)).image;
}

/**
 * The readable pages whose names start with the text typed after `@` or
 * `[[`, or into a pages field (docs/design/m3-pages.md, section 5.7), at
 * most 8, in the body so the text never reaches a proxy's log. `signal`
 * cancels an ask a newer letter replaced.
 */
export function matchPages(session: string, campaignId: string, body: MatchInput, signal?: AbortSignal, as: string | null = null): Promise<MatchAnswer> {
  return request<MatchAnswer>("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/pages/match`, body, { ...bound(session), ...previewHeaders(as) }, signal);
}

/** A page as a hover card shows it, read from the page as this account may read it (section 5.8). A page in the trash answers `404`. */
export async function getPreview(session: string, campaignId: string, pageId: string, as: string | null = null): Promise<PagePreview> {
  return (await request<{ preview: PagePreview }>("GET", `/api/campaigns/${encodeURIComponent(campaignId)}/pages/${encodeURIComponent(pageId)}/preview`, undefined, { ...bound(session), ...previewHeaders(as) })).preview;
}

/** The readable pages that link here, with the sentence around each link (section 5.8). */
export function getLinkedFrom(session: string, campaignId: string, pageId: string, as: string | null = null): Promise<LinkedFromAnswer> {
  return request("GET", `/api/campaigns/${encodeURIComponent(campaignId)}/pages/${encodeURIComponent(pageId)}/linked-from`, undefined, { ...bound(session), ...previewHeaders(as) });
}

/** **Delete page**: moves a page to the trash, where it stays 30 days (section 5.10). A page already there answers the same. */
export function trashPage(session: string, campaignId: string, pageId: string): Promise<void> {
  return request("DELETE", `/api/campaigns/${encodeURIComponent(campaignId)}/pages/${encodeURIComponent(pageId)}`, undefined, bound(session));
}

/** **Restore**, which brings a page back from the trash with its links. A page already out of it answers the same. */
export async function restorePage(session: string, campaignId: string, pageId: string): Promise<Page> {
  return asDocument((await request<{ page: Page }>("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/pages/${encodeURIComponent(pageId)}/restore`, {}, bound(session))).page);
}

/** The trashed pages this account can read, newest first (section 5.10). */
export async function listTrash(session: string, campaignId: string): Promise<TrashRow[]> {
  return (await request<{ pages: TrashRow[] }>("GET", `/api/campaigns/${encodeURIComponent(campaignId)}/trash`, undefined, bound(session))).pages;
}

/** **Delete now**: deletes a trashed page for good, and links to it become plain text. A page out of the trash answers `409 not_in_trash`. */
export function deletePageForGood(session: string, campaignId: string, pageId: string): Promise<void> {
  return request("DELETE", `/api/campaigns/${encodeURIComponent(campaignId)}/trash/${encodeURIComponent(pageId)}`, undefined, bound(session));
}

/**
 * Shares a page with the party or chosen Players, hides it again, or undoes
 * either (docs/design/m4-audiences.md, section 5.2), which answers the
 * page's audience as its DM now reads it. The same audience twice changes
 * nothing.
 */
export async function changeAudience(session: string, campaignId: string, pageId: string, body: AudienceInput): Promise<AudienceAnswer["audience"]> {
  return (await inTime((late) => request<AudienceAnswer>("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/pages/${encodeURIComponent(pageId)}/audience`, body, bound(session), late))).audience;
}

/** A page's changes of audience, newest first, and whether the campaign's history ever lost one to its trim, for its DMs (section 5.5, B4-FABLE-20). */
export async function getPageHistory(session: string, campaignId: string, pageId: string): Promise<HistoryAnswer> {
  return request<HistoryAnswer>("GET", `/api/campaigns/${encodeURIComponent(campaignId)}/pages/${encodeURIComponent(pageId)}/history`, undefined, bound(session));
}

/** **Who knows what**'s list of members: each Player of the campaign, for its DMs (docs/design/m4-audiences.md, section 5.5). */
export async function listKnowsMembers(session: string, campaignId: string): Promise<KnowsMembersAnswer["members"]> {
  return (await request<KnowsMembersAnswer>("GET", `/api/campaigns/${encodeURIComponent(campaignId)}/who-knows-what`, undefined, bound(session))).members;
}

/** What a Player, or the party, reads now and no longer reads, 100 entries at a time after the last one's page ID. */
export async function listWhoKnows(session: string, campaignId: string, member: string, after?: string): Promise<KnowsEntriesAnswer> {
  const query = new URLSearchParams({ member });
  if (after !== undefined) query.set("after", after);
  return request<KnowsEntriesAnswer>("GET", `/api/campaigns/${encodeURIComponent(campaignId)}/who-knows-what?${query}`, undefined, bound(session));
}
