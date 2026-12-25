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
 * It reads one state at a time, so its memory is one state's, and lists
 * the rows to count `batch` at a time by key, so each statement stays
 * short under the boot's 30-second limit however many rows there are. A
 * state whose bytes do not decode keeps them, as the JSON beside it stays
 * the record, and is marked with UNREADABLE_STRUCTS, so no later start
 * tries it again and no room takes it: its page opens from its JSON. Each
 * such state writes a warn line with its page's ID and a code, never its
 * content. A state with a history gets its count as its build count too
 * when it has none, the base of its compaction bound (Appendix J).
 */

/** How many rows one statement lists. */
export const COUNT_BATCH = 500;

export type CountLog = { warn(fields: Record<string, unknown>, msg: string): void };

/** How many states one run counted, and how many it marked unreadable, each a row it wrote. */
export type Counted = { counted: number; unreadable: number };

type Owner = Pick<pg.ClientBase, "query">;

/** Where one kind of document keeps its state: how its rows are listed after a key, read, written and named in a log line. */
type Kind = {
  /** The key before the first row: one ID for a body, a page's and a secret's for a secret. */
  start: Array<string | null>;
  list: string;
  read: string;
  write: string;
  key: (row: Record<string, string>) => string[];
  named: (row: Record<string, string>) => Record<string, string>;
};

const BODIES: Kind = {
  start: [null],
  list: "select id from public.pages where body_ydoc is not null and ydoc_structs is null and ($1::uuid is null or id > $1::uuid) order by id limit $2",
  read: "select body_ydoc as state from public.pages where id = $1 and ydoc_structs is null",
  write: `update public.pages set ydoc_structs = $2::int,
                 ydoc_build_structs = case when ydoc_id is not null and $2::int >= 0 then coalesce(ydoc_build_structs, $2::int) else ydoc_build_structs end
           where id = $1 and ydoc_structs is null and body_ydoc = $3`,
  key: (row) => [row.id!],
  named: (row) => ({ pageId: row.id! }),
};

const SECRETS: Kind = {
  start: [null, null],
  list: `select page_id, id from public.page_secrets where ydoc is not null and ydoc_structs is null
            and ($1::uuid is null or (page_id, id) > ($1::uuid, $2::uuid)) order by page_id, id limit $3`,
  read: "select ydoc as state from public.page_secrets where page_id = $1 and id = $2 and ydoc_structs is null",
  write: `update public.page_secrets set ydoc_structs = $3::int,
                 ydoc_build_structs = case when ydoc_id is not null and $3::int >= 0 then coalesce(ydoc_build_structs, $3::int) else ydoc_build_structs end
           where page_id = $1 and id = $2 and ydoc_structs is null and ydoc = $4`,
  key: (row) => [row.page_id!, row.id!],
  named: (row) => ({ pageId: row.page_id!, secretId: row.id! }),
};

/** Counts every stored state without a count, the bodies' and then the secrets'. */
export async function countStates(owner: Owner, log: CountLog, batch: number = COUNT_BATCH): Promise<Counted> {
  const done: Counted = { counted: 0, unreadable: 0 };
  for (const kind of [BODIES, SECRETS]) {
    let after = kind.start;
    for (;;) {
      const listed: pg.QueryResult<Record<string, string>> = await owner.query(kind.list, [...after, batch]);
      for (const row of listed.rows) {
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
