import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { FOCUS_MS, hideFromTop, HOVER_MS, KEEP_MS, placeBeside, placeTip, PRESS_MS, showOnTop, TipStage, TipTimer, tipMaxWidth, type Box, type TipClick, type TipEvent } from "./tooltip.ts";

/*
 * The formatting bar's tooltips (D-261207-1), on a fake clock and with
 * plain boxes for the DOM. The timer's tests are RaccoonVTT's
 * client/components/Tooltip.test.ts at commit 282963d130ec, and the
 * placement's add a phone's tip beside its button.
 */

/** Timers that run only when the test moves the clock. */
class FakeClock {
  t = 0;
  #seq = 0;
  readonly #timers = new Map<number, { at: number; run: () => void }>();

  set(run: () => void, ms: number): unknown {
    const id = ++this.#seq;
    this.#timers.set(id, { at: this.t + Math.max(0, ms), run });
    return id;
  }

  clear(handle: unknown): void {
    this.#timers.delete(handle as number);
  }

  get pending(): number {
    return this.#timers.size;
  }

  /** Runs every timer due within `ms`, in order, including ones those timers set. */
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      let next: [number, { at: number; run: () => void }] | null = null;
      for (const entry of this.#timers) if (entry[1].at <= end && (next === null || entry[1].at < next[1].at)) next = entry;
      if (next === null) break;
      this.#timers.delete(next[0]);
      this.t = next[1].at;
      next[1].run();
    }
    this.t = end;
  }
}

