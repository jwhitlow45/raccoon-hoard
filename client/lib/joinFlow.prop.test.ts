import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import type { InvitePreview } from "#shared/campaigns.ts";
import { holds } from "#core/testing/property.ts";
import { ApiError } from "./api.ts";
import { anotherCode, answerJoin, leaveJoin, openLink, pressCheck, pressJoin, pressRetry, resumePending, startJoin, type CheckState, type JoinAnswer, type JoinFlow, type JoinRequest, type JoinSource, type JoinStep } from "./joinFlow.ts";
import type { LinkSecret } from "./linkFragment.ts";

/*
 * The Join page's sources, requests and answers in every order
 * (docs/design/m2-campaigns.md, section 5.3, and its As built for commit
 * 5): links opened into the tab, taken in by the page at once or a moment
 * later, codes typed, **Join campaign**, **Try again**, **Enter another
 * code**, leaving by Sign in and coming back or leaving any other way,
 * Cloudflare's check asked for and solved or failing, and answers that
 * arrive late and out of order. The tab's memory is modeled as the page
 * changes it: the link lib/linkFragment.ts holds and the code held through
 * a sign-in. The named invariants:
 *
 * - **Active source only**: whatever the tab holds is the source the page
 *   shows, and the request the page waits on is for that source.
 * - **Late changes nothing**: an answer to any request but the one out, or
 *   one that comes before the page has taken in a link just opened, leaves
 *   the page and the tab as they were.
 * - **Links never wait**: a link's request carries no token and never
 *   waits for one.
 * - **Dead stays dead**: a source that no longer works is never checked
 *   again unless the person types it again.
 */

const CODES = ["K7QH2MXA4F", "ABCDABCDAB", "no code"] as const;
const PREVIEW: InvitePreview = { campaign: { id: "0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b", name: "Lanterns of Vel" }, role: "player", invitedBy: "Bree", expiresAt: "2026-12-08T12:00:00.000Z", member: null };

type Outcome = "ok" | "gone" | "required" | "failed" | "unavailable" | "full" | "network";

type Event =
  | { kind: "capture" }
  | { kind: "takeIn" }
  | { kind: "type"; code: number }
  | { kind: "join" }
  | { kind: "retry" }
  | { kind: "another" }
  | { kind: "token" }
  | { kind: "checkFails" }
  | { kind: "answer"; pick: number; outcome: Outcome }
  | { kind: "leave"; signingIn: boolean }
  | { kind: "come back" };

const event: fc.Arbitrary<Event> = fc.oneof(
  { arbitrary: fc.constant({ kind: "capture" as const }), weight: 2 },
  { arbitrary: fc.constant({ kind: "takeIn" as const }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constant("type" as const), code: fc.nat({ max: CODES.length - 1 }) }), weight: 3 },
  { arbitrary: fc.constant({ kind: "join" as const }), weight: 3 },
  { arbitrary: fc.constant({ kind: "retry" as const }), weight: 1 },
  { arbitrary: fc.constant({ kind: "another" as const }), weight: 1 },
  { arbitrary: fc.constant({ kind: "token" as const }), weight: 2 },
  { arbitrary: fc.constant({ kind: "checkFails" as const }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("answer" as const), pick: fc.nat(), outcome: fc.constantFrom<Outcome>("ok", "gone", "required", "failed", "unavailable", "full", "network") }), weight: 6 },
  { arbitrary: fc.record({ kind: fc.constant("leave" as const), signingIn: fc.boolean() }), weight: 1 },
  { arbitrary: fc.constant({ kind: "come back" as const }), weight: 1 },
);

function answerOf(what: "check" | "join", outcome: Outcome): JoinAnswer {
  switch (outcome) {
    case "ok":
      return what === "check" ? { preview: PREVIEW } : { joined: PREVIEW.campaign.id };
    case "gone":
      return { error: new ApiError(410, "invite_gone", null) };
    case "required":
      return { error: new ApiError(400, "turnstile_required", null) };
    case "failed":
      return { error: new ApiError(400, "turnstile_failed", null) };
    case "unavailable":
      return { error: new ApiError(503, "turnstile_unavailable", null) };
    case "full":
      return what === "join" ? { error: new ApiError(409, "campaign_full", null, { max: 50 }) } : { error: new TypeError("offline") };
    case "network":
      return { error: new TypeError("offline") };
  }
}

