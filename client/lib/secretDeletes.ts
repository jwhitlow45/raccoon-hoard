import { secretIds } from "#shared/editor/secrets.ts";

/*
 * The secrets a DM deleted with **Delete secret** that no stored save has
 * named yet (docs/design/m4-audiences.md, section 5.9, D-261206-20,
 * D-261206-31). The server keeps a stored secret a save leaves out, so no
 * stale or broken save deletes one by leaving it out, and a deletion
 * reaches it only through a save's `deleted`. So each deleted ID goes in
 * every save until one that names it is stored: a save whose answer was
 * lost goes again as it was, with its IDs, and a save after a conflict or
 * a refusal names them again. A device copy keeps them beside its body
 * and in its pending save, so a reload or the background sender still
 * deletes what the DM deleted (section 5.7).
 *
 * A save never names a secret its own document holds, which the server
 * refuses: an ID deleted here never comes back, since **Undo** brings a
 * deleted secret back under a new ID, but **Use the newer page** can show
 * the stored one again, and then it is no longer deleted.
 */
export class SecretDeletes {
  readonly #ids = new Set<string>();

  /** A secret **Delete secret** deleted, or one a copy taken up names as deleted. */
  add(id: string): void {
    this.#ids.add(id);
  }

  /** Each deleted ID a body no longer holds, sorted, for a save's `deleted`. */
  deleted(doc: unknown): string[] {
    const held = new Set(secretIds(doc));
    return [...this.#ids].filter((id) => !held.has(id)).sort();
  }

  /** A save the server stored: the secrets it named are deleted for good, and no later save names them. */
  acknowledged(sent: readonly string[] | undefined): void {
    for (const id of sent ?? []) this.#ids.delete(id);
  }

  /** Every ID still to name, for a test. */
  pending(): string[] {
    return [...this.#ids].sort();
  }
}
