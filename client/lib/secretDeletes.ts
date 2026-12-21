import { secretIds } from "#shared/editor/secrets.ts";
import type { SaveOutcome, SaveRequest } from "./autosave.ts";
import { provesNothing } from "./saveOutcome.ts";

/*
 * The secrets a DM deleted with **Delete secret** that a save still has to
 * name (docs/design/m4-audiences.md, section 5.9, D-261206-20,
 * D-261206-31). The server keeps a stored secret a save leaves out, so no
 * stale or broken save deletes one by leaving it out, and a deletion
 * reaches it only through a save's `deleted`, which ignores an ID the page
 * does not store.
 *
 * A save names each deletion of a secret the page may store as far as
 * this editor knows, so `deleted` never passes 200:
 *
 * - **Stored.** The page's stored secrets at a revision, exactly, taken
 *   only from the server's answers made for this DM with no preview: a
 *   page read (`onDmRead()` in pageStore.ts), the IDs of a `409
 *   page_changed`, and a stored save's answer, which leaves the set less
 *   what the save deleted and with what its document held, as the
 *   server's rule does. Never from a body the client holds, as text kept
 *   after a stop, a copy's draft or the editor's own document, which can
 *   leave out a secret the page stores. An answer or a read older than the
 *   set changes nothing, so a late answer never undoes a newer read. At
 *   most 100.
 * - **Out.** A save sent and not yet answered keeps its secrets apart:
 *   autosave's one, and a closing page's last edits behind it. A refusal
 *   that proves the save was not stored drops it (`NOT_STORED` in
 *   saveOutcome.ts). Any other refusal leaves open whether a try of it
 *   whose answer was lost was stored, so its secrets stay possible until
 *   a read, a conflict or a save stored from the set's revision settles
 *   the set. That refusal halts autosave, and the page's store holds the
 *   saves behind it, so nothing is sent until an editor starts again from
 *   a read.
 * - **A deletion** is kept while the stored secrets, a save out or such a
 *   refused save holds its secret. A save names it while the stored
 *   secrets or the save out holds it, at most 100 of each, so a closing
 *   page's last edits, made before the save out is answered, cover both of
 *   its outcomes. Deleting a secret no save carried names nothing, so
 *   making and deleting secrets offline or while a save is out never grows
 *   the list.
 *
 * Naming every stored secret the document leaves out was rejected: a
 * broken editor could then delete a secret by dropping it (D-261206-20).
 *
 * A deletion the stored secrets hold is unsaved work even when the body is
 * the one stored (`owes()`): autosave saves again, the session's close
 * does not say saved, and the device copy and text kept after a stop keep
 * every deletion, at most 200, beside a body to send, so a reload, the
 * background sender or the page's next editor still deletes what the DM
 * deleted (section 5.7).
 */

/** A save sent and not yet answered, or refused with nothing proved: the secrets its document holds and those it deletes. */
type Out = { saveId: string; held: ReadonlySet<string>; named: readonly string[] };

/** The page's stored secrets at a revision, as a server answer made for a DM with no preview gives them. */
export type StoredRead = { rev: number; ids: readonly string[] };

/** What an editor taking up earlier edits brings: the deletions kept with them, and the pending save they hold, which goes first. */
export type CopyDeletes = { deleted: readonly string[]; pending: SaveRequest | null };

export class SecretDeletes {
  /** The page's stored secrets at `#rev`, exactly. */
  #stored = new Set<string>();
  /** The revision `#stored` is the page's at, or -1 before any read. */
  #rev = -1;
  /** The secrets **Delete secret** deleted that the page may store. */
  readonly #ids = new Set<string>();
  /** The saves sent and not yet answered, oldest first. */
  #out: Out[] = [];
  /** Saves refused with nothing proved, which the page may store until the set is settled. */
  #unsettled: Out[] = [];

  /**
   * An editor starts on the page: `read` the page's stored secrets as the
   * server last answered this DM, `doc` the body the editor opens on, and
   * earlier edits it takes up, a device copy's or text kept after a stop,
   * with their deletions and their pending save, which goes first.
   * Deletions from an editor before on this page stay while the page may
   * store them and `doc` does not hold them, since **Use the newer page**
   * can show a deleted secret again, and then it is no longer deleted. A
   * save out before is no longer this editor's, and its answer changes
   * nothing.
   */
  start(read: StoredRead | null, doc: unknown, earlier: CopyDeletes | null = null): void {
    this.#out = earlier?.pending ? [outOf(earlier.pending)] : [];
    if (read !== null) this.read(read);
    for (const id of earlier?.deleted ?? []) this.#ids.add(id);
    for (const id of secretIds(doc)) this.#ids.delete(id);
    this.#prune();
  }

