import { SOCKET_CAPS, WAITING } from "#shared/live/limits.ts";
import { liveKey } from "./keys.ts";

/**
 * Each campaign's executor (docs/design/m5-coediting.md, section 5.2,
 * D-261222-132, D-261222-34, D-261222-40): every task that reads or
 * changes who sees what in a campaign runs on it, one at a time. Each
 * account's tasks run in the order they arrived, and the executor turns
 * fairly between the accounts with tasks waiting, a task at a time. The
 * system's own work, the 60-second check and later the timed stores and
 * unloads, takes a turn of its own under `SYSTEM`, so it never waits
 * behind one account's queue.
 *
 * A task holds its executor from its start until it releases it, so a
 * hold runs its write's transaction and its recheck with nothing else of
 * the campaign between. A task that needs several campaigns takes their
 * executors in ascending campaign ID, the order the database's campaign
 * locks use, holding no transaction while it waits (section 6, rule 1).
 *
 * An account holds at most 200 tasks and 2 MiB of input waiting on one
 * executor, checked once, before a task is queued, and the server at most
 * 64 MiB of waiting input, of which every account's floor of 64 KiB is
 * kept free up front: past the server's cap only an account above its
 * floor is refused (section 7, Waiting input). Bytes leave the counts as
 * their task starts, or leaves the queue unstarted.
 */

/** The account key of the system's own turn. Not a UUID, so no account shares it. */
export const SYSTEM = "system";

/** Why a task was not queued: its account's own bounds on this executor, or the server's waiting input above the account's floor. */
export type Refusal = "account" | "server";

/** A task's place in a queue, until it starts or leaves. */
type Waiting = {
  readonly account: string;
  readonly bytes: number;
  /** Whether its bytes count against the server's waiting input, as a socket's do, and not a route's hold, which the hold capacity counts. */
  readonly input: boolean;
  readonly start: (release: () => void) => void;
  started: boolean;
  left: boolean;
};

/** The server's waiting input, by account, with what the accounts hold above their floors. */
export class WaitingInput {
  readonly server: number;
  readonly floor: number;
  readonly floorAccounts: number;
  #aboveFloors = 0;
  readonly #byAccount = new Map<string, number>();

  constructor(limits: { server?: number; floor?: number; floorAccounts?: number } = {}) {
    this.server = limits.server ?? WAITING.server;
    this.floor = limits.floor ?? WAITING.floor;
    this.floorAccounts = limits.floorAccounts ?? SOCKET_CAPS.floorAccounts;
  }

  /** What the cap leaves above every account's floor, kept free up front. */
  get aboveFloorCap(): number {
    return this.server - this.floor * this.floorAccounts;
  }

  held(account: string): number {
    return this.#byAccount.get(account) ?? 0;
  }

  /** Every waiting byte across the server. */
  get total(): number {
    let sum = 0;
    for (const bytes of this.#byAccount.values()) sum += bytes;
    return sum;
  }

  /** Whether `bytes` more from the account would pass what the server keeps above the floors. An account inside its floor never does. */
  past(account: string, bytes: number): boolean {
    const held = this.held(account);
    const growth = this.#above(held + bytes) - this.#above(held);
    return growth > 0 && this.#aboveFloors + growth > this.aboveFloorCap;
  }

  add(account: string, bytes: number): void {
    const held = this.held(account);
    this.#aboveFloors += this.#above(held + bytes) - this.#above(held);
    if (held + bytes === 0) this.#byAccount.delete(account);
    else this.#byAccount.set(account, held + bytes);
  }

  #above(bytes: number): number {
    return Math.max(0, bytes - this.floor);
  }
}

export type ExecutorLimits = { tasks: number; bytes: number };

