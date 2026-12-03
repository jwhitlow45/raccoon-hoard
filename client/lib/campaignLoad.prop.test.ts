import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { answered, asked, type Answer, type LoadState, type Membership } from "./campaignLoad.ts";
import type { PageCounts } from "#shared/pages.ts";
import { PAGE_TYPE_KEYS } from "#shared/pageTypes.ts";

/*
 * The campaign shell's asks and answers in every order
 * (docs/design/m2-campaigns.md, section 5.5): random moves between two
 * campaigns, each asking again, a DM's changes to the campaign on screen,
 * each numbered as a request when it is sent, and answers that arrive
 * late, out of order, as a campaign, a 404 or a failure. A change's
 * refusal is never applied, so its number stays unanswered, as
 * `useCampaign()`'s `change` leaves it. The named invariants:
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

type Event = { kind: "ask"; campaign: 0 | 1 } | { kind: "change" } | { kind: "answer"; pick: number; outcome: "ok" | "gone" | "error" };

const event: fc.Arbitrary<Event> = fc.oneof(
  fc.record({ kind: fc.constant("ask" as const), campaign: fc.constantFrom(0 as const, 1 as const) }),
  fc.record({ kind: fc.constant("change" as const) }),
  fc.record({ kind: fc.constant("answer" as const), pick: fc.nat(), outcome: fc.constantFrom("ok" as const, "gone" as const, "error" as const) }),
);

/** The index's counts, which no step here changes. */
const NO_PAGES = Object.fromEntries(PAGE_TYPE_KEYS.map((t) => [t, 0])) as PageCounts;

/** The membership request `n` for `id` answers with, its number in the name, so the test can tell answers apart. */
function membership(id: string, n: number): Membership {
  return { campaign: { id, name: `answer ${n}`, createdAt: "2026-12-01T00:00:00.000Z", archived: false, memberCount: 1 }, role: "dm", pageCounts: NO_PAGES, dmCount: 1, onlyMePages: 0 };
}

function answerOf(outcome: "ok" | "gone" | "error", id: string, n: number): Answer {
  return outcome === "ok" ? { ok: membership(id, n) } : outcome === "gone" ? { gone: true } : { error: new Error(`failure ${n}`) };
}

