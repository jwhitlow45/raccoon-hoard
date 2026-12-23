import assert from "node:assert/strict";
import { describe, test } from "node:test";
import fc from "fast-check";
import { RELOAD_WAIT_MS, ReloadGate, type GateView, type ReloadHolder, type Settled } from "./reloadGate.ts";
import { FakeClock } from "./testing.ts";

/**
 * The reload after `4005` (docs/design/m5-coediting.md, section 5.1,
 * D-261223-107, review round 1's ASTRA-01): frozen first, every holder
 * safe before the reload, the page given back after 10 seconds, a form's
 * text holding the reload unfrozen, lost text offered a reload and never
 * made one, and the mark by version.
 */

/** Lets every answer, timer callback and continuation that is ready run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
}

type Log = Array<"freeze" | "thaw" | "reload">;

function harness(opts: { mark?: string | null; keepsMarks?: boolean } = {}) {
  const clock = new FakeClock();
  const log: Log = [];
  let mark: string | null = opts.mark ?? null;
  let frozen = false;
  const gate = new ReloadGate({
    freeze(on) {
      frozen = on;
      log.push(on ? "freeze" : "thaw");
    },
    reload: () => log.push("reload"),
    readMark: () => mark,
    writeMark(version) {
      if (opts.keepsMarks === false) return false;
      mark = version;
      return true;
    },
    schedule(run, ms) {
      const handle = clock.setTimeout(run, ms);
      return () => clock.clearTimeout(handle);
    },
    version: "1",
  });
  return {
    gate,
    log,
    clock,
    mark: () => mark,
    frozen: () => frozen,
    async advance(ms: number) {
      await flush();
      clock.advance(ms);
      await flush();
    },
  };
}

/** A holder whose settle answers when the test says, with the answer it gives. */
function heldAnswer(): { holder: ReloadHolder; asked: () => number; answer: (s: Settled) => void } {
  const waiting: Array<(s: Settled) => void> = [];
  let asked = 0;
  return {
    holder: {
      settle: () => {
        asked++;
        return new Promise<Settled>((resolve) => waiting.push(resolve));
      },
    },
    asked: () => asked,
    answer: (s) => {
      for (const resolve of waiting.splice(0)) resolve(s);
    },
  };
}

