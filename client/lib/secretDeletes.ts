import type { BodyJson } from "#shared/editor/check.ts";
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
 * this tab knows:
 *
 * - **Stored.** The page's stored secrets at a revision, exactly, taken
 *   only from the server's answers made for this DM with no preview: a
 *   page read (`onDmRead()` in pageStore.ts), the IDs of a `409
 *   page_changed`, and a stored save's answer, which leaves the set less
 *   what the save deleted and with what its document held, as the
 *   server's rule does. Never from a body the client holds, as text kept
 *   after a stop, a copy's draft or the editor's own document, which can
 *   leave out a secret the page stores. An answer or a read older than the
 *   set changes nothing, so a late answer never undoes a newer read.
 * - **Possible.** A save whose outcome is not known keeps its request and
 *   its secrets apart: one handed to the page's store and not yet
 *   answered, one whose answer was lost, and one refused with nothing
 *   proved (`provesNothing()` in saveOutcome.ts) after a try of it whose
 *   answer was lost. One whose every try was answered, the last with such
 *   a refusal, was never stored. It stays possible until
 *   its own answer says what became of it, stored, met by a conflict or
 *   refused past the revision check (`NOT_STORED`), or until the server's
 *   state at a revision past its base is known: a save from base B can
 *   only be stored as B + 1, so a later state either holds its secrets or
 *   proves it never will. A read or a conflict at its own base settles
 *   nothing, since it may still land. Its base is the one it went from,
 *   which the page's store sets for a closing page's last edits once the
 *   save they follow is stored (`going()`), and a save that never left
 *   the page's store was never stored, so its lost answer settles it.
 * - **A deletion** is kept while the stored secrets or a possible save
 *   holds its secret, and every save names every one its document does not
 *   hold. Deleting a secret no save carried names nothing, so making and
 *   deleting secrets offline never grows the list.
 *
 * One of these lives in the tab for each page and sign-in (`tabDeletes()`
 * in keptText.ts), so the page's next editor in the tab, after a stop or a
 * close, keeps the saves the last one left possible and hears their
 * answers. No save goes from a base while another from that base has an
 * outcome not known. That editor starts once no save handed to the page's
 * store waits there unsent (`allSent()`), sends the one that went first,
 * unchanged (`waiting()`), as a copy's pending save goes first, and no new
 * save goes before its answer: a stored first try answers by its save ID,
 * and one not stored lands then or meets the compare-and-set. A closing
 * page's last edits go behind the save out only once its outcome is known,
 * the page's store sending it again first when its answer was lost, and
 * stay in the kept text and the copy when it stays unknown (`followUp()` in
 * pageState.ts). So at most one save that went has an outcome not known,
 * and the deletions kept, every save's `deleted` and the copy's list name
 * at most the page's 100 stored secrets and that save's 100, within the
 * route's 200.
 *
 * Naming every stored secret the document leaves out was rejected: a
 * broken editor could then delete a secret by dropping it (D-261206-20).
 *
 * A deletion kept is unsaved work even when the body is the one stored
 * (`owes()`): autosave saves again, the session's close does not say
 * saved, and the device copy keeps every deletion beside a body to send,
 * so a reload, the background sender or the page's next editor still
 * deletes what the DM deleted (section 5.7).
 */

/**
 * A save whose outcome is not known: the request as it last went, its
 * secrets, whether any try of it left the page's store, and whether one
 * may have been stored with no answer heard here (`lost`): it met no
 * answer, another try went before its answer, or it went before this tab
 * took it up, as a copy's pending save. A refusal that proves nothing of
 * an earlier try leaves the save possible only then (B2-FABLE-19).
 */
type Possible = { req: SaveRequest; held: ReadonlySet<string>; went: boolean; lost: boolean };

/** The page's stored secrets at a revision, as a server answer made for a DM with no preview gives them. */
export type StoredRead = { rev: number; ids: readonly string[] };

/** What an editor taking up a device's copy brings: the deletions kept with it, and its pending save, which goes first. */
export type CopyDeletes = { deleted: readonly string[]; pending: SaveRequest | null };

export class SecretDeletes {
  /** The page's stored secrets at `#rev`, exactly. */
  #stored = new Set<string>();
  /** The revision `#stored` is the page's at, or -1 before any read. */
  #rev = -1;
  /** The secrets **Delete secret** deleted that the page may store. */
  readonly #ids = new Set<string>();
  /** The saves whose outcome is not known, oldest first. */
  #possible: Possible[] = [];
  /** The saves handed to the page's store that wait there unsent, by save ID, which `discard()` leaves, as they may still go. */
  readonly #unsent = new Set<string>();
  #whenSent: Array<() => void> = [];
  /**
   * The saves `discard()` gave up, those still unsent in the page's store
   * and those out: a try of one that leaves the store afterwards, as the
   * queued edits behind a save or a save the store sends again, tracks
   * none of them again, while each still clears from `#unsent` as it goes
   * (B2-FABLE-20).
   */
  readonly #discarded = new Set<string>();
  /** The page's stores this registry hears each send of, once each (`follow()`). */
  readonly #following = new WeakSet<object>();

