import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import type { LinkMap, Page, PageProperties } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { textOf } from "./pageState.ts";
import { PageStore } from "./pageStore.ts";
import { onlyKey } from "./typedEdits.ts";

/*
 * A DM's value only the DMs see, written through the page's queue while
 * reads, other DMs' changes, lost answers and refusals come in any order
 * (docs/design/m4-audiences.md, section 5.10, M4C3-ASTRA-12). Each request
 * is answered with the server as it stood when the request went, held
 * until the run lets it answer, the worst a slow connection does. A write
 * over a value it does not name is refused, as the route refuses it
 * (D-261225-21). Every value is written once, so the order it was stored in
 * names it.
 *
 * Invariants, checked once the app has taken each step:
 * - ONE_OUT: at most one request of the page is out.
 * - NEVER_OLDER: once a write of the DM's is stored, the page never shows
 *   a value stored before it, and neither does the field's control.
 * - SETTLES: every write settles once every request has answered.
 * - SHOWS_STORED: then, with nothing typed, waiting or refused, the
 *   control shows what the page shows, which is what the server holds once
 *   a read after the last change, and what that read lets go, have answered.
 */

type Step = { kind: "type" } | { kind: "answer" } | { kind: "lose" } | { kind: "refuse" } | { kind: "other" } | { kind: "read" };

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<Step>({ kind: "type" }) },
  { weight: 6, arbitrary: fc.constant<Step>({ kind: "answer" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "lose" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "refuse" }) },
  { weight: 2, arbitrary: fc.constant<Step>({ kind: "other" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "read" }) },
);

const STATUS = onlyKey("status");

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

function dmPage(status: string): Page {
  return {
    id: "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b",
    type: "person",
    title: "Mira Vell",
    audience: { kind: "dms", readers: [] },
    fields: { status },
    values: { alias: null, fields: { status: "alive" }, parts: [{ part: "status", audience: "dms", readers: [], valueAt: "1766620800.000001" }], linkedFrom: 0 },
    body: { type: "doc", content: [{ type: "paragraph" }] },
    bodyRev: 1,
    links: {},
    labels: {},
    updatedAt: "",
    canEdit: true,
    trashed: false,
    trash: null,
    images: [],
    cover: null,
    secrets: [],
  };
}

type Out = { answer: () => void; fail: (err: unknown) => void };

async function run(steps: readonly Step[]): Promise<void> {
  let status = "o0";
  /** The order each value was stored in on the server. */
  const storedAt = new Map<string, number>([["o0", 0]]);
  const store_ = (value: string) => {
    status = value;
    storedAt.set(value, storedAt.size);
  };
  const out: Out[] = [];
  const hold = <T>(answer: T): Promise<T> => new Promise((resolve, reject) => out.push({ answer: () => resolve(answer), fail: reject }));
  const store = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        read: () => hold(dmPage(status)),
        write: (body) => {
          const next = String(body.trueValues?.status);
          if (body.base?.status?.includes(status) !== true) {
            const refusal = new ApiError(409, "audience_changed", null, { part: "status", audience: { kind: "dms", readers: [] }, value: status });
            return new Promise((_, reject) => out.push({ answer: () => reject(refusal), fail: reject }));
          }
          store_(next);
          const { id, type, title, fields, updatedAt, values } = dmPage(status);
          const answer = hold<{ properties: PageProperties; links: LinkMap }>({ properties: { id, type, title, fields, updatedAt, ...(values === undefined ? {} : { values }) }, links: {} });
          answer.then(
            () => (floor = Math.max(floor, storedAt.get(next)!)),
            () => undefined,
          );
          return answer;
        },
        retype: () => Promise.reject(new Error("not asked")),
        saveBody: () => Promise.reject(new Error("not asked")),
      },
      generation: () => 0,
      schedule: () => () => undefined,
      signedOut: () => undefined,
      retry: () => undefined,
    },
  );
  /** The order the DM's newest write that was answered as stored was stored in, which nothing shown may predate. */
  let floor = 0;
  out.shift()!.answer();
  await settled();
  const shown = () => String(store.snapshot().server?.fields.status);
  const draft = () => store.snapshot().drafts[STATUS];
  let typed = 0;
  let others = 0;
  const check = (where: string) => {
    assert.ok(out.length <= 1, `ONE_OUT ${where}`);
    assert.ok((storedAt.get(shown()) ?? -1) >= floor, `NEVER_OLDER, the page shows ${shown()} ${where}`);
    // The control holds what the page shows, or the DM's own newest text until that is stored.
    if (draft() === undefined || draft()!.state === "saved") assert.equal(textOf(store.snapshot(), STATUS), shown(), `the control and the page ${where}`);
    else assert.equal(textOf(store.snapshot(), STATUS), `d${typed}`, `NEVER_OLDER, the control ${where}`);
  };
  for (const [i, s] of steps.entries()) {
    switch (s.kind) {
      case "type": {
        store.dispatch({ type: "type", key: STATUS, value: `d${++typed}` });
        store.dispatch({ type: "submit", key: STATUS });
        break;
      }
      case "answer":
        out.shift()?.answer();
        break;
      case "lose":
        out.shift()?.fail(new ApiError(0, "network", null));
        break;
      case "refuse":
        out.shift()?.fail(new ApiError(429, "rate_limited", 60, { limit: "page:writes", max: 60 }));
        break;
      case "other":
        store_(`o${++others}`);
        break;
      case "read":
        store.dispatch({ type: "read" });
        break;
    }
    await settled();
    check(`after step ${i}, ${s.kind}`);
  }
  // Every request answers, and a last read shows what the server holds.
  for (let left = 1000; out.length > 0 && left > 0; left--) {
    out.shift()!.answer();
    await settled();
    check("while the rest answer");
  }
  assert.notEqual(draft()?.state, "submitted", "SETTLES");
  store.dispatch({ type: "read" });
  await settled();
  while (out.length > 0) {
    out.shift()!.answer();
    await settled();
  }
  assert.equal(shown(), status, "SHOWS_STORED: the page shows what the server holds");
  // The control follows it unless the DM's last write was refused or lost, whose text stays for them to fix.
  if (draft()?.state !== "refused") assert.equal(textOf(store.snapshot(), STATUS), status, "SHOWS_STORED: the control shows what the page shows");
  store.end();
}

test("a value only the DMs see, written in the page's queue through reads, other DMs' changes, lost answers and refusals in any order, never shows an older value once a newer one is stored (M4C3-ASTRA-12)", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 40 }), async (steps) => run(steps)),
    { numRuns: 300 },
  );
});
