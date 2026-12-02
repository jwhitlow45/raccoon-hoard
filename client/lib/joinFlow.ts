import type { InvitePreview } from "#shared/campaigns.ts";
import { parseInviteCode } from "#shared/inviteCode.ts";
import { ApiError } from "./api.ts";
import { checkRefusal, checkSend, type CheckRefusal } from "./challenge.ts";
import type { LinkSecret } from "./linkFragment.ts";

/**
 * The Join page's choices (docs/design/m2-campaigns.md, section 5.3, and
 * its As built for commit 5), kept apart from the page so they can be
 * tested without a browser, as lib/challenge.ts is for the check.
 *
 * The page acts for one invite at a time, its source: a link's secret or
 * a code typed. A link opened in the tab becomes the source and retires a
 * code the tab held, and a code typed retires a link. A source that no
 * longer works is dropped, so nothing checks it again, and **Enter another
 * code** drops the source and shows the form.
 *
 * Each request is numbered, and only the answer to the one request out
 * counts: an answer to an earlier request, or one that comes before the
 * page has taken in a link the tab just opened, is late and changes
 * nothing, no secret dropped, no view, no words and no navigation.
 *
 * Cloudflare's check, past the server's count of refused codes, guards
 * codes alone, so a link's request never waits on it.
 *
 * Each step returns the page's next state and what the page must do, in
 * order, so the page holds no rule of its own.
 */

export type JoinSource = { kind: "link"; link: LinkSecret } | { kind: "code"; code: string };

/** What the page shows: the code form, a check under way, the preview, a link that no longer works, or a link whose check failed for another reason, with **Try again**. */
export type JoinView =
  | { status: "form" }
  | { status: "checking"; source: JoinSource }
  | { status: "preview"; source: JoinSource; preview: InvitePreview }
  | { status: "gone"; source: JoinSource }
  | { status: "failed"; source: JoinSource };

export type JoinFlow = {
  view: JoinView;
  /** The `opened` number of the link the page took in, while the tab still holds it for the page. */
  link: number | null;
  /** The number of the one request whose answer counts, or null when none is out. */
  awaiting: number | null;
  /** The requests sent so far, so each has its own number. */
  sent: number;
  /** Set once the server asks for Cloudflare's check for a code, and kept: past the count, every code asks. */
  challenged: boolean;
  /** A press that waits for the check's token, sent once it arrives. */
  pending: "check" | "join" | null;
};

export type JoinRequest = { n: number; what: "check" | "join"; source: JoinSource; campaignId: string | null; turnstileToken?: string };

/** An answer: the preview, the campaign joined, or the refusal. */
export type JoinAnswer = { preview: InvitePreview } | { joined: string } | { error: unknown };

/** Where Cloudflare's check is on the page. */
export type CheckState = { required: boolean; token: string | null; failed: boolean };

export type JoinEffect =
  | { kind: "send"; request: JoinRequest }
  /** The code the tab keeps through a sign-in, or none. */
  | { kind: "holdCode"; code: string | null }
  /** The tab drops its link, if it is still the one with this `opened` number. */
  | { kind: "forgetLink"; opened: number }
  /** "That code doesn't work.", under the field. */
  | { kind: "codeGone" }
  /** The check can give no token. */
  | { kind: "unavailable" }
  /** The server asks for the check, or refused its token. */
  | { kind: "challenge"; refusal: CheckRefusal }
  /** The code goes back in the field, so the form can send it again. */
  | { kind: "restoreCode"; code: string }
  /** The campaign has no room for another member. */
  | { kind: "full"; err: ApiError }
  /** Any other refusal, whose words and side effects are the page's. */
  | { kind: "refused"; err: unknown }
  | { kind: "joined"; campaignId: string };

export type JoinStep = { flow: JoinFlow; effects: JoinEffect[] };

const NOTHING: JoinFlow = { view: { status: "form" }, link: null, awaiting: null, sent: 0, challenged: false, pending: null };

function unchanged(flow: JoinFlow): JoinStep {
  return { flow, effects: [] };
}

function send(flow: JoinFlow, view: JoinView, request: Omit<JoinRequest, "n">): JoinStep {
  const n = flow.sent + 1;
  const { turnstileToken, ...rest } = request;
  return { flow: { ...flow, view, awaiting: n, sent: n, pending: null }, effects: [{ kind: "send", request: { n, ...rest, ...(turnstileToken ? { turnstileToken } : {}) } }] };
}

function check(flow: JoinFlow, source: JoinSource, turnstileToken?: string): JoinStep {
  return send(flow, { status: "checking", source }, { what: "check", source, campaignId: null, turnstileToken });
}

/** The tab drops what it holds for the page: the code and the link. */
function retire(flow: JoinFlow): JoinStep {
  return { flow: { ...flow, link: null }, effects: [{ kind: "holdCode", code: null }, ...(flow.link !== null ? [{ kind: "forgetLink", opened: flow.link } as const] : [])] };
}

function then(first: JoinStep, next: (flow: JoinFlow) => JoinStep): JoinStep {
  const second = next(first.flow);
  return { flow: second.flow, effects: [...first.effects, ...second.effects] };
}

/** The page as it opens: a link the tab holds, else a code it held through a sign-in, else the form. */
export function startJoin(link: LinkSecret | null, heldCode: string | null): JoinStep {
  if (link) return openLink(NOTHING, link);
  if (heldCode !== null) return check(NOTHING, { kind: "code", code: heldCode });
  return unchanged(NOTHING);
}

