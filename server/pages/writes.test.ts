import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "../auth/http.ts";
import { PAGE_WRITES_PER_MINUTE, PageWrites } from "./writes.ts";

/** `page:writes`, 120 a minute per session (docs/design/m3-pages.md, section 7). */

test("each session writes 120 times in its minute, the next waits for the minute's end, and the count starts again after it", () => {
  let now = 1_000;
  const lines: unknown[] = [];
  const log = { info: (obj: unknown, msg: string) => lines.push([obj, msg]) };
  const writes = new PageWrites({ now: () => now });
  for (let i = 0; i < PAGE_WRITES_PER_MINUTE; i++) writes.take("a", log as never);
  writes.take("b", log as never);
  now += 45_000;
  assert.throws(
    () => writes.take("a", log as never),
    (err: unknown) => err instanceof HttpError && err.status === 429 && err.code === "rate_limited" && err.retryAfter === 15,
  );
  assert.deepEqual(lines, [[{ limit: "page:writes" }, "rate limited"]]);
  now += 15_000;
  writes.take("a", log as never);
});

test("a sweep drops the windows that ended, so sessions that stopped writing are forgotten", () => {
  let now = 0;
  const writes = new PageWrites({ now: () => now, limit: 1 });
  const log = { info: () => undefined };
  for (let i = 0; i < 10_000; i++) writes.take(`s${i}`, log as never);
  assert.equal(writes.tracked, 10_000);
  now = 59_999;
  writes.take("fresh", log as never);
  assert.equal(writes.tracked, 10_001, "nothing has ended yet");
  now = 60_000;
  writes.take("later", log as never);
  assert.equal(writes.tracked, 2);
  assert.throws(() => writes.take("later", log as never), HttpError);
});