  /**
   * An editor starts on the page: `read` the page's stored secrets as the
   * server last answered this DM, `doc` the body the editor opens on, and
   * a device's copy it takes up, with its deletions and its pending save,
   * which goes first and whose outcome is not known. Deletions and saves
   * an editor before it in this tab left stay while the page may store
   * them and `doc` does not hold them, since **Use the newer page** can
   * show a deleted secret again, and then it is no longer deleted. The
   * read settles only the saves whose base it is past.
   */
  start(read: StoredRead | null, doc: unknown, earlier: CopyDeletes | null = null): void {
    if (earlier?.pending) this.#track(earlier.pending, true, true);
    if (read !== null) this.read(read);
    for (const id of earlier?.deleted ?? []) this.#ids.add(id);
    for (const id of secretIds(doc)) this.#ids.delete(id);
    this.#prune();
  }

  /** The page's stored secrets as a server answer made for this DM with no preview gives them: taken when not older than the set. */
  read(read: StoredRead): void {
    if (read.rev < this.#rev) return;
    this.#take(read.rev, read.ids);
  }

  /** **Delete secret** deleted a secret: kept for a save to name when the page stores it or a save of unknown outcome carries it. */
  add(id: string): void {
    if (this.#may(id)) this.#ids.add(id);
  }

  /**
   * A save's `deleted` for `doc`, sorted: each deletion kept, every one of
   * a secret the page may store, which covers whatever became of the save
   * out it may follow. An ID `doc` holds again is no longer deleted.
   */
  deleted(doc: unknown): string[] {
    for (const id of secretIds(doc)) this.#ids.delete(id);
    return this.kept();
  }

  /** A save was handed to the page's store, or sent again: possible until its outcome is known. */
  sent(req: SaveRequest): void {
    this.#track(req, false);
    this.#unsent.add(req.saveId);
  }

  /**
   * Hears each body save as it leaves `store`, from then on and never
   * stopped, since a closing editor's last saves leave the store after
   * that editor has gone and the page's next editor must know them. One
   * listener a store, however many editors of the page mount on it: an
   * archive change unmounts and remounts the editor while the store
   * stays, and a second listener would hear one send as a second try,
   * whose answer then reads as lost (M4C2-ASTRA-11).
   */
  follow(store: { onBodySending(going: (req: SaveRequest) => void): () => void }): void {
    if (this.#following.has(store)) return;
    this.#following.add(store);
    store.onBodySending((req) => this.going(req));
  }

  /** A save leaves the page's store as `req`, from the base it goes from, which a closing page's last edits take from the save they follow. */
  going(req: SaveRequest): void {
    this.#track(req, true);
    this.#gone(req.saveId);
  }

  /**
   * Settles once no save handed to the page's store waits there unsent, as
   * a closing page's last edits behind a save out do. The page's next
   * editor in the tab starts only then, so it sends again the save that
   * went last and never one beside it (docs/design/m4-audiences.md,
   * section 5.9). Each such save goes or is answered within its 30
   * seconds, as autosave gives up waiting then.
   */
  allSent(): Promise<void> {
    if (this.#unsent.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.#whenSent.push(resolve));
  }

  /** A save's answer, one an editor before this one in the tab sent included. A save no longer possible changes nothing. */
  answered(saveId: string, outcome: SaveOutcome): void {
    this.#gone(saveId);
    const save = this.#possible.find((p) => p.req.saveId === saveId);
    if (save === undefined) return;
    switch (outcome.kind) {
      case "saved": {
        this.#drop(save);
        const rev = outcome.bodyRev;
        // An answer not past the set, as a late one after a newer read, changes nothing, since the set already holds
        // what the save left.
        if (rev > this.#rev) {
          // From the set's own revision the set follows it exactly, which settles every save from before. From a newer
          // one the set never had, as an editor whose read was older than its base, it follows by the same rule: it
          // may then hold a secret the page no longer stores, which a save names to no effect, never lacking one the
          // save's document held, and it settles only the saves from that same base, which can no longer be stored.
          const exact = rev - 1 === this.#rev;
          this.#stored = after(this.#stored, save);
          this.#rev = rev;
          this.#settle((p) => (exact ? p.req.baseRev < rev : p.req.baseRev === rev - 1));
        }
        break;
      }
      case "conflict":
        // The page moved past the save's base, and whatever became of it is in the server's own IDs.
        this.#drop(save);
        if (outcome.bodyRev >= this.#rev) this.#take(outcome.bodyRev, outcome.secrets);
        break;
      case "refused":
        // A refusal past the revision check proves no try of it was stored. Any other proves nothing of a try whose
        // answer was lost, and of one that was answered, no try was stored.
        if (!provesNothing(outcome) || !save.lost) this.#drop(save);
        break;
      case "temporary":
      case "signed_out":
        // A save that never left the page's store, as one held behind a save with no answer, was never stored.
        if (!save.went) this.#drop(save);
        else if (outcome.kind === "temporary") this.#possible = this.#possible.map((p) => (p === save ? { ...p, lost: true } : p));
        break;
    }
    this.#prune();
  }

  /** The deletions kept, sorted: every one of a secret the page may store. */
  kept(): string[] {
    return [...this.#ids].sort();
  }

  /** Whether a deletion waits for a stored save to name it: unsaved work, though the body may be the one stored. */
  owes(): boolean {
    return this.#ids.size > 0;
  }

  /** Whether a save is of unknown outcome here, as the page's copy asks once these heard its answer. */
  possible(saveId: string): boolean {
    return this.#possible.some((p) => p.req.saveId === saveId);
  }

  /** The saves that went whose outcome is not known, oldest first. */
  unknown(): SaveRequest[] {
    return this.#possible.filter((p) => p.went).map((p) => p.req);
  }

  /** The newest save of unknown outcome that went, which the page's next editor sends first and unchanged, or null. */
  waiting(): SaveRequest | null {
    return this.unknown().at(-1) ?? null;
  }

  /** The stored secrets as this tab knows them, and their revision, for a test. */
  stored(): StoredRead {
    return { rev: this.#rev, ids: [...this.#stored].sort() };
  }

  /**
   * The DM gave up their changes, as **Discard my changes** and **Discard
   * and edit here** do: no deletion is owed, and no save of theirs goes
   * again. One that lands after all shows at the next read, as any body
   * another tab stored does.
   */
  discard(): void {
    for (const p of this.#possible) this.#discarded.add(p.req.saveId);
    for (const id of this.#unsent) this.#discarded.add(id);
    this.#ids.clear();
    this.#possible = [];
  }

  /** The server's state at `rev`, exactly, which settles every save from a base before it. */
  #take(rev: number, ids: readonly string[]): void {
    this.#stored = new Set(ids);
    this.#rev = rev;
    this.#settle((p) => p.req.baseRev < rev);
    this.#prune();
  }

  #track(req: SaveRequest, went: boolean, lost = false): void {
    if (this.#discarded.has(req.saveId)) return;
    const at = this.#possible.findIndex((p) => p.req.saveId === req.saveId);
    const known = this.#possible[at];
    if (known === undefined) this.#possible.push({ req, held: new Set(secretIds(req.doc)), went, lost });
    // Sent again, it may still be stored as an earlier try went, and a try that leaves before the last one's answer
    // leaves that answer unheard. Leaving the store, it goes from the base it goes from.
    else this.#possible[at] = { req: went ? req : known.req, held: known.held, went: known.went || went, lost: known.lost || lost || (went && known.went) };
  }

  /** Settles the saves that went which `which` names. One still in the page's store has no base yet. */
  #settle(which: (p: Possible) => boolean): void {
    this.#possible = this.#possible.filter((p) => !(p.went && which(p)));
  }

  #drop(save: Possible): void {
    this.#possible = this.#possible.filter((p) => p !== save);
  }

  /** A save left the page's store or was answered: no longer unsent. */
  #gone(saveId: string): void {
    if (!this.#unsent.delete(saveId) || this.#unsent.size > 0) return;
    const waiting = this.#whenSent;
    this.#whenSent = [];
    for (const resolve of waiting) resolve();
  }

  /** Whether the page may store a secret: the stored state or a save of unknown outcome holds it. */
  #may(id: string): boolean {
    return this.#stored.has(id) || this.#possible.some((p) => p.held.has(id));
  }

  /** A deletion of a secret the page cannot store is nothing to the server. */
  #prune(): void {
    for (const id of this.#ids) if (!this.#may(id)) this.#ids.delete(id);
  }
}

/** The stored secrets once `save` is stored, by the server's rule: those it deleted go, and those its document holds are kept. */
function after(stored: ReadonlySet<string>, save: Possible): Set<string> {
  const next = new Set(stored);
  for (const id of save.req.deleted ?? []) next.delete(id);
  for (const id of save.held) next.add(id);
  return next;
}

/**
 * `doc` with each top-level secret `ids` names taken out, as a save that
 * only deletes them sends the page, so it never holds an ID it names. An
 * empty paragraph stands in for a page left with no block, as **Delete
 * secret** leaves one.
 */
export function withoutSecrets(doc: BodyJson, ids: ReadonlySet<string>): BodyJson {
  const content = (doc.content ?? []).filter((node) => !ids.has(secretIdOf(node) ?? ""));
  return { ...doc, content: content.length > 0 ? content : [{ type: "paragraph" }] };
}

/** A top-level node's secret ID, or null when it is no secret. */
function secretIdOf(node: unknown): string | null {
  const n = node as { type?: unknown; attrs?: { id?: unknown } } | null;
  return n !== null && typeof n === "object" && n.type === "secret" && typeof n.attrs?.id === "string" ? n.attrs.id : null;
}
