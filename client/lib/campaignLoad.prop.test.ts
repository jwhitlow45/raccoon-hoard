import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { answered, asked, type Answer, type LoadState, type Membership } from "./campaignLoad.ts";

/*
 * The campaign shell's asks and answers in every order
 * (docs/design/m2-campaigns.md, section 5.5): random moves between two
 * campaigns, each asking again, and answers that arrive late, out of
 * order, as a campaign, a 404 or a failure. The named invariants:
 *
 * - **Never older**: an answer to a request older than one already shown
 *   changes nothing, so a slow answer from before a removal never shows
 *   the campaign again after its 404.
 * - **Own campaign**: what shows is always the campaign the page is on, and
 *   from a request made since the page last moved to it.
 * - **Newest wins**: once every answer is in, the page shows the newest
 *   request's answer, or, when that was a failure, the campaign it showed.
 */

const CAMPAIGNS = ["0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b", "9b2c4d6e-8f01-4a23-b456-789abcdef012"] as const;

type Event = { kind: "ask"; campaign: 0 | 1 } | { kind: "answer"; pick: number; outcome: "ok" | "gone" | "error" };

const event: fc.Arbitrary<Event> = fc.oneof(
  fc.record({ kind: fc.constant("ask" as const), campaign: fc.constantFrom(0 as const, 1 as const) }),
  fc.record({ kind: fc.constant("answer" as const), pick: fc.nat(), outcome: fc.constantFrom("ok" as const, "gone" as const, "error" as const) }),
);

/** The membership request `n` for `id` answers with, its number in the name, so the test can tell answers apart. */
function membership(id: string, n: number): Membership {
  return { campaign: { id, name: `answer ${n}`, createdAt: "2026-12-01T00:00:00.000Z", archived: false, memberCount: 1 }, role: "dm" };
}

function answerOf(outcome: "ok" | "gone" | "error", id: string, n: number): Answer {
  return outcome === "ok" ? { ok: membership(id, n) } : outcome === "gone" ? { gone: true } : { error: new Error(`failure ${n}`) };
}

test("the shell's campaign keeps the newest answer, for its own campaign, whatever order answers arrive in", () => {
  holds(
    fc.property(fc.array(event, { minLength: 1, maxLength: 40 }), fc.array(fc.constantFrom("ok" as const, "gone" as const, "error" as const), { minLength: 40, maxLength: 40 }), (events, endings) => {
      let state: LoadState | null = null;
      const pending: Array<{ id: string; n: number }> = [];
      // The first request made since the page last moved to its campaign.
      let since = 0;
      const outcomes = new Map<number, "ok" | "gone" | "error">();

      const deliver = (index: number, outcome: "ok" | "gone" | "error") => {
        const [req] = pending.splice(index, 1);
        if (!req || !state) return;
        outcomes.set(req.n, outcome);
        const before: LoadState = state;
        state = answered(before, req.id, req.n, answerOf(outcome, req.id, req.n));
        if (state !== before) {
          // Never older.
          assert.ok(req.n > before.shown, `answer ${req.n} after ${before.shown} was shown`);
          assert.equal(req.id, before.id, "an answer for another campaign changed the page");
        }
        assert.ok(state.shown >= before.shown, "what shows never goes back to an older answer");
      };

      for (const e of events) {
        if (e.kind === "ask") {
          const id = CAMPAIGNS[e.campaign];
          const moved = state?.id !== id;
          const next = asked(state, id);
          state = next.state;
          pending.push({ id, n: next.n });
          if (moved) {
            since = next.n;
            assert.equal(state.view.status, "loading", "another campaign starts from loading");
          }
        } else if (pending.length > 0) {
          deliver(e.pick % pending.length, e.outcome);
        }
        // Own campaign.
        if (state?.view.status === "ready") {
          assert.equal(state.view.membership.campaign.id, state.id);
          assert.ok(Number(state.view.membership.campaign.name.split(" ")[1]) >= since, "a campaign from before the page moved to it");
        }
      }

      // Every answer arrives, in order, so the newest request's is last.
      let i = 0;
      while (pending.length > 0) deliver(0, endings[i++ % endings.length]!);
      if (!state) return;
      const final: LoadState = state;
      const newest = final.asked;
      const ending = outcomes.get(newest);
      if (ending === "ok") assert.deepEqual(final.view, { status: "ready", membership: membership(final.id, newest) });
      else if (ending === "gone") assert.deepEqual(final.view, { status: "gone" });
      else if (ending === "error") {
        // A failure keeps what showed, and shows itself only when nothing did.
        assert.ok(final.view.status === "ready" || final.view.status === "failed", final.view.status);
        assert.equal(final.shown, newest);
      }
    }),
    3_000,
  );
});

test("a failure keeps a campaign already shown, while a 404 drops it at once", () => {
  const id = CAMPAIGNS[0];
  let { state, n } = asked(null, id);
  state = answered(state, id, n, { ok: membership(id, n) });
  const again = asked(state, id);
  const kept = answered(again.state, id, again.n, { error: new Error("lost connection") });
  assert.deepEqual(kept.view, { status: "ready", membership: membership(id, n) });
  const last = asked(kept, id);
  assert.deepEqual(answered(last.state, id, last.n, { gone: true }).view, { status: "gone" });
  const first = asked(null, id);
  assert.equal(answered(first.state, id, first.n, { error: new Error("lost connection") }).view.status, "failed");
});
