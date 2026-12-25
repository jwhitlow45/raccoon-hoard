import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import type { LinkMap, Page, PageProperties } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { PageStore } from "./pageStore.ts";
import { FieldDraft, storeWrites, TrueValues } from "./trueValues.ts";

/*
 * A DM's value only the DMs see, written through the page's queue while
 * reads, other DMs' changes, lost answers and refusals come in any order
 * (docs/design/m4-audiences.md, section 5.10, M4C3-ASTRA-12). Each request
 * is answered with the server as it stood when the request went, held
 * until the run lets it answer, the worst a slow connection does. Every
 * value is written once, so the order it was stored in names it.
 *
 * Invariants, checked once the app has taken each step:
 * - ONE_OUT: at most one request of the page is out.
 * - NEVER_OLDER: once a write of the DM's is stored, the page never shows
 *   a value stored before it, and neither does the field's control.
 * - SETTLES: every write settles once every request has answered.
 * - SHOWS_STORED: then, with nothing typed, waiting or refused, the
 *   control shows what the page shows, which is what the server holds once
 *   a read after the last change has answered.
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
          const next = body.trueValues?.status;
          if (typeof next === "string") store_(next);
          const { id, type, title, fields, updatedAt, values } = dmPage(status);
          return hold<{ properties: PageProperties; links: LinkMap }>({ properties: { id, type, title, fields, updatedAt, ...(values === undefined ? {} : { values }) }, links: {} });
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
  out.shift()!.answer();
  await settled();
  const values = new TrueValues({ ...storeWrites(store), title: () => "Mira Vell", page: () => null, kept: () => new Map(), keep: () => undefined, moved: () => undefined, stands: () => true, signedOut: () => undefined });
  const draft = new FieldDraft("o0");
  const shown = () => String(store.snapshot().server?.fields.status);
  // As OnlyYouValue's effect feeds its control each value the page shows.
  let last = shown();
  store.subscribe(() => {
    if (shown() === last) return;
    last = shown();
    draft.stored(last);
  });
  /** The order the DM's newest stored write was stored in, which nothing shown may predate. */
  let floor = 0;
  const writes: Array<{ settled: boolean }> = [];
  let typed = 0;
  let others = 0;
  const check = (where: string) => {
    assert.ok(out.length <= 1, `ONE_OUT ${where}`);
    assert.ok((storedAt.get(shown()) ?? -1) >= floor, `NEVER_OLDER, the page shows ${shown()} ${where}`);
    const control = storedAt.get(draft.text);
    // The control holds a stored value, or the DM's own text not yet answered or refused.
    if (control !== undefined && !draft.waiting()) assert.ok(control >= floor || draft.text.startsWith("d"), `NEVER_OLDER, the control shows ${draft.text} ${where}`);
  };
  for (const [i, s] of steps.entries()) {
    switch (s.kind) {
      case "type": {
        const text = `d${++typed}`;
        draft.typed(text);
        const settle = draft.sent();
        const write = { settled: false };
        writes.push(write);
        void values.setValue("status", text).then((ok) => {
          settle(ok);
          write.settled = true;
          if (ok) floor = Math.max(floor, storedAt.get(text) ?? floor);
        });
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
  assert.ok(
    writes.every((w) => w.settled),
    "SETTLES",
  );
  store.dispatch({ type: "read" });
  await settled();
  out.shift()?.answer();
  await settled();
  assert.equal(shown(), status, "SHOWS_STORED: the page shows what the server holds");
  // The control follows it unless the DM's last write was refused or lost, whose text stays for them to fix.
  const refusedLast = values.snapshot().error !== null;
  if (!refusedLast) assert.equal(draft.text, status, "SHOWS_STORED: the control shows what the page shows");
  store.end();
}

test("a value only the DMs see, written in the page's queue through reads, other DMs' changes, lost answers and refusals in any order, never shows an older value once a newer one is stored (M4C3-ASTRA-12)", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 40 }), async (steps) => run(steps)),
    { numRuns: 300 },
  );
});
