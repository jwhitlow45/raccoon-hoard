import { SECRETS_MAX } from "#shared/editor/check.ts";
import { secretIds } from "#shared/editor/secrets.ts";
import type { SaveOutcome, SaveRequest } from "./autosave.ts";
import { DELETED_KEPT_MAX } from "./deviceStore.ts";

/*
 * The secrets a DM deleted with **Delete secret** that a save still has to
 * name (docs/design/m4-audiences.md, section 5.9, D-261206-20,
 * D-261206-31). The server keeps a stored secret a save leaves out, so no
 * stale or broken save deletes one by leaving it out, and a deletion
 * reaches it only through a save's `deleted`.
 *
 * A save names a deletion only for a secret the last stored state this
 * editor knows holds, so `deleted` never passes the page's 100 secrets:
 *
 * - **Stored.** The stored secrets start as the page's read gives them, as
 *   a DM reads every secret, never as a copy's draft holds them. After each
 *   stored save they are the ones before, less those the save deleted, and
 *   those its document held, as the server's rule leaves them.
 * - **Out.** A save sent and not yet answered keeps its secrets apart. They
 *   join the stored ones when it is stored, and go when it is refused or
 *   meets a conflict. A save that met no answer first may have been stored
 *   then, so its later refusal or conflict proves nothing: its secrets join
 *   the stored ones, and those it deleted stay among them, as either may
 *   be what the server holds. Their deletions can then pass 100, so a save
 *   names 100 and autosave saves again for the rest (`owes()`). A lost
 *   answer sends the same save again, with its own `deleted`.
 * - **A deletion** is kept while the stored secrets or a save out holds
 *   its secret, and named once the stored ones do. Deleting a secret only
 *   a save out carries waits for that save's answer, and deleting one no
 *   save carried names nothing, so making and deleting secrets offline or
 *   while a save is out never grows the list.
 *
 * Naming every stored secret the document leaves out was rejected: a
 * broken editor could then delete a secret by dropping it (D-261206-20).
 *
 * A device copy keeps every deletion that may still be needed beside its
 * pending save, at most 200, the stored ones and those of the save out,
 * so a reload or the background sender still deletes what the DM deleted
 * (section 5.7). A copy taken up starts from the page's fresh read, with
 * the copy's deletions and its pending save out.
 */

/** A save sent and not yet answered: the secrets its document holds, those it deletes, and whether it may already be stored. */
type Out = { saveId: string; held: ReadonlySet<string>; named: readonly string[]; unsure: boolean };

/** What a copy taken up brings: the deletions it kept, its pending save's among them, and that save, which goes first. */
export type CopyDeletes = { deleted: readonly string[]; pending: SaveRequest | null };

export class SecretDeletes {
  /** The secrets the last stored state this editor knows holds. */
  #stored = new Set<string>();
  /** The secrets **Delete secret** deleted that the stored state or a save out holds. */
  readonly #ids = new Set<string>();
  /** The saves sent and not yet answered, oldest first: autosave's one, and a closing page's last edits behind it. */
  #out: Out[] = [];

  /**
   * An editor starts on the page: `stored` the body the server stores as
   * the page's read gave it, `doc` the body the editor opens on, and a
   * copy taken up with what it kept. Deletions from an editor before on
   * this page stay while the stored body holds them and `doc` does not,
   * since **Use the newer page** can show a deleted secret again, and then
   * it is no longer deleted. A save out before is no longer this editor's.
   */
  start(stored: unknown, doc: unknown, copy: CopyDeletes | null = null): void {
    this.#stored = new Set(secretIds(stored));
    // The copy's pending save went from a tab whose answer this one never hears, so it may be stored already.
    this.#out = copy?.pending ? [outOf(copy.pending, true)] : [];
    for (const id of copy?.deleted ?? []) this.#ids.add(id);
    for (const id of secretIds(doc)) this.#ids.delete(id);
    this.#prune();
  }

