import type pg from "pg";
import { BUSY_CLOSE_MS, BUSY_GAP_MS, BUSY_RETRY_S, CLOSE, PAGES_A_SOCKET } from "#shared/live/limits.ts";
import type { ClosedWhy, LiveFacts, LiveMode, ModeMessage, ModeWhy, OpenedMessage } from "#shared/live/messages.ts";
import { PREVIEW_PARTY } from "#shared/preview.ts";
import { setPreview, withReadOnlyScope, withScope } from "../campaigns/scope.ts";
import { PoolBusy } from "../db.ts";
import { projectLive, projectLiveFacts, type LiveAccess } from "../pages/project.ts";
import { deliverPage, type OverloadLog, type SendBuffers, type Subscriber, type SubscriptionMessage } from "./deliver.ts";
import type { Executors } from "./executor.ts";
import type { Seat } from "./registry.ts";

/**
 * Pages opened over the socket (docs/design/m5-coediting.md, sections 1,
 * 5.2, 5.9 and 5.10): the access table and everything that keeps it exact.
 *
 * Each socket holds at most 4 pages open, one subscription each, with the
 * mode the projection gave it, read or edit, its reason, and the secrets
 * its viewer reads, and for a preview the previewed viewer. An `open` runs
 * on the campaign's executor as a task of the socket's account, its read
 * and its join in one task, so an open never reads before a change of
 * access and joins after its recheck. A `close` ends the subscription and
 * any open of the page at once, and only its empty task queues, for its
 * place in the account's bounds (D-261224-2). An open reads the page under
 * its viewer's scope, a preview's under `withReadOnlyScope()` with
 * `hoard.preview` set (D-261222-154), and a page its viewer may not read
 * answers `closed` with `gone` before anything is reserved, whatever the
 * reason (D-261222-119).
 *
 * A hold's recheck, and every 60 seconds the executor's own check
 * (server/live/rechecks.ts), read each viewer's pages once with
 * `projectLive()`, each account and each previewed viewer, a page hold's
 * page alone, and apply the difference: `closed` with `gone` for a page it
 * lost, `mode` for a mode or a reason that changed, with the page's facts
 * and a writer's revision, and `update` for secrets gained or lost with
 * the page's whole facts as the viewer now reads them (D-261223-138).
 */

/** One open page of a socket. */
export type Subscription = {
  readonly page: string;
  /** The number of the open it came from, which the `closed` that ends it carries (D-261225-1). */
  readonly o: number;
  /** The previewed viewer, `party` or a Player's account ID, or null for the socket's own. */
  readonly preview: string | null;
  mode: LiveMode;
  /** Why a viewer reads a page, null in edit mode, which a `mode` carries when it changes, as the mode does. */
  why: ModeWhy | null;
  /** The secrets the viewer reads, in its order. */
  secrets: string[];
};

/** What the access table needs of a socket. */
export type PageSocket = Omit<Subscriber, "pages"> & {
  readonly campaign: string;
  readonly seat: Seat;
  readonly pages: Map<string, Subscription>;
  /**
   * Each page an open is queued for or reading, with the open's number and
   * how to take it out of the queue. The 4 count these pages with those
   * held, each once.
   */
  readonly opening: Map<string, Opening>;
  /** Tasks queued and not yet started, which leave the queue with the socket. */
  readonly waiting: Set<() => boolean>;
  /** The last mode number given, raised by each `opened` and `mode`, so no number is reused on a socket. */
  modes: number;
  /**
   * When the socket first met its account's own waiting bounds, with no
   * admitted task and no gap of `BUSY_GAP_MS` between refusals since, else
   * null.
   */
  busySince: number | null;
  /** When the socket last met its account's own waiting bounds, else null. */
  busyLast: number | null;
  /** The most pages open at once. */
  mostPages: number;
};

/** An open waiting for its turn, or reading. */
export type Opening = { readonly o: number; readonly leave: () => boolean };

/** Who reads: an account, alone or previewing. */
export type Viewer = { account: string; preview: string | null };

/** One viewer's access to pages, and the facts of those `factsFor` names from it, read in one transaction. */
export type AccessFound = { access: Map<string, LiveAccess>; facts: Map<string, LiveFacts> };

/**
 * Reads one viewer's access to `pages`, and in the same read the facts of
 * the pages `factsFor` names from it, or null for a preview its DM may no
 * longer take.
 */
export type AccessRead = (campaign: string, viewer: Viewer, pages: readonly string[], factsFor: (access: Map<string, LiveAccess>) => string[]) => Promise<AccessFound | null>;

