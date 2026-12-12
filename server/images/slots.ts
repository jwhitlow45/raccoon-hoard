import { ImageError } from "./errors.ts";

/**
 * Intake slots (docs/design/m4b-images.md, sections 5.2, 5.11 and 7): the
 * bound on how many upload bodies the server streams to disk and decodes
 * at once. A slot is taken before the first body byte is read and held
 * through receiving, decoding and cleanup, so temporary data on the image
 * volume is bounded by the slots times the size cap.
 *
 * - 4 slots on the server.
 * - 2 a campaign, so one campaign cannot take the whole server (D-261208-135).
 * - 1 an account. Phones at one table often share an address, so a count
 *   per address would make a Player's upload wait on the DM's (D-261208-115).
 *
 * Fetches by address count in a set of their own, `FETCH_SLOT_LIMITS`.
 *
 * Copied from raccoon-vtt's server/assets/slots.ts at commit
 * 282963d130ec, as `IntakeSlots` counted per account and campaign, with no
 * pinned rooms or room imports.
 */
export type SlotRequest = { campaignId: string; accountId: string };

export type SlotLimits = { total: number; perCampaign: number; perAccount: number };

export const DEFAULT_SLOT_LIMITS: SlotLimits = { total: 4, perCampaign: 2, perAccount: 1 };

/**
 * A fetch by address holds a slot of its own kind, apart from the intake
 * slots: 4 on the server and 1 an account (section 7). A campaign's share
 * is the server's, since its fetches wait on outside hosts, not on this
 * server's disk, and the decoder's queue still bounds their decodes.
 */
export const FETCH_SLOT_LIMITS: SlotLimits = { total: 4, perCampaign: 4, perAccount: 1 };

/** Seconds a refusal for a full set of slots asks the client to wait (section 7). */
export const SLOT_RETRY_SECONDS = 2;

export class IntakeSlots {
  readonly limits: SlotLimits;
  #inUse = 0;
  #byAccount = new Map<string, number>();
  #byCampaign = new Map<string, number>();

  constructor(limits: SlotLimits = DEFAULT_SLOT_LIMITS) {
    this.limits = limits;
  }

  get inUse(): number {
    return this.#inUse;
  }

  /** How many slots one campaign or one account holds, for the tests' checks that every slot comes back. */
  held(kind: "campaign" | "account", id: string): number {
    return (kind === "campaign" ? this.#byCampaign : this.#byAccount).get(id) ?? 0;
  }

  /**
   * Takes a slot, or answers `503 busy` with Retry-After. The returned
   * function gives the slot back and is safe to call more than once.
   */
  acquire(req: SlotRequest): () => void {
    const release = this.tryAcquire(req);
    if (!release) throw new ImageError(503, "busy", { retryAfter: SLOT_RETRY_SECONDS });
    return release;
  }

  tryAcquire(req: SlotRequest): (() => void) | null {
    const l = this.limits;
    if (this.#inUse >= l.total) return null;
    if ((this.#byAccount.get(req.accountId) ?? 0) >= l.perAccount) return null;
    if ((this.#byCampaign.get(req.campaignId) ?? 0) >= l.perCampaign) return null;

    this.#inUse++;
    bump(this.#byAccount, req.accountId, 1);
    bump(this.#byCampaign, req.campaignId, 1);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#inUse--;
      bump(this.#byAccount, req.accountId, -1);
      bump(this.#byCampaign, req.campaignId, -1);
    };
  }
}

function bump(map: Map<string, number>, key: string, delta: number): void {
  const next = (map.get(key) ?? 0) + delta;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}
