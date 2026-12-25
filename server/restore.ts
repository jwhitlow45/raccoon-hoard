import { open, readFile, stat, unlink } from "node:fs/promises";
import type pg from "pg";
import type { SignupMode } from "#shared/accounts.ts";
import { storedSignupMode } from "./accounts/signupMode.ts";
import { withTx, type Queryable } from "./auth/tx.ts";
import { SCHEMA_QUERY_MS } from "./db.ts";
import type { ImageCleanup } from "./images/cleanup.ts";
import { deletedAccountsFile, restorePendingFile } from "./images/paths.ts";
import { forgetSchemaRun } from "./schemaRun.ts";

/*
 * The restore's two records and finish-restore (docs/design/m4b-images.md,
 * section 5.10 and Appendix J, D-261208-137, D-261208-140).
 *
 * docker/backup-images.sh restores a dump and its image files. Before it
 * touches the database it writes `restore-pending` beside the images and a
 * row in `restore_pending`, which its dump leaves out, and the server
 * refuses to start while either is there. finish-restore, the admin
 * command, then deletes every session and unspent email link, revokes
 * every invite, deletes again each account deleted since the dump, read
 * from `deleted_accounts` and from the image volume's `deleted-accounts`
 * file, and settles the campaigns those accounts alone were DMs of. Only
 * then does it clear both marks. It refuses a restore that did not write
 * that it reached its end into its file mark (D-261212-12), unless the mark
 * says the database is back and the operator gives --images-missing
 * (D-261212-17).
 */

/** An account ID as both records hold it: a lower-case UUID, which alone names a line of the file. */
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** An ID's shape, to tell the start of one, which a write cut short leaves, from any other line. */
const ID_SHAPE = "00000000-0000-0000-0000-000000000000";

/** What docker/backup-images.sh writes into its file mark once its last check has passed. */
const RESTORED = "restored";

/** And once the dump is back with every deleted ID, before the image files (D-261212-17). */
const DATABASE_BACK = "database";

/** What a failure's log line may hold: a file's error code or a SQLSTATE, never a message, which can name a path. */
function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

/**
 * Appends a deleted account's ID to the image volume's record, synced
 * before it answers, so losing the database alone loses no deletion
 * (section 5.10). Called once the deletion is known to have committed.
 *
 * The line goes in one write, so two appenders never interleave. A full
 * disk can still cut it short, leaving the start of an ID with no newline,
 * so every append starts with a newline, which no reading of the file
 * between two processes' writes could decide (B6-ASTRA-08), and the readers
 * skip the empty lines that leaves and leave such a start out rather than
 * refusing the file. Truncating back on failure was rejected: another
 * process may have appended after it since. `openFile` is for a test that
 * lands another appender's cut write between this one's open and write.
 */
export async function recordDeletedAccount(dir: string, accountId: string, openFile: typeof open = open): Promise<void> {
  if (!ACCOUNT_ID.test(accountId)) throw new Error("a deleted account's ID is not a lower-case UUID");
  // Owner only, as every file the server keeps beside the images.
  const file = await openFile(deletedAccountsFile(dir), "a", 0o600);
  try {
    const line = Buffer.from(`\n${accountId}\n`);
    const { bytesWritten } = await file.write(line);
    if (bytesWritten !== line.length) throw Object.assign(new Error("a deleted account's ID was written in part"), { code: "ESHORTWRITE" });
    await file.sync();
  } finally {
    await file.close();
  }
}

export type RecordLog = { warn(fields: Record<string, unknown>, msg: string): void };

/**
 * `recordDeletedAccount()` for a deletion that has committed, whose own
 * answer must not fail with it: `deleted_accounts` already holds the ID,
 * so a failure here writes a line at warn and nothing else.
 */
export async function noteDeletedAccount(dir: string, accountId: string, log: RecordLog): Promise<void> {
  try {
    await recordDeletedAccount(dir, accountId);
  } catch (err) {
    log.warn({ accountId, code: codeOf(err) }, "deleted account not recorded");
  }
}

/** Whether a line is the start of an account ID and no more, as a write cut short leaves it. */
function startOfId(line: string): boolean {
  return line.length < ID_SHAPE.length && ACCOUNT_ID.test(line + ID_SHAPE.slice(line.length));
}

