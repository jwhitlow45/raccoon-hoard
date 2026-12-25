import { useMemo, useSyncExternalStore } from "react";
import { COPY_PREFIX, DeviceStore, ENDED_KEY, EPOCH_KEY, parseEpoch, type Edits, type KeyValue } from "./deviceStore.ts";
import { EpochKeeper } from "./epoch.ts";

/*
 * This tab's device store and epoch (docs/design/m3-pages.md, section 5.6),
 * made on first use: `localStorage`, the `hoard.storage` Web Lock, and the
 * `hoard.epoch` BroadcastChannel with the `storage` event as its fallback.
 * Outside a browser, as in the unit tests, there is no storage, so nothing
 * is kept.
 */

const STORAGE_LOCK = "hoard.storage";
const CHANNEL = "hoard.epoch";

type Device = { store: DeviceStore; epochs: EpochKeeper };

let made: Device | null = null;
const copyListeners = new Set<() => void>();
/** Raised by each change to the copies, so a hook reads them again. */
let copiesVersion = 0;

function copiesChanged(): void {
  copiesVersion++;
  for (const listener of [...copyListeners]) listener();
}

function browserStorage(): KeyValue | null {
  // Outside a page there is none: Node's own `localStorage` warns when read without a file.
  if (typeof document === "undefined") return null;
  return typeof localStorage === "undefined" ? null : localStorage;
}

/** `hoard.storage`: one tab at a time, never stolen. Without Web Locks no page is edited (D-261202-27), so the work runs as it is. */
function storageLock<T>(run: () => T): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks === undefined) return Promise.resolve().then(run);
  return locks.request(STORAGE_LOCK, () => run());
}

/** The device store and this tab's epoch. */
export function device(): Device {
  if (made !== null) return made;
  const store = new DeviceStore({ storage: browserStorage, lock: storageLock, mark: () => crypto.randomUUID(), changed: copiesChanged });
  // Only a page in a browser listens: a channel would keep a test's process alive.
  const channel = typeof document !== "undefined" && typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(CHANNEL) : null;
  const epochs = new EpochKeeper({ store, post: (first) => channel?.postMessage({ first }) });
  made = { store, epochs };
  // A tab of the build before posts no more than a word, which is read as any change but the first sign-in, as that build did.
  if (channel !== null) channel.onmessage = ({ data }: MessageEvent<{ first?: boolean } | string>) => epochs.heard(typeof data === "object" && data.first === true);
  if (typeof document !== "undefined") {
    addEventListener("storage", (event: StorageEvent) => {
      // `clear()` names no key.
      if (event.key === null || event.key === EPOCH_KEY || event.key === ENDED_KEY) epochs.heard();
      if (event.key === null || event.key.startsWith(COPY_PREFIX)) copiesChanged();
    });
    // A tab that was asleep, or that Back brings from the browser's cache, may have missed both.
    addEventListener("pageshow", () => epochs.woken());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") epochs.woken();
    });
  }
  return made;
}

/** The random mark of the sign-in whose epoch this tab holds, which names nobody, or null while it holds none. */
export function signInMark(): string | null {
  return parseEpoch(device().epochs.mine())?.mark ?? null;
}

/**
 * Pages whose copies holding unsaved edits this tab deleted, so the page
 * screen says so: for a `404`, or because the account is no DM of the
 * page's campaign any more (docs/design/m4-audiences.md, section 5.7,
 * D-261206-42).
 */
const forgotten = new Map<string, ForgottenWhy>();

/** Why a page's copy went: the page answered `404`, or its DM is no DM there any more. */
export type ForgottenWhy = "gone" | "former_dm";

/** Notes that the page's copy, holding unsaved edits, went for a `404`, as the editor's own discard does, or for a former DM. */
export function copyForgotten(page: string, why: ForgottenWhy = "gone"): void {
  forgotten.set(page, why);
}

/** Whether this tab deleted the page's unsaved edits from the device because the page answered `404`. */
export function wasForgotten(page: string): boolean {
  return forgotten.get(page) === "gone";
}

/** Whether this tab deleted the page's unsaved edits from the device because its account is no DM there any more. */
export function wasForgottenAsFormerDm(page: string): boolean {
  return forgotten.get(page) === "former_dm";
}

/** The page screen said its edits were deleted, so a later `404` that finds no copy does not say it again (M3D-OPUS-10). */
export function forgottenSeen(page: string): void {
  forgotten.delete(page);
}

/** Calls `heard` at each change to the copies on this device, by any tab. Answers how to stop. */
export function onCopies(heard: () => void): () => void {
  copyListeners.add(heard);
  return () => copyListeners.delete(heard);
}

/** A copy as the header and the sign-out step list it. */
export type CopyListing = { page: string; campaign: string; title: string; stuck: Edits["stuck"]; kept: number; /** A text typed waits for its page to ask about it (D-261225-15, D-261225-21). */ asks: boolean };

let listed: { account: string; version: number; copies: CopyListing[] } | null = null;

/** The copies of `account` kept on this device, oldest first, read again whenever any tab changes them. */
export function copiesOf(account: string): CopyListing[] {
  if (listed?.account === account && listed.version === copiesVersion) return listed.copies;
  const copies = device()
    .store.copies(account)
    .map(({ page, edits }) => ({ page, campaign: edits.campaign, title: edits.props?.title ?? edits.title, stuck: edits.stuck, kept: edits.kept.length, asks: edits.drafts?.asks !== undefined }));
  listed = { account, version: copiesVersion, copies };
  return copies;
}

/**
 * The Other names list this device's copy of `page` holds, kept current
 * for a component: as this tab's sender or a `404` changes the copy, and
 * as another tab does (the `storage` event). A new epoch is followed with
 * them, since every change of epoch that ends a sign-in's copies deletes
 * them. Null while there is none (D-261202-42).
 */
export function useWaitingNames(account: string | null, page: string): readonly string[] | null {
  const raw = useSyncExternalStore(
    (listener) => {
      copyListeners.add(listener);
      return () => copyListeners.delete(listener);
    },
    () => {
      const names = account === null ? null : device().store.waitingNames(account, page);
      // A string, so an unchanged list reads as unchanged.
      return names === null ? null : JSON.stringify(names);
    },
  );
  return useMemo(() => (raw === null ? null : (JSON.parse(raw) as string[])), [raw]);
}

/** `copiesOf()`, kept current for a component. */
export function useCopies(account: string | null): CopyListing[] {
  return useSyncExternalStore(
    (listener) => {
      copyListeners.add(listener);
      return () => copyListeners.delete(listener);
    },
    () => (account === null ? NONE : copiesOf(account)),
  );
}

const NONE: CopyListing[] = [];
