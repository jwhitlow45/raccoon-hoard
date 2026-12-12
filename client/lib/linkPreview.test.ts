import assert from "node:assert/strict";
import { test } from "node:test";
import type { PagePreview } from "#shared/pages.ts";
import { keptPreview, PREVIEW_KEEP_MS } from "./linkCalls.ts";
import { LinkPreviews, PREVIEW_DELAY_MS } from "./linkPreview.ts";

/*
 * Hover previews (docs/design/m3-pages.md, section 5.8): the card shows
 * 400 ms after the pointer comes to rest, at once on keyboard focus, never
 * for a link the pointer left, never with an answer for an earlier link,
 * and the client keeps each preview for 60 seconds.
 */

const preview = (title: string): PagePreview => ({ title, type: "person", status: null, otherNames: [], excerpt: "", cover: null });
const rect = { left: 10, top: 10, right: 60, bottom: 30 };
const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness() {
  const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  let now = 0;
  const asked: Array<{ pageId: string; resolve: (p: PagePreview) => void; reject: () => void }> = [];
  const previews = new LinkPreviews({
    preview: (pageId) => new Promise((resolve, reject) => asked.push({ pageId, resolve, reject: () => reject(new Error("x")) })),
    schedule: (run, ms) => {
      const timer = { at: now + ms, run, live: true };
      timers.push(timer);
      return () => (timer.live = false);
    },
  });
  const advance = (ms: number) => {
    now += ms;
    for (const t of timers) if (t.live && t.at <= now) {
      t.live = false;
      t.run();
    }
  };
  return { previews, asked, advance };
}

test("the card shows 400 ms after the pointer rests, not for a link it left, and keyboard focus shows it at once", async () => {
  const { previews, asked, advance } = harness();
  previews.enter("a", rect);
  advance(PREVIEW_DELAY_MS - 1);
  assert.equal(previews.get().open, false);
  previews.leave();
  advance(PREVIEW_DELAY_MS);
  assert.equal(asked.length, 0, "a pointer that moved on asks for nothing");
  previews.enter("b", rect);
  advance(PREVIEW_DELAY_MS);
  assert.deepEqual(previews.get(), { open: true, pageId: "b", rect, answer: { kind: "loading" } });
  asked[0]!.resolve(preview("Mira Vell"));
  await settle();
  const shown = previews.get();
  assert.ok(shown.open && shown.answer.kind === "ready" && shown.answer.preview.title === "Mira Vell");
  previews.enter("c", rect, true);
  assert.equal(previews.get().open && (previews.get() as { pageId: string }).pageId, "c");
});

test("an answer for an earlier link never shows over a later one, and a failed one says so", async () => {
  const { previews, asked, advance } = harness();
  previews.enter("a", rect, true);
  previews.enter("b", rect, true);
  asked[0]!.resolve(preview("Old"));
  await settle();
  const state = previews.get();
  assert.ok(state.open && state.pageId === "b" && state.answer.kind === "loading");
  asked[1]!.reject();
  await settle();
  const failed = previews.get();
  assert.ok(failed.open && failed.answer.kind === "failed");
  previews.leave();
  advance(1_000);
  assert.equal(previews.get().open, false);
});

test("a preview is kept 60 seconds by sign-in, campaign and page, and a failed one is asked again", async () => {
  let asks = 0;
  const ask = () => {
    asks++;
    return Promise.resolve(preview("Mira Vell"));
  };
  await keptPreview("1:c:p", ask, 1_000);
  await keptPreview("1:c:p", ask, 1_000 + PREVIEW_KEEP_MS - 1);
  assert.equal(asks, 1);
  await keptPreview("2:c:p", ask, 1_000);
  assert.equal(asks, 2, "another sign-in reads none of this one's");
  await keptPreview("1:c:p", ask, 1_000 + PREVIEW_KEEP_MS);
  assert.equal(asks, 3, "asked again after 60 seconds");
  const failing = () => Promise.reject(new Error("offline"));
  await assert.rejects(keptPreview("1:c:q", failing, 5_000));
  await settle();
  await keptPreview("1:c:q", ask, 5_001);
  assert.equal(asks, 4, "a failure is not kept");
});