/**
 * The IDs a line of the file holds, and whether it holds the start of one:
 * an ID, the start of one, or such a start or a whole ID with an ID glued
 * after it, which a file written before every append began with a newline
 * can hold (M4B6-OPUS-13). Null for anything else. docker/backup-images.sh
 * reads lines the same way.
 */
function splitLine(line: string): { ids: string[]; torn: boolean } | null {
  if (ACCOUNT_ID.test(line)) return { ids: [line], torn: false };
  if (startOfId(line)) return { ids: [], torn: true };
  const tail = line.slice(-ID_SHAPE.length);
  const head = line.slice(0, -ID_SHAPE.length);
  if (line.length > ID_SHAPE.length && line.length <= 2 * ID_SHAPE.length && ACCOUNT_ID.test(tail)) {
    if (ACCOUNT_ID.test(head)) return { ids: [head, tail], torn: false };
    if (startOfId(head)) return { ids: [tail], torn: true };
  }
  return null;
}

/**
 * The file's account IDs, and how many of its lines are only the start of
 * one, which are left out, or null when there is no file. Any other line
 * that is not an ID refuses, since a missed ID would restore an account.
 */
export async function readDeletedAccounts(dir: string): Promise<{ ids: string[]; torn: number } | null> {
  let text: string;
  try {
    text = await readFile(deletedAccountsFile(dir), "utf8");
  } catch (err) {
    if (codeOf(err) === "ENOENT") return null;
    throw new RestoreRefused("The image volume's deleted-accounts file can't be read, so nothing changed.");
  }
  const ids: string[] = [];
  let torn = 0;
  for (const line of text.split("\n").filter((l) => l !== "")) {
    const split = splitLine(line);
    if (split === null) {
      throw new RestoreRefused("The image volume's deleted-accounts file has a line that is not an account ID, so nothing changed. It holds one account ID a line.");
    }
    ids.push(...split.ids);
    if (split.torn) torn++;
  }
  return { ids: [...new Set(ids)], torn };
}

/** The stage the restore wrote into its file mark, or null for none, an empty mark or no mark. */
async function restoreStage(dir: string): Promise<string | null> {
  try {
    return (await readFile(restorePendingFile(dir), "utf8")).split("\n")[0] || null;
  } catch (err) {
    if (codeOf(err) === "ENOENT") return null;
    throw new RestoreRefused("The image volume's restore-pending file can't be read, so nothing changed.");
  }
}


/** Which of the restore's two marks are there: the row in `restore_pending`, and the file beside the images when there is a folder to look in. */
export async function restoreMarks(q: Queryable, dir: string | null): Promise<{ row: boolean; file: boolean }> {
  // A database the restore found lost has the table only once the restore made it, and one older than this milestone none.
  const { rows } = await q.query<{ found: boolean }>("select to_regclass('public.restore_pending') is not null as found");
  let row = false;
  if (rows[0]?.found) row = (await q.query<{ pending: boolean }>("select exists (select 1 from public.restore_pending) as pending")).rows[0]?.pending === true;
  let file = false;
  if (dir !== null) {
    try {
      await stat(restorePendingFile(dir));
      file = true;
    } catch (err) {
      // Only a file that is not there counts as no mark. Any other failure stops the caller, so an unreadable folder never starts a server mid-restore.
      if (codeOf(err) !== "ENOENT") throw err;
    }
  }
  return { row, file };
}

/** What the server's start says while a restore waits for finish-restore. */
export const RESTORE_UNFINISHED =
  "A restore is not finished, so the server will not start. Stop the hoard service, then run " +
  "docker compose -f docker-compose.server.yml run --rm hoard node server/admin.ts finish-restore " +
  "(docs/operations.md, Restoring a backup).";

/** A refusal finish-restore explains itself, in words safe to print, after which nothing has changed. */
export class RestoreRefused extends Error {}

/** finish-restore's words for a restore that did not reach its end (D-261212-12). */
export const RESTORE_NOT_AT_END =
  "The restore did not reach its end, so nothing changed. Run the restore again, then finish-restore (docs/operations.md, Restoring a backup).";

/** And for one that put the database back but not every image file (D-261212-17). */
export const RESTORE_IMAGES_INCOMPLETE =
  "The restore put the database back but not every image file, so nothing changed. Run the restore again, then finish-restore. " +
  "If its image files fail each time, finish-restore --images-missing finishes without them (docs/operations.md, Restoring a backup).";

