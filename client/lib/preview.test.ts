import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import fc from "fast-check";
import { runSettings } from "#core/testing/property.ts";
import type { LinkMap, Page, PageProperties, PropertiesInput } from "#shared/pages.ts";
import { PREVIEW_HEADER } from "#shared/preview.ts";
import { ApiError } from "./api.ts";
import { PageStore } from "./pageStore.ts";
import { TITLE } from "./pageState.ts";
import type { ScreenSession } from "./pageSession.ts";
import { endedSeen, endPreview, held, onReleased, previewHeaders, previewNow, previewState, readGeneration, ReadDropped, released, startPreview, viewerRead } from "./preview.ts";
import { bannerWords, endedWords } from "./previewWords.ts";
import { deletePage, forgetTrashing, showTrashing } from "./trashing.ts";

/**
 * **Preview as** in the tab (docs/design/m4-audiences.md, section 5.4,
 * section 12's Preview row for the browser's part, OPUS-13, OPUS-24,
 * OPUS-27). Only the read helper sends the header, and only for the
 * campaign the tab previews. An answer that lands after a preview starts
 * or ends is dropped, the DM's in the preview and the preview's in the
 * DM's view, in every order of sends, answers and switches. A refusal
 * that says the preview no longer stands ends it. Every write waits
 * while it lasts, reads going on, then goes once it ends.
 */

const { seed, runs } = runSettings(process.env);
const CAMPAIGN = "0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b";
const OTHER = "1f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b";
const BREE = "2a8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b";
const PAGE = "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b";
const bree = { kind: "player", id: BREE, name: "Bree" } as const;

afterEach(() => {
  endPreview();
  endedSeen();
});