describe("the reload gate", () => {
  test("freezes the page, asks every holder, and reloads once each is safe, keeping the version's mark", async () => {
    const h = harness();
    const a = heldAnswer();
    const b = heldAnswer();
    h.gate.hold(a.holder);
    h.gate.hold(b.holder);
    h.gate.start();
    await h.advance(0);
    assert.deepEqual(h.log, ["freeze"]);
    assert.equal(a.asked(), 1);
    a.answer("safe");
    await h.advance(0);
    assert.deepEqual(h.log, ["freeze"], "one holder still out");
    b.answer("safe");
    await h.advance(0);
    assert.deepEqual(h.log, ["freeze", "reload"], "frozen still as it reloads");
    assert.equal(h.mark(), "1");
  });

  test("with nothing held it reloads at once", async () => {
    const h = harness();
    h.gate.start();
    await h.advance(0);
    assert.deepEqual(h.log, ["freeze", "reload"]);
  });

  test("a holder still saving after 10 seconds gets the page back, and the next save tries again", async () => {
    const h = harness();
    const a = heldAnswer();
    h.gate.hold(a.holder);
    h.gate.start();
    await h.advance(0);
    assert.equal(a.asked(), 1);
    await h.advance(RELOAD_WAIT_MS - 1);
    assert.equal(h.frozen(), true);
    await h.advance(1);
    assert.equal(h.frozen(), false, "the page takes typing again");
    assert.deepEqual(h.gate.view(), { phase: "saving" });
    a.answer("safe");
    await h.advance(0);
    assert.equal(h.log.includes("reload"), false, "a late answer reloads nothing");
    h.gate.changed();
    await h.advance(0);
    a.answer("safe");
    await h.advance(0);
    assert.deepEqual(h.log, ["freeze", "thaw", "freeze", "reload"]);
  });

  test("an answer of waiting gives the page back at once", async () => {
    const h = harness();
    const a = heldAnswer();
    h.gate.hold(a.holder);
    h.gate.start();
    await h.advance(0);
    a.answer("waiting");
    await h.advance(0);
    assert.deepEqual(h.log, ["freeze", "thaw"]);
    assert.deepEqual(h.gate.view(), { phase: "saving" });
  });

  test("a form's text holds the reload with nothing frozen, until it is cleared", async () => {
    const h = harness();
    let typed = true;
    h.gate.hold({ holds: () => typed });
    h.gate.start();
    await h.advance(RELOAD_WAIT_MS * 2);
    assert.deepEqual(h.log, [], "never frozen, never reloaded");
    assert.deepEqual(h.gate.view(), { phase: "typing" });
    typed = false;
    h.gate.changed();
    await h.advance(0);
    assert.deepEqual(h.log, ["freeze", "reload"]);
  });

  test("a form with text that leaves the page lets the reload go on", async () => {
    const h = harness();
    const stop = h.gate.hold({ holds: () => true });
    h.gate.start();
    await h.advance(0);
    assert.deepEqual(h.gate.view(), { phase: "typing" });
    stop();
    await h.advance(0);
    assert.deepEqual(h.log, ["freeze", "reload"]);
  });

  test("text that can be neither saved nor kept is named, with a reload offered and never made", async () => {
    const h = harness();
    const a = heldAnswer();
    const b = heldAnswer();
    h.gate.hold(a.holder);
    h.gate.hold(b.holder);
    h.gate.start();
    await h.advance(0);
    a.answer({ lost: "The Hidden Vault" });
    b.answer("safe");
    await h.advance(RELOAD_WAIT_MS * 2);
    assert.deepEqual(h.log, ["freeze", "thaw"]);
    assert.deepEqual(h.gate.view(), { phase: "lost", what: ["The Hidden Vault"] });
    h.gate.reloadNow();
    assert.deepEqual(h.log, ["freeze", "thaw", "reload"]);
    assert.equal(h.mark(), "1", "the reload chosen is marked too");
  });

  test("a holder whose settle fails is not safe, and gets the page back", async () => {
    const h = harness();
    h.gate.hold({ settle: () => Promise.reject(new Error("broken")) });
    h.gate.start();
    await h.advance(0);
    assert.deepEqual(h.log, ["freeze", "thaw"]);
    assert.deepEqual(h.gate.view(), { phase: "saving" });
  });

  test("a form that takes text during an attempt holds the next one, unfrozen", async () => {
    const h = harness();
    const a = heldAnswer();
    let typed = false;
    h.gate.hold(a.holder);
    h.gate.hold({ holds: () => typed });
    h.gate.start();
    await h.advance(0);
    typed = true;
    h.gate.changed();
    a.answer("safe");
    await h.advance(0);
    assert.deepEqual(h.log, ["freeze", "thaw"]);
    assert.deepEqual(h.gate.view(), { phase: "typing" });
  });

  test("a mark for this version, left by the reload before, offers a reload and makes none", async () => {
    const h = harness({ mark: "1" });
    h.gate.start();
    h.gate.changed();
    await h.advance(RELOAD_WAIT_MS);
    assert.deepEqual(h.log, []);
    assert.deepEqual(h.gate.view(), { phase: "again" });
  });

  test("a mark for another version is no loop", async () => {
    const h = harness({ mark: "0" });
    h.gate.start();
    await h.advance(0);
    assert.deepEqual(h.log, ["freeze", "reload"]);
    assert.equal(h.mark(), "1");
  });

  test("a tab that can keep no mark offers the reload rather than risk a loop", async () => {
    const h = harness({ keepsMarks: false });
    h.gate.start();
    await h.advance(0);
    assert.deepEqual(h.log, ["freeze", "thaw"]);
    assert.deepEqual(h.gate.view(), { phase: "again" });
  });

  test("a welcome clears the mark, so a later update reloads again", async () => {
    const h = harness({ mark: "1" });
    h.gate.welcomed();
    assert.equal(h.mark(), null);
    h.gate.start();
    await h.advance(0);
    assert.deepEqual(h.log, ["freeze", "reload"]);
  });

  test("a holder that comes during an attempt is asked before any reload", async () => {
    const h = harness();
    const a = heldAnswer();
    h.gate.hold(a.holder);
    h.gate.start();
    await h.advance(0);
    const late = heldAnswer();
    h.gate.hold(late.holder);
    a.answer("safe");
    await h.advance(0);
    assert.equal(h.log.includes("reload"), false, "the newcomer was not asked");
    assert.equal(late.asked(), 1, "the next attempt asks it");
    a.answer("safe");
    late.answer("safe");
    await h.advance(0);
    assert.deepEqual(h.log, ["freeze", "thaw", "freeze", "reload"]);
  });

  test("before 4005 nothing happens, whatever the holders do", async () => {
    const h = harness();
    const stop = h.gate.hold({ holds: () => true });
    h.gate.changed();
    stop();
    await h.advance(RELOAD_WAIT_MS);
    assert.deepEqual(h.log, []);
    assert.deepEqual(h.gate.view(), { phase: "idle" });
  });
});

/**
 * Random orders of holders coming and going, their answers in any order
 * and at any time, forms typing and clearing, changes and time passing,
 * with these invariants after every step:
 *
 * - **one reload**: the gate reloads at most once,
 * - **safe reload**: it reloads only while frozen, with no form holding
 *   text, and with every holder registered then having answered `safe`
 *   to a question asked after the last freeze,
 * - **given back**: the page is never frozen longer than 10 seconds at a
 *   time, and never while the banner says a form must act, text is lost
 *   or a reload is offered,
 * - **no loop**: with this version's mark at the start, or no mark kept,
 *   it never reloads,
 * - **it ends**: once every holder answers `safe` at once and no form
 *   holds text, a change reloads, unless no loop forbids it.
 */
