import assert from "node:assert/strict";
import { test } from "node:test";
import type { ImageFacts } from "#shared/images.ts";
import type { CoverAnswer, Page, PageCover } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { COVER_WORDS, coverRefusalWords, markerWords } from "./coverWords.ts";
import { Covers, storeCovers, writeOf, type CoverWrite, type CoversDeps } from "./covers.ts";
import type { ImageSource } from "./imageAdds.ts";
import { initialPage, reducePage } from "./pageState.ts";
import { PageStore } from "./pageStore.ts";
import { PAGE_WORDS } from "./pageWords.ts";

/*
 * A page's cover changed on one page screen (docs/design/m4b-covers.md,
 * sections 5.1 and 8, Appendix A): a set, a move and a description send
 * the cover route once, a removal leaves "Cover removed." with **Undo**,
 * which sets the cover removed again and says "Cover is back.", refusals
 * say why in the header's status line, offline nothing is sent, and
 * nothing shows once the screen's sign-in ended. The page shows the cover
 * a write answered, with a read behind it.
 */

const IMAGE = "0b6d2f0e-1d1c-4b7a-8a52-3c1f4e2d7a11";
const OTHER = "1c6d2f0e-1d1c-4b7a-8a52-3c1f4e2d7a12";
const stored: PageCover = { id: IMAGE, width: 1_024, height: 768, phone: false, x: 0.25, y: 0.75, description: "Mira at the harbor" };

function harness(opts: { cover?: PageCover | null; write?: (cover: CoverWrite | null) => Promise<CoverAnswer>; upload?: (source: ImageSource, signal: AbortSignal) => Promise<ImageFacts>; online?: () => boolean; stands?: () => boolean; alias?: () => boolean } = {}) {
  let cover: PageCover | null = opts.cover === undefined ? stored : opts.cover;
  const calls = { sent: [] as Array<CoverWrite | null>, saw: [] as boolean[], changed: [] as CoverAnswer[], moved: 0, signedOut: 0, uploads: 0 };
  const deps: CoversDeps = {
    transport: {
      write: (sent, saw) => {
        calls.sent.push(sent);
        calls.saw.push(saw);
        return opts.write ? opts.write(sent) : Promise.resolve(answerTo(sent));
      },
      upload: (source, signal) => {
        calls.uploads += 1;
        return opts.upload ? opts.upload(source, signal) : Promise.resolve({ id: OTHER, width: 400, height: 300, phone: false, still: false });
      },
    },
    cover: () => cover,
    sawAlias: opts.alias ?? (() => false),
    changed: (answer) => {
      calls.changed.push(answer);
      cover = answer.cover;
    },
    moved: () => void (calls.moved += 1),
    stands: opts.stands ?? (() => true),
    signedOut: () => void (calls.signedOut += 1),
    online: opts.online ?? (() => true),
  };
  return { covers: new Covers(deps), calls, cover: () => cover };
}

function answerTo(sent: CoverWrite | null): CoverAnswer {
  return { cover: sent === null ? null : { id: sent.image, width: 1_024, height: 768, phone: false, x: sent.x, y: sent.y, description: sent.description }, updatedAt: "2026-12-11T10:00:00.000Z" };
}

const file: ImageSource = { kind: "file", file: new Blob([new Uint8Array([1])], { type: "image/png" }) };

test("a move or a description sends the cover route once and shows its answer, and a second tap while it is out sends nothing", async () => {
  const h = harness();
  const moved = { ...writeOf(stored), x: 0.3, y: 0.5 };
  const first = h.covers.save(moved, false);
  assert.equal(h.covers.snapshot().busy, true);
  assert.equal(await h.covers.save({ ...moved, description: "Twice" }, false), false, "a second write waits for nothing and sends nothing");
  assert.equal(await first, true);
  assert.deepEqual(h.calls.sent, [moved]);
  assert.equal(h.cover()?.x, 0.3);
  assert.deepEqual(h.covers.snapshot(), { busy: false, uploading: false, notice: null, error: null });
});

test("Remove cover leaves its line with Undo, which sets the cover removed again, point and description alike", async () => {
  const h = harness();
  assert.equal(await h.covers.remove(), true);
  assert.equal(h.cover(), null);
  assert.deepEqual(h.covers.snapshot().notice, { words: COVER_WORDS.removed, undo: { cover: writeOf(stored), sawAlias: false } });
  assert.equal(await h.covers.undo(), true);
  assert.deepEqual(h.calls.sent, [null, { image: IMAGE, x: 0.25, y: 0.75, description: "Mira at the harbor" }]);
  assert.deepEqual(h.covers.snapshot().notice, { words: COVER_WORDS.back, undo: null });
  assert.equal(await h.covers.undo(), false, "an undo leaves nothing to undo");
  assert.equal(h.calls.sent.length, 2);
  assert.equal(await harness({ cover: null }).covers.remove(), false, "no cover, nothing to remove");
});

