import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { DeviceStore, parseEpoch, type Ticket } from "./deviceStore.ts";
import { MemoryStorage, QueueLock, testMark } from "./deviceTesting.ts";
import { EpochKeeper, type Lost } from "./epoch.ts";

/*
 * The sign-in epoch's model test across tabs (docs/design/m4-audiences.md,
 * section 12's Held names across tabs row, M4-HELD-CROSS-TAB). Two tabs of
 * one browser share one storage and one cookie. Each step is a sign-in in
 * a tab, its binding succeeding or failing (`adopt()` or `leave()`), a
 * load or reload, a sign-out the server accepts or refuses and the
 * refused one's new mark, a name held, or a signal: every post reaches
 * each other tab twice, on the BroadcastChannel and as a `storage` event,
 * and each copy can be delivered, delayed, delivered again or dropped, in
 * any order, though never both copies dropped. A person's next step that
 * changes the epoch comes after each tab heard the last change at least
 * once, as signals take milliseconds and people take seconds. Only the
 * refused sign-out's new mark, which follows its retirement after one
 * request, may overtake them. Named invariants:
 *
 * - **No false takeover**: a tab hears `moved` only when the stored epoch
 *   names a session other than the one its sign-in is on.
 * - **Gone is real, and told once**: a tab hears `gone` only when an epoch
 *   was removed since it last read storage, and hears nothing again until
 *   it reads another epoch.
 * - **Held names follow true losses**: a name held in a tab goes on every
 *   true loss of the epoch it knew (none stored, another account's, or the
 *   same session's under a new mark, and for a tab that holds the epoch,
 *   any other session's) and on no other.
 */

const ACCOUNTS = ["6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", "0b5c2a91-3f6e-4d1a-8c7b-2f4e6a9d1b02"] as const;
const TABS = 2;

type Step =
  | { kind: "signIn"; tab: number; account: number }
  | { kind: "bind"; tab: number; ok: boolean }
  | { kind: "load"; tab: number }
  | { kind: "signOut"; tab: number; refused: boolean }
  | { kind: "republish"; tab: number }
  | { kind: "hold"; tab: number }
  | { kind: "deliver"; pick: number }
  | { kind: "again"; pick: number }
  | { kind: "drop"; pick: number };

const tab = fc.integer({ min: 0, max: TABS - 1 });
const pick = fc.nat({ max: 50 });
const STEP: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant("signIn" as const), tab, account: fc.integer({ min: 0, max: ACCOUNTS.length - 1 }) }),
  fc.record({ kind: fc.constant("bind" as const), tab, ok: fc.boolean() }),
  fc.record({ kind: fc.constant("load" as const), tab }),
  fc.record({ kind: fc.constant("signOut" as const), tab, refused: fc.boolean() }),
  fc.record({ kind: fc.constant("republish" as const), tab }),
  fc.record({ kind: fc.constant("hold" as const), tab }),
  fc.record({ kind: fc.constant("deliver" as const), pick }),
  fc.record({ kind: fc.constant("deliver" as const), pick }),
  fc.record({ kind: fc.constant("again" as const), pick }),
  fc.record({ kind: fc.constant("drop" as const), pick }),
);

type Session = { account: string; session: string };

/** One tab: its keeper, the sign-in it is on, and what the test knows of it. */
type Tab = {
  keeper: EpochKeeper;
  /** Counts the tab's page loads, so a signal posted to an earlier page reaches nothing. */
  page: number;
  /** The sign-in this tab is on, or null while it shows the device signed out. */
  on: Session | null;
  /** A sign-in here whose binding has not answered, with the ticket it took. */
  binding: { ticket: Ticket; account: string } | null;
  /** A sign-out here the server refused, whose new mark is still to come. */
  refused: boolean;
  /** The epoch this tab adopted, while it holds it. */
  mine: string | null;
  /** Whether a name is held here, and whether a true loss since requires it to go. */
  held: boolean;
  mustDrop: boolean;
  /** Whether the tab read an epoch it could lose since its last loss, and the history index of its last read. */
  armed: boolean;
  readAt: number;
  /** The epoch stored as this tab's pending sign-in began, which it cannot lose. */
  leftAt: string | null | undefined;
};

type Signal = { to: number; page: number; twin: number };

class World {
  readonly storage = new MemoryStorage();
  readonly store = new DeviceStore({ storage: () => this.storage, lock: new QueueLock().lock, mark: testMark });
  cookie: Session | null = null;
  sessions = 0;
  readonly tabs: Tab[] = [];
  readonly queue: Signal[] = [];
  twins = 0;
  /** Every stored epoch value in turn, so a loss can be checked against what really happened. */
  readonly history: Array<string | null> = [null];
  /** Tabs that have not heard the last change yet. */
  readonly behind = new Set<number>();
  /** Each tab's copies of a post already dropped, so the other copy always arrives. */
  readonly dropped = new Set<string>();
  /** Counts every loss told, so a delivery knows whether it told one. */
  told = 0;
  #delivering: { index: number; armed: boolean; readAt: number } | null = null;

