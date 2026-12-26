import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { BodyJson } from "#shared/editor/check.ts";
import { firstPageLinks } from "#shared/editor/handles.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import type { Edits, Guard, KeptField, KnownRecord } from "../lib/deviceStore.ts";
import { device } from "../lib/device.ts";
import { fencedRequest, stands, type Fence } from "../lib/fence.ts";
import { asText } from "../lib/pageState.ts";
import { holdHere, pageLockName } from "./pageLock.ts";

/*
 * The editor's side of a page's copy on the device
 * (docs/design/m3-pages.md, section 5.6): taking it up when this tab takes
 * the page's lock, the body it starts from, and discarding it. Its
 * properties are client/lib/copyProps.ts's.
 */

/** A copy this tab took up as it took the page's lock: its guard, and the edits it found. */
export type TakenCopy = { guard: Guard; edits: Edits | null };

/**
 * Writes this tab's holder token into the page's copy and answers what it
 * holds (OPUS-29), under the take-up's `fence`, which holds the page's
 * lock, asked again under `hoard.storage`: a take-up whose hold went while
 * it waited writes nothing over the token of the tab that took the page
 * (M3D-ASTRA-17). Null when the tab keeps no copy: no epoch, as before its
 * sign-in is adopted or with no storage, the fence fell, or the device
 * refused the write.
 */
export async function takeUpCopy(account: string, page: string, fence: Fence): Promise<TakenCopy | null> {
  const { store, epochs } = device();
  if (fence.epoch === null || !stands(fence)) return null;
  const guard: Guard = { account, page, epoch: fence.epoch, token: crypto.randomUUID() };
  const claimed = await store.claim(guard, () => stands(fence));
  if (claimed.kind === "ended") epochs.heard();
  return claimed.kind === "ok" ? { guard, edits: claimed.edits } : null;
}

/** A body a copy kept, when the editor's schema takes it, else null: anything could have written there. */
export function keptBody(doc: unknown): BodyJson | null {
  if (doc === null || doc === undefined) return null;
  try {
    const body = firstPageLinks(doc);
    editorSchema.nodeFromJSON(body).check();
    return body as BodyJson;
  } catch {
    return null;
  }
}

/**
 * A copy's edits without its text, for an editor that shows newer words the
 * device refused to keep: the body since, the pending save and the
 * deletions go, with what was said of them. A save whose outcome is not
 * known still goes first, and each deletion is still named, as this tab
 * keeps both too (client/lib/secretDeletes.ts).
 */
export function withoutBody(edits: Edits | null): Edits | null {
  if (edits === null) return null;
  const { deletesOnly: _only, deleted: _deleted, ...rest } = edits;
  return { ...rest, pending: null, body: null, newLinks: {}, stuck: null };
}

/** The body a copy's editor opens on: its body since, else its pending save's, or null when it keeps none. */
export function copyBody(edits: Edits | null): BodyJson | null {
  if (edits === null) return null;
  return keptBody(edits.body) ?? keptBody(edits.pending?.doc);
}

/** The edits a page's record holds on the device now, read without taking the page, or null. */
export function recordEdits(account: string, page: string): Edits | null {
  return device().store.record(account, page)?.edits ?? null;
}

/**
 * A record as a tab knows it: its stamp, and its body as one string, which
 * two writes of one body give alike, and a record with none as `"null"`.
 */
export function recordKnown(edits: Edits | null): KnownRecord {
  return { stamp: edits?.stamp ?? null, body: JSON.stringify(copyBody(edits)) };
}

/**
 * Whether a record still holds the body this tab last knew it to hold: its
 * stamp is the one known, as the background sender keeps it whatever it
 * makes of the body, or its body is (M5A1-ASTRA-20, M5A1-ASTRA-22). Another
 * tab's editor that changed the body gave it a new stamp.
 */
export function stillKnown(known: KnownRecord, edits: Edits | null): boolean {
  const now = recordKnown(edits);
  return (known.stamp !== null && now.stamp === known.stamp) || now.body === known.body;
}

/** A copy's document as the editor's own node, or null. */
export function nodeOf(doc: unknown, schema: { nodeFromJSON: (json: unknown) => ProseMirrorNode }): ProseMirrorNode | null {
  const body = keptBody(doc);
  if (body === null) return null;
  try {
    return schema.nodeFromJSON(body);
  } catch {
    return null;
  }
}

/** The page's copy with edits, read without taking it, for a page this tab shows read only. */
export function readCopy(account: string, page: string): Edits | null {
  const edits = device().store.record(account, page)?.edits ?? null;
  return edits !== null && (edits.pending !== null || edits.body !== null || edits.props !== null || edits.kept.length > 0) ? edits : null;
}

/**
 * **Discard my changes** on a page shown read only: this tab takes the
 * page's lock when no tab holds it, takes the copy and deletes it. False
 * when another tab holds the page, which then keeps the copy. Its fence is
 * taken before it asks for the lock, and holds that acquisition, which a
 * steal ends (M3D-SEC-12).
 */
export async function discardCopy(account: string, page: string): Promise<boolean> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks === undefined) return false;
  const name = pageLockName(account, page);
  const asked = fencedRequest(locks, name, { ifAvailable: true }, async (fence) => {
    if (fence === null) return false;
    // Token-checked from the take-up on: a steal meanwhile leaves the copy to the stealer.
    const taken = await takeUpCopy(account, page, fence);
    if (taken === null) return false;
    return (await device().store.discard(taken.guard)) === "ok";
  });
  // This tab's own hold from its request until the lock is back, as the copy sender's is, so an editor of this tab
  // that opens the page meanwhile, as a role that writes again does, waits for it rather than meeting it as another
  // tab's (E2E-FLAKE-1).
  holdHere(name, asked);
  // A stolen lock's request rejects while its callback runs on, which then writes nothing.
  return asked.catch(() => false);
}

/** A kept value as the person typed it, for **Copy my text**. */
export function keptText(field: KeptField): string {
  return asText(field.value);
}