/** A request the test answers by hand, as the network would. */
function pending<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("the tab's preview", () => {
  test("lives in memory, starts and ends a read generation each, and lower-cases its campaign", () => {
    const before = readGeneration();
    assert.equal(previewNow(), null);
    assert.equal(held(), false);
    startPreview(CAMPAIGN.toUpperCase(), bree);
    assert.deepEqual(previewNow(), { campaign: CAMPAIGN, as: bree });
    assert.equal(readGeneration(), before + 1);
    assert.equal(held(), true);
    endPreview();
    assert.equal(previewNow(), null);
    assert.equal(readGeneration(), before + 2);
    endPreview();
    assert.equal(readGeneration(), before + 2, "no preview, nothing ends");
  });

  test("the header goes only on the read helper's reads of the previewed campaign, as the Player's ID or party", async () => {
    const sent: Array<string | null> = [];
    const read = (campaign: string) => viewerRead(campaign, async (as) => void sent.push(as));
    await read(CAMPAIGN);
    startPreview(CAMPAIGN, bree);
    await read(CAMPAIGN);
    await read(OTHER);
    startPreview(CAMPAIGN, { kind: "party" });
    await read(CAMPAIGN);
    endPreview();
    await read(CAMPAIGN);
    assert.deepEqual(sent, [null, BREE, null, "party", null]);
    assert.deepEqual(previewHeaders(BREE), { [PREVIEW_HEADER]: BREE });
    assert.deepEqual(previewHeaders(null), {});
  });

  test("a DM's answer that lands after a preview starts, and a preview's that lands after it ends, are dropped, answers and refusals alike", async () => {
    const dm = pending<string>();
    const dmRefused = pending<string>();
    const asDm = viewerRead(CAMPAIGN, () => dm.promise);
    const asDmRefused = viewerRead(CAMPAIGN, () => dmRefused.promise);
    startPreview(CAMPAIGN, bree);
    dm.resolve("the DM's page");
    dmRefused.reject(new ApiError(404, "not_found", null));
    await assert.rejects(asDm, ReadDropped);
    await assert.rejects(asDmRefused, ReadDropped);
    const asBree = pending<string>();
    const previewed = viewerRead(CAMPAIGN, () => asBree.promise);
    endPreview();
    asBree.resolve("Bree's page");
    await assert.rejects(previewed, ReadDropped);
    const kept = viewerRead(CAMPAIGN, async () => "the DM's page again");
    assert.equal(await kept, "the DM's page again", "a read of the generation it lands in is taken");
  });

  test("in every order of sends, answers, refusals and switches, a read is taken only when it lands in the generation it was sent in", async () => {
    type Step = { kind: "send" } | { kind: "answer"; pick: number; fails: boolean } | { kind: "start" } | { kind: "end" };
    const step = fc.oneof(
      fc.constant<Step>({ kind: "send" }),
      fc.record({ kind: fc.constant("answer" as const), pick: fc.nat(), fails: fc.boolean() }),
      fc.constant<Step>({ kind: "start" }),
      fc.constant<Step>({ kind: "end" }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 30 }), async (steps) => {
        endPreview();
        type Out = { sentIn: number; as: string | null; previewing: boolean; landedIn: number | null; outcome: "taken" | "dropped" | "refused" | null; settle: { resolve: (v: string) => void; reject: (e: unknown) => void } };
        const outs: Out[] = [];
        const waits: Array<Promise<void>> = [];
        for (const s of steps) {
          if (s.kind === "send") {
            const p = pending<string>();
            const out: Out = { sentIn: readGeneration(), as: null, previewing: held(), landedIn: null, outcome: null, settle: p };
            outs.push(out);
            waits.push(
              viewerRead(CAMPAIGN, (as) => {
                out.as = as;
                return p.promise;
              }).then(
                () => void (out.outcome = "taken"),
                (err: unknown) => void (out.outcome = err instanceof ReadDropped ? "dropped" : "refused"),
              ),
            );
          } else if (s.kind === "answer") {
            const open = outs.filter((o) => o.landedIn === null);
            const o = open[s.pick % Math.max(1, open.length)];
            if (!o) continue;
            o.landedIn = readGeneration();
            if (s.fails) o.settle.reject(new ApiError(503, "internal", null));
            else o.settle.resolve("answer");
            await tick();
          } else if (s.kind === "start") startPreview(CAMPAIGN, bree);
          else endPreview();
        }
        for (const o of outs) {
          if (o.landedIn !== null) continue;
          o.landedIn = readGeneration();
          o.settle.resolve("late");
        }
        await Promise.all(waits);
        for (const o of outs) {
          // Invariant 1: the header names the Player exactly when the read was sent while the tab previewed.
          assert.equal(o.as, o.previewing ? BREE : null);
          // Invariant 2: an answer or a refusal is seen only in the generation it was sent in, else it is dropped.
          assert.equal(o.outcome === "dropped", o.landedIn !== o.sentIn, JSON.stringify({ sentIn: o.sentIn, landedIn: o.landedIn, outcome: o.outcome }));
        }
        // Invariant 3: writes wait exactly while a preview lasts.
        assert.equal(held(), previewNow() !== null);
      }),
      { seed, numRuns: runs ?? 200 },
    );
  });

  test("a previewed refusal that says the Player is no Player now ends the preview with its words, and dm_only ends it with none", async () => {
    startPreview(CAMPAIGN, bree);
    await assert.rejects(
      viewerRead(CAMPAIGN, () => Promise.reject(new ApiError(409, "not_a_player", null))),
      ReadDropped,
    );
    assert.equal(previewNow(), null);
    assert.deepEqual(previewState().ended, { campaign: CAMPAIGN, words: "Bree isn't a player here any more, so the preview ended." });
    endedSeen();
    assert.equal(previewState().ended, null);
    startPreview(CAMPAIGN, { kind: "party" });
    await assert.rejects(viewerRead(CAMPAIGN, () => Promise.reject(new ApiError(403, "dm_only", null))), ReadDropped);
    assert.equal(previewNow(), null);
    assert.equal(previewState().ended, null, "a DM made a Player reads their own view, which says so");
    const refused = new ApiError(404, "not_found", null);
    await assert.rejects(viewerRead(CAMPAIGN, () => Promise.reject(refused)), (err) => err === refused, "a DM's own refusal goes to the screen");
    await assert.rejects(viewerRead(CAMPAIGN, () => Promise.reject(new ApiError(409, "not_a_player", null))), (err: unknown) => err instanceof ApiError, "and ends nothing with no preview");
  });

  test("the words", () => {
    assert.equal(bannerWords(bree), "Previewing as Bree. This is exactly what Bree sees. Editing is off while you preview");
    assert.equal(bannerWords({ kind: "party" }), "Previewing as a Viewer. This is exactly what the party sees. Editing is off while you preview");
    assert.equal(endedWords(bree), "Bree isn't a player here any more, so the preview ended.");
  });

  test("released() settles at once with no preview, and once the preview ends", async () => {
    await released();
    startPreview(CAMPAIGN, bree);
    let done = false;
    const wait = released().then(() => void (done = true));
    await tick();
    assert.equal(done, false);
    let heard = 0;
    const stop = onReleased(() => heard++);
    startPreview(CAMPAIGN, { kind: "party" });
    assert.equal(heard, 0, "another preview releases nothing");
    endPreview();
    await wait;
    assert.equal(heard, 1);
    stop();
  });
});