  /**
   * The page's stored secrets as a server answer made for this DM with no
   * preview gives them: taken when not older than the set, which settles
   * any save refused with nothing proved.
   */
  read(read: StoredRead): void {
    if (read.rev < this.#rev) return;
    this.#stored = new Set(read.ids);
    this.#rev = read.rev;
    this.#unsettled = [];
    this.#prune();
  }

  /**
   * **Delete secret** deleted a secret: kept for a save to name when the
   * page stores it or may come to, as when a save refused with nothing
   * proved carried it, while the editor still takes typing and autosave
   * waits for a read.
   */
  add(id: string): void {
    if (this.#may(id)) this.#ids.add(id);
  }

  /**
   * A save's `deleted` for `doc`, sorted: each deletion the stored secrets
   * or a save out holds, at most 200. An ID `doc` holds again is no
   * longer deleted.
   */
  deleted(doc: unknown): string[] {
    for (const id of secretIds(doc)) this.#ids.delete(id);
    return [...this.#ids].filter((id) => this.#stored.has(id) || this.#out.some((out) => out.held.has(id))).sort();
  }

  /** A save went: out until it is answered. A save sent again changes nothing. */
  sent(req: SaveRequest): void {
    if (!this.#out.some((out) => out.saveId === req.saveId)) this.#out.push(outOf(req));
  }

  /** A save's answer. A save sent before this editor started, or answered already, changes nothing. */
  answered(saveId: string, outcome: SaveOutcome): void {
    const out = this.#out.find((o) => o.saveId === saveId);
    if (out === undefined) return;
    switch (outcome.kind) {
      case "saved":
        // A stored save went from the revision one before its answer's. An answer not past the set, as a late one
        // after a newer read, changes nothing, since the set already holds what the save left.
        if (outcome.bodyRev > this.#rev) {
          // From the set's own revision the set follows it exactly, and the page stored no refused save before it,
          // since this one would then have met a conflict. From a newer one the set never had, as text kept after
          // a stop whose read was older than its base, it follows by the same rule: it may then hold a secret the
          // page no longer stores, which a save names to no effect, never lacking one the save's document held.
          if (outcome.bodyRev - 1 === this.#rev) this.#unsettled = [];
          this.#stored = after(this.#stored, out);
          this.#rev = outcome.bodyRev;
        }
        break;
      case "temporary":
      case "signed_out":
        // Sent again, or not at all: either way the save stays out, and the page may store it.
        return;
      case "conflict":
        // The page as it is now, by the server's own IDs: what became of this save and any before it is settled.
        if (outcome.bodyRev >= this.#rev) {
          this.#stored = new Set(outcome.secrets);
          this.#rev = outcome.bodyRev;
          this.#unsettled = [];
        }
        break;
      case "refused":
        if (provesNothing(outcome)) this.#unsettled.push(out);
        break;
    }
    this.#out = this.#out.filter((o) => o !== out);
    this.#prune();
  }

  /** The deletions a device copy and text kept after a stop keep, sorted: every one the page may store, at most 200. */
  kept(): string[] {
    return [...this.#ids].sort();
  }

  /** Whether a deletion the stored secrets hold waits for a stored save to name it: unsaved work, though the body may be the one stored. */
  owes(): boolean {
    for (const id of this.#ids) if (this.#stored.has(id)) return true;
    return false;
  }

  /** Whether a refusal left open what the page stores, until a read, a conflict or a save stored from the set's revision. */
  unsettled(): boolean {
    return this.#unsettled.length > 0;
  }

  /** The stored secrets as this editor knows them, and their revision, for a test. */
  stored(): StoredRead {
    return { rev: this.#rev, ids: [...this.#stored].sort() };
  }

  /** Whether the page may store a secret: the stored state, a save out or a refused save that proved nothing holds it. */
  #may(id: string): boolean {
    return this.#stored.has(id) || this.#out.some((out) => out.held.has(id)) || this.#unsettled.some((out) => out.held.has(id));
  }

  /** A deletion of a secret the page cannot store is nothing to the server. */
  #prune(): void {
    for (const id of this.#ids) if (!this.#may(id)) this.#ids.delete(id);
  }
}

function outOf(req: SaveRequest): Out {
  return { saveId: req.saveId, held: new Set(secretIds(req.doc)), named: req.deleted ?? [] };
}

/** The stored secrets once `out` is stored, by the server's rule: those it deleted go, and those its document holds are kept. */
function after(stored: ReadonlySet<string>, out: Out): Set<string> {
  const next = new Set(stored);
  for (const id of out.named) next.delete(id);
  for (const id of out.held) next.add(id);
  return next;
}