/** And for --images-missing given for a restore that put every image file back. */
export const RESTORE_IMAGES_ALL_BACK = "The restore put every image file back, so nothing changed. Run finish-restore without --images-missing.";

/** And for one whose deleted-accounts file, which it writes before it changes the database, is gone. */
export const RESTORE_RECORD_GONE =
  "The image volume has no deleted-accounts file, which the restore writes before it changes the database, so it was lost since and nothing changed. " +
  "Run the restore again, then finish-restore (docs/operations.md, Restoring a backup).";

/**
 * And for a run whose connection holding the serving lock was lost while it
 * worked: a server could start meanwhile, so it stops at once. Its open
 * transaction rolls back as the process ends, and the restore's marks keep
 * every server from starting until a run gets to its end.
 */
export const RESTORE_LOCK_LOST =
  "finish-restore lost the database connection that keeps a server from starting, so it stopped before it was done. " +
  "Run finish-restore again (docs/operations.md, Restoring a backup).";

/** A refusal of the operator's choices, a mistake in the command rather than in the restore. */
export class ChoiceRefused extends RestoreRefused {}

/** A member of a campaign that needs the operator's choice, as finish-restore prints them. */
export type RestoreMember = { accountId: string; displayName: string; role: string; deleted: boolean };

/** A campaign whose only DMs were deleted since the dump, and which has other members. */
export type OrphanedCampaign = { id: string; name: string; members: RestoreMember[] };

/** The operator's choice for such a campaign: delete it, or hand it to one of its members. */
export type RestoreChoice = { kind: "delete" } | { kind: "hand"; to: string };

/** Campaigns that still need a choice, on a run with no terminal: nothing changed. */
export class ChoicesNeeded extends Error {
  readonly campaigns: OrphanedCampaign[];
  constructor(campaigns: OrphanedCampaign[]) {
    super("campaigns need the operator's choice");
    this.campaigns = campaigns;
  }
}

export type FinishRestoreOptions = {
  /** The owner's pool, which row-level security does not bind. */
  pool: pg.Pool;
  /** IMAGE_DIR, where the file mark and the deleted-accounts file sit. */
  dir: string;
  /** db/schema.sql, run once a restore is found waiting and before the steps, as a start runs it. */
  schema: () => Promise<void>;
  /** The choices given with --delete and --hand, by campaign ID. */
  choices: ReadonlyMap<string, RestoreChoice>;
  /** Asks the operator about one campaign, or null with no terminal, when every such campaign needs a choice given. */
  ask: ((campaign: OrphanedCampaign) => Promise<RestoreChoice>) | null;
  /** The mover, for the files the deletions queued, once they have committed, and the count of image files missing, for --images-missing. */
  cleanup: Pick<ImageCleanup, "afterDeletion" | "missingFiles">;
  /** --images-missing: finish a restore whose database is back though its image files are not (D-261212-17). */
  imagesMissing?: boolean;
  /**
   * Called once both marks are gone, the row and the file, before the
   * image files move. From then on a server may start, and the hourly
   * cleanup moves any file the queue still holds.
   */
  marksGone?: () => void;
};

export type FinishedRestore = {
  sessions: number;
  links: number;
  campaignInvites: number;
  signupInvites: number;
  accounts: string[];
  deleted: Array<{ id: string; name: string; chosen: boolean }>;
  handed: Array<{ id: string; name: string; to: string }>;
  /** The sign-up mode the dump held, which the restore brought back (D-261212-16). */
  signupMode: SignupMode;
  /** Lines of the deleted-accounts file that held the start of an ID, left out. */
  torn: number;
  /** With --images-missing, how many image files the rows name are not at their place once it is done. */
  missingImages: number | null;
};

/** Each campaign whose only DMs are recorded as deleted, and how many of its members are not (Appendix J, step 2). */
const ORPHANED = `
  select c.id, c.name,
         (select count(*)::int from public.campaign_members o
           where o.campaign_id = c.id and not exists (select 1 from public.deleted_accounts d where d.id = o.account_id)) as others
    from public.campaigns c
   where exists (select 1 from public.campaign_members m join public.deleted_accounts d on d.id = m.account_id
                  where m.campaign_id = c.id and m.role = 'dm')
     and not exists (select 1 from public.campaign_members m
                      where m.campaign_id = c.id and m.role = 'dm'
                        and not exists (select 1 from public.deleted_accounts d where d.id = m.account_id))
   order by c.id`;