test("Undo once the image is gone says the picture isn't available, and keeps the line's Undo off the page", async () => {
  const h = harness({ write: (sent) => (sent === null ? Promise.resolve(answerTo(null)) : Promise.reject(new ApiError(400, "image_refused", null, { ids: [IMAGE] }))) });
  await h.covers.remove();
  assert.equal(await h.covers.undo(), false);
  assert.equal(h.covers.snapshot().error, "That picture isn't available to this page. Choose another.");
  assert.equal(h.cover(), null);
  assert.equal(h.calls.moved, 0, "the page did not move");
});

test("refusals say why in Appendix A's words or milestone 3's, and those that mean the page moved read it again", async () => {
  assert.equal(coverRefusalWords(new ApiError(400, "invalid_body", null, { field: "cover" })), "That cover couldn't be saved. Try again.");
  assert.equal(coverRefusalWords(new ApiError(400, "image_refused", null, { ids: [] })), COVER_WORDS.refused);
  // An alias set or removed on another device since the screen read the page reads it again too (B3-FABLE-17).
  assert.equal(coverRefusalWords(new ApiError(409, "alias_changed", null)), PAGE_WORDS.aliasChanged);
  for (const code of ["not_found", "read_only", "campaign_archived", "page_in_trash", "alias_changed"] as const) {
    const h = harness({ write: () => Promise.reject(new ApiError(code === "not_found" ? 404 : code === "read_only" ? 403 : 409, code, null)) });
    assert.equal(await h.covers.save(writeOf(stored), false), false);
    assert.equal(h.calls.moved, 1, code);
    assert.equal(h.covers.snapshot().busy, false);
    assert.ok(h.covers.snapshot().error !== null);
  }
  const out = harness({ write: () => Promise.reject(new ApiError(401, "no_session", null)) });
  await out.covers.save(writeOf(stored), false);
  assert.equal(out.calls.signedOut, 1);
  const full = harness({ write: () => Promise.reject(new ApiError(409, "page_space", null, { cap: "dms", max: 1_048_576 })) });
  await full.covers.save(writeOf(stored), false);
  assert.match(full.covers.snapshot().error ?? "", /the most this server allows, so this change isn't saved/, "milestone 3's words for page_space");
});

test("offline nothing is sent, and the words say the cover changes once back online", async () => {
  const h = harness({ online: () => false });
  assert.equal(await h.covers.save(writeOf(stored), false), false);
  assert.equal(await h.covers.remove(), false);
  assert.equal(await h.covers.upload(file), null);
  assert.deepEqual(h.calls.sent, []);
  assert.equal(h.calls.uploads, 0);
  assert.equal(h.covers.snapshot().error, "You can change the cover once you're back online.");
});

test("an upload answers its facts, Cancel aborts it and its late answer places nothing, and a refusal says why", async () => {
  const h = harness();
  assert.deepEqual(await h.covers.upload(file), { id: OTHER, width: 400, height: 300, phone: false, still: false });

  let release: ((f: ImageFacts) => void) | null = null;
  let signal: AbortSignal | null = null;
  const held = harness({
    upload: (_source, s) => {
      signal = s;
      return new Promise((resolve) => (release = resolve));
    },
  });
  const waiting = held.covers.upload(file);
  assert.equal(held.covers.snapshot().uploading, true);
  assert.equal(await held.covers.upload(file), null, "one at a time");
  held.covers.cancelUpload();
  assert.equal((signal as AbortSignal | null)?.aborted, true);
  assert.equal(held.covers.snapshot().uploading, false);
  (release as ((f: ImageFacts) => void) | null)?.({ id: OTHER, width: 1, height: 1, phone: false, still: false });
  assert.equal(await waiting, null, "a cancelled upload's answer places nothing");

  const refused = harness({ upload: () => Promise.reject(new ApiError(422, "bad_image", null)) });
  assert.equal(await refused.covers.upload(file), null);
  assert.equal(refused.covers.snapshot().error, "That file couldn't be read as an image.");
});

test("a picture fetched from its address goes through the same upload, and its refusals say a fetch's words (docs/design/m4b-images.md, section 5.5)", async () => {
  const address: ImageSource = { kind: "address", address: "https://pictures.example.com/gate.png" };
  const sent: ImageSource[] = [];
  const fetched = harness({ upload: (source) => (sent.push(source), Promise.resolve({ id: OTHER, width: 640, height: 480, phone: false, still: false })) });
  assert.deepEqual(await fetched.covers.upload(address), { id: OTHER, width: 640, height: 480, phone: false, still: false });
  assert.deepEqual(sent, [address]);
  const avif = harness({ upload: () => Promise.reject(new ApiError(422, "unsupported_avif", null)) });
  assert.equal(await avif.covers.upload(address), null);
  assert.equal(avif.covers.snapshot().error, "That address gives an AVIF or HEIC image, which the server can't read. Download it, then upload it from your device.");
  await avif.covers.upload(file);
  assert.equal(avif.covers.snapshot().error, "That image is AVIF or HEIC, which the server can't read. Save it as a JPEG or PNG, then try again.", "an upload's own words");
  const failed = harness({ upload: () => Promise.reject(new ApiError(422, "fetch_failed", null)) });
  await failed.covers.upload(address);
  assert.equal(failed.covers.snapshot().error, "That address didn't give an image the server could fetch. Download the image and upload it instead.");
});

test("nothing shows once the screen ended or its sign-in moved on, and an ended screen aborts its upload", async () => {
  let release: ((a: CoverAnswer) => void) | null = null;
  const h = harness({ write: () => new Promise((resolve) => (release = resolve)) });
  const out = h.covers.save(writeOf(stored), false);
  let aborted: AbortSignal | null = null;
  const up = harness({ upload: (_s, signal) => ((aborted = signal), new Promise(() => undefined)) });
  void up.covers.upload(file);
  h.covers.end();
  up.covers.end();
  (release as ((a: CoverAnswer) => void) | null)?.(answerTo(null));
  assert.equal(await out, false);
  assert.deepEqual(h.calls.changed, [], "the page shows no answer that landed after the screen ended");
  assert.equal((aborted as AbortSignal | null)?.aborted, true);

  let stands = true;
  const moved = harness({ stands: () => stands, write: () => Promise.reject(new ApiError(404, "not_found", null)) });
  const late = moved.covers.save(writeOf(stored), false);
  stands = false;
  assert.equal(await late, false);
  assert.equal(moved.calls.moved, 0, "a refusal for a sign-in that moved on reads nothing again");
});

test("the marker says where the part to center is, in whole percents", () => {
  assert.equal(markerWords(0.3, 0.5), "Center of the cover, 30% across, 50% down");
  assert.equal(markerWords(0.1357, 0.8642), "Center of the cover, 14% across, 86% down");
});

test("the page shows the cover a write answered, with a read queued behind any out, and nothing once it closes or no longer writes the page", () => {
  const page: Page = { id: "p", type: "person", title: "Mira Vell", audience: { kind: "dms", readers: [] }, fields: {}, body: { type: "doc", content: [{ type: "paragraph" }] }, bodyRev: 2, links: {}, updatedAt: "2026-12-11T09:00:00.000Z", canEdit: true, trashed: false, trash: null, images: [], cover: null, secrets: [] };
  let state = initialPage({ role: "dm", archived: false });
  const read = state.queue[0]!;
  state = reducePage(state, { type: "sending", id: read.id });
  state = reducePage(state, { type: "answer", id: read.id, outcome: { page } });
  const next = reducePage(state, { type: "cover", cover: stored, updatedAt: "2026-12-11T10:00:00.000Z" });
  assert.deepEqual(next.server?.cover, stored);
  assert.equal(next.server?.updatedAt, "2026-12-11T10:00:00.000Z");
  assert.equal(next.server?.bodyRev, 2, "nothing else of the page moves");
  assert.deepEqual(next.queue.map((op) => op.kind), ["read"]);
  assert.equal(reducePage(reducePage(state, { type: "close" }), { type: "cover", cover: stored, updatedAt: "" }).server?.cover, null);
  assert.equal(reducePage(initialPage({ role: "dm", archived: false }), { type: "cover", cover: stored, updatedAt: "" }).server, null);
  const reader = reducePage(state, { type: "answer", id: -1, outcome: { page } });
  const readOnly = { ...reader, server: { ...page, canEdit: false } };
  assert.equal(reducePage(readOnly, { type: "cover", cover: stored, updatedAt: "" }), readOnly, "a page no longer written takes no answer");
});

test("Undo after a removal goes for the cover removed, on the face the screen showed then, though a read since says another DM changed the alias, and one refused as alias_changed leaves no Undo (M4C3-ASTRA-09)", async () => {
  for (const [before, after] of [[true, false], [false, true]] as const) {
    let alias = before;
    let refuse = false;
    const h = harness({ alias: () => alias, write: (sent) => (refuse ? Promise.reject(new ApiError(409, "alias_changed", null)) : Promise.resolve(answerTo(sent))) });
    assert.equal(await h.covers.remove(), true);
    assert.deepEqual(h.covers.snapshot().notice?.undo, { cover: writeOf(stored), sawAlias: before });
    // Another DM changed the alias, and this screen read it.
    alias = after;
    refuse = true;
    assert.equal(await h.covers.undo(), false);
    assert.deepEqual(h.calls.saw, [before, before], "the removal and its Undo each say what the screen showed at the removal");
    assert.deepEqual(h.calls.sent.at(-1), writeOf(stored));
    assert.equal(h.covers.snapshot().error, PAGE_WORDS.aliasChanged);
    assert.equal(h.covers.snapshot().notice, null, "no Undo is offered for the other face");
    assert.equal(h.calls.moved, 1, "the screen reads the page again");
  }
});

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A writer's page with a cover, on a server that stores each cover write
 * as its request arrives and answers each request with the page as it
 * stood when the request went, held until the test lets it answer, as a
 * slow server does. The screen's Covers send through the page's store and
 * show each answer through it, as `useCovers()` wires them.
 */
function slowCoverPage() {
  let cover: PageCover | null = stored;
  // Each request numbered as it goes, so a test can tell a read sent before a write from one sent after it.
  let sent = 0;
  const answered: number[] = [];
  const out: Array<{ kind: "read" | "write"; n: number; answer: () => void }> = [];
  const page = (): Page => ({ id: "p", type: "person", title: "Mira Vell", audience: { kind: "dms", readers: [] }, fields: {}, body: { type: "doc", content: [{ type: "paragraph" }] }, bodyRev: 2, links: {}, updatedAt: "2026-12-11T09:00:00.000Z", canEdit: true, trashed: false, trash: null, images: [], cover, secrets: [] });
  const store = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        read: () => {
          const now = page();
          return new Promise((resolve) => out.push({ kind: "read", n: ++sent, answer: () => resolve(now) }));
        },
        write: () => Promise.reject(new Error("not asked")),
        retype: () => Promise.reject(new Error("not asked")),
        saveBody: () => Promise.reject(new Error("not asked")),
      },
      generation: () => 0,
      schedule: () => () => undefined,
      signedOut: () => undefined,
      retry: () => undefined,
    },
  );
  const write = (asked: CoverWrite | null): Promise<CoverAnswer> => {
    const n = ++sent;
    return new Promise((resolve) =>
      out.push({
        kind: "write",
        n,
        answer: () => {
          answered.push(n);
          const answer = answerTo(asked);
          cover = answer.cover;
          resolve(answer);
        },
      }),
    );
  };
  const covers = new Covers({
    transport: { write: storeCovers(store, write), upload: () => Promise.reject(new Error("not asked")) },
    cover: () => store.snapshot().server?.cover ?? null,
    sawAlias: () => false,
    changed: (answer) => store.dispatch({ type: "cover", cover: answer.cover, updatedAt: answer.updatedAt }),
    moved: () => store.dispatch({ type: "read" }),
    stands: () => true,
    signedOut: () => undefined,
    online: () => true,
  });
  return {
    store,
    covers,
    out,
    /** The numbers of the writes answered, in order. */
    answered,
    shown: () => store.snapshot().server?.cover?.id ?? null,
  };
}