/** One campaign's executor. */
export class Executor {
  readonly campaign: string;
  readonly limits: ExecutorLimits;
  readonly #input: WaitingInput;
  readonly #queues = new Map<string, Waiting[]>();
  /** The accounts with tasks waiting, in turn order: the next to run is first. */
  readonly #turns: string[] = [];
  readonly #counts = new Map<string, { tasks: number; bytes: number }>();
  #running = false;
  /** Called when the executor runs nothing and nothing waits, so its owner may drop it. */
  onIdle: (() => void) | null = null;

  constructor(campaign: string, input: WaitingInput, limits: Partial<ExecutorLimits> = {}) {
    this.campaign = campaign;
    this.#input = input;
    this.limits = { tasks: WAITING.tasks, bytes: WAITING.bytes, ...limits };
  }

  get idle(): boolean {
    return !this.#running && this.#turns.length === 0;
  }

  get running(): boolean {
    return this.#running;
  }

  /** Tasks and bytes the account holds waiting here. */
  waiting(account: string): { tasks: number; bytes: number } {
    return this.#counts.get(account) ?? { tasks: 0, bytes: 0 };
  }

  /** The bound `bytes` more of the account's input would pass, or null. The system's own turn has none. */
  refuses(account: string, bytes: number): Refusal | null {
    if (account === SYSTEM) return null;
    if (this.#over(account, bytes)) return "account";
    if (this.#input.past(account, bytes)) return "server";
    return null;
  }

  /** Whether one more task of `bytes` passes the account's own bounds here. */
  #over(account: string, bytes: number): boolean {
    if (account === SYSTEM) return false;
    const w = this.waiting(account);
    return w.tasks + 1 > this.limits.tasks || w.bytes + bytes > this.limits.bytes;
  }

  /**
   * Queues a task for the account, which `start` begins with the executor
   * held, handing it the function that releases it. Answers a function
   * that takes the task out of the queue when it has not started, true
   * then, or the bound that refused it. A queued task always gets its
   * turn, so its owner must release the executor once started. `input`
   * false keeps its bytes out of the server's waiting input, for a route's
   * hold, which the hold capacity counts instead.
   */
  queue(account: string, bytes: number, start: (release: () => void) => void, input = true): { leave: () => boolean } | { refused: Refusal } {
    const refused: Refusal | null = this.#over(account, bytes) ? "account" : input && account !== SYSTEM && this.#input.past(account, bytes) ? "server" : null;
    if (refused !== null) return { refused };
    const task: Waiting = { account, bytes, input, start, started: false, left: false };
    let queue = this.#queues.get(account);
    if (!queue) {
      this.#queues.set(account, (queue = []));
      this.#turns.push(account);
    }
    queue.push(task);
    this.#count(account, 1, bytes, input);
    // Never started inside this call, so the caller holds the task's handle before it runs.
    queueMicrotask(() => this.#next());
    return {
      leave: () => {
        if (task.started || task.left) return false;
        task.left = true;
        this.#count(account, -1, -bytes, input);
        const q = this.#queues.get(account);
        if (q) {
          q.splice(q.indexOf(task), 1);
          if (q.length === 0) this.#dropTurn(account);
        }
        this.#maybeIdle();
        return true;
      },
    };
  }

  /** Runs `fn` as one task of the account with the executor held, or answers the bound that refused it. */
  async run<T>(account: string, bytes: number, fn: () => Promise<T>): Promise<{ value: T } | { refused: Refusal }> {
    let refused: Refusal | null = null;
    const value = await new Promise<T>((resolve, reject) => {
      const queued = this.queue(account, bytes, (release) => {
        // A function that throws before it returns its promise still releases the executor and answers its caller.
        Promise.resolve()
          .then(fn)
          .then(
          (v) => {
            release();
            resolve(v);
          },
          (err: unknown) => {
            release();
            reject(err);
          },
        );
      });
      if ("refused" in queued) {
        refused = queued.refused;
        resolve(undefined as T);
      }
    });
    return refused === null ? { value } : { refused };
  }

  #count(account: string, tasks: number, bytes: number, input: boolean): void {
    const w = this.waiting(account);
    const next = { tasks: w.tasks + tasks, bytes: w.bytes + bytes };
    if (next.tasks === 0) this.#counts.delete(account);
    else this.#counts.set(account, next);
    if (input && account !== SYSTEM) this.#input.add(account, bytes);
  }

  #dropTurn(account: string): void {
    this.#queues.delete(account);
    const at = this.#turns.indexOf(account);
    if (at >= 0) this.#turns.splice(at, 1);
  }