/** A small seeded generator, so a failing case prints a seed that fails the same way again. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (r: () => number, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const chance = (r: () => number, p: number) => r() < p;
const pick = <T>(r: () => number, list: readonly T[]): T => list[Math.floor(r() * list.length)] as T;

// Clicks as browsers send them: a finger's lift, Enter or Space (`detail` 0), a screen reader's (no pointer named), a mouse's, and Safari's, which names no pointer at all.
const FINGER: TipClick = { detail: 1, pointerType: "touch" };
const KEYBOARD: TipClick = { detail: 0, pointerType: "" };
const READER: TipClick = { detail: 1, pointerType: "" };
const MOUSE: TipClick = { detail: 1, pointerType: "mouse" };
const UNNAMED: TipClick = { detail: 1 };

function timer() {
  const clock = new FakeClock();
  const changes: boolean[] = [];
  const tip = new TipTimer(clock, (shown) => changes.push(shown));
  return { clock, tip, changes };
}

describe("when a bar button's name shows", () => {
  test("a mouse hover waits 500 ms, and a quick pass along the bar shows nothing", () => {
    const { clock, tip, changes } = timer();
    tip.send({ t: "enter", pointer: "mouse" });
    clock.advance(HOVER_MS - 1);
    tip.send({ t: "leave", pointer: "mouse" });
    clock.advance(2000);
    assert.deepEqual(changes, [], "passing over shows nothing");
    tip.send({ t: "enter", pointer: "mouse" });
    clock.advance(HOVER_MS);
    assert.equal(tip.shown, true);
    tip.send({ t: "leave", pointer: "mouse" });
    assert.equal(tip.shown, false, "leaving closes it at once");
  });

  test("keyboard focus shows it after 150 ms, and focus by a mouse or a finger never does", () => {
    const { clock, tip } = timer();
    tip.send({ t: "focus", visible: false });
    clock.advance(2000);
    assert.equal(tip.shown, false);
    tip.send({ t: "focus", visible: true });
    clock.advance(FOCUS_MS);
    assert.equal(tip.shown, true);
    tip.send({ t: "blur" });
    assert.equal(tip.shown, false);
  });

  test("a held finger shows it after 500 ms and keeps it 1.5 s after lifting, through the leave a lift sends. A tap shows nothing", () => {
    const { clock, tip, changes } = timer();
    // A touch's events in the order browsers send them (Pointer Events): enter, down, up, then leave at once.
    tip.send({ t: "enter", pointer: "touch" });
    tip.send({ t: "down", pointer: "touch" });
    clock.advance(100);
    tip.send({ t: "up" });
    tip.send({ t: "leave", pointer: "touch" });
    clock.advance(3000);
    assert.deepEqual(changes, [], "a tap is a tap");
    assert.equal(tip.takeClick(FINGER), false, "a tap's click reaches the button");
    tip.send({ t: "enter", pointer: "touch" });
    tip.send({ t: "down", pointer: "touch" });
    clock.advance(PRESS_MS);
    assert.equal(tip.shown, true);
    tip.send({ t: "up" });
    tip.send({ t: "leave", pointer: "touch" });
    clock.advance(KEEP_MS - 1);
    assert.equal(tip.shown, true, "still up to be read");
    clock.advance(1);
    assert.equal(tip.shown, false);
  });

  test("the click a long press's lift makes is the name's, once, and never a tap's or a cancelled press's", () => {
    const { clock, tip } = timer();
    tip.send({ t: "down", pointer: "touch" });
    clock.advance(PRESS_MS);
    tip.send({ t: "up" });
    assert.equal(tip.takeClick(FINGER), true, "the long press's click is swallowed");
    assert.equal(tip.takeClick(FINGER), false, "only that once");
    // A press the browser cancels for a scroll closes the name and keeps nothing for a later click.
    tip.send({ t: "down", pointer: "touch" });
    clock.advance(PRESS_MS);
    tip.send({ t: "cancel" });
    assert.equal(tip.shown, false);
    assert.equal(tip.takeClick(FINGER), false);
    // A long press whose click never came (Android's context menu) does not eat the next tap's.
    tip.send({ t: "down", pointer: "touch" });
    clock.advance(PRESS_MS);
    tip.send({ t: "up" });
    tip.send({ t: "down", pointer: "touch" });
    clock.advance(100);
    tip.send({ t: "up" });
    assert.equal(tip.takeClick(FINGER), false);
    // A mouse held as long is a click as usual.
    tip.send({ t: "enter", pointer: "mouse" });
    clock.advance(HOVER_MS);
    tip.send({ t: "down", pointer: "mouse" });
    clock.advance(PRESS_MS);
    tip.send({ t: "up" });
    assert.equal(tip.takeClick(FINGER), false);
  });

  test("a long press whose click never came takes no later click: a keyboard's or a reader's runs the button at once, and any once the name has gone", () => {
    const hold = () => {
      const t = timer();
      t.tip.send({ t: "enter", pointer: "touch" });
      t.tip.send({ t: "down", pointer: "touch" });
      t.clock.advance(PRESS_MS);
      t.tip.send({ t: "up" });
      t.tip.send({ t: "leave", pointer: "touch" });
      assert.equal(t.tip.shown, true);
      return t;
    };
    assert.equal(hold().tip.takeClick(KEYBOARD), false, "Enter or Space runs the button");
    assert.equal(hold().tip.takeClick({ detail: 0 }), false, "and so do they where the browser names no pointer");
    assert.equal(hold().tip.takeClick(READER), false, "a screen reader's click runs the button");
    assert.equal(hold().tip.takeClick(MOUSE), false, "a mouse's click runs the button");
    assert.equal(hold().tip.takeClick(UNNAMED), true, "where the browser names no pointer, the hold's lift is still taken");
    {
      const { clock, tip } = hold();
      clock.advance(KEEP_MS);
      assert.equal(tip.shown, false);
      assert.equal(tip.takeClick(UNNAMED), false, "once the name has gone, nothing is taken");
    }
    for (const e of [{ t: "key" }, { t: "blur" }, { t: "focus", visible: true }, { t: "escape" }, { t: "scroll" }] as TipEvent[]) {
      const { tip } = hold();
      tip.send(e);
      assert.equal(tip.takeClick(UNNAMED), false, `after ${e.t}, a click runs the button`);
    }
    {
      // A finger's own focus comes between its lift and its click, and is no reason to let the click through.
      const { tip } = hold();
      tip.send({ t: "focus", visible: false });
      assert.equal(tip.takeClick(FINGER), true);
    }
  });

  test("Escape, a scroll, a cancelled pointer and a mouse press close it", () => {
    for (const close of [{ t: "escape" }, { t: "scroll" }, { t: "cancel" }, { t: "down", pointer: "mouse" }] as TipEvent[]) {
      const { clock, tip } = timer();
      tip.send({ t: "enter", pointer: "mouse" });
      clock.advance(HOVER_MS);
      assert.equal(tip.shown, true);
      tip.send(close);
      assert.equal(tip.shown, false, close.t);
      clock.advance(5000);
      assert.equal(tip.shown, false, `${close.t} leaves nothing pending`);
    }
  });

  test("randomized: a click is taken only from a finger, a pen or an unnamed pointer, never Enter or Space, only while the name is up, and once a press", () => {
    let takes = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const { clock, tip } = timer();
      let takenThisPress = false;
      // A browser clicks only once no finger is down.
      let pressing = false;
      for (let step = 0; step < 80; step++) {
        if (!pressing && chance(r, 0.2)) {
          // A whole long press as a browser sends it, so lifts that showed the name come often.
          tip.send({ t: "down", pointer: "touch" });
          takenThisPress = false;
          clock.advance(PRESS_MS + int(r, 0, 300));
          tip.send({ t: "up" });
          tip.send({ t: "leave", pointer: "touch" });
        } else if (!pressing && chance(r, 0.4)) {
          const click = pick(r, [FINGER, KEYBOARD, READER, MOUSE, UNNAMED, { detail: 1, pointerType: "pen" }]);
          const shown = tip.shown;
          if (tip.takeClick(click)) {
            assert.notEqual(click.detail, 0, `seed ${seed}: never a keyboard's click`);
            assert.ok(click.pointerType === undefined || click.pointerType === "touch" || click.pointerType === "pen", `seed ${seed}: never a ${click.pointerType || "reader"}'s click`);
            assert.ok(shown, `seed ${seed}: only while the name is up`);
            assert.equal(takenThisPress, false, `seed ${seed}: once a press`);
            takenThisPress = true;
            takes++;
          }
        } else {
          const e: TipEvent = pick(r, [
            { t: "enter", pointer: pick(r, ["mouse", "touch"]) },
            { t: "leave", pointer: pick(r, ["mouse", "touch"]) },
            { t: "down", pointer: pick(r, ["mouse", "touch"]) },
            { t: "up" },
            { t: "cancel" },
            { t: "focus", visible: chance(r, 0.5) },
            { t: "blur" },
            { t: "key" },
            { t: "escape" },
            { t: "scroll" },
          ] satisfies TipEvent[]);
          tip.send(e);
          if (e.t === "down") takenThisPress = false;
          if (e.t === "down" || e.t === "up" || e.t === "cancel") pressing = e.t === "down" && e.pointer === "touch";
        }
        clock.advance(chance(r, 0.5) ? 0 : int(r, 0, 900));
      }
      tip.dispose();
    }
    assert.ok(takes > 50, `the run reaches a held lift's click often enough to mean something: ${takes}`);
  });

  test("randomized: it shows only a full delay after what armed it, with nothing closing it between, and one timer at most waits", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const { clock, tip } = timer();
      // The reference: when the newest arming event came and how long it asks, cleared by any event that closes.
      let armed: { at: number; ms: number } | null = null;
      let keepUntil: number | null = null;
      for (let step = 0; step < 60; step++) {
        const e: TipEvent = pick(r, [
          { t: "enter", pointer: pick(r, ["mouse", "touch", "pen"]) },
          { t: "leave", pointer: pick(r, ["mouse", "touch", "pen"]) },
          { t: "down", pointer: pick(r, ["mouse", "touch"]) },
          { t: "up" },
          { t: "cancel" },
          { t: "focus", visible: chance(r, 0.5) },
          { t: "blur" },
          { t: "key" },
          { t: "escape" },
          { t: "scroll" },
        ] satisfies TipEvent[]);
        const was = tip.shown;
        tip.send(e);
        if ((e.t === "enter" && e.pointer === "mouse") || (e.t === "down" && e.pointer === "touch")) {
          armed = { at: clock.t, ms: e.t === "enter" ? HOVER_MS : PRESS_MS };
          keepUntil = null;
        } else if (e.t === "focus") {
          if (e.visible) {
            armed = { at: clock.t, ms: FOCUS_MS };
            keepUntil = null;
          }
        } else if (e.t === "up") {
          armed = null;
          keepUntil = was ? clock.t + KEEP_MS : null;
        } else if ((e.t === "leave" && e.pointer !== "mouse") || e.t === "key") {
          // A finger's or pen's leave comes with its lift, and a key only stops a hold taking a click: neither changes what shows.
        } else if (e.t !== "enter") {
          armed = null;
          keepUntil = null;
          assert.equal(tip.shown, false, `seed ${seed}: ${e.t} closes it at once`);
        }
        assert.ok(clock.pending <= 1, `seed ${seed}: one timer at most`);
        const before = tip.shown;
        clock.advance(int(r, 0, 700));
        if (!before && tip.shown) assert.ok(armed && clock.t - armed.at >= armed.ms, `seed ${seed}: shown only a full delay after it was armed`);
        if (armed && clock.t - armed.at >= armed.ms) {
          assert.equal(tip.shown, true, `seed ${seed}: shown once its delay passed`);
          armed = null;
        }
        if (keepUntil !== null && clock.t >= keepUntil) {
          assert.equal(tip.shown, false, `seed ${seed}: a long press's name goes 1.5 s after the finger lifts`);
          keepUntil = null;
        }
      }
      tip.dispose();
      assert.equal(clock.pending, 0, `seed ${seed}: nothing waits once the button is gone`);
    }
  });
});

describe("one name at a time", () => {
  /** Tips of one bar on one clock, as the bar makes them. */
  function bar(count: number) {
    const clock = new FakeClock();
    const stage = new TipStage();
    return { clock, tips: Array.from({ length: count }, () => new TipTimer(clock, () => undefined, stage)) };
  }

  test("a long press on the next button 300 ms after the first closes the first's name as its own shows", () => {
    const { clock, tips } = bar(2);
    const [bold, italic] = tips as [TipTimer, TipTimer];
    bold.send({ t: "down", pointer: "touch" });
    clock.advance(PRESS_MS + 50);
    bold.send({ t: "up" });
    clock.advance(300);
    italic.send({ t: "down", pointer: "touch" });
    clock.advance(PRESS_MS - 1);
    assert.deepEqual([bold.shown, italic.shown], [true, false], "the first keeps its 1.5 s until the next shows");
    clock.advance(1);
    assert.deepEqual([bold.shown, italic.shown], [false, true]);
    italic.send({ t: "up" });
    clock.advance(KEEP_MS);
    assert.deepEqual([bold.shown, italic.shown], [false, false], "nothing waits to bring the first back");
  });

  test("a hover over another button closes the name keyboard focus showed, and a button that goes while its name shows leaves the bar free", () => {
    const { clock, tips } = bar(2);
    const [undo, redo] = tips as [TipTimer, TipTimer];
    undo.send({ t: "focus", visible: true });
    clock.advance(FOCUS_MS);
    redo.send({ t: "enter", pointer: "mouse" });
    clock.advance(HOVER_MS);
    assert.deepEqual([undo.shown, redo.shown], [false, true]);
    redo.dispose();
    undo.send({ t: "focus", visible: true });
    clock.advance(FOCUS_MS);
    assert.equal(undo.shown, true);
  });

  test("randomized: whatever reaches four buttons and when, at most one name shows", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const r = rng(seed);
      const { clock, tips } = bar(4);
      for (let step = 0; step < 80; step++) {
        const tip = pick(r, tips);
        tip.send(pick(r, [{ t: "enter", pointer: "mouse" }, { t: "leave", pointer: "mouse" }, { t: "down", pointer: "touch" }, { t: "up" }, { t: "focus", visible: true }, { t: "blur" }, { t: "scroll" }] satisfies TipEvent[]));
        clock.advance(int(r, 0, 800));
        assert.ok(tips.filter((t) => t.shown).length <= 1, `seed ${seed}: one name at most`);
      }
    }
  });
});