/**
 * finish-restore (Appendix J). Null when no restore waits, having changed
 * nothing. A restore that did not reach its end, or whose deleted-accounts
 * file is gone, refuses with words to run it again. With --images-missing it
 * takes a restore whose database is back and no other, and counts the image
 * files still missing once it is done. It applies the
 * schema, then runs every step in one transaction, so a run that stops, is
 * refused or lacks a choice changes nothing, and only once that commits
 * removes the file mark and moves the image files its deletions queued.
 */
export async function finishRestore(opts: FinishRestoreOptions): Promise<FinishedRestore | null> {
  const marks = await restoreMarks(opts.pool, opts.dir);
  if (!marks.row && !marks.file) return null;
  const stage = await restoreStage(opts.dir);
  if (opts.imagesMissing) {
    if (stage === RESTORED) throw new ChoiceRefused(RESTORE_IMAGES_ALL_BACK);
    if (stage !== DATABASE_BACK) throw new RestoreRefused(RESTORE_NOT_AT_END);
  } else if (stage !== RESTORED) {
    throw new RestoreRefused(stage === DATABASE_BACK ? RESTORE_IMAGES_INCOMPLETE : RESTORE_NOT_AT_END);
  }
  // The restore writes this file before it marks the database, so a restore at its end without it lost the file since, perhaps with IDs the database's record lacks.
  const fromFile = await readDeletedAccounts(opts.dir);
  if (fromFile === null) throw new RestoreRefused(RESTORE_RECORD_GONE);
  // The dump brought back the record of the last schema run, and none of the grants or the app role that run set up.
  await forgetSchemaRun(opts.pool);
  await opts.schema();
  const done = await withTx(opts.pool, async (tx) => {
    await tx.query("insert into public.deleted_accounts (id) select unnest($1::uuid[]) on conflict (id) do nothing", [fromFile.ids]);
    // Step 1. An older dump's sessions and links would sign people in as they were, and its invites would let in whoever a DM stopped since.
    const sessions = (await tx.query("delete from public.auth_sessions")).rowCount ?? 0;
    const links = (await tx.query("delete from public.email_tokens where used_at is null")).rowCount ?? 0;
    const campaignInvites = (await tx.query("update public.campaign_invites set revoked_at = now() where revoked_at is null")).rowCount ?? 0;
    const signupInvites = (await tx.query("update public.signup_invites set revoked_at = now() where revoked_at is null")).rowCount ?? 0;
    // Step 2.
    const deleted: FinishedRestore["deleted"] = [];
    const handed: FinishedRestore["handed"] = [];
    const lacking: OrphanedCampaign[] = [];
    const orphaned = (await tx.query<{ id: string; name: string; others: number }>(ORPHANED)).rows;
    const needsChoice = new Set(orphaned.filter((c) => c.others > 0).map((c) => c.id));
    for (const id of [...opts.choices.keys()].sort()) {
      if (!needsChoice.has(id)) throw new ChoiceRefused(`The campaign ${id} needs no choice: no restore left it without a DM and with other members. Nothing changed.`);
    }
    for (const c of orphaned) {
      if (c.others === 0) {
        // Nobody is left to ask about it, so it goes as its last members' deletions would have taken it.
        await deleteCampaign(tx, c.id);
        deleted.push({ id: c.id, name: c.name, chosen: false });
        continue;
      }
      const campaign: OrphanedCampaign = { id: c.id, name: c.name, members: await membersOf(tx, c.id) };
      const choice = opts.choices.get(c.id) ?? (opts.ask ? await opts.ask(campaign) : undefined);
      if (choice === undefined) {
        lacking.push(campaign);
      } else if (choice.kind === "delete") {
        await deleteCampaign(tx, c.id);
        deleted.push({ id: c.id, name: c.name, chosen: true });
      } else {
        await handTo(tx, c.id, choice.to);
        handed.push({ id: c.id, name: c.name, to: choice.to });
      }
    }
    if (lacking.length > 0) throw new ChoicesNeeded(lacking);
    // Step 3. Each account's cascade takes its own pages and images, whose triggers queue the files.
    await tx.query("delete from public.email_tokens t using public.users u, public.deleted_accounts d where u.id = d.id and t.email = u.email");
    const accounts = (await longQuery<{ id: string }>(tx, "delete from public.users u using public.deleted_accounts d where u.id = d.id returning u.id")).rows.map((r) => r.id).sort();
    // Every document's history goes, with the build count it began with, so a tab or a device copy from before the
    // restore never pushes back what the restore rolled back. States and their counts stay, and a writer's first load
    // takes each under a new history (docs/design/m5-coediting.md, section 1 and Appendix J, D-261222-151).
    await longQuery(tx, "update public.pages set ydoc_id = null, ydoc_build_structs = null where ydoc_id is not null or ydoc_build_structs is not null");
    await longQuery(tx, "update public.page_secrets set ydoc_id = null, ydoc_build_structs = null where ydoc_id is not null or ydoc_build_structs is not null");
    // Step 4.
    await tx.query("delete from public.restore_pending");
    return { sessions, links, campaignInvites, signupInvites, accounts, deleted, handed, signupMode: await storedSignupMode(tx), torn: fromFile.torn, missingImages: null };
  });
  try {
    await unlink(restorePendingFile(opts.dir));
  } catch (err) {
    if (codeOf(err) !== "ENOENT") throw err;
  }
  opts.marksGone?.();
  const queued = await opts.pool.query<{ id: string }>("select distinct campaign_id as id from public.image_files_gone order by 1");
  await opts.cleanup.afterDeletion(queued.rows.map((r) => r.id));
  return opts.imagesMissing ? { ...done, missingImages: await opts.cleanup.missingFiles() } : done;
}