function sourceOf(flow: JoinFlow): JoinSource | null {
  return flow.view.status === "form" ? null : flow.view.source;
}

function sameSource(a: JoinSource | null, b: JoinSource | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind === "link") return b.kind === "link" && a.link.opened === b.link.opened;
  return b.kind === "code" && a.code === b.code;
}

function key(source: JoinSource): string {
  return source.kind === "link" ? `link ${source.link.opened}` : `code ${source.code}`;
}

test("the Join page acts for one source at a time, whatever order links, codes, presses and answers come in", () => {
  holds(
    fc.property(fc.array(event, { minLength: 1, maxLength: 60 }), fc.boolean(), fc.boolean(), (events, siteKey, openedFromLink) => {
      // The tab.
      // Typed by cast, so the checker does not narrow them to null: the steps' callbacks change them.
      let store = null as LinkSecret | null;
      let heldCode = null as string | null;
      let opened = 0;
      // The page, while it is mounted, and the requests it waits on.
      let flow = null as JoinFlow | null;
      let out: JoinRequest[] = [];
      let typed = "";
      let turnstile: CheckState = { required: siteKey, token: null, failed: false };
      const dead = new Set<string>();

      const run = (step: JoinStep, asked: boolean) => {
        flow = step.flow;
        for (const effect of step.effects) {
          switch (effect.kind) {
            case "send": {
              const { request } = effect;
              if (request.source.kind === "link") assert.equal(request.turnstileToken, undefined, "links never wait: a link's request carries no token");
              if (request.what === "check" && !(asked && request.source.kind === "code")) assert.ok(!dead.has(key(request.source)), `dead stays dead: ${key(request.source)} checked again`);
              out.push(request);
              break;
            }
            case "holdCode":
              heldCode = effect.code;
              break;
            case "forgetLink":
              if (store?.opened === effect.opened) store = null;
              break;
            case "restoreCode":
              typed ||= effect.code;
              break;
            default:
              break;
          }
        }
      };

      const leave = (signingIn: boolean) => {
        if (flow === null) return;
        if (!signingIn) run(leaveJoin(flow), false);
        flow = null;
        out = [];
      };

      // The page opens on the form, as **Enter invite code** opens it, or on a link it was opened from.
      if (openedFromLink) store = { kind: "campaign_invite", token: `token ${opened + 1}`, opened: ++opened };
      run(startJoin(store, heldCode), false);

      for (const e of events) {
        switch (e.kind) {
          case "capture":
            store = { kind: "campaign_invite", token: `token ${opened + 1}`, opened: ++opened };
            break;
          case "takeIn":
            if (flow && store) run(openLink(flow, store), false);
            break;
          case "type":
            // The form shows on its own, under a dead link, and under a link whose check failed.
            if (!flow || (flow.view.status !== "form" && flow.view.status !== "gone" && flow.view.status !== "failed")) break;
            typed = CODES[e.code] ?? "";
            run(pressCheck(flow, typed, turnstile), true);
            break;
          case "join":
            if (flow) {
              const before: JoinFlow = flow;
              run(pressJoin(before, turnstile), false);
              if (before.view.status === "preview" && before.view.source.kind === "link") assert.notEqual(flow!.pending, "join", "links never wait: Join campaign on a link waits for no token");
            }
            break;
          case "retry":
            if (flow) run(pressRetry(flow), false);
            break;
          case "another":
            if (flow?.view.status === "preview") {
              run(anotherCode(flow), false);
              typed = "";
              assert.equal(flow!.pending, null, "a source change clears a waiting press");
            }
            break;
          case "token":
          case "checkFails":
            if (!turnstile.required) break;
            turnstile = e.kind === "token" ? { ...turnstile, token: "token from the check" } : { ...turnstile, failed: true };
            if (flow) {
              const resumed = resumePending(flow, typed, turnstile);
              if (resumed) run(resumed, flow.pending === "check");
            }
            break;
          case "answer": {
            if (!flow || out.length === 0) break;
            const [request] = out.splice(e.pick % out.length, 1);
            const before: JoinFlow = flow;
            const storeBefore = store;
            const heldBefore = heldCode;
            const late = request!.n !== before.awaiting || (store?.opened ?? null) !== before.link;
            const got = answerOf(request!.what, e.outcome);
            const step = answerJoin(before, request!.n, got, store?.opened ?? null);
            if (late) {
              assert.equal(step.flow, before, "late changes nothing: the page");
              assert.deepEqual(step.effects, [], "late changes nothing: no secret dropped, no words, no navigation");
            }
            if (step.effects.some((effect) => effect.kind === "joined")) assert.ok(request!.what === "join" && sameSource(request!.source, sourceOf(before)), "active source only: a join opens the campaign of the invite on show");
            run(step, false);
            if (late) {
              assert.equal(store, storeBefore);
              assert.equal(heldCode, heldBefore);
            } else if (e.outcome === "gone") dead.add(key(request!.source));
            else if (e.outcome === "ok") dead.delete(key(request!.source));
            // A token works once, so the page draws a fresh check after any answer to a request that carried one.
            if (request!.turnstileToken) turnstile = { ...turnstile, token: null, failed: false };
            if (!late && "joined" in got) leave(false);
            break;
          }
          case "leave":
            // Sign in to join and Sign up to join show on the preview alone.
            leave(e.signingIn && flow?.view.status === "preview");
            break;
          case "come back":
            if (flow === null) {
              turnstile = { required: siteKey, token: null, failed: false };
              out = [];
              run(startJoin(store, heldCode), false);
            }
            break;
        }

        if (flow === null) continue;
        const shown = sourceOf(flow);
        // A link just opened waits to be taken in, which the page does at its next render, and until then every answer is late.
        if ((store?.opened ?? null) !== flow.link) continue;
        if (store !== null) assert.ok(sameSource(shown, { kind: "link", link: store }), `active source only: the tab holds link ${store.opened}, the page shows ${shown ? key(shown) : "the form"}`);
        if (heldCode !== null) assert.ok(sameSource(shown, { kind: "code", code: heldCode }), `active source only: the tab holds code ${heldCode}, the page shows ${shown ? key(shown) : "the form"}`);
        if (flow.awaiting !== null) {
          const waited = out.find((request) => request.n === flow!.awaiting);
          assert.ok(waited, "the request the page waits on is out");
          assert.ok(sameSource(waited.source, shown), "active source only: the page waits on a request for the source it shows");
        }
        if (flow.pending === "join") assert.ok(flow.view.status === "preview" && flow.view.source.kind === "code", "links never wait: only a code's join waits for the check");
      }
    }),
    1_000,
  );
});

