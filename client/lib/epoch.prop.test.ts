import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { DeviceStore, isFirstMark, parseEpoch, type Ticket } from "./deviceStore.ts";
import { holdsAsync, MemoryStorage, QueueLock, testMark } from "./deviceTesting.ts";
import { EpochKeeper, type Lost } from "./epoch.ts";

/*
 * The sign-in epoch's model test across tabs (docs/design/m4-audiences.md,
 * section 12's Held names across tabs row, M4-HELD-CROSS-TAB). Two tabs of
 * one browser share one storage and one cookie. Each step is a sign-in in
 * a tab, its binding succeeding or failing (`adopt()` or `leave()`), a
 * load or reload, a sign-out the server accepts or refuses and the
 * refused one's new mark, a name held, or a signal: every post reaches
 * each other tab twice, on the BroadcastChannel and as a `storage` event,
 * and each copy can be delivered at any later step, after any number of
 * further changes, delivered again or dropped, in any order, though never
 * both copies dropped. The channel's copy can also come before the tab's
 * storage shows the change it tells of, or after a sign-out's
 * `Clear-Site-Data` cleared it unheard. So a tab can sleep through any run
 * of sign-outs and sign-ins (SOL-02, OPUS-4). Steps lean toward one account
 * and sign-ins whose binding fails, where a tab with no epoch holds a name,
 * since the losses it alone can miss are rare among uniform steps. Named
 * invariants:
 *
 * - **No false takeover**: a tab hears `moved` only when the stored epoch
 *   names a session other than the one its sign-in is on.
 * - **A loss is real, and told once**: a tab that holds its epoch hears a
 *   loss only when it is no longer stored, and one that holds none only
 *   when a sign-in's epoch ended since it last read storage, at a sign-out
 *   or another account's sign-in. Either hears nothing again until it reads
 *   another epoch.
 * - **Held names follow true losses**: a name held in a tab goes once the
 *   tab hears of every such loss of the epoch it knew as it held the name,
 *   and on no other.
 * - **An end is real**: a tab hears that another tab ended a sign-in only
 *   when one ended since it last read storage, when the epoch it holds is
 *   stored no more, or when the device holds neither an epoch nor a mark
 *   after a sign-in ended there at any time, which may be a sign-out whose
 *   mark it refused.
 * - **An invite goes with a sign-in's end**: an invite that a trip gave
 *   back to a signed-out tab goes once the tab hears of every sign-in that
 *   ended on the device since.
 */

const ACCOUNTS = ["6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", "0b5c2a91-3f6e-4d1a-8c7b-2f4e6a9d1b02"] as const;
const TABS = 2;

type Step =
  | { kind: "signIn"; tab: number; account: number }
  /** A sign-in whose binding fails at once, which leaves the tab signed in with no epoch of its own. */
  | { kind: "signInUnbound"; tab: number; account: number }
  | { kind: "bind"; tab: number; ok: boolean }
  | { kind: "load"; tab: number }
  /**
   * A sign-out. When it is `cleared`, the server's answer empties storage, which no tab hears of, and the tab closes
   * before it writes its mark again. `untold`, the `storage` events still on their way never come, and the channel's
   * messages alone do.
   */
  | { kind: "signOut"; tab: number; refused: boolean; cleared: "no" | "told" | "untold" }
  | { kind: "republish"; tab: number }
  | { kind: "hold"; tab: number }
  /** A trip to the sign-in provider gives a tab its invite back, as the page loads again on a device signed out. */
  | { kind: "invite"; tab: number }
  | { kind: "deliver"; pick: number }
  /**
   * A signal delivered while another tab writes between two of the receiving tab's reads of storage, its `read`th
   * and the one before: a sign-out, a sign-in as the same account or another, or a sign-out and a sign-in again
   * (SOL-03, OPUS-8).
   */
  | { kind: "split"; pick: number; tab: number; read: number; writes: "retire" | "same" | "other" | "retireSame" }
  /** The device starts or stops refusing every write, as a full one does (SOL-04). */
  | { kind: "full" }
  | { kind: "again"; pick: number }
  /** The channel's copy delivered while the tab's storage still shows what it held before the change. */
  | { kind: "early"; pick: number }
  | { kind: "drop"; pick: number };

