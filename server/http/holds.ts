/**
 * The route catalog's holds (docs/design/m5-coediting.md, sections 4 and
 * 5.9, D-261222-146): every route that changes data, every method but GET
 * and HEAD, declares here the widest hold its request might need on the
 * campaign's executor, and whether that hold may narrow access, which
 * keeps it from expiring and lets it use a reserve. A route takes its hold
 * through `Holds.run()` (server/live/holds.ts), which refuses one wider
 * than declared, and may take a narrower one or none when its request
 * needs less. A route that needs none says why. server/http/routes.itest.ts
 * fails a changing route the app registers that is not here, and an entry
 * whose route is gone.
 *
 * - **page**: the sockets on one page are rechecked once the write is done.
 * - **campaign**: every socket of the campaign, its membership read again.
 * - **campaigns**: each of an account's campaigns, taken in ascending ID.
 */
export type HoldDeclaration = { hold: "page" | "campaign" | "campaigns"; narrows: boolean } | { hold: "none"; why: string };

const ACCOUNT = "the account's own record, which no page's access reads";
const SESSIONS = "a session's end, which closes its sockets after its commit with no hold (D-261222-14)";
const SIGN_IN = "signing in or up, before any campaign is read. A sign-in that replaces a planted session or one past the 50 an account keeps ends it, which closes its sockets after commit with no hold, and a sign-up from an invite joins a campaign, which widens access only";
const EMAIL = "an email link's own state, and the sessions a password reset or a confirmed email change ends, which close their sockets after commit with no hold";
const INVITES = "an invite, which changes no member's access until it is redeemed";
const NEW_PAGE = "a new page, which no socket has open";
const NOT_LIVE = "a page's properties, cover or images, which an open page shows from its next read (the `facts` message of Appendix A comes with the documents, section 13's item 3)";

export const ROUTE_HOLDS: ReadonlyMap<string, HoldDeclaration> = new Map<string, HoldDeclaration>([
  ["POST /api/account/name", { hold: "none", why: ACCOUNT }],
  ["POST /api/account/password", { hold: "none", why: `${ACCOUNT}. A change ends the other sessions, which close their sockets after commit with no hold` }],
  ["POST /api/account/email", { hold: "none", why: `${ACCOUNT}. A change ends the other sessions, which close their sockets after commit with no hold` }],
  ["POST /api/account/look", { hold: "none", why: `${ACCOUNT}: its colors and type size` }],
  ["DELETE /api/account/sso", { hold: "none", why: `${ACCOUNT}: its link to the sign-in provider. The other sessions it ends close their sockets after commit with no hold` }],
  // A departure from each campaign, storing nothing early, then its sockets close 4001.
  ["DELETE /api/account", { hold: "campaigns", narrows: true }],
  ["DELETE /api/session", { hold: "none", why: SESSIONS }],
  ["DELETE /api/sessions/:id", { hold: "none", why: SESSIONS }],
  ["POST /api/sessions/sign-out-others", { hold: "none", why: SESSIONS }],
  ["POST /api/sign-in", { hold: "none", why: SIGN_IN }],
  ["POST /api/sign-up", { hold: "none", why: SIGN_IN }],
  ["POST /api/sign-up/finish", { hold: "none", why: SIGN_IN }],
  ["POST /api/sign-up/invite", { hold: "none", why: SIGN_IN }],
  ["POST /api/sign-up-invites/check", { hold: "none", why: SIGN_IN }],
  ["POST /api/sso/start", { hold: "none", why: SIGN_IN }],
  ["POST /api/sso/answer", { hold: "none", why: SIGN_IN }],
  ["POST /api/sso/finish", { hold: "none", why: SIGN_IN }],
  ["POST /api/email-links/check", { hold: "none", why: EMAIL }],
  ["POST /api/password/reset", { hold: "none", why: EMAIL }],
  ["POST /api/password/forgot", { hold: "none", why: EMAIL }],
  ["POST /api/email/confirm", { hold: "none", why: EMAIL }],
  ["POST /api/email/confirm/send", { hold: "none", why: EMAIL }],
  ["POST /api/campaigns", { hold: "none", why: "a new campaign, which no socket is in" }],
  ["POST /api/campaigns/:id/name", { hold: "none", why: "the campaign's name, which no page's access reads" }],
  ["POST /api/campaigns/:id/archive", { hold: "campaign", narrows: true }],
  ["POST /api/campaigns/:id/reopen", { hold: "campaign", narrows: false }],
  ["DELETE /api/campaigns/:id", { hold: "campaign", narrows: true }],
  ["POST /api/campaigns/:id/members/:accountId/role", { hold: "campaign", narrows: true }],
  ["DELETE /api/campaigns/:id/members/:accountId", { hold: "campaign", narrows: true }],
  ["POST /api/campaigns/:id/leave", { hold: "campaign", narrows: true }],
  [
    "DELETE /api/campaigns/:id/held-seats/:departureId",
    { hold: "none", why: "marks a departure's seat freed and takes nobody's access: an only-me page is never shared, and the purge holds the campaign when the pages go" },
  ],
  ["POST /api/campaigns/:id/invites", { hold: "none", why: INVITES }],
  ["POST /api/campaigns/:id/invites/email", { hold: "none", why: INVITES }],
  ["POST /api/campaigns/:id/invites/:inviteId/code", { hold: "none", why: INVITES }],
  ["DELETE /api/campaigns/:id/invites/:inviteId", { hold: "none", why: INVITES }],
  ["POST /api/campaign-invites/check", { hold: "none", why: INVITES }],
  ["POST /api/campaign-invites/join", { hold: "none", why: "a join, which widens the access of an account that has no socket in the campaign yet" }],
  ["POST /api/campaigns/:id/pages", { hold: "none", why: NEW_PAGE }],
  ["POST /api/campaigns/:id/pages/:pageId/duplicate", { hold: "none", why: `${NEW_PAGE}, read from stored JSON until milestone 5a's third commit reads a loaded room` }],
  ["POST /api/campaigns/:id/pages/match", { hold: "none", why: "a read of matching titles, sent as a POST for its body" }],
  // The save holds its page while a room or a socket holds it (section 6, rule 3), and always when it deletes a secret,
  // which narrows (D-261225-11), each after the save's own short read of W on the page, so one who may not write it
  // takes no hold.
  ["POST /api/campaigns/:id/pages/:pageId/body", { hold: "page", narrows: true }],
  // A write that hides a name takes the campaign (section 5.7). Any other takes none.
  ["POST /api/campaigns/:id/pages/:pageId/properties", { hold: "campaign", narrows: true }],
  ["POST /api/campaigns/:id/pages/:pageId/cover", { hold: "none", why: NOT_LIVE }],
  ["POST /api/campaigns/:id/pages/:pageId/type", { hold: "none", why: "Change type, which takes the page's row as today, so it waits for a store or a store for it (section 6, rule 4)" }],
  ["DELETE /api/campaigns/:id/pages/:pageId", { hold: "page", narrows: true }],
  ["POST /api/campaigns/:id/pages/:pageId/restore", { hold: "page", narrows: false }],
  ["DELETE /api/campaigns/:id/trash/:pageId", { hold: "page", narrows: true }],
  ["POST /api/campaigns/:id/pages/:pageId/audience", { hold: "page", narrows: true }],
  ["POST /api/campaigns/:id/pages/:pageId/images", { hold: "none", why: NOT_LIVE }],
  ["POST /api/campaigns/:id/pages/:pageId/images/fetch", { hold: "none", why: NOT_LIVE }],
]);
