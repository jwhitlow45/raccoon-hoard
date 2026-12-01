/**
 * The campaign this device opened last, which `/` opens again while the
 * account is still a member of it (docs/design/m2-campaigns.md, section
 * 5.1, D-261201-22). Only its ID is kept, in this device's local storage,
 * so the server records no visit, and Sign out's `Clear-Site-Data` clears
 * it. It grants nothing: `/` asks the server before it opens the campaign.
 *
 * The shape of raccoon-vtt's client/lib/knownRooms.ts at commit
 * d2768be0258d: plain functions over a storage the caller may pass, so the
 * tests run without a DOM, and a storage that is missing or refuses costs
 * only the convenience.
 */

const KEY = "hoard.lastCampaign";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;

/** Storage that may be missing or refuse (private mode, blocked site data). */
function browserStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The ID kept, when it is one: anything could have written there. */
export function lastCampaign(storage: Storage | null = browserStorage()): string | null {
  try {
    const id = storage?.getItem(KEY) ?? null;
    return id !== null && UUID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Keeps the campaign a page just opened as the one `/` opens. */
export function rememberCampaign(id: string, storage: Storage | null = browserStorage()): void {
  if (!UUID.test(id)) return;
  try {
    storage?.setItem(KEY, id);
  } catch {
    // A full or refusing storage loses only the convenience.
  }
}

/** Forgets the campaign when it is the one kept, once the server said this account cannot open it. */
export function forgetCampaign(id: string, storage: Storage | null = browserStorage()): void {
  try {
    if (storage?.getItem(KEY) === id) storage.removeItem(KEY);
  } catch {
    // As above.
  }
}