  /** **Delete secret** deleted a secret: kept for a save to name when the server holds it or may come to. */
  add(id: string): void {
    if (this.#stored.has(id) || this.#out.some((out) => out.held.has(id))) this.#ids.add(id);
  }

  /**
   * A save's `deleted` for `doc`, sorted: each deletion the stored secrets
   * hold. A closing page's last edits go behind the save out, so they also
   * name the deletions that save leaves to name if it is stored, before
   * those it named itself, which matter only if it is not, at most 100 in
   * all. An ID `doc` holds again is no longer deleted.
   */
  deleted(doc: unknown): string[] {
    for (const id of secretIds(doc)) this.#ids.delete(id);
    let ifStored: ReadonlySet<string> = this.#stored;
    for (const out of this.#out) ifStored = after(ifStored, out);
    const first = [...this.#ids].filter((id) => ifStored.has(id)).sort();
    const then = [...this.#ids].filter((id) => !ifStored.has(id) && this.#stored.has(id)).sort();
    return [...first, ...then].slice(0, SECRETS_MAX);
  }

  /** A save went: out until it is answered. A save sent again changes nothing. */
  sent(req: SaveRequest): void {
    if (!this.#out.some((out) => out.saveId === req.saveId)) this.#out.push(outOf(req, false));
  }

  /** A save's answer. A save sent before this editor started, or answered already, changes nothing. */
  answered(saveId: string, outcome: SaveOutcome): void {
    const out = this.#out.find((o) => o.saveId === saveId);
    if (out === undefined) return;
    switch (outcome.kind) {
      case "saved":
        this.#stored = after(this.#stored, out);
        break;
      case "temporary":
        // The server may have stored it before the answer was lost.
        out.unsure = true;
        return;
      case "signed_out":
        return;
      case "conflict":
      case "refused":
        if (out.unsure) for (const id of out.held) this.#stored.add(id);
        break;
    }
    this.#out = this.#out.filter((o) => o !== out);
    this.#prune();
  }

  /**
   * The deletions a device copy keeps beside its pending save: the stored
   * secrets' first, then those only a save out holds, at most 200, the
   * most a page's stored secrets and one save's hold. Only after a save
   * that may or may not be stored can there be more, and then the save
   * out's last are left out.
   */
  kept(): string[] {
    const stored = [...this.#ids].filter((id) => this.#stored.has(id)).sort();
    const out = [...this.#ids].filter((id) => !this.#stored.has(id)).sort();
    return [...stored, ...out].slice(0, DELETED_KEPT_MAX);
  }

  /**
   * Whether a deletion the stored secrets hold waits to be named, so
   * autosave saves again even when the body is the one stored, as after a
   * save that could name only 100.
   */
  owes(): boolean {
    for (const id of this.#ids) if (this.#stored.has(id)) return true;
    return false;
  }

  /** Every deletion still kept, for a test. */
  pending(): string[] {
    return [...this.#ids].sort();
  }

  /** The stored secrets as this editor knows them, for a test. */
  stored(): string[] {
    return [...this.#stored].sort();
  }

  /** A deletion whose secret neither the stored state nor a save out holds is nothing to the server. */
  #prune(): void {
    for (const id of this.#ids) if (!this.#stored.has(id) && !this.#out.some((out) => out.held.has(id))) this.#ids.delete(id);
  }
}

function outOf(req: SaveRequest, unsure: boolean): Out {
  return { saveId: req.saveId, held: new Set(secretIds(req.doc)), named: req.deleted ?? [], unsure };
}

/** The stored secrets once `out` is stored, by the server's rule: those it deleted go, and those its document holds are kept. */
function after(stored: ReadonlySet<string>, out: Out): Set<string> {
  const next = new Set(stored);
  for (const id of out.named) next.delete(id);
  for (const id of out.held) next.add(id);
  return next;
}