  constructor() {
    for (let i = 0; i < TABS; i++) {
      this.tabs.push({ keeper: this.#keeper(i), page: 0, on: null, binding: null, refused: false, mine: null, held: false, mustDrop: false, armed: false, readAt: 0, leftAt: undefined });
    }
  }

  stored(): string | null {
    return this.store.epochRaw();
  }

  #keeper(index: number): EpochKeeper {
    const keeper = new EpochKeeper({ store: this.store, post: () => this.#post(index) });
    keeper.onLost((lost) => this.#lost(index, lost));
    return keeper;
  }

  #post(from: number): void {
    const twin = ++this.twins;
    for (let to = 0; to < TABS; to++) {
      if (to === from) continue;
      const page = this.tabs[to]?.page ?? 0;
      // The BroadcastChannel's message and the `storage` event.
      this.queue.push({ to, page, twin }, { to, page, twin });
    }
  }

  /** Runs a step of `index` that may change the stored epoch, and records the change and what it takes from each other tab. */
  async change(index: number, run: () => Promise<void>): Promise<void> {
    const before = this.stored();
    await run();
    const after = this.stored();
    if (after === before) return;
    this.history.push(after);
    for (let i = 0; i < TABS; i++) {
      if (i === index) continue;
      this.behind.add(i);
      const other = this.tabs[i];
      if (other?.held && trueLoss(before, after, other.mine !== null)) other.mustDrop = true;
    }
  }

  /** What `index` read itself: the stored epoch, as an own adoption, cleanup, retirement or load leaves it. */
  read(index: number): void {
    const t = this.tabs[index];
    if (t === undefined) return;
    t.readAt = this.history.length - 1;
    t.armed = this.stored() !== null;
  }

  deliver(at: number, keep: boolean): void {
    const signal = this.queue[at];
    if (signal === undefined) return;
    if (!keep) this.queue.splice(at, 1);
    const t = this.tabs[signal.to];
    if (t === undefined || signal.page !== t.page) return;
    const before = { armed: t.armed, readAt: t.readAt, told: this.told };
    this.#delivering = { index: signal.to, armed: before.armed, readAt: before.readAt };
    t.keeper.heard();
    this.#delivering = null;
    this.behind.delete(signal.to);
    t.readAt = this.history.length - 1;
    // A pending sign-in's own left epoch is nothing it can lose.
    const now = this.stored();
    const left = t.binding !== null && t.leftAt === now;
    if (this.told !== before.told) t.armed = now !== null && !left;
    else if (now !== null && !left) t.armed = true;
  }

  drop(at: number): void {
    const signal = this.queue[at];
    if (signal === undefined) return;
    // Never both copies of one post: one of the two ways always arrives.
    const key = `${signal.twin}:${signal.to}`;
    if (this.dropped.has(key)) return;
    this.dropped.add(key);
    this.queue.splice(at, 1);
  }

  #lost(index: number, lost: Lost): void {
    this.told++;
    const t = this.tabs[index];
    if (t === undefined) return;
    if (!lost.local) {
      const now = this.stored();
      const delivering = this.#delivering;
      assert.ok(delivering !== null && delivering.index === index, "a tab hears another tab's change only from a signal");
      if (lost.why === "moved") {
        const is = parseEpoch(now);
        // No false takeover.
        assert.ok(is !== null && (t.on === null || is.session !== t.on.session), `no false takeover: tab ${index} on ${t.on?.session} heard moved to ${is?.session}`);
      } else {
        // Gone is real: an epoch was removed since this tab last read storage.
        assert.ok(this.history.slice(delivering.readAt + 1).includes(null) || now === null, `gone is real for tab ${index}`);
      }
      // Told once: nothing again until the tab read another epoch.
      assert.ok(delivering.armed, `told once: tab ${index} heard ${lost.why} again without reading another epoch`);
      if (t.held) assert.ok(t.mustDrop, `no false loss drops tab ${index}'s held name`);
    }
    t.mine = null;
    t.held = false;
    t.mustDrop = false;
  }

  reload(index: number): void {
    const t = this.tabs[index];
    if (t === undefined) return;
    t.page++;
    t.keeper = this.#keeper(index);
    t.binding = null;
    t.refused = false;
    t.mine = null;
    t.held = false;
    t.mustDrop = false;
    t.leftAt = undefined;
    this.read(index);
  }

  newSession(account: string): Session {
    this.sessions++;
    return { account, session: `00000000-0000-4000-8000-${String(this.sessions).padStart(12, "0")}` };
  }
}

/** Whether `before` replaced by `after` is a loss of `before` to a tab that knew it, and held it when `holding`. */
function trueLoss(before: string | null, after: string | null, holding: boolean): boolean {
  if (before === null || before === after) return false;
  if (after === null) return true;
  const was = parseEpoch(before);
  const is = parseEpoch(after);
  if (was === null || is === null) return true;
  if (was.account !== is.account) return true;
  if (was.session === is.session) return true;
  return holding;
}

/** Loads the tab under the cookie's session, as a page load or a read of the account again does. */
async function load(world: World, index: number): Promise<void> {
  world.reload(index);
  const t = world.tabs[index] ;
  if (t === undefined) return;
  const cookie = world.cookie;
  t.on = cookie;
  if (cookie === null) return;
  await world.change(index, async () => {
    for (let tries = 0; tries < 5; tries++) {
      const result = await t.keeper.adopt(t.keeper.ticket(), cookie.account, cookie.session);
      if (result === "stale") continue;
      if (result === "adopted") t.mine = t.keeper.mine();
      break;
    }
  });
  world.read(index);
}

async function run(steps: Step[]): Promise<void> {
  const world = new World();
  for (const step of steps) {
    if ("tab" in step) {
      const t = world.tabs[step.tab] ;
      if (t === undefined) continue;
      // A person's step that may change the epoch waits until every tab heard the last change.
      const changes = step.kind === "load" || step.kind === "bind" || step.kind === "signOut";
      if (changes && world.behind.size > 0) continue;
      switch (step.kind) {
        case "signIn": {
          const account = ACCOUNTS[step.account] ?? ACCOUNTS[0];
          world.cookie = world.newSession(account);
          t.on = world.cookie;
          t.held = false;
          t.mustDrop = false;
          t.refused = false;
          t.keeper.forsake();
          t.mine = null;
          t.leftAt = world.stored();
          t.armed = false;
          t.binding = { ticket: t.keeper.ticket(), account };
          break;
        }
        case "bind": {
          const binding = t.binding;
          if (binding === null) break;
          t.binding = null;
          t.leftAt = undefined;
          // The binding asks the cookie, which another tab's sign-in may have changed since: another account's
          // reads the account again, and the same account's newer session is the one this tab adopts.
          const cookie = world.cookie;
          if (step.ok && cookie?.account !== binding.account) {
            await load(world, step.tab);
            break;
          }
          let stale = false;
          await world.change(step.tab, async () => {
            if (step.ok && cookie !== null) {
              t.on = cookie;
              const result = await t.keeper.adopt(binding.ticket, binding.account, cookie.session);
              if (result === "adopted") t.mine = t.keeper.mine();
              stale = result === "stale";
            } else {
              stale = (await t.keeper.leave(binding.ticket, binding.account)) === "stale";
            }
          });
          world.read(step.tab);
          // A stale answer reads the account again, as a new load of the tab's sign-in.
          if (stale) await load(world, step.tab);
          break;
        }
        case "load":
          if (t.binding === null) await load(world, step.tab);
          break;
        case "signOut": {
          if (t.on === null || t.binding !== null) break;
          await world.change(step.tab, () => t.keeper.retire());
          world.read(step.tab);
          if (step.refused) t.refused = true;
          else {
            world.cookie = null;
            t.on = null;
          }
          break;
        }
        case "republish": {
          if (!t.refused) break;
          t.refused = false;
          const cookie = world.cookie;
          if (cookie === null || cookie.account !== t.on?.account) {
            await load(world, step.tab);
            break;
          }
          await world.change(step.tab, async () => {
            if ((await t.keeper.adopt(t.keeper.ticket(), cookie.account, cookie.session)) === "adopted") t.mine = t.keeper.mine();
          });
          world.read(step.tab);
          t.on = cookie;
          break;
        }
        case "hold":
          // A name is held in a tab that has heard the last change: signals take milliseconds, typing takes longer.
          if (t.on !== null && t.binding === null && !t.refused && !world.behind.has(step.tab)) {
            t.held = true;
            t.mustDrop = false;
          }
          break;
      }
    } else if (world.queue.length > 0) {
      const at = step.pick % world.queue.length;
      if (step.kind === "drop") world.drop(at);
      else world.deliver(at, step.kind === "again");
    }
  }
  // Every signal not dropped arrives in the end.
  while (world.queue.length > 0) world.deliver(0, false);
  for (const [index, t] of world.tabs.entries()) assert.ok(!(t.held && t.mustDrop), `held names follow true losses: tab ${index} kept a name past a true loss`);
}

test("a tab hears its epoch, or the stored one it last read, go only for a true loss, once, and drops a held name for it, whatever the signals do (M4-HELD-CROSS-TAB, OPUS-1, SOL-01)", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(STEP, { minLength: 5, maxLength: 60 }), async (steps) => {
      await run(steps);
    }),
    { numRuns: 1_500 },
  );
});