const tab = fc.integer({ min: 0, max: TABS - 1 });
const pick = fc.nat({ max: 50 });
// Weighted toward sign-ins, failed bindings and sign-outs of one account, where a tab with no epoch and a held name
// meets a sign-in's end it hears late, and away from deliveries, so a tab often sleeps across several steps.
const STEP: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("signIn" as const), tab, account: fc.constantFrom(0, 0, 0, 1) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("bind" as const), tab, ok: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("signInUnbound" as const), tab, account: fc.constantFrom(0, 0, 0, 1) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("load" as const), tab }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("signOut" as const), tab, refused: fc.boolean(), cleared: fc.constantFrom("no" as const, "no" as const, "told" as const, "untold" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("republish" as const), tab }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("hold" as const), tab }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("invite" as const), tab }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("deliver" as const), pick }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("split" as const), pick, tab, read: fc.integer({ min: 2, max: 3 }), writes: fc.constantFrom("retire" as const, "same" as const, "other" as const, "retireSame" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("full" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("again" as const), pick }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("early" as const), pick }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("drop" as const), pick }) },
);

type Session = { account: string; session: string };

/** One stored epoch value in turn, and whether the step that wrote it ended a sign-in's epoch. */
type Entry = { value: string | null; ended: boolean };

/** One tab: its keeper, the sign-in it is on, and what the test knows of it. */
type Tab = {
  keeper: EpochKeeper;
  /** Counts the tab's page loads, so a signal posted to an earlier page reaches nothing. */
  page: number;
  /** The sign-in this tab is on, or null while it shows the device signed out. */
  on: Session | null;
  /** A sign-in here whose binding has not answered, with the ticket it took and the epoch stored as it began. */
  binding: { ticket: Ticket; account: string; left: string | null } | null;
  /** A sign-out here the server refused, whose new mark is still to come. */
  refused: boolean;
  /** The epoch this tab adopted, while it holds it. */
  mine: string | null;
  /** The last epoch this tab read and has not lost, which it can lose next. */
  knew: string | null;
  /** The history index of the tab's last read of storage. */
  readAt: number;
  /** Whether that read found an end mark. */
  marked: boolean;
  /** The history index of the latest state its storage has shown it, which never goes back. */
  seen: number;
  /** A name held here, with what the tab held and knew as it was held, and the history index of its last read then. */
  held: { from: number; mine: string | null; knew: string | null } | null;
  /** The history index as a trip gave this tab an invite back, while it holds one. */
  invite: number | null;
};

/** What storage held, and the index of the last history entry then. */
type Shown = { items: ReadonlyMap<string, string>; at: number };

/** One copy of a post to one tab. The channel's says whether the mark stored with the change is a sign-in's own first one, and `before` is what storage held before it, or null where writes ran into each other. */
type Signal = { to: number; page: number; twin: number; channel: boolean; first: boolean; before: Shown | null };

class World {
  readonly storage = new MemoryStorage();
  readonly store = new DeviceStore({ storage: () => this.storage, lock: new QueueLock().lock, mark: testMark });
  cookie: Session | null = null;
  sessions = 0;
  readonly tabs: Tab[] = [];
  readonly queue: Signal[] = [];
  twins = 0;
  /** Every stored epoch value in turn, so a loss can be checked against what really happened. */
  readonly history: Entry[] = [{ value: null, ended: false }];
  /** Each tab's copies of a post already dropped, so the other copy always arrives. */
  readonly dropped = new Set<string>();
  #delivering: { index: number; knew: string | null; readAt: number; at: number } | null = null;
  /** What storage held as the change under way began. */
  #before: Shown | null = null;
  #changes = 0;
  /** Counts the losses told to each tab, so a delivery knows whether it told one to its own tab. */
  readonly #told: number[] = [];

