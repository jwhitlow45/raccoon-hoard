import type { Queryable } from "../auth/tx.ts";

/**
 * A write's content time (docs/design/m4-audiences.md, As built of
 * milestone 4c's commit 4's review fixes, M4C4-SOL-03): `clock_timestamp()`
 * read once, after the write has taken its page's row lock, so a write
 * that waited for another write of the page stamps a time after it, where
 * the transaction's start, `now()`, could fall before it and leave a
 * reader's page time behind a change they read. Every content time the
 * write sets is this one, a page's, a secret's, a true value's, an order
 * change's and a deletion's stamp alike. As text, since a JavaScript date
 * drops the database's microseconds, and each statement casts it back.
 */
export async function contentTime(tx: Queryable): Promise<string> {
  const { rows } = await tx.query<{ at: string }>("select clock_timestamp()::text as at");
  const at = rows[0]?.at;
  if (at === undefined) throw new Error("the database read no time");
  return at;
}