  /** Starts the next account's first task, then moves that account to the back of the turns, when nothing runs. */
  #next(): void {
    if (this.#running) return;
    const account = this.#turns.shift();
    if (account === undefined) return;
    const queue = this.#queues.get(account)!;
    const task = queue.shift()!;
    if (queue.length === 0) this.#queues.delete(account);
    else this.#turns.push(account);
    task.started = true;
    this.#count(account, -1, -task.bytes, task.input);
    this.#running = true;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#running = false;
      // The next task starts on a later turn of the event loop, so a long run of tasks never grows the stack.
      setImmediate(() => {
        this.#next();
        this.#maybeIdle();
      });
    };
    try {
      task.start(release);
    } catch {
      release();
    }
  }

  #maybeIdle(): void {
    if (this.idle) this.onIdle?.();
  }
}

/** The server's executors, one a campaign while it has work or sockets, and the waiting input they share. */
export class Executors {
  readonly input: WaitingInput;
  readonly limits: Partial<ExecutorLimits>;
  readonly #byCampaign = new Map<string, Executor>();
  /** Campaigns that keep their executor while idle, as one with sockets does, with how many keep it. */
  readonly #kept = new Map<string, number>();

  constructor(opts: { input?: WaitingInput; limits?: Partial<ExecutorLimits> } = {}) {
    this.input = opts.input ?? new WaitingInput();
    this.limits = opts.limits ?? {};
  }

  /** The campaign's executor, made when it has none. */
  of(campaign: string): Executor {
    let ex = this.#byCampaign.get(liveKey(campaign));
    if (!ex) {
      ex = new Executor(campaign, this.input, this.limits);
      const made = ex;
      made.onIdle = () => {
        if (!this.#kept.has(campaign) && this.#byCampaign.get(campaign) === made) this.#byCampaign.delete(campaign);
      };
      this.#byCampaign.set(campaign, ex);
    }
    return ex;
  }

  /** Queues a task on the campaign's executor, made when it has none, in the same turn of the event loop, so an idle one dropped meanwhile is never used. */
  queue(campaign: string, account: string, bytes: number, start: (release: () => void) => void, input = true): { leave: () => boolean } | { refused: Refusal } {
    return this.of(campaign).queue(account, bytes, start, input);
  }

  /** Runs `fn` as one task on the campaign's executor, or answers the bound that refused it. */
  run<T>(campaign: string, account: string, bytes: number, fn: () => Promise<T>): Promise<{ value: T } | { refused: Refusal }> {
    return this.of(campaign).run(account, bytes, fn);
  }

  /** The campaign's executor when it has one. */
  find(campaign: string): Executor | undefined {
    return this.#byCampaign.get(campaign);
  }

  campaigns(): string[] {
    return [...this.#byCampaign.keys()];
  }

  /** Keeps the campaign's executor while something, such as a socket, needs it, until the matching `unkeep()`. */
  keep(campaign: string): void {
    this.#kept.set(campaign, (this.#kept.get(campaign) ?? 0) + 1);
    this.of(campaign);
  }

  unkeep(campaign: string): void {
    const left = (this.#kept.get(campaign) ?? 1) - 1;
    if (left > 0) {
      this.#kept.set(campaign, left);
      return;
    }
    this.#kept.delete(campaign);
    const ex = this.#byCampaign.get(campaign);
    if (ex?.idle) this.#byCampaign.delete(campaign);
  }
}