/** Whether two boxes overlap by more than a hair. */
function overlaps(a: Box, b: Box): boolean {
  return a.left < b.left + b.width - 0.5 && b.left < a.left + a.width - 0.5 && a.top < b.top + b.height - 0.5 && b.top < a.top + a.height - 0.5;
}

describe("where a name shows", () => {
  test("on a laptop, above its button with a 6 px gap where there is room, centered on it", () => {
    assert.deepEqual(placeTip({ top: 300, left: 400, width: 44, height: 44 }, { width: 60, height: 24 }, { width: 1280 }), { top: 270, left: 392 });
  });

  test("on a laptop, below its button where the window's top leaves no room, as under the stuck bar, and 8 px inside the window's sides", () => {
    assert.deepEqual(placeTip({ top: 5, left: 0, width: 44, height: 44 }, { width: 100, height: 24 }, { width: 1280 }), { top: 55, left: 8 });
    assert.deepEqual(placeTip({ top: 5, left: 1240, width: 44, height: 44 }, { width: 100, height: 24 }, { width: 1280 }).left, 1172);
  });

  test("on a phone, level with its button and beside it: to the right where it fits, else to the left", () => {
    assert.deepEqual(placeBeside({ top: 600, left: 10, width: 44, height: 44 }, { width: 100, height: 24 }, { width: 390 }), { top: 610, left: 60 });
    assert.deepEqual(placeBeside({ top: 600, left: 300, width: 44, height: 44 }, { width: 100, height: 24 }, { width: 390 }), { top: 610, left: 194 });
  });

  test("the widest name is capped to the window less both margins", () => {
    assert.equal(tipMaxWidth({ width: 1280 }), 240);
    assert.equal(tipMaxWidth({ width: 200 }), 184);
  });

  test("randomized: a laptop's name never covers its button and stays inside the window, and a phone's never leaves its button's height, so it covers no text above or below the bar", () => {
    for (let seed = 1; seed <= 2000; seed++) {
      const r = rng(seed);
      const view = { width: int(r, 320, 1600) };
      const anchor = { top: int(r, 0, 900), left: int(r, 0, view.width - 44), width: 44, height: 44 };
      const tip = { width: int(r, 30, tipMaxWidth(view)), height: int(r, 18, 30) };
      const laptop = { ...placeTip(anchor, tip, view), ...tip };
      assert.equal(overlaps(laptop, anchor), false, `seed ${seed}: a laptop's name covers its button`);
      assert.ok(laptop.left >= 8 - 0.5 && laptop.left + laptop.width <= view.width - 8 + 0.5, `seed ${seed}: a laptop's name leaves the window`);
      const phone = { ...placeBeside(anchor, tip, view), ...tip };
      assert.ok(phone.top >= anchor.top && phone.top + phone.height <= anchor.top + anchor.height, `seed ${seed}: a phone's name leaves its button's height`);
      assert.ok(phone.left >= 8 - 0.5 && phone.left + phone.width <= view.width - 8 + 0.5, `seed ${seed}: a phone's name leaves the window`);
      // Beside its button whenever either side has room for it.
      const room = Math.max(view.width - 8 - (anchor.left + anchor.width + 6), anchor.left - 6 - 8);
      if (room >= tip.width) assert.equal(overlaps(phone, anchor), false, `seed ${seed}: a phone's name covers its button though a side had room`);
    }
  });
});

describe("the top layer (D-261207-5)", () => {
  test("a browser with the Popover API shows and hides the tip there", () => {
    const calls: string[] = [];
    const tip = { showPopover: () => calls.push("show"), hidePopover: () => calls.push("hide") };
    showOnTop(tip);
    hideFromTop(tip);
    assert.deepEqual(calls, ["show", "hide"]);
  });

  test("a browser without it draws the tip as its fixed box and throws nothing", () => {
    assert.doesNotThrow(() => {
      showOnTop({});
      hideFromTop({});
    });
  });
});
