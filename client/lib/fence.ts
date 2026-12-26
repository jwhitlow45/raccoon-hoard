import { copyForgotten, device } from "./device.ts";
import { parseEpoch } from "./deviceStore.ts";
import type { Role } from "#shared/campaigns.ts";
import type { Page } from "#shared/pages.ts";
import { Hold } from "./hold.ts";
import { forgetTabDeletes } from "./keptText.ts";
import { typedAs } from "./keptTyped.ts";
import { sessionGeneration } from "./session.ts";

/*
 * One fence for every flow that can outlive its start
 * (docs/design/m3-pages.md, section 5.6): a read and what its `404`
 * deletes, a take-up of the page's copy, a copy's properties sent again, a
 * background send and a cleanup. The flow takes the fence as it starts,
 * and every effect it has after a wait, a write or deletion in storage, a
 * request, a mode the editor shows or an event the page's store takes,
 * asks `stands()` just before it acts. The sign-in generation alone misses
 * a sign-out that failed on the server, which publishes the same account
 * again under a new mark, and the account alone misses that and a page
 * another tab took meanwhile, so the fence holds all of them. Its storage
 * part is asked again under `hoard.storage`: the epoch, mark included, by
 * `DeviceStore`'s guard checks and `forget()`, and the hold by `claim()`.
 *
 * A flow that waits for a page's lock takes its fence before it asks, and
 * joins it with the acquisition it gets (`withHold()`), never with an
 * epoch read after the wait (M3D-SEC-12). `fencedAsk()` and
 * `fencedRequest()` do both in that order for every such flow but the
 * copy sender, whose run checks its own guard. Each acquisition is a `Hold` of
 * its own that ends for good when that acquisition does, so a fence taken
 * under one never stands again, whatever the same lock does later
 * (M3D-ASTRA-23, M3D-SEC-13).
 */

export type Fence = {
  /** The sign-in this tab was on, `sessionGeneration()`. */
  readonly since: number;
  /** This tab's epoch, its mark included, and the account it names: null while the tab keeps no copies. */
  readonly epoch: string | null;
  readonly account: string | null;
  /** The acquisition of the page's lock the flow holds, or the run it belongs to, where it has one. */
  readonly hold: Hold | null;
};

/** The fence of a flow that starts now, with the hold it starts with, if any. */
export function fenceNow(hold: Hold | null = null): Fence {
  const epoch = device().epochs.mine();
  return { since: sessionGeneration(), epoch, account: parseEpoch(epoch)?.account ?? null, hold };
}

/** `fence`, taken before its flow asked for a page's lock, joined with the acquisition the flow got. */
export function withHold(fence: Fence, acquisition: Hold): Fence {
  return { ...fence, hold: fence.hold === null ? acquisition : new Hold(fence.hold, acquisition) };
}

/** What a flow that asked for a page's lock got: the lock's answer, and the acquisition with its fence, when granted. */
export type Asked<T> = { answer: T; got: { acquisition: Hold; fence: Fence } | null };

/**
 * Asks for a page's lock as every flow that waits for one does (the
 * editor's opening, **Edit here** and **Discard and edit here**): the
 * fence is taken before `ask`, within the run `within`, and joined with
 * the acquisition `acquisition` finds in the answer, so a sign-out or a
 * new mark while the lock manager made the flow wait fails it
 * (M3D-SEC-12).
 */
export async function fencedAsk<T>(within: Hold | null, ask: () => Promise<T>, acquisition: (answer: T) => Hold | null): Promise<Asked<T>> {
  const fence = fenceNow(within);
  const answer = await ask();
  const got = acquisition(answer);
  return { answer, got: got === null ? null : { acquisition: got, fence: withHold(fence, got) } };
}

/**
 * Holds lock `name` while `run` runs, as **Discard my changes** does: the
 * fence is taken before asking and joined with an acquisition of its own,
 * which ends as the request settles, a steal's rejection included, so
 * neither a sign-out while the lock manager made it wait nor a steal
 * meanwhile lets `run` act (M3D-SEC-12). `run` gets null when the lock was
 * not granted. Needs Web Locks.
 */
export function fencedRequest<T>(locks: LockManager, name: string, options: LockOptions, run: (fence: Fence | null) => Promise<T>): Promise<T> {
  const fence = fenceNow();
  const acquisition = new Hold();
  return locks.request(name, options, (lock) => run(lock === null ? null : withHold(fence, acquisition))).finally(() => acquisition.end());
}