test("the shell's campaign keeps the newest answer, for its own campaign, whatever order answers arrive in", () => {
  holds(
    fc.property(fc.array(event, { minLength: 1, maxLength: 40 }), fc.array(fc.constantFrom("ok" as const, "gone" as const, "error" as const), { minLength: 40, maxLength: 40 }), (events, endings) => {
      let state: LoadState | null = null;
      const pending: Array<{ id: string; n: number; change: boolean }> = [];
      // The first request made since the page last moved to its campaign.
      let since = 0;
      const outcomes = new Map<number, "ok" | "gone" | "error">();

      const deliver = (index: number, outcome: "ok" | "gone" | "error") => {
        const [req] = pending.splice(index, 1);
        if (!req || !state) return;
        // A change's refusal is the page's to word, and never reaches the shell's state.
        if (req.change && outcome === "error") return;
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
          pending.push({ id, n: next.n, change: false });
          if (moved) {
            since = next.n;
            assert.equal(state.view.status, "loading", "another campaign starts from loading");
          }
        } else if (e.kind === "change") {
          // Only a campaign on screen offers a change.
          if (state?.view.status !== "ready") continue;
          const before: LoadState = state;
          const next = asked(before, before.id);
          state = next.state;
          assert.deepEqual(state.view, before.view, "sending a change keeps what shows");
          pending.push({ id: before.id, n: next.n, change: true });
        } else if (pending.length > 0) {
          deliver(e.pick % pending.length, e.outcome);
        }
        // Own campaign.
        if (state?.view.status === "ready") {
          assert.equal(state.view.membership.campaign.id, state.id);
          assert.ok(Number(state.view.membership.campaign.name.split(" ")[1]) >= since, "a campaign from before the page moved to it");
        }
      }

      // Every answer arrives, in order, so the newest answered request's is last.
      let i = 0;
      while (pending.length > 0) deliver(0, endings[i++ % endings.length]!);
      if (!state) return;
      const final: LoadState = state;
      const newest = Math.max(0, ...[...outcomes.keys()].filter((n) => n >= since));
      if (newest === 0) return;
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

/*
 * A DM's changes against the campaign they change: each waits on the
 * campaign's lock, so the server runs it at some moment after it is sent,
 * and a read sent after it can run before it and answer first, with the
 * campaign from before it. The model numbers requests as `useCampaign()`
 * does, runs each request on the server once, at a random moment between
 * its sending and its answer, and, as `change` does once a change went
 * through, asks again. The invariant:
 *
 * - **The server's campaign**: once every answer is in, the page shows the
 *   campaign as the last change left it, whatever reads overtook it.
 */

type Turn = { kind: "ask" } | { kind: "change" } | { kind: "run"; pick: number } | { kind: "answer"; pick: number };

const turn: fc.Arbitrary<Turn> = fc.oneof(
  fc.record({ kind: fc.constant("ask" as const) }),
  fc.record({ kind: fc.constant("change" as const) }),
  fc.record({ kind: fc.constant("run" as const), pick: fc.nat() }),
  fc.record({ kind: fc.constant("answer" as const), pick: fc.nat() }),
);

/** The campaign as the server holds it after `changes` changes. */
function stored(id: string, changes: number): Membership {
  return { campaign: { id, name: `name ${changes}`, createdAt: "2026-12-01T00:00:00.000Z", archived: false, memberCount: 1 }, role: "dm", pageCounts: NO_PAGES, dmCount: 1, onlyMePages: 0 };
}

test("a DM's change shows once every answer is in, though a read that ran before it answers after it", () => {
  holds(
    fc.property(fc.array(turn, { minLength: 1, maxLength: 40 }), fc.array(fc.nat(), { minLength: 40, maxLength: 40 }), (turns, endings) => {
      const id = CAMPAIGNS[0];
      let changes = 0;
      // Requests out, with the server's campaign as each found it when it ran, a change's as it left it.
      const out: Array<{ n: number; change: boolean; ran: number | null }> = [];
      const first = asked(null, id);
      let state: LoadState = first.state;
      out.push({ n: first.n, change: false, ran: null });

      const send = (change: boolean) => {
        const next = asked(state, id);
        state = next.state;
        out.push({ n: next.n, change, ran: null });
      };
      const run = (req: { change: boolean; ran: number | null }) => {
        if (req.ran !== null) return;
        if (req.change) changes += 1;
        req.ran = changes;
      };
      const deliver = (index: number) => {
        const [req] = out.splice(index, 1);
        if (!req) return;
        run(req);
        state = answered(state, id, req.n, { ok: stored(id, req.ran!) });
        if (req.change) send(false);
      };

      for (const t of turns) {
        if (t.kind === "ask") send(false);
        // Only a campaign on screen offers a change.
        else if (t.kind === "change") {
          if (state.view.status === "ready") send(true);
        } else if (out.length > 0) {
          const index = t.pick % out.length;
          if (t.kind === "run") run(out[index]!);
          else deliver(index);
        }
      }
      let i = 0;
      while (out.length > 0) deliver(endings[i++ % endings.length]! % out.length);
      assert.deepEqual(state.view, { status: "ready", membership: stored(id, changes) });
    }),
    3_000,
  );
});

test("a read that runs while a rename waits on the lock and answers first gives way to the read the rename asks for after it", () => {
  const id = CAMPAIGNS[0];
  const before = stored(id, 0);
  const renamed = stored(id, 1);
  let { state, n } = asked(null, id);
  state = answered(state, id, n, { ok: before });
  const rename = asked(state, id);
  // The tab is shown again while the rename waits: the read runs at once and answers first.
  const read = asked(rename.state, id);
  state = answered(read.state, id, read.n, { ok: before });
  // The rename commits, and its answer is older than the one shown.
  state = answered(state, id, rename.n, { ok: renamed });
  assert.deepEqual(state.view, { status: "ready", membership: before });
  const again = asked(state, id);
  state = answered(again.state, id, again.n, { ok: renamed });
  assert.deepEqual(state.view, { status: "ready", membership: renamed });
});