/** A link the tab holds, as main.tsx takes it out of the address. */
function link(opened: number): LinkSecret {
  return { kind: "campaign_invite", token: `token ${opened}`, opened };
}

const NO_CHECK: CheckState = { required: false, token: null, failed: false };

function requestOf(step: JoinStep): JoinRequest {
  const sent = step.effects.find((effect) => effect.kind === "send");
  assert.ok(sent?.kind === "send", "a request was sent");
  return sent.request;
}

test("a code typed after a dead link is the one kept through Sign in, and the dead link is not checked again", () => {
  let step = startJoin(link(1), null);
  step = answerJoin(step.flow, requestOf(step).n, { error: new ApiError(410, "invite_gone", null) }, 1);
  assert.equal(step.flow.view.status, "gone");
  assert.deepEqual(step.effects, [{ kind: "holdCode", code: null }, { kind: "forgetLink", opened: 1 }]);
  step = pressCheck(step.flow, "K7QH 2MXA 4F", NO_CHECK);
  step = answerJoin(step.flow, requestOf(step).n, { preview: PREVIEW }, null);
  assert.deepEqual(step.effects, [{ kind: "holdCode", code: "K7QH2MXA4F" }]);
  // Back from Sign in: the tab holds the code alone, which is checked again.
  const back = startJoin(null, "K7QH2MXA4F");
  assert.deepEqual(requestOf(back).source, { kind: "code", code: "K7QH2MXA4F" });
});

