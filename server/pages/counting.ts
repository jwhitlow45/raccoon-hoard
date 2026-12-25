import type pg from "pg";
import { structCount, UNREADABLE_STRUCTS } from "./structs.ts";

/*
 * The counting step (docs/design/m5-coediting.md, section 1, D-261222-40,
 * D-261225-7). A room's estimated heap follows the struct count stored
 * beside each state, so before the server takes its first socket every
 * stored state without a count is counted from its bytes: the states
 * milestone 4c stored, and a restore's from before this milestone. It runs
 * at each start, as the boot's owner, after the schema run, and finds
 * nothing to do once every state has its count.
 *
 * It reads one state at a time, so its memory is one state's. It walks
 * every row by primary key, `batch` rows a statement, each listed with
 * whether it needs a count, so each statement reads a bounded number of
 * rows and stays short under the boot's 30-second limit however many rows
 * the table holds or still need counting, the second start's walk too,
 * which finds none (DOCSTORE-SOL-02). A partial index on the rows to count
 * would make that walk cheaper, but it names `ydoc_structs`, so no store
 * of a live page's state could stay a HOT update. Each row's flag comes
 * straight from the walk's scan by key, as a join would let the planner
 * scan its other side whole (DOCSTORE-SOL-06), so whether a state has no
 * count is the one thing of a count any statement here selects, which
 * the source rules allow this file alone (M5D-OPUS-63). A
 * state whose bytes do not decode keeps them, as the JSON beside it stays
 * the record, and is marked with UNREADABLE_STRUCTS, so no later start
 * tries it again and no room takes it: its page opens from its JSON. Each
 * such state writes a warn line with its page's ID and a code, never its
 * content. A state with a history gets its count as its build count too
 * when it has none, the base of its compaction bound (Appendix J).
 */

/** How many rows one statement walks. */
export const COUNT_BATCH = 2_000;

export type CountLog = { warn(fields: Record<string, unknown>, msg: string): void };

/** How many states one run counted, and how many it marked unreadable, each a row it wrote. */
export type Counted = { counted: number; unreadable: number };

type Owner = Pick<pg.ClientBase, "query">;

/** A walked row: its key, a secret's page ID beside its own, and whether it holds a state to count. */
type Row = { id: string; page_id?: string; due: boolean };

/**
 * Where one kind of document keeps its state: how its rows are walked, from
 * the first and then after a key, each with `due` when it holds a state
 * without a count, read, written and named in a log line. The first walk
 * has a statement of its own, so neither holds a condition the planner
 * cannot take as the primary key's range.
 */
type Kind = {
  first: string;
  after: string;
  read: string;
  write: string;
  key: (row: Row) => string[];
  named: (row: Row) => Record<string, string>;
};

const BODIES: Kind = {
  first: "select id, body_ydoc is not null and ydoc_structs is null as due from public.pages order by id limit $1",
  after: "select id, body_ydoc is not null and ydoc_structs is null as due from public.pages where id > $1 order by id limit $2",
  read: "select body_ydoc as state from public.pages where id = $1 and ydoc_structs is null",
  write: `update public.pages set ydoc_structs = $2::int,
                 ydoc_build_structs = case when ydoc_id is not null and $2::int >= 0 then coalesce(ydoc_build_structs, $2::int) else ydoc_build_structs end
           where id = $1 and ydoc_structs is null and body_ydoc = $3`,
  key: (row) => [row.id],
  named: (row) => ({ pageId: row.id }),
};

const SECRETS: Kind = {
  first: "select page_id, id, ydoc is not null and ydoc_structs is null as due from public.page_secrets order by page_id, id limit $1",
  after: "select page_id, id, ydoc is not null and ydoc_structs is null as due from public.page_secrets where (page_id, id) > ($1, $2) order by page_id, id limit $3",
  read: "select ydoc as state from public.page_secrets where page_id = $1 and id = $2 and ydoc_structs is null",
  write: `update public.page_secrets set ydoc_structs = $3::int,
                 ydoc_build_structs = case when ydoc_id is not null and $3::int >= 0 then coalesce(ydoc_build_structs, $3::int) else ydoc_build_structs end
           where page_id = $1 and id = $2 and ydoc_structs is null and ydoc = $4`,
  key: (row) => [row.page_id!, row.id],
  named: (row) => ({ pageId: row.page_id!, secretId: row.id }),
};

/** Counts every stored state without a count, the bodies' and then the secrets'. */
export async function countStates(owner: Owner, log: CountLog, batch: number = COUNT_BATCH): Promise<Counted> {
  const done: Counted = { counted: 0, unreadable: 0 };
  for (const kind of [BODIES, SECRETS]) {
    let after: string[] | null = null;
    for (;;) {
      const listed: pg.QueryResult<Row> = after === null ? await owner.query(kind.first, [batch]) : await owner.query(kind.after, [...after, batch]);
      for (const row of listed.rows) {
        if (!row.due) continue;
        const key = kind.key(row);
        const found: pg.QueryResult<{ state: Buffer | null }> = await owner.query(kind.read, key);
        const state = found.rows[0]?.state;
        if (state == null) continue;
        const count = countOf(state);
        // The bytes guard the write, so a state written meanwhile keeps no count of the bytes it replaced, and its own
        // writer or the next start counts it.
        const written = await owner.query(kind.write, [...key, count, state]);
        if (written.rowCount !== 1) continue;
        if (count === UNREADABLE_STRUCTS) {
          log.warn({ ...kind.named(row), code: "undecodable" }, "document state unreadable");
          done.unreadable++;
        } else {
          done.counted++;
        }
      }
      if (listed.rows.length < batch) break;
      const last = listed.rows[listed.rows.length - 1]!;
      after = kind.key(last);
    }
  }
  return done;
}

/** A state's count, or UNREADABLE_STRUCTS for bytes that do not decode. */
function countOf(state: Uint8Array): number {
  try {
    return structCount(state);
  } catch {
    return UNREADABLE_STRUCTS;
  }
}