/**
 * Whether the flow that took `fence` may still act: the same sign-in, the
 * same epoch and mark, and its hold not ended. A fence taken with no
 * epoch, as before the sign-in's own is adopted, has no epoch part: the
 * flow keeps nothing on the device, as `forgetCopies()` and the take-up
 * check, and the sign-in part still holds it.
 */
export function stands(fence: Fence): boolean {
  if (fence.since !== sessionGeneration()) return false;
  if (fence.epoch !== null && device().epochs.mine() !== fence.epoch) return false;
  return fence.hold === null || fence.hold.holds();
}

/**
 * A page or a campaign this account can no longer read (`404`) takes its
 * copies on this device with it, whatever tab holds them (section 5.6):
 * those of the sign-in whose request met the `404`, while its fence
 * stands, and under `hoard.storage` only while its epoch, mark included,
 * is still the stored one, so a late answer never deletes the next
 * sign-in's, even the same account's under a new mark (M3D-SEC-08,
 * M3D-ASTRA-18).
 */
export function forgetCopies(which: { page: string } | { campaign: string }, fence: Fence): void {
  if (!stands(fence) || fence.epoch === null || fence.account === null) return;
  const { store } = device();
  for (const { page, edits } of store.copies(fence.account)) if ("page" in which ? page === which.page : edits.campaign === which.campaign) copyForgotten(page);
  void store.forget(fence.account, fence.epoch, which);
}

/** A request about a campaign: its fence, and its number among those this tab began. */
export type CampaignAsk = { readonly fence: Fence; readonly n: number };

let asks = 0;
/** The number of the newest request that told what this account is, by campaign. */
const told = new Map<string, number>();

/** A request about a campaign that starts now. */
export function campaignAsk(): CampaignAsk {
  return { fence: fenceNow(), n: ++asks };
}

/**
 * The answer to `ask` says that this account is `role` in the campaign, or
 * with null that it can no longer read it, and what the device and this
 * tab's memory keep of its pages follows. That holds once its screen is
 * gone too, since the sender of kept copies passes over one that waits on
 * the person (`waitsOnPerson()`), so nothing else might take it (NL-11).
 * Answers come in any order, so one changes nothing once a request begun
 * later was answered (NL-09). `id` may be in capitals, as an address can
 * write it, and the pages kept name their campaign as the server does.
 */
export function campaignTold(id: string, role: Role | null, { fence, n }: CampaignAsk): void {
  const campaign = id.toLowerCase();
  if (!stands(fence) || n < (told.get(campaign) ?? 0)) return;
  told.set(campaign, n);
  typedAs(campaign, role);
  if (role === null) forgetCopies({ campaign }, fence);
  else if (role !== "dm") forgetDmCopies(campaign, fence);
}

/**
 * This account left the campaign or deleted it, as the answer to a request
 * of `fence` just said: what a request begun before that answer may still
 * say of it is older.
 */
export function campaignEnded(campaign: string, fence: Fence): void {
  campaignTold(campaign, null, { fence, n: ++asks });
}

/**
 * Whether a page answer was made for a DM of its campaign: only a DM's
 * carries the audience's Players as `readers`, an empty list for any
 * audience but chosen (docs/design/m4-audiences.md, section 5.3). A
 * previewed answer is the viewer's, so a caller asks this only of reads
 * sent without the header.
 */
export function dmAnswer(page: Pick<Page, "audience">): boolean {
  return Array.isArray(page.audience.readers);
}

/**
 * An answer that shows this account is no DM of a campaign any more takes
 * every copy it keeps of that campaign's DM pages, whatever tab holds them
 * and whatever they hold, and leaves its own only-me pages' copies
 * (docs/design/m4-audiences.md, section 5.7, D-261206-42): text another DM
 * moved into a secret after a copy was made carries no mark of it. As
 * `forgetCopies()`, only while the fence of the request that read it
 * stands, and only under the epoch it began under. Each page whose copy
 * held edits says so when it shows. A previewed answer never calls this:
 * it says what the previewed viewer reads, not what the DM is (OPUS-27).
 */
export function forgetDmCopies(campaign: string, fence: Fence): void {
  if (!stands(fence)) return;
  // What this tab keeps of the DM pages' saves goes too, on a device that keeps no copy as well (M4C2-SEC-11).
  forgetTabDeletes(campaign);
  if (fence.epoch === null || fence.account === null) return;
  const { store } = device();
  const which = { campaign, dm: true as const };
  if (!store.copies(fence.account).some(({ edits }) => edits.campaign === campaign && edits.dm === true)) return;
  for (const { page, edits } of store.copies(fence.account)) if (edits.campaign === campaign && edits.dm === true) copyForgotten(page, "former_dm");
  void store.forget(fence.account, fence.epoch, which);
}
