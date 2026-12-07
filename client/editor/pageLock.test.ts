import assert from "node:assert/strict";
import { test } from "node:test";
import { fencedAsk, fencedRequest, stands, type Fence } from "../lib/fence.ts";
import { Hold } from "../lib/hold.ts";
import { signedOut } from "../lib/session.ts";
import { discardCopy } from "./deviceCopy.ts";
import { PageLock, pageLockName, withPageLock } from "./pageLock.ts";

/*
 * Each time a tab gets a page's lock is an acquisition of its own
 * (docs/design/m3-pages.md, section 5.5): one that a steal or a release
 * ended stays ended when the same lock is taken again, so a flow fenced on
 * it never acts under the next (M3D-ASTRA-23, M3D-SEC-13).
 */

function tab(name: string, lost: Array<string>): PageLock {
  return new PageLock(name, { handOff: async () => true, lost: (why) => lost.push(why) });
}

test("an acquisition a steal ended stays ended once the same lock takes the page back", async () => {
  const name = `hoard.page.test.${crypto.randomUUID()}`;
  const lostA: string[] = [];
  const a = tab(name, lostA);
  const b = tab(name, []);
  try {
    const first = await a.tryTake();
    assert.notEqual(first, null);
    assert.equal(first?.holds(), true);
    assert.equal(a.acquisition(), first);
    assert.equal(await b.tryTake(), null, "another tab holds it");
    const taken = await b.steal();
    assert.notEqual(taken, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(lostA, ["stolen"]);
    assert.equal(first?.holds(), false, "the steal ended the first acquisition");
    const again = await a.steal();
    assert.notEqual(again, null);
    assert.notEqual(again, first);
    assert.equal(again?.holds(), true);
    assert.equal(first?.holds(), false, "the first acquisition stays ended though the same lock holds the page again");
    assert.equal(taken?.holds(), false);
  } finally {
    await a.close();
    await b.close();
  }
});

test("letting go of an acquisition ends it, and one no longer held is not let go", async () => {
  const name = `hoard.page.test.${crypto.randomUUID()}`;
  const lost: string[] = [];
  const a = tab(name, lost);
  const b = tab(name, []);
  try {
    const first = await a.tryTake();
    assert.ok(first);
    a.letGo(first);
    assert.equal(first.holds(), false);
    assert.equal(a.holding(), false);
    assert.deepEqual(lost, [], "the page is not told the lock went: the take-up says why itself");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const next = await b.tryTake();
    assert.notEqual(next, null, "the lock is free");
    const mine = await a.steal();
    assert.ok(mine);
    a.letGo(first);
    assert.equal(mine.holds(), true, "an ended acquisition lets nothing go");
  } finally {
    await a.close();
    await b.close();
  }
});

test("a holder's answer to Edit here lets go of the acquisition that heard the request alone, never one taken since (M3D-ASTRA-23)", async () => {
  const name = `hoard.page.test.${crypto.randomUUID()}`;
  let finish: (finished: boolean) => void = () => undefined;
  const handing = new Promise<boolean>((resolve) => (finish = resolve));
  const lost: string[] = [];
  let asked = false;
  const a = new PageLock(name, {
    handOff: () => {
      asked = true;
      return handing;
    },
    lost: (why) => lost.push(why),
  });
  const c = tab(name, []);
  const asker = new BroadcastChannel(name);
  try {
    const first = await a.tryTake();
    assert.ok(first);
    // Another tab asks for the page: the holder answers, and finishes its saves.
    asker.postMessage({ kind: "handoff", from: "asking-tab" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(asked, true, "the holder is finishing its saves");
    // Meanwhile a third tab takes the page, and the holder takes it back: another acquisition.
    assert.ok(await c.steal());
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(first.holds(), false);
    const again = await a.steal();
    assert.ok(again);
    finish(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(again.holds(), true, "the acquisition taken since stays");
    assert.equal(a.holding(), true);
    assert.deepEqual(lost, ["stolen"], "only the steal was lost");
  } finally {
    asker.close();
    await a.close();
    await c.close();
  }
});

/**
 * A lock manager with a browser's timing, which Node's own does not have:
 * a request is granted as it is made, its callback runs a moment later,
 * and the lock comes back a moment after the callback settles, so a
 * request made in either gap finds the lock held (M3D-OWNER-2). A steal
 * takes the lock at once, the holder's request rejecting, and its own
 * callback runs a moment later too.
 */
class BrowserLocks {
  readonly #held = new Map<string, (err: Error) => void>();
  request(name: string, options: LockOptions, callback: (lock: Lock | null) => unknown): Promise<unknown> {
    const later = (run: () => void) => setTimeout(run, 10);
    if (this.#held.has(name) && options.steal !== true) {
      if (options.ifAvailable === true) return Promise.resolve().then(() => callback(null));
      return Promise.reject(new Error("this fake queues nothing"));
    }
    this.#held.get(name)?.(new DOMException("The lock was stolen.", "AbortError"));
    return new Promise((resolve, reject) => {
      let settled = false;
      const mine = (err: Error) => {
        settled = true;
        reject(err);
      };
      this.#held.set(name, mine);
      const done = (settle: () => void) =>
        later(() => {
          if (this.#held.get(name) === mine) this.#held.delete(name);
          if (!settled) settle();
        });
      later(() => {
        Promise.resolve(callback({ name, mode: "exclusive" } as Lock)).then(
          (value) => done(() => resolve(value)),
          (err: unknown) => done(() => reject(err)),
        );
      });
    });
  }
  query(): Promise<LockManagerSnapshot> {
    return Promise.resolve({ held: [...this.#held.keys()].map((name) => ({ name, mode: "exclusive" as const, clientId: "this-tab" })), pending: [] });
  }
}

/** Runs `run` with `locks` as this tab's lock manager. */
async function withLocks<T>(locks: BrowserLocks, run: () => Promise<T>): Promise<T> {
  const real = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  try {
    return await run();
  } finally {
    if (real === undefined) delete (navigator as { locks?: unknown }).locks;
    else Object.defineProperty(navigator, "locks", real);
  }
}

function tick(ms = 5): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

for (const when of ["as it asks for the lock", "while it holds it"] as const) {
  test(`an editor of this tab that opens the page ${when} for this tab's own send waits for the send, then takes the page, never meeting it as another tab's (M3D-OWNER-2)`, async () => {
    await withLocks(new BrowserLocks(), async () => {
      const owner = crypto.randomUUID();
      const page = crypto.randomUUID();
      let finish: () => void = () => undefined;
      let running = false;
      const sending = withPageLock(owner, page, () => {
        running = true;
        return new Promise<string>((resolve) => (finish = () => resolve("sent")));
      });
      if (when === "while it holds it") while (!running) await tick();
      const editor = tab(pageLockName(owner, page), []);
      try {
        const taking = editor.tryTake();
        while (!running) await tick();
        finish();
        const taken = await taking;
        assert.notEqual(taken, null, "the editor takes the page once the send has let it go");
        assert.equal(editor.followedHere, true, "and reads the page again, as the send may have saved it");
        assert.equal(await sending, "sent");
      } finally {
        await editor.close();
      }
    });
  });
}

for (const first of ["a closing editor", "a send"] as const) {
  test(`a send of this tab's that finds the page held by ${first} of this tab's never clears that hold's mark, so an editor opening the page waits for it (M3D-ASTRA-27, M3D-R5-OPUS-1)`, async () => {
    await withLocks(new BrowserLocks(), async () => {
      const owner = crypto.randomUUID();
      const page = crypto.randomUUID();
      const name = pageLockName(owner, page);
      let finish: () => void = () => undefined;
      const finished = new Promise<void>((resolve) => (finish = resolve));
      const closing = tab(name, []);
      let sending: Promise<unknown> = Promise.resolve();
      if (first === "a closing editor") {
        assert.ok(await closing.tryTake());
        // Its last save is out, and it keeps the page until it lands.
        closing.closeAfter(finished);
      } else {
        let running = false;
        sending = withPageLock(owner, page, async () => {
          running = true;
          await finished;
        });
        while (!running) await tick();
      }
      // Another send of this tab's asks meanwhile, finds the page held, and settles.
      assert.equal(await withPageLock(owner, page, async () => "sent"), null);
      const editor = tab(name, []);
      try {
        const taking = editor.tryTake();
        await tick(30);
        finish();
        assert.notEqual(await taking, null, "the editor waited for this tab's own hold and took the page");
        await sending;
      } finally {
        await editor.close();
        await closing.close();
      }
    });
  });
}

test("an editor of this tab's that asks just after this tab's own send asked waits for the send too (M3D-ASTRA-27)", async () => {
  await withLocks(new BrowserLocks(), async () => {
    const owner = crypto.randomUUID();
    const page = crypto.randomUUID();
    let finish: () => void = () => undefined;
    const editor = tab(pageLockName(owner, page), []);
    try {
      // The editor checks for this tab's holds first, finding none, and the send asks before the editor's request goes.
      const taking = editor.tryTake();
      const sending = withPageLock(owner, page, () => new Promise<void>((resolve) => (finish = resolve)));
      await tick(30);
      finish();
      assert.notEqual(await taking, null, "the editor met this tab's own send, waited for it, and took the page");
      await sending;
    } finally {
      await editor.close();
    }
  });
});

test("an editor of this tab's closed while it waited for this tab's own send asks for nothing, so the editor that opens next takes the page, never meeting the closed one's moment with it as another tab's (E2E-FLAKE-1)", async () => {
  await withLocks(new BrowserLocks(), async () => {
    const owner = crypto.randomUUID();
    const page = crypto.randomUUID();
    const name = pageLockName(owner, page);
    let finish: () => void = () => undefined;
    let running = false;
    const sending = withPageLock(owner, page, () => {
      running = true;
      return new Promise<void>((resolve) => (finish = resolve));
    });
    while (!running) await tick();
    // A Player made a Viewer and back, with the tab shown again: the send goes, the page reads as writable, and its
    // editor waits for the send. Then the shell hears of the role, so the page checks it again and that editor
    // closes while it waits, and once the check answers the next editor opens and waits for the same send.
    const closed = tab(name, []);
    const closedTaking = closed.tryTake();
    closed.closeAfter(Promise.resolve());
    await tick();
    const editor = tab(name, []);
    try {
      const taking = editor.tryTake();
      await tick(30);
      finish();
      assert.equal(await closedTaking, null, "the closed editor takes nothing");
      assert.notEqual(await taking, null, "the editor waited for this tab's own send and took the page");
      assert.equal(editor.followedHere, true);
      await sending;
    } finally {
      await editor.close();
    }
  });
});

test("Discard my changes holds the page as this tab's own, so an editor of this tab that opens meanwhile waits for it and takes the page (E2E-FLAKE-1)", async () => {
  await withLocks(new BrowserLocks(), async () => {
    const owner = crypto.randomUUID();
    const page = crypto.randomUUID();
    // Outside a browser the device keeps no copy, so the discard finds none and lets the page go, a moment later.
    const discarding = discardCopy(owner, page);
    const editor = tab(pageLockName(owner, page), []);
    try {
      assert.notEqual(await editor.tryTake(), null, "the editor waited for the discard and took the page");
      assert.equal(editor.followedHere, true);
      assert.equal(await discarding, false);
    } finally {
      await editor.close();
    }
  });
});

/*
 * Every flow that waits for a page's lock takes its fence before it asks
 * (M3D-SEC-12). The lock manager answers a moment later, as a browser's
 * does, so a sign-out in that moment must fail the flow.
 */

for (const flow of ["the editor's opening", "Edit here", "Discard and edit here"] as const) {
  test(`${flow}'s fence, taken before it asks, falls with a sign-in that changed before the lock manager answered (M3D-SEC-12)`, async () => {
    await withLocks(new BrowserLocks(), async () => {
      const editor = tab(`hoard.page.test.${crypto.randomUUID()}`, []);
      try {
        const here = new Hold();
        const asking =
          flow === "the editor's opening"
            ? fencedAsk(here, () => editor.tryTake(), (hold) => hold)
            : flow === "Edit here"
              ? fencedAsk(here, () => editor.editHere(), (handoff) => (handoff.result === "granted" ? handoff.hold : null))
              : fencedAsk(here, () => editor.steal(), (hold) => hold);
        signedOut();
        const { got } = await asking;
        assert.ok(got, "the lock was granted");
        assert.equal(got.acquisition.holds(), true);
        assert.equal(stands(got.fence), false, "a fence taken after the wait would stand");
      } finally {
        await editor.close();
      }
    });
  });
}

test("Discard my changes' fence, taken before it asks, falls with a sign-in that changed before the lock manager answered, and with a steal while it runs (M3D-SEC-12)", async () => {
  const locks = new BrowserLocks();
  const name = `hoard.page.test.${crypto.randomUUID()}`;
  const asking = fencedRequest(locks as unknown as LockManager, name, { ifAvailable: true }, async (fence) => fence !== null && stands(fence));
  signedOut();
  assert.equal(await asking, false, "a fence taken after the wait would stand");
  let fenced: Fence | null = null;
  let finish: () => void = () => undefined;
  const running = fencedRequest(locks as unknown as LockManager, name, { ifAvailable: true }, async (fence) => {
    fenced = fence;
    await new Promise<void>((resolve) => (finish = resolve));
    return fence !== null && stands(fence);
  });
  while (fenced === null) await tick();
  assert.equal(stands(fenced), true);
  const stealing = locks.request(name, { steal: true }, async () => "stolen");
  await assert.rejects(running, "the stolen request rejects at once");
  assert.equal(stands(fenced), false, "the steal ended the acquisition");
  finish();
  assert.equal(await stealing, "stolen");
});
