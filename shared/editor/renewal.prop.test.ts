import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { renewalPlan, renewedHandle } from "./renewal.ts";

/*
 * The renewal plan with each walked path's end kept (EDIT-OPUS-29,
 * docs/design/m5-coediting.md, section 5.7): it gives the plan of the walk
 * as built before, which walked each handle's chain anew, over generated
 * secrets whose handles lead to one another, and its steps grow straight
 * in the handles where the old walk's grew by their square.
 */

type Secrets = Array<{ id: string; handles: Set<string>; other: Set<string> }>;

const IDS = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];
const SEEDS = ["44444444-4444-4444-8444-444444444441", "44444444-4444-4444-8444-444444444442"];

/** The plan as built before the ends were kept, counting each handle it walks past. */
function walkedAnew(secrets: Secrets, steps = { n: 0 }): Map<string, Map<string, string>> {
  const held = new Set<string>();
  const out = new Map<string, Map<string, string>>();
  for (const { id, handles, other } of secrets) {
    const renew = new Map<string, string>();
    for (const handle of handles) {
      if (!held.has(handle) && !other.has(handle)) continue;
      let next = renewedHandle(handle, id);
      while (held.has(next)) {
        steps.n++;
        next = renewedHandle(next, id);
      }
      renew.set(handle, next);
    }
    for (const handle of handles) if (!renew.has(handle)) held.add(handle);
    for (const handle of renew.values()) held.add(handle);
    if (renew.size > 0) out.set(id, renew);
  }
  return out;
}

const flat = (plan: Map<string, Map<string, string>>) => [...plan].map(([id, renew]) => [id, [...renew]]);

/** Two secrets holding the same `k` handles, each the renewal of the one before under the second secret's ID. */
function chained(k: number): Secrets {
  const handles = [SEEDS[0]!];
  while (handles.length < k) handles.push(renewedHandle(handles.at(-1)!, IDS[1]!));
  return [
    { id: IDS[0]!, handles: new Set(handles), other: new Set() },
    { id: IDS[1]!, handles: new Set(handles), other: new Set() },
  ];
}

test("gives the plan of the walk as built before over secrets whose handles lead to one another, chains of renewals among them", () => {
  let chains = 0;
  let runs = 0;
  // A pool of handles grown by renewals of earlier ones, the last one most often, so chains under one secret's ID come often.
  const input = fc
    .record({
      grow: fc.array(fc.tuple(fc.oneof(fc.constant(-1), fc.nat()), fc.nat({ max: 2 })), { maxLength: 16 }),
      order: fc.shuffledSubarray([0, 1, 2], { minLength: 1 }),
      held: fc.array(fc.array(fc.boolean(), { minLength: 18, maxLength: 18 }), { minLength: 3, maxLength: 3 }),
      other: fc.array(fc.array(fc.nat({ max: 5 }), { minLength: 18, maxLength: 18 }), { minLength: 3, maxLength: 3 }),
    })
    .map(({ grow, order, held, other }): Secrets => {
      const pool = [...SEEDS];
      for (const [at, who] of grow) pool.push(renewedHandle(pool.at(at === -1 ? -1 : at % pool.length)!, IDS[who]!));
      return order.map((i) => ({ id: IDS[i]!, handles: new Set(pool.filter((_, k) => held[i]![k]!)), other: new Set(pool.filter((_, k) => other[i]![k] === 0)) }));
    });
  holds(
    fc.property(input, (secrets) => {
      runs++;
      const steps = { n: 0 };
      const before = walkedAnew(secrets, steps);
      if (steps.n > 0) chains++;
      assert.deepEqual(flat(renewalPlan(secrets)), flat(before));
    }),
    1_000,
  );
  assert.ok(chains > runs / 10, `${chains} of ${runs} runs walked past a held handle`);
});

test("walks each handle of a chain once a secret: two secrets of 2,000 chained handles take straight steps, where the walk as built before took their square (EDIT-OPUS-29)", () => {
  let looks = 0;
  const plan = renewalPlan(chained(2_000), () => looks++);
  assert.equal(plan.get(IDS[1]!)?.size, 2_000);
  assert.ok(looks <= 5 * 2_000, `${looks} steps for 2,000 handles`);
  // The walk as built before, on a chain short enough to run it: the same plan, with steps by the square.
  const steps = { n: 0 };
  const short = chained(400);
  assert.deepEqual(flat(renewalPlan(short)), flat(walkedAnew(short, steps)));
  assert.ok(steps.n >= (400 * 399) / 2, `${steps.n} steps before for 400 handles`);
});