export type LivePagesDeps = {
  read: AccessRead;
  /**
   * Whether a write on `page`, or on the whole campaign, whose outcome a settle left unknown is still followed
   * (server/live/holds.ts), so an open of the page answers `busy` until the follow reads it final (D-261225-2).
   */
  followed: (campaign: string, page: string) => boolean;
  executors: Executors;
  buffers: SendBuffers;
  log: OverloadLog & { error(fields: Record<string, unknown>, msg: string): void };
  close: (s: PageSocket, code: number, reason: string) => void;
  now: () => number;
};

export class LivePages {
  readonly #d: LivePagesDeps;

  constructor(deps: LivePagesDeps) {
    this.#d = deps;
  }

  /** A socket closed: its waiting tasks leave the queue and its subscriptions go. */
  detach(s: PageSocket): void {
    for (const leave of s.waiting) leave();
    s.waiting.clear();
    s.opening.clear();
    s.pages.clear();
  }

  /**
   * `open`: one page more than 4 answers `too_many_pages` before anything
   * is read, so the answer never depends on the page. Opening a page the
   * socket holds or is opening replaces it: only the latest open of a page
   * joins.
   */
  open(s: PageSocket, page: string, preview: string | null, o: number, bytes: number): void {
    if (!s.pages.has(page) && !s.opening.has(page) && placesTaken(s) >= PAGES_A_SOCKET) {
      this.#closed(s, page, o, "too_many_pages");
      return;
    }
    s.opening.get(page)?.leave();
    // Set before the task can start, since a task never starts inside the executor's `queue()`.
    let opening: Opening | null = null;
    const leave = this.#task(s, bytes, async () => {
      try {
        await this.#join(s, page, preview, o, () => s.opening.get(page) === opening);
      } finally {
        if (s.opening.get(page) === opening) s.opening.delete(page);
      }
    });
    if (leave === null) {
      // The tab reads the page as closed, so a subscription it held goes too, and an earlier open still reading never joins.
      s.opening.delete(page);
      this.#lost(s, page, o, "busy", BUSY_RETRY_S);
      return;
    }
    opening = { o, leave };
    s.opening.set(page, opening);
  }

  /**
   * `close`: the subscription and any open of the page go at once, so
   * nothing about the page reaches the tab after its close, and losing a
   * page early only narrows what the socket receives (D-261224-2). The task
   * still queues, for its place in the account's bounds alone.
   */
  close(s: PageSocket, page: string, bytes: number): void {
    s.opening.get(page)?.leave();
    s.opening.delete(page);
    s.pages.delete(page);
    this.#task(s, bytes, async () => {});
  }

  /**
   * Reads again the subscriptions a recheck covers, on the campaign's
   * executor: those on one page, or with `page` null every subscription of
   * `sockets`, and applies the difference. A failed read throws, and its
   * caller ends the sockets.
   */
  async recheck(campaign: string, sockets: readonly PageSocket[], page: string | null): Promise<void> {
    const viewers = new Map<string, { viewer: Viewer; subs: Array<{ s: PageSocket; sub: Subscription }> }>();
    for (const s of sockets) {
      if (s.closing || s.seat.ended) continue;
      for (const sub of s.pages.values()) {
        if (page !== null && sub.page !== page) continue;
        const key = `${s.account} ${sub.preview ?? ""}`;
        let group = viewers.get(key);
        if (!group) viewers.set(key, (group = { viewer: { account: s.account, preview: sub.preview }, subs: [] }));
        group.subs.push({ s, sub });
      }
    }
    for (const { viewer, subs } of viewers.values()) await this.#apply(campaign, viewer, subs);
  }

  /**
   * Ends `page`'s subscription on every socket that holds it, with no read, as a hold whose outcome stayed unknown must
   * (D-261223-134), and answers how many it ended. One with no open of the page queued behind it answers `busy` with its
   * retry, not `gone`, so the tab opens the page again, and none deletes its device copy for a write that may never have
   * landed. One with an open queued goes without a word, since the tab waits for that open's answer, and the open stays
   * queued: it reads for itself, as a retry would, `gone` without access and `busy` while the write is followed, so
   * nothing here tells a hidden page from a missing one (D-261225-2).
   */
  drop(sockets: readonly PageSocket[], page: string): number {
    let dropped = 0;
    for (const s of sockets) {
      const held = s.pages.get(page);
      if (!held) continue;
      dropped++;
      if (s.opening.has(page)) s.pages.delete(page);
      else this.#lost(s, page, held.o, "busy", BUSY_RETRY_S);
    }
    return dropped;
  }

  /**
   * Queues a task of the socket's account, answering how to take it out, or null past the account's bounds, which counts
   * toward `4011`, or past the server's cap, which does not.
   */
  #task(s: PageSocket, bytes: number, fn: () => Promise<void>): (() => boolean) | null {
    let leave: (() => boolean) | null = null;
    const queued = this.#d.executors.queue(s.campaign, s.account, bytes, (release) => {
      if (leave) s.waiting.delete(leave);
      if (s.closing) {
        release();
        return;
      }
      fn()
        .catch((err: unknown) => {
          this.#d.log.error({ err, campaignId: s.campaign, accountId: s.account, socketId: s.id }, "live task failed");
          this.#d.close(s, CLOSE.internal, "internal error");
        })
        .finally(release);
    });
    if ("refused" in queued) {
      // The server's cap answers `busy` alone: only the account's own bounds count toward `4011` (D-261222-161).
      if (queued.refused === "server") {
        this.#d.log.warn({ cap: "waiting", bytes: this.#d.executors.input.total }, "server overload");
        return null;
      }
      const now = this.#d.now();
      if (s.busySince === null || s.busyLast === null || now - s.busyLast >= BUSY_GAP_MS) s.busySince = now;
      s.busyLast = now;
      if (now - s.busySince >= BUSY_CLOSE_MS && !s.closing) {
        this.#d.log.warn({ campaignId: s.campaign, accountId: s.account, socketId: s.id, rate: "waiting" }, "socket abuse");
        this.#d.close(s, CLOSE.waiting, "waiting");
      }
      return null;
    }
    s.busySince = null;
    s.busyLast = null;
    const taken = (leave = () => {
      s.waiting.delete(taken);
      return queued.leave();
    });
    s.waiting.add(taken);
    return taken;
  }

  /**
   * An open's read and join, in one task, so no recheck falls between them. An open no longer the page's latest joins
   * nothing. A page a write still followed covers answers `busy` after the read, and only with access, so it names no
   * page its viewer cannot read (D-261225-2).
   */
  async #join(s: PageSocket, page: string, preview: string | null, o: number, latest: () => boolean): Promise<void> {
    if (s.closing || s.seat.ended || !latest()) return;
    // Asked before the read: a follow that ends during it leaves `busy`, which a retry corrects, never a stale join.
    const followed = this.#d.followed(s.campaign, page);
    const viewer = { account: s.account, preview };
    let read: AccessFound | null;
    try {
      read = await this.#d.read(s.campaign, viewer, [page], (access) => (access.has(page) ? [page] : []));
    } catch (err) {
      // No free connection is the server's to answer: the tab opens the page again, and its other pages stay.
      if (!(err instanceof PoolBusy)) throw err;
      if (s.closing || s.seat.ended || !latest()) return;
      this.#lost(s, page, o, "busy", BUSY_RETRY_S);
      return;
    }
    const access = read?.access.get(page);
    const facts = read?.facts.get(page);
    if (s.closing || s.seat.ended || !latest()) return;
    if (!access || !facts) {
      this.#lost(s, page, o, "gone");
      return;
    }
    if (followed) {
      this.#lost(s, page, o, "busy", BUSY_RETRY_S);
      return;
    }
    const sub: Subscription = { page, o, preview, mode: access.edit ? "edit" : "read", why: access.why, secrets: access.secrets.map((x) => x.id) };
    s.pages.set(page, sub);
    s.mostPages = Math.max(s.mostPages, s.pages.size);
    const opened: OpenedMessage = { t: "opened", page, o, mode: sub.mode, m: ++s.modes, secrets: access.secrets, facts };
    if (access.rev !== null) opened.rev = access.rev;
    this.#send(s, opened);
  }

  /** Applies one viewer's new access to each of its subscriptions. */
  async #apply(campaign: string, viewer: Viewer, subs: ReadonlyArray<{ s: PageSocket; sub: Subscription }>): Promise<void> {
    const pages = [...new Set(subs.map((x) => x.sub.page))];
    // Facts are read in the same transaction for each page whose mode, reason or secrets changed for any of the viewer's subscriptions.
    const read = await this.#d.read(campaign, viewer, pages, (access) =>
      pages.filter((page) => {
        const now = access.get(page);
        return now !== undefined && subs.some(({ sub }) => sub.page === page && (changedMode(sub, now) || !same(sub.secrets, now.secrets.map((x) => x.id))));
      }),
    );
    for (const { s, sub } of subs) {
      if (s.closing || s.pages.get(sub.page) !== sub) continue;
      const access = read?.access.get(sub.page);
      if (!access) {
        this.#lost(s, sub.page, sub.o, "gone");
        continue;
      }
      const facts = read?.facts.get(sub.page);
      if (changedMode(sub, access)) {
        if (!facts) throw new Error("a page whose mode changed was read without its facts");
        sub.mode = access.edit ? "edit" : "read";
        sub.why = access.why;
        const msg: ModeMessage = { t: "mode", page: sub.page, mode: sub.mode, m: ++s.modes, facts };
        if (access.why !== null) msg.why = access.why;
        if (access.rev !== null) msg.rev = access.rev;
        this.#send(s, msg);
      }
      const ids = access.secrets.map((x) => x.id);
      if (same(sub.secrets, ids)) continue;
      const before = new Set(sub.secrets);
      const after = new Set(ids);
      const add = access.secrets.filter((x) => !before.has(x.id));
      const remove = sub.secrets.filter((id) => !after.has(id));
      if (!facts) throw new Error("a page whose secrets changed was read without its facts");
      // The list changes before the message goes, so the delivery's check reads the subscription as it now is.
      sub.secrets = ids;
      this.#send(s, { t: "update", page: sub.page, secrets: { ...(add.length > 0 ? { add } : {}), ...(remove.length > 0 ? { remove } : {}), order: ids }, facts });
    }
  }

  #send(s: PageSocket, msg: SubscriptionMessage): void {
    deliverPage(s, msg, this.#d.buffers, this.#d.log);
  }

  /** Ends a page's subscription. An open of the page still queued keeps its place, and answers for itself. */
  #lost(s: PageSocket, page: string, o: number, why: ClosedWhy, retry?: number): void {
    s.pages.delete(page);
    this.#closed(s, page, o, why, retry);
  }

  #closed(s: PageSocket, page: string, o: number, why: ClosedWhy, retry?: number): void {
    this.#send(s, retry === undefined ? { t: "closed", page, o, why } : { t: "closed", page, o, why, retry });
  }
}