describe("the page's store while the tab previews", () => {
  const page = (title: string): Page => ({ id: PAGE, type: "place", title, audience: { kind: "dms", readers: [] }, fields: {}, body: { type: "doc", content: [{ type: "paragraph" }] }, bodyRev: 0, links: {}, updatedAt: "", canEdit: true, trashed: false, trash: null });

  function store() {
    const writes: PropertiesInput[] = [];
    let reads = 0;
    const made = new PageStore(
      { role: "dm", archived: false },
      {
        transport: {
          read: () => {
            reads++;
            return Promise.resolve(page("Saltmere"));
          },
          write: (body) => {
            writes.push(body);
            return Promise.resolve({ properties: { id: PAGE, type: "place", title: String(body.title), fields: {}, updatedAt: "" }, links: {} } as { properties: PageProperties; links: LinkMap });
          },
          retype: () => Promise.reject(new Error("not asked")),
          saveBody: () => Promise.reject(new Error("not asked")),
        },
        generation: () => 0,
        schedule: () => () => undefined,
        signedOut: () => undefined,
        retry: () => undefined,
        held,
        onReleased,
      },
    );
    return { store: made, writes, reads: () => reads };
  }

  test("a write waits while a preview lasts, a closed screen's last write included, and goes once it ends, the store ending after it (OPUS-13)", async () => {
    const { store: s, writes } = store();
    await tick();
    s.dispatch({ type: "type", key: TITLE, value: "Saltmere Ruins" });
    startPreview(CAMPAIGN, bree);
    s.close();
    await tick();
    assert.deepEqual(writes, [], "nothing goes while the tab previews");
    assert.equal(s.snapshot().ended, false, "the closed screen's store waits with its write");
    endPreview();
    await tick();
    assert.deepEqual(writes, [{ title: "Saltmere Ruins" }]);
    assert.equal(s.snapshot().ended, true);
  });

  test("a page's move to Trash, asked before a preview started, waits while it lasts and goes once it ends", async () => {
    const sent: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(`${init?.method ?? "GET"} ${String(input)}`);
      return Promise.resolve(new Response(null, { status: 204 }));
    }) as typeof fetch;
    const release = showTrashing();
    try {
      const session: ScreenSession = { since: 0, startedBound: true, bind: () => Promise.resolve("s1"), run: (call) => call("s1") };
      let drain!: () => void;
      const drained = new Promise<void>((r) => (drain = r));
      const done = deletePage({ session, campaignId: CAMPAIGN, pageId: PAGE, title: "Saltmere", type: "place", drained, moved: () => undefined });
      startPreview(CAMPAIGN, bree);
      drain();
      await tick();
      assert.deepEqual(sent, [], "nothing goes while the tab previews");
      endPreview();
      await done;
      assert.deepEqual(sent, [`DELETE /api/campaigns/${CAMPAIGN}/pages/${PAGE}`]);
    } finally {
      release();
      forgetTrashing();
      globalThis.fetch = realFetch;
    }
  });

  test("reads still go while writes wait, and a write typed with no preview goes at once", async () => {
    const { store: s, writes, reads } = store();
    await tick();
    startPreview(CAMPAIGN, bree);
    s.dispatch({ type: "read" });
    await tick();
    assert.equal(reads(), 2, "the first read and the one asked while the tab previews");
    endPreview();
    s.dispatch({ type: "type", key: TITLE, value: "Saltmere Docks" });
    s.dispatch({ type: "submit", key: TITLE });
    await tick();
    assert.deepEqual(writes, [{ title: "Saltmere Docks" }]);
    s.end();
  });
});