const Step = fc.oneof(
  fc.record({ k: fc.constant("hold" as const) }),
  fc.record({ k: fc.constant("unhold" as const), i: fc.nat() }),
  fc.record({ k: fc.constant("answer" as const), i: fc.nat(), with: fc.constantFrom<Settled>("safe", "waiting", { lost: "A page" }) }),
  fc.record({ k: fc.constant("type" as const), on: fc.boolean() }),
  fc.record({ k: fc.constant("changed" as const) }),
  fc.record({ k: fc.constant("time" as const), ms: fc.integer({ min: 0, max: 15_000 }) }),
);

/** A holder the test answers by hand: `lastSafeAt` is when the last question it answered `safe` was asked. */
type Probe = { holder: ReloadHolder; pending: Array<{ resolve: (s: Settled) => void; at: number }>; lastSafeAt: number | null; gone: boolean };

test("random holders, answers, forms, changes and time keep the reload safe, single and never stuck", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(Step, { maxLength: 40 }), fc.constantFrom<"none" | "mine" | "unkept">("none", "none", "mine", "unkept"), async (steps, marking) => {
      const h = harness({ mark: marking === "mine" ? "1" : null, keepsMarks: marking !== "unkept" });
      const probes: Probe[] = [];
      let typing = false;
      let frozenSince: number | null = null;
      let lastFreezeAt = -1;
      let reloads = 0;
      let seen = 0;
      const views: GateView[] = [];
      h.gate.subscribe(() => views.push(h.gate.view()));
      h.gate.hold({ holds: () => typing });

      const add = () => {
        const probe: Probe = {
          gone: false,
          lastSafeAt: null,
          pending: [],
          holder: {
            settle: () =>
              new Promise<Settled>((resolve) => {
                const at = h.clock.now();
                probe.pending.push({
                  at,
                  resolve: (s) => {
                    if (s === "safe") probe.lastSafeAt = at;
                    resolve(s);
                  },
                });
              }),
          },
        };
        probes.push(probe);
        const stop = h.gate.hold(probe.holder);
        return () => {
          probe.gone = true;
          stop();
        };
      };
      const stops: Array<() => void> = [add()];
      h.gate.start();

      const check = () => {
        for (; seen < h.log.length; seen++) {
          const event = h.log[seen];
          if (event === "freeze") {
            frozenSince = h.clock.now();
            lastFreezeAt = h.clock.now();
          } else if (event === "thaw") frozenSince = null;
          else {
            reloads++;
            assert.ok(frozenSince !== null, "safe reload: frozen as it reloads");
            assert.equal(typing, false, "safe reload: no form holds text");
            for (const p of probes) if (!p.gone) assert.ok(p.lastSafeAt !== null && p.lastSafeAt >= lastFreezeAt, "safe reload: every holder answered safe since the freeze");
          }
        }
        assert.ok(reloads <= 1, "one reload");
        if (marking !== "none") assert.equal(reloads, 0, "no loop");
        if (frozenSince !== null && reloads === 0) {
          assert.ok(h.clock.now() - frozenSince <= RELOAD_WAIT_MS, "given back within 10 seconds");
          assert.ok(!["typing", "lost", "again"].includes(h.gate.view().phase), "never frozen while the banner asks the person");
        }
      };

      for (const step of steps) {
        if (reloads > 0) break;
        switch (step.k) {
          case "hold":
            stops.push(add());
            break;
          case "unhold": {
            const stop = stops[step.i % Math.max(1, stops.length)];
            stop?.();
            break;
          }
          case "answer": {
            const live = probes.filter((p) => p.pending.length > 0);
            const p = live[step.i % Math.max(1, live.length)];
            p?.pending.shift()?.resolve(step.with);
            break;
          }
          case "type":
            typing = step.on;
            h.gate.changed();
            break;
          case "changed":
            h.gate.changed();
            break;
          case "time":
            await h.advance(step.ms);
            break;
        }
        await h.advance(0);
        check();
      }

      if (reloads > 0) return;
      // It ends: forms cleared, every holder answers safe to whatever it is asked, and a change comes.
      typing = false;
      for (const p of probes) {
        p.holder.settle = () => {
          p.lastSafeAt = h.clock.now();
          return Promise.resolve("safe");
        };
        for (const q of p.pending.splice(0)) q.resolve("safe");
      }
      await h.advance(RELOAD_WAIT_MS + 1);
      h.gate.changed();
      await h.advance(0);
      await h.advance(0);
      check();
      if (marking === "none") assert.equal(reloads, 1, "it ends: a change reloads once every holder is safe");
    }),
    { numRuns: 300 },
  );
});
