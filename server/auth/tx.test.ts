import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type pg from "pg";
import { withReadOnlyScope, withScope } from "../campaigns/scope.ts";
import { asOneRequest, CommitOutcomeUnknown, noteWorkDone, withTx, workDoneInRequest } from "./tx.ts";

/*
 * Whether a request has committed work, which server/app.ts reads when a
 * later wait for a database connection runs out (POOL-BUSY): `429 busy`
 * before any, a failure after, since trying again would repeat it.
 */

const ACCOUNT = "00000000-0000-4000-8000-000000000001";

/** A pool of one connection that answers every statement, and with `commitFails` loses the COMMIT's answer. */
function fakePool({ commitFails = false } = {}): pg.Pool {
  const client = {
    query: async (sql: string) => {
      if (sql === "commit" && commitFails) throw new Error("Connection terminated unexpectedly");
      return { rows: [], rowCount: 0 };
    },
    release: () => undefined,
  };
  return { connect: async () => client } as unknown as pg.Pool;
}

describe("a request's committed work (POOL-BUSY)", () => {
  test("a transaction's commit is the request's work, a rollback none", async () => {
    await asOneRequest(async () => {
      await assert.rejects(
        withTx(fakePool(), async () => {
          throw new Error("refused");
        }),
      );
      assert.equal(workDoneInRequest(), false, "rolled back");
      await withTx(fakePool(), async () => undefined);
      assert.equal(workDoneInRequest(), true, "committed");
    });
  });

  test("a COMMIT whose answer was lost may have applied, so it counts", async () => {
    await asOneRequest(async () => {
      await assert.rejects(
        withTx(fakePool({ commitFails: true }), async () => undefined),
        (err: unknown) => err instanceof CommitOutcomeUnknown,
      );
      assert.equal(workDoneInRequest(), true);
    });
  });

  test("a transaction begun read only leaves no work, and a scoped one that may write does", async () => {
    await asOneRequest(async () => {
      await withReadOnlyScope(fakePool(), { account: ACCOUNT }, async () => undefined);
      await assert.rejects(withReadOnlyScope(fakePool({ commitFails: true }), { account: ACCOUNT }, async () => undefined));
      assert.equal(workDoneInRequest(), false, "a previewed read");
      await withScope(fakePool(), { account: ACCOUNT }, async () => undefined);
      assert.equal(workDoneInRequest(), true);
    });
  });

  test("each request keeps its own, and outside one there is none to keep", async () => {
    await withTx(fakePool(), async () => undefined);
    noteWorkDone();
    assert.equal(workDoneInRequest(), false, "outside a request");
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const quiet = asOneRequest(async () => {
      await held;
      return workDoneInRequest();
    });
    await asOneRequest(async () => {
      await withTx(fakePool(), async () => undefined);
      assert.equal(workDoneInRequest(), true);
    });
    release();
    assert.equal(await quiet, false, "a request beside one that committed");
  });
});