async function deleteCampaign(tx: pg.ClientBase, id: string): Promise<void> {
  await longQuery(tx, "delete from public.campaigns where id = $1", [id]);
}

/**
 * One of finish-restore's deletions, with the schema run's limit in place
 * of the pool's 30 seconds a query: no server runs while a restore waits,
 * and its accounts' delete takes them out of every campaign in one query,
 * as a campaign's delete takes all its rows (LEAVE-AT-CAPS). Their reader
 * lists are left to the cleanups that delete opens, which the server's
 * sweep at its next start runs (D-261223-44).
 */
function longQuery<R extends pg.QueryResultRow = pg.QueryResultRow>(tx: pg.ClientBase, text: string, values: unknown[] = []): Promise<pg.QueryResult<R>> {
  // @types/pg leaves query_timeout off QueryConfig, though pg's Client.query reads it.
  const run: pg.QueryConfig & { query_timeout: number } = { text, values, query_timeout: SCHEMA_QUERY_MS };
  return tx.query<R>(run);
}

/**
 * The hand-over, through the role change the app's own makes, to a member
 * the record does not name. One that changes no row refuses the whole run,
 * so a typed ID never leaves a campaign as it was unnoticed.
 */
async function handTo(tx: Queryable, campaignId: string, accountId: string): Promise<void> {
  // The column is quoted, as server/campaigns/membership.ts quotes it, for server/source.test.ts.
  const { rowCount } = await tx.query(
    `update public.campaign_members set "role" = 'dm'
      where campaign_id = $1 and account_id = $2
        and not exists (select 1 from public.deleted_accounts d where d.id = campaign_members.account_id)`,
    [campaignId, accountId],
  );
  if (!rowCount) {
    throw new ChoiceRefused(
      `The account ${accountId} is not a member of the campaign ${campaignId}, or was deleted since the backup, so nothing changed. Hand the campaign to one of the members listed for it.`,
    );
  }
}

async function membersOf(tx: Queryable, campaignId: string): Promise<RestoreMember[]> {
  const { rows } = await tx.query<{ account_id: string; display_name: string; role: string; deleted: boolean }>(
    `select m.account_id, u.display_name, m.role, exists (select 1 from public.deleted_accounts d where d.id = m.account_id) as deleted
       from public.campaign_members m join public.users u on u.id = m.account_id
      where m.campaign_id = $1 order by m.role, u.display_name, m.account_id`,
    [campaignId],
  );
  return rows.map((r) => ({ accountId: r.account_id, displayName: r.display_name, role: r.role, deleted: r.deleted }));
}
