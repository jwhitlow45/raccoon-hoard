import type pg from "pg";
import { HttpError } from "../auth/http.ts";
import { inTx, withTx, type Queryable, type TxOptions } from "../auth/tx.ts";

/*
 * The actor every campaign query runs for (docs/design/m2-campaigns.md,
 * section 2, D-261201-2). Row-level security reads it from two settings
 * local to the transaction, so a pooled connection never hands them to its
 * next borrower, and a query outside a scope reads no campaign row at all.
 * A previewed read adds a third, `hoard.preview`, in a transaction of its
 * own begun read only (docs/design/m4-audiences.md, section 5.4).
 */

/**
 * Account scope, `{account}`, reads the actor's campaigns and members. Campaign
 * scope, `{account, campaign}`, reads only that campaign, and only while the
 * actor is a member of it.
 */
export type Scope = { account: string; campaign?: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether text is a UUID in any case, as an ID from a path or a body must be before a statement casts it. */
export function isUuid(text: string): boolean {
  return UUID.test(text);
}

/** `fn` in one withTx() transaction whose first statement sets the scope. */
export async function withScope<T>(pool: pg.Pool, scope: Scope, fn: (tx: pg.PoolClient) => Promise<T>, opts: TxOptions = {}): Promise<T> {
  checkScope(scope);
  return withTx(
    pool,
    async (tx) => {
      await setScope(tx, scope);
      return fn(tx);
    },
    opts,
  );
}

/** The transactions `withReadOnlyScope()` began, the only ones a preview may be set in. */
const readOnly = new WeakSet<object>();

/**
 * `fn` in one withTx() transaction begun read only, at the read committed
 * level the connection pins, whose next statement sets the scope: a
 * previewed read (docs/design/m4-audiences.md, section 5.4, D-261206-37).
 * Postgres then refuses any statement in it that writes. It names no
 * isolation level, so server/db.ts's reason for
 * `default_transaction_deferrable` still holds.
 */
export async function withReadOnlyScope<T>(pool: pg.Pool, scope: Scope, fn: (tx: pg.PoolClient) => Promise<T>, opts: TxOptions = {}): Promise<T> {
  checkScope(scope);
  return withTx(
    pool,
    async (tx) => {
      await tx.query("set transaction read only");
      readOnly.add(tx);
      try {
        await setScope(tx, scope);
        return await fn(tx);
      } finally {
        readOnly.delete(tx);
      }
    },
    { ...opts, readsOnly: true },
  );
}

/** What the server sets `hoard.preview` to: a Player's account ID in lower case, or the party. */
const PREVIEW = /^(party|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * Sets the preview for the rest of a `withReadOnlyScope()` transaction, so
 * the content policies read for that Player or the party
 * (docs/design/m4-audiences.md, section 2, viewer functions). Local to the
 * transaction, and cleared by the next `setScope()`, so it reaches no
 * later borrower of the connection. Refused in any other transaction, so a
 * preview never runs where a statement could write.
 */
export async function setPreview(tx: Queryable, preview: string): Promise<void> {
  if (!readOnly.has(tx)) throw new Error("setPreview needs a transaction from withReadOnlyScope, since a preview writes nothing");
  if (!PREVIEW.test(preview)) throw new Error("a preview is a lower-case account ID or party");
  await tx.query("select set_config('hoard.preview', $1, true)", [preview]);
}

/**
 * The scope, set inside a transaction already open, as the mail worker and
 * the sign-up finish need, or changed partway through one, as creating a
 * campaign does once it has its ID. Account scope clears the campaign.
 *
 * It clears the preview too (`hoard.preview`, docs/design/m4-audiences.md,
 * section 2), so a preview reads only where the transaction that sets it
 * asks, never from a value an earlier statement on the connection or the
 * app's role left behind (OPUS-12).
 */
export async function setScope(tx: Queryable, scope: Scope): Promise<void> {
  if (!inTx(tx)) throw new Error("setScope needs a transaction from withTx, since its settings end with the transaction");
  checkScope(scope);
  await tx.query("select set_config('hoard.account_id', $1, true), set_config('hoard.campaign_id', $2, true), set_config('hoard.preview', '', true)", [
    scope.account,
    scope.campaign ?? "",
  ]);
}

/**
 * The account always comes from a session or a row, so one that is not a
 * UUID is a bug. A campaign can come from a request's path, and one that is
 * not a UUID answers as a missing campaign does, before any statement,
 * since the policies would otherwise fail on its cast (section 2, Requests).
 */
function checkScope(scope: Scope): void {
  if (!UUID.test(scope.account)) throw new Error("a scope's account is a UUID");
  if (scope.campaign !== undefined && !UUID.test(scope.campaign)) throw new HttpError(404, "not_found");
}

/**
 * The campaign's advisory lock, which every write to its membership,
 * invites or state takes first, and which the definer functions and the
 * `campaign_keeps_a_dm` trigger take too, under the same key (section 5.8,
 * D-261201-6). A row lock would not do: `select ... for update` must pass
 * the update policy, which hides the campaign's row from a Player who is
 * leaving.
 */
export async function lockCampaign(tx: Queryable, campaign: string): Promise<void> {
  if (!inTx(tx)) throw new Error("lockCampaign needs a transaction from withTx, since the lock would otherwise end with its own statement");
  await tx.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [campaign]);
}

/**
 * The campaign's lock in shared mode, which every page mutation but
 * **Delete now** takes before any page lock, then reading the actor's write
 * right again (docs/design/m3-pages.md, section 6, rule 1). Mutations never
 * wait for each other on it, while role changes, removals, leaves,
 * archives and deletions, which take it exclusively, wait for the
 * mutations in flight and they for those. So a mutation that holds it
 * stays authorized to its commit, and one that starts after such a change
 * is refused. **Delete now** takes it exclusively in its place
 * (`CampaignLockMode` in server/pages/writer.ts,
 * docs/design/m4b-images.md, section 5.7).
 */
export async function lockCampaignShared(tx: Queryable, campaign: string): Promise<void> {
  if (!inTx(tx)) throw new Error("lockCampaignShared needs a transaction from withTx, since the lock would otherwise end with its own statement");
  await tx.query("select pg_advisory_xact_lock_shared(hoard_campaign_lock($1::uuid))", [campaign]);
}