test("a link opened drops the code held through Sign in, and a code typed drops the link held", () => {
  let step = pressCheck(startJoin(null, null).flow, "K7QH2MXA4F", NO_CHECK);
  step = answerJoin(step.flow, requestOf(step).n, { preview: PREVIEW }, null);
  assert.deepEqual(openLink(step.flow, link(1)).effects.filter((effect) => effect.kind !== "send"), [{ kind: "holdCode", code: null }]);

  step = startJoin(link(2), null);
  step = answerJoin(step.flow, requestOf(step).n, { error: new TypeError("offline") }, 2);
  assert.equal(step.flow.view.status, "failed");
  const typed = pressCheck(step.flow, "K7QH2MXA4F", NO_CHECK);
  assert.deepEqual(typed.effects.filter((effect) => effect.kind !== "send"), [{ kind: "holdCode", code: null }, { kind: "forgetLink", opened: 2 }]);
  assert.equal(typed.flow.link, null);
});

test("a join's answer that comes after another link opened changes nothing, success or refusal", () => {
  let step = startJoin(link(1), null);
  step = answerJoin(step.flow, requestOf(step).n, { preview: PREVIEW }, 1);
  const joining = pressJoin(step.flow, NO_CHECK);
  const n = requestOf(joining).n;
  // Link 2 opens in the tab before the page has taken it in, and again after.
  assert.equal(answerJoin(joining.flow, n, { joined: PREVIEW.campaign.id }, 2).flow, joining.flow);
  assert.deepEqual(answerJoin(joining.flow, n, { joined: PREVIEW.campaign.id }, 2).effects, []);
  const taken = openLink(joining.flow, link(2));
  assert.deepEqual(answerJoin(taken.flow, n, { joined: PREVIEW.campaign.id }, 2).effects, []);
  assert.deepEqual(answerJoin(taken.flow, n, { error: new ApiError(410, "invite_gone", null) }, 2).effects, []);
  assert.equal(taken.flow.view.status, "checking");
});

test("after a code met the check, a link joins at once, with no token", () => {
  const challenged = { required: true, token: null, failed: false };
  let step = pressCheck(startJoin(null, null).flow, "K7QH2MXA4F", NO_CHECK);
  step = answerJoin(step.flow, requestOf(step).n, { error: new ApiError(400, "turnstile_required", null) }, null);
  assert.equal(step.flow.challenged, true);
  assert.equal(step.flow.pending, "check");
  step = openLink(step.flow, link(1));
  assert.equal(step.flow.pending, null, "the code's waiting press goes with it");
  step = answerJoin(step.flow, requestOf(step).n, { preview: PREVIEW }, 1);
  const joining = pressJoin(step.flow, challenged);
  assert.equal(requestOf(joining).turnstileToken, undefined);
  assert.equal(requestOf(joining).source.kind, "link");
});

test("Enter another code drops the source, and leaving any way but Sign in drops it too", () => {
  let step = startJoin(link(1), null);
  step = answerJoin(step.flow, requestOf(step).n, { preview: PREVIEW }, 1);
  const another = anotherCode(step.flow);
  assert.equal(another.flow.view.status, "form");
  assert.deepEqual(another.effects, [{ kind: "holdCode", code: null }, { kind: "forgetLink", opened: 1 }]);
  assert.deepEqual(leaveJoin(step.flow).effects, [{ kind: "holdCode", code: null }, { kind: "forgetLink", opened: 1 }]);
});