test("Undo asked while the read after the removal is out goes after that read, so once the cover is back no read is out that would take it away again (M4C3-ASTRA-12's rule)", async () => {
  const s = slowCoverPage();
  s.out.shift()!.answer();
  await settled();
  const shown: Array<string | null> = [s.shown()];
  s.store.subscribe(() => {
    const now = s.shown();
    if (shown.at(-1) !== now) shown.push(now);
  });
  const removed = s.covers.remove();
  await settled();
  assert.deepEqual(s.out.map((o) => o.kind), ["write"]);
  s.out.shift()!.answer();
  assert.equal(await removed, true);
  await settled();
  // The removal is stored, and the read after it went with the page as the removal left it, an answer slow to come.
  assert.deepEqual(s.out.map((o) => o.kind), ["read"]);
  let readsBefore: number[] | null = null;
  const undone = s.covers.undo().then((done) => {
    // The reads out once the cover is back that were sent before its write: none, as only the read after it is out.
    const write = s.answered.at(-1)!;
    readsBefore = s.out.filter((o) => o.kind === "read" && o.n < write).map((o) => o.n);
    return done;
  });
  await settled();
  assert.deepEqual(s.out.map((o) => o.kind), ["read"], "Undo waits for the read out, which then can never answer after it");
  assert.equal(s.covers.snapshot().busy, true, "Undo is on its way, so a second tap sends nothing");
  s.out.shift()!.answer();
  await settled();
  assert.deepEqual(s.out.map((o) => o.kind), ["write"]);
  s.out.shift()!.answer();
  assert.equal(await undone, true);
  assert.deepEqual(readsBefore, [], "no read sent before Undo is out once the cover is back");
  assert.equal(s.covers.snapshot().notice?.words, COVER_WORDS.back);
  await settled();
  s.out.shift()!.answer();
  await settled();
  assert.equal(s.out.length, 0);
  assert.deepEqual(shown, [IMAGE, null, IMAGE], "the cover shows as each change stored it, and never goes again once back");
});