/** A link the tab holds, opened now or while the page shows: the source from now on, checked at once. */
export function openLink(flow: JoinFlow, link: LinkSecret): JoinStep {
  if (flow.link === link.opened) return unchanged(flow);
  return then(retire(flow), (retired) => check({ ...retired, link: link.opened }, { kind: "link", link }));
}

/** **Continue** with the code typed, which becomes the source in place of any held before. */
export function pressCheck(flow: JoinFlow, typed: string, turnstile: CheckState): JoinStep {
  if (flow.awaiting !== null) return unchanged(flow);
  const code = parseInviteCode(typed);
  if (code === null) return { flow: { ...flow, pending: null }, effects: [{ kind: "codeGone" }] };
  const action = checkSend(flow.challenged, turnstile);
  if (action.kind === "wait") return unchanged({ ...flow, pending: "check" });
  if (action.kind === "unavailable") return { flow: { ...flow, pending: null }, effects: [{ kind: "unavailable" }] };
  return then(retire(flow), (retired) => check(retired, { kind: "code", code }, action.turnstileToken));
}

/** **Join campaign** on the preview. */
export function pressJoin(flow: JoinFlow, turnstile: CheckState): JoinStep {
  if (flow.view.status !== "preview" || flow.awaiting !== null) return unchanged(flow);
  const { source, preview } = flow.view;
  const action = checkSend(flow.challenged && source.kind === "code", turnstile);
  if (action.kind === "wait") return unchanged({ ...flow, pending: "join" });
  if (action.kind === "unavailable") return { flow: { ...flow, pending: null }, effects: [{ kind: "unavailable" }] };
  return send(flow, flow.view, { what: "join", source, campaignId: preview.campaign.id, turnstileToken: action.turnstileToken });
}

/** **Try again** on a link whose check failed for a reason other than the invite. */
export function pressRetry(flow: JoinFlow): JoinStep {
  if (flow.view.status !== "failed" || flow.awaiting !== null) return unchanged(flow);
  return check(flow, flow.view.source);
}

/** **Enter another code** on the preview: the source goes, and the form shows. */
export function anotherCode(flow: JoinFlow): JoinStep {
  return then(retire(flow), (retired) => unchanged({ ...retired, view: { status: "form" }, awaiting: null, pending: null }));
}

/** The page is left by any way but **Sign in to join**, which comes back to it, or **Sign up to join**, which uses the invite itself: the source goes. */
export function leaveJoin(flow: JoinFlow): JoinStep {
  return retire(flow);
}

/** Whether the page shows Cloudflare's check for `what`, which only a code's request carries. */
export function checkShown(flow: JoinFlow, what: "check" | "join"): boolean {
  return flow.challenged && (what === "check" || (flow.view.status === "preview" && flow.view.source.kind === "code"));
}

/** A press that waited for the check, sent once the token arrives or the check fails, or null while it still waits. */
export function resumePending(flow: JoinFlow, typed: string, turnstile: CheckState): JoinStep | null {
  if (flow.pending === null || flow.awaiting !== null) return null;
  if (checkSend(checkShown(flow, flow.pending), turnstile).kind === "wait") return null;
  return flow.pending === "check" ? pressCheck(flow, typed, turnstile) : pressJoin(flow, turnstile);
}

/**
 * Request `n`'s answer. `linkNow` is the `opened` number of the link the
 * tab holds now, which differs from the page's while a link opened since
 * waits to be taken in.
 */
export function answerJoin(flow: JoinFlow, n: number, got: JoinAnswer, linkNow: number | null): JoinStep {
  const view = flow.view;
  if (n !== flow.awaiting || linkNow !== flow.link || (view.status !== "checking" && view.status !== "preview")) return unchanged(flow);
  const source = view.source;
  const what = view.status === "checking" ? "check" : "join";
  const done: JoinFlow = { ...flow, awaiting: null };
  if ("preview" in got) return { flow: { ...done, view: { status: "preview", source, preview: got.preview } }, effects: [{ kind: "holdCode", code: source.kind === "code" ? source.code : null }] };
  if ("joined" in got) return then(retire(done), (retired) => ({ flow: retired, effects: [{ kind: "joined", campaignId: got.joined }] }));
  const err = got.error;
  if (err instanceof ApiError && err.code === "invite_gone") {
    return then(retire(done), (retired) =>
      source.kind === "link" ? unchanged({ ...retired, view: { status: "gone", source } }) : { flow: { ...retired, view: { status: "form" } }, effects: [{ kind: "codeGone" }] },
    );
  }
  const refusal = source.kind === "code" ? checkRefusal(err) : null;
  if (source.kind === "code" && refusal) {
    const asked: JoinFlow = { ...done, challenged: true, pending: refusal.resend ? what : null };
    if (what === "join") return { flow: asked, effects: [{ kind: "challenge", refusal }] };
    return then(retire({ ...asked, view: { status: "form" } }), (retired) => ({ flow: retired, effects: [{ kind: "restoreCode", code: source.code }, { kind: "challenge", refusal }] }));
  }
  if (what === "join") return { flow: done, effects: [err instanceof ApiError && err.code === "campaign_full" ? { kind: "full", err } : { kind: "refused", err }] };
  // A check refused for another reason: a link offers **Try again**, and a code goes back in the field.
  if (source.kind === "link") return { flow: { ...done, view: { status: "failed", source } }, effects: [{ kind: "refused", err }] };
  return then(retire({ ...done, view: { status: "form" } }), (retired) => ({ flow: retired, effects: [{ kind: "restoreCode", code: source.code }, { kind: "refused", err }] }));
}