/**
 * The access table's read from the database: one viewer's access to
 * `pages` under its scope, and in the same transaction the facts of the
 * pages `factsFor` names from it, or null for a preview its DM may no
 * longer take: one who is no DM, or of an account that is no Player there
 * now (docs/design/m4-audiences.md, section 5.4).
 */
export function readAccess(pool: pg.Pool): AccessRead {
  return async (campaign, viewer, pages, factsFor) => {
    const actor = { account: viewer.account, campaign };
    const body = async (tx: pg.PoolClient) => {
      const access = await projectLive(tx, campaign, pages);
      const facts = new Map<string, LiveFacts>();
      for (const page of factsFor(access)) facts.set(page, await projectLiveFacts(tx, campaign, page, access.get(page)!.rev !== null));
      return { access, facts };
    };
    // A socket's task runs in the async context of whatever request started the executor's turn, so its read must mark no work done there.
    if (viewer.preview === null) return withScope(pool, actor, body, { readsOnly: true });
    const preview = viewer.preview;
    return withReadOnlyScope(pool, actor, async (tx) => {
      const { rows } = await tx.query<{ dm: boolean; player: boolean }>(
        `select exists (select 1 from campaign_members m where m.campaign_id = $1 and m.account_id = $2 and m.role = 'dm') as dm,
                ($3::text = $4 or exists (select 1 from campaign_members m where m.campaign_id = $1 and m.account_id::text = $3 and m.role = 'player')) as player`,
        [campaign, viewer.account, preview, PREVIEW_PARTY],
      );
      if (rows[0]?.dm !== true || rows[0]?.player !== true) return null;
      await setPreview(tx, preview);
      return body(tx);
    });
  };
}

/** Whether a subscription's mode or the reason for it differs from what the viewer's access now gives. */
function changedMode(sub: Subscription, access: LiveAccess): boolean {
  return (access.edit ? "edit" : "read") !== sub.mode || access.why !== sub.why;
}

/** The pages a socket holds or is opening, each once: what the 4 count. */
function placesTaken(s: PageSocket): number {
  let taken = s.pages.size;
  for (const page of s.opening.keys()) if (!s.pages.has(page)) taken++;
  return taken;
}

function same(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