  constructor() {
    for (let i = 0; i < TABS; i++) {
      this.tabs.push({ keeper: this.#keeper(i), page: 0, on: null, binding: null, refused: false, mine: null, knew: null, readAt: 0, marked: false, seen: 0, held: null, invite: null });
    }
  }

  stored(): string | null {
    return this.store.epochRaw();
  }

  #keeper(index: number): EpochKeeper {
    const keeper = new EpochKeeper({ store: this.store, post: (first) => this.#post(index, first) });
    keeper.onLost((lost) => this.#lost(index, lost));
    keeper.onEnded(() => this.#ended(index));
    return keeper;
  }

  #post(from: number, first: boolean): void {
    const twin = ++this.twins;
    for (let to = 0; to < TABS; to++) {
      if (to === from) continue;
      const page = this.tabs[to]?.page ?? 0;
      // The BroadcastChannel's message and the `storage` event.
      this.queue.push({ to, page, twin, channel: true, first, before: this.#before }, { to, page, twin, channel: false, first: false, before: null });
    }
  }

  /**
   * Runs a step that may change the stored epoch and records what it
   * wrote. `ends` says from the epoch before and after whether the step
   * ended a sign-in's epoch, as the rules say: a sign-out always, and an
   * adoption or a failed binding's cleanup that removed another account's.
   */
  async change(run: () => Promise<void>, ends: (before: string | null, after: string | null) => boolean): Promise<void> {
    const before = this.stored();
    const unmarked = !this.storage.items.has("hoard.ended");
    this.#before = this.#changes++ === 0 ? { items: new Map(this.storage.items), at: this.history.length - 1 } : null;
    await run();
    this.#changes--;
    const after = this.stored();
    const ended = ends(before, after);
    if (after !== before || ended) this.history.push({ value: after, ended });
    if (unmarked && isFirstMark(this.storage.items.get("hoard.ended") ?? null)) this.#hidden();
  }

  /**
   * A sign-in just wrote its first mark over a storage without one. A tab
   * that never read a mark cannot tell that sign-out's end, cleared before
   * the tab looked, from a device nobody had signed in to, so what it holds
   * may stay.
   */
  #hidden(): void {
    this.tabs.forEach((t, index) => {
      if (!t.marked && this.mustLetGo(index)) t.invite = null;
    });
  }

  /** What `index` read itself: the stored epoch, as its own adoption, cleanup, retirement or load leaves it. */
  read(index: number): void {
    const t = this.tabs[index];
    if (t === undefined) return;
    t.readAt = t.seen = this.history.length - 1;
    t.marked = this.storage.items.has("hoard.ended");
    t.knew = this.stored();
  }

  /** Whether `signal` tells a tab that read nothing yet of the device's first sign-in before storage shows it, so the tab waits. */
  #waits(t: Tab, signal: Signal): boolean {
    return signal.first && !t.marked && t.mine === null && t.knew === null && !this.storage.items.has("hoard.ended");
  }

  /** The signal at `at` to its tab, with `between`, if given, run just before that tab's `read`th read of storage. */
  deliver(at: number, keep: boolean, between?: (to: number) => void, read = 2): void {
    const signal = this.queue[at];
    if (signal === undefined) return;
    if (!keep) this.queue.splice(at, 1);
    const t = this.tabs[signal.to];
    if (t === undefined || signal.page !== t.page) return;
    const told = this.#told[signal.to] ?? 0;
    this.#delivering = { index: signal.to, knew: t.knew, readAt: t.readAt, at: this.history.length - 1 };
    // What storage held as the writes between the reads began, if they did.
    let landed: { epoch: string | null; mark: string | undefined } | null = null;
    if (between !== undefined) {
      let reads = 0;
      this.storage.between = () => {
        if (++reads !== read) return;
        this.storage.between = null;
        landed = { epoch: this.stored(), mark: this.storage.items.get("hoard.ended") };
        between(signal.to);
      };
    }
    const waits = this.#waits(t, signal);
    t.keeper.heard(signal.first);
    this.storage.between = null;
    this.#delivering = null;
    // The hook set it while `heard()` ran, which the compiler cannot see.
    const torn = landed as { epoch: string | null; mark: string | undefined } | null;
    // The writes between the reads are not in the history yet.
    t.seen = this.history.length - (torn === null ? 1 : 0);
    // A read the writes tore, the mark moving between the tab's two reads of it, records nothing: the writes' own
    // signals bring the next read. One they did not tear read the epoch before them when they came last.
    if (torn !== null && torn.mark !== this.storage.items.get("hoard.ended")) return;
    if (waits) return;
    t.readAt = this.history.length - 1;
    t.marked = this.storage.items.has("hoard.ended");
    const now = torn !== null && read === 3 ? torn.epoch : this.stored();
    // A pending sign-in's own left epoch is nothing it can lose, and an empty slot no sign-out made takes nothing.
    if ((this.#told[signal.to] ?? 0) !== told) t.knew = now;
    else if (now !== null && now !== t.binding?.left) t.knew = now;
  }

  /** The channel's copy at `at` to its tab, whose storage shows what it held before the change. The storage event's copy, still to come, then always arrives. */
  early(at: number): void {
    const signal = this.queue[at];
    if (signal === undefined || signal.before === null) return;
    const t = this.tabs[signal.to];
    const key = `${signal.twin}:${signal.to}`;
    if (t === undefined || signal.page !== t.page || t.seen > signal.before.at || this.dropped.has(key)) return;
    this.dropped.add(key);
    this.queue.splice(at, 1);
    const now = new Map(this.storage.items);
    const show = (items: ReadonlyMap<string, string>) => {
      this.storage.items.clear();
      for (const [name, value] of items) this.storage.items.set(name, value);
    };
    const told = this.#told[signal.to] ?? 0;
    // A message of any change but a first sign-in can tell of an end by itself, so the change it tells of counts too.
    this.#delivering = { index: signal.to, knew: t.knew, readAt: t.readAt, at: signal.before.at + (signal.first ? 0 : 1) };
    show(signal.before.items);
    const waits = this.#waits(t, signal);
    t.keeper.heard(signal.first);
    const [epoch, marked] = [this.stored(), this.storage.items.has("hoard.ended")];
    show(now);
    this.#delivering = null;
    t.seen = signal.before.at;
    if (waits) return;
    t.readAt = signal.before.at;
    t.marked = marked;
    if ((this.#told[signal.to] ?? 0) !== told || (epoch !== null && epoch !== t.binding?.left)) t.knew = epoch;
  }

  #ended(index: number): void {
    const delivering = this.#delivering;
    assert.ok(delivering !== null && delivering.index === index, "a tab hears another tab's end only from a signal");
    const empty = this.stored() === null && !this.storage.items.has("hoard.ended");
    const past = this.history.slice(0, delivering.at + 1);
    const t = this.tabs[index];
    if (t !== undefined) t.invite = null;
    const mine = t?.mine ?? null;
    if (mine !== null && this.stored() !== mine) return;
    assert.ok(past.slice(delivering.readAt + 1).some((e) => e.ended) || (empty && past.some((e) => e.ended)), `an end is real: no sign-in ended since tab ${index} last read`);
  }

  /** Drops every `storage` event still on its way whose channel message arrives. */
  untold(): void {
    for (let at = this.queue.length - 1; at >= 0; at--) if (this.queue[at]?.channel === false) this.drop(at);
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
    this.#told[index] = (this.#told[index] ?? 0) + 1;
    const t = this.tabs[index];
    if (t === undefined) return;
    if (!lost.local) {
      const now = this.stored();
      const delivering = this.#delivering;
      assert.ok(delivering !== null && delivering.index === index, "a tab hears another tab's change only from a signal");
      if (lost.why === "moved") {
        const is = parseEpoch(now);
        assert.ok(is !== null && (t.on === null || is.session !== t.on.session), `no false takeover: tab ${index} on ${t.on?.session} heard moved to ${is?.session}`);
      }
      // A loss is real, and told once.
      assert.ok((t.mine ?? delivering.knew) !== null, `told once: tab ${index} heard ${lost.why} with nothing it could lose`);
      if (t.mine !== null) assert.notEqual(now, t.mine, `a loss is real: tab ${index} still holds its epoch`);
      // A device that holds neither an epoch nor a mark may have refused a sign-out's mark, which counts as a sign-out.
      else assert.ok(this.history.slice(delivering.readAt + 1).some((e) => e.ended) || (now === null && !this.storage.items.has("hoard.ended")), `a loss is real: no sign-in ended since tab ${index} last read`);
    }
    t.mine = null;
    t.held = null;
  }

  reload(index: number): void {
    const t = this.tabs[index];
    if (t === undefined) return;
    t.page++;
    t.keeper = this.#keeper(index);
    t.binding = null;
    t.refused = false;
    t.mine = null;
    t.held = null;
    t.invite = null;
    this.read(index);
  }

  /** The tab's page goes, and one that shows the device signed out loads in its place. */
  close(index: number): void {
    this.reload(index);
    const t = this.tabs[index];
    if (t !== undefined) t.on = null;
  }

  newSession(account: string): Session {
    this.sessions++;
    return { account, session: `00000000-0000-4000-8000-${String(this.sessions).padStart(12, "0")}` };
  }

  /** Whether the name held in `index` had to go: the epoch it held changed, or the one it knew ended, since it was held. */
  mustDrop(index: number): boolean {
    const held = this.tabs[index]?.held;
    if (held === null || held === undefined) return false;
    const since = this.history.slice(held.from + 1);
    if (held.mine !== null) return since.some((e) => e.value !== held.mine);
    return held.knew !== null && since.some((e) => e.ended);
  }

  /** Whether the invite `index` holds had to go: a sign-in ended on the device since a trip gave it back. */
  mustLetGo(index: number): boolean {
    const from = this.tabs[index]?.invite ?? null;
    return from !== null && this.history.slice(from + 1).some((e) => e.ended);
  }
}

/** Whether an adoption as `account` over `before` ended another account's epoch. */
function adoptionEnds(account: string): (before: string | null, after: string | null) => boolean {
  return (before, after) => before !== null && after !== before && parseEpoch(before)?.account !== account;
}

/** Loads the tab under the cookie's session, as a page load or a read of the account again does. */
async function load(world: World, index: number): Promise<void> {
  world.reload(index);
  const t = world.tabs[index];
  if (t === undefined) return;
  const cookie = world.cookie;
  t.on = cookie;
  if (cookie === null) return;
  await world.change(async () => {
    for (let tries = 0; tries < 5; tries++) {
      const result = await t.keeper.adopt(t.keeper.ticket(), cookie.account, cookie.session);
      if (result === "stale") continue;
      if (result === "adopted") t.mine = t.keeper.mine();
      break;
    }
  }, adoptionEnds(cookie.account));
  world.read(index);
}

async function run(steps: readonly Step[]): Promise<void> {
  const world = new World();
  for (const step of steps) {
    if ("tab" in step && step.kind !== "split") {
      const t = world.tabs[step.tab];
      if (t === undefined) continue;
      if (step.kind === "signIn" || step.kind === "signInUnbound") {
        const account = ACCOUNTS[step.account] ?? ACCOUNTS[0];
        world.cookie = world.newSession(account);
        t.on = world.cookie;
        t.held = null;
        t.invite = null;
        t.refused = false;
        const left = world.stored();
        t.seen = world.history.length - 1;
        t.keeper.forsake();
        t.mine = null;
        t.knew = null;
        t.binding = { ticket: t.keeper.ticket(), account, left };
        if (step.kind === "signIn") continue;
      }
      switch (step.kind === "signInUnbound" ? "bind" : step.kind) {
        case "bind": {
          const ok = step.kind === "bind" && step.ok;
          const binding = t.binding;
          if (binding === null) break;
          t.binding = null;
          // The binding asks the cookie, which another tab's sign-in may have changed since: another account's
          // reads the account again, and the same account's newer session is the one this tab adopts.
          const cookie = world.cookie;
          if (ok && cookie?.account !== binding.account) {
            await load(world, step.tab);
            break;
          }
          let stale = false;
          if (ok && cookie !== null) {
            await world.change(async () => {
              t.on = cookie;
              const result = await t.keeper.adopt(binding.ticket, binding.account, cookie.session);
              if (result === "adopted") t.mine = t.keeper.mine();
              stale = result === "stale";
            }, adoptionEnds(binding.account));
          } else {
            await world.change(
              async () => {
                stale = (await t.keeper.leave(binding.ticket, binding.account)) === "stale";
              },
              (before, after) => after !== before,
            );
          }
          world.read(step.tab);
          // A stale answer reads the account again, as a new load of the tab's sign-in.
          if (stale) await load(world, step.tab);
          break;
        }
        case "load":
          if (t.binding === null) await load(world, step.tab);
          break;
        case "signOut": {
          if (step.kind !== "signOut" || t.on === null || t.binding !== null) break;
          await world.change(
            () => t.keeper.retire(),
            () => true,
          );
          world.read(step.tab);
          if (step.cleared !== "no" && !step.refused) {
            world.storage.items.clear();
            if (step.cleared === "untold") world.untold();
            world.cookie = null;
            world.close(step.tab);
          } else if (step.refused) t.refused = true;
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
          await world.change(async () => {
            if ((await t.keeper.adopt(t.keeper.ticket(), cookie.account, cookie.session)) === "adopted") t.mine = t.keeper.mine();
          }, adoptionEnds(cookie.account));
          world.read(step.tab);
          t.on = cookie;
          break;
        }
        case "invite":
          if (world.cookie !== null || t.binding !== null) break;
          world.close(step.tab);
          t.invite = t.readAt;
          break;
        case "hold":
          if (t.on !== null && t.binding === null && !t.refused && t.held === null) t.held = { from: t.readAt, mine: t.mine, knew: t.knew };
          break;
      }
    } else if (step.kind === "full") {
      world.storage.full = !world.storage.full;
    } else if (world.queue.length > 0) {
      const at = step.pick % world.queue.length;
      if (step.kind === "drop") world.drop(at);
      else if (step.kind === "early") world.early(at);
      else if (step.kind === "split") {
        const writer = world.tabs[step.tab];
        const writing: Array<Promise<void>> = [];
        // Each write lands as it is asked for, since the lock runs it at once: all of them before the reader goes on.
        const signIn = (other: boolean) => {
          if (writer === undefined) return;
          const mine = writer.on?.account ?? ACCOUNTS[0];
          const account = other ? (ACCOUNTS.find((a) => a !== mine) ?? ACCOUNTS[1]) : mine;
          const cookie = world.newSession(account);
          world.cookie = cookie;
          writer.on = cookie;
          writer.refused = false;
          // A sign-in here starts a new sign-in, which lets go of every name the tab held, and uses up its invite.
          writer.held = null;
          writer.invite = null;
          writing.push(
            world.change(async () => {
              if ((await writer.keeper.adopt(writer.keeper.ticket(), account, cookie.session)) === "adopted") writer.mine = writer.keeper.mine();
            }, adoptionEnds(account)),
          );
        };
        world.deliver(
          at,
          false,
          (to) => {
            if (to === step.tab || writer === undefined || writer.binding !== null) return;
            if (step.writes === "retire" || step.writes === "retireSame") {
              if (writer.on === null) return;
              writer.refused = true;
              writing.push(
                world.change(
                  () => writer.keeper.retire(),
                  () => true,
                ),
              );
            }
            if (step.writes !== "retire") signIn(step.writes === "other");
          },
          step.read,
        );
        if (writing.length > 0) {
          await Promise.all(writing);
          world.read(step.tab);
        }
      } else world.deliver(at, step.kind === "again");
    }
  }
  // Every signal not dropped arrives in the end.
  world.storage.full = false;
  while (world.queue.length > 0) world.deliver(0, false);
  for (let index = 0; index < TABS; index++) {
    assert.ok(!world.mustDrop(index), `held names follow true losses: tab ${index} kept a name past a true loss`);
    assert.ok(!world.mustLetGo(index), `an invite goes with a sign-in's end: tab ${index} kept one past a sign-out`);
  }
}

/** A sign-out in tab 0 that tab 1, asleep with a name held, hears only after the same person signed in again there (SOL-02). */
const SIGNED_OUT_THEN_IN: Step[] = [
  { kind: "signIn", tab: 0, account: 0 },
  { kind: "bind", tab: 0, ok: true },
  { kind: "signIn", tab: 1, account: 0 },
  { kind: "bind", tab: 1, ok: false },
  { kind: "hold", tab: 1 },
  { kind: "signOut", tab: 0, refused: false, cleared: "no" },
  { kind: "signIn", tab: 0, account: 0 },
  { kind: "bind", tab: 0, ok: true },
];

/** A refused sign-out in tab 0, whose new mark names tab 1's own session after its binding failed, heard late (OPUS-4). */
const REFUSED_OVER_A_FAILED_BINDING: Step[] = [
  { kind: "signIn", tab: 0, account: 0 },
  { kind: "bind", tab: 0, ok: true },
  { kind: "signIn", tab: 1, account: 0 },
  { kind: "bind", tab: 1, ok: false },
  { kind: "hold", tab: 1 },
  { kind: "signOut", tab: 0, refused: true, cleared: "no" },
  { kind: "republish", tab: 0 },
];

/** A sign-out in tab 0 whose message tab 1, with a name held, handles only after the server's answer emptied storage. */
const CLEARED_BEFORE_ITS_MESSAGE: Step[] = [
  { kind: "signIn", tab: 0, account: 0 },
  { kind: "bind", tab: 0, ok: true },
  { kind: "load", tab: 1 },
  { kind: "hold", tab: 1 },
  { kind: "signOut", tab: 0, refused: false, cleared: "untold" },
];

/** The device's first sign-in and its sign-out, both over before tab 1, which holds an invite, handles either's message. */
const SIGNED_IN_AND_CLEARED: Step[] = [
  { kind: "invite", tab: 1 },
  { kind: "signIn", tab: 0, account: 0 },
  { kind: "bind", tab: 0, ok: true },
  { kind: "signOut", tab: 0, refused: false, cleared: "untold" },
];

/** A sign-out by a tab whose binding failed, on a device that holds no mark yet, so it writes the first one there is, while tab 1 holds an invite. */
const SIGNED_OUT_WITHOUT_A_MARK: Step[] = [
  { kind: "invite", tab: 1 },
  { kind: "signInUnbound", tab: 0, account: 0 },
  { kind: "signOut", tab: 0, refused: false, cleared: "no" },
];

test("a tab hears its epoch, or the stored one it last read, go only for a true loss, once, and drops a held name for it, whatever the signals do and however long a tab sleeps (M4-HELD-CROSS-TAB, OPUS-1, SOL-01, SOL-02, OPUS-4)", async () => {
  await holdsAsync(
    fc.asyncProperty(fc.array(STEP, { minLength: 5, maxLength: 60 }), async (list) => {
      await run(list);
    }),
    20_000,
  );
});

test("the model holds on a sign-out heard after a sign-in again, and on a refused sign-out heard after its new mark over a failed binding (SOL-02, OPUS-4)", async () => {
  await run(SIGNED_OUT_THEN_IN);
  await run(REFUSED_OVER_A_FAILED_BINDING);
});

test("the model holds on a sign-out whose message is handled after `Clear-Site-Data` emptied storage, by a tab that read its sign-in and by one that read nothing", async () => {
  await run(CLEARED_BEFORE_ITS_MESSAGE);
  await run(SIGNED_IN_AND_CLEARED);
});

test("the model holds on a sign-out that writes the device's first mark, which is no sign-in's own", async () => {
  await run(SIGNED_OUT_WITHOUT_A_MARK);
});
