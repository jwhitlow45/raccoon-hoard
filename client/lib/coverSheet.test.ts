import assert from "node:assert/strict";
import { test } from "node:test";
import type { ImageFacts } from "#shared/images.ts";
import type { CoverAnswer, PageCover } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import type { CoverPaste } from "./coverPaste.ts";
import { CoverSheetFlow, type SheetFacts, type SheetStep } from "./coverSheet.ts";
import { Covers, type CoverWrite } from "./covers.ts";
import { COVER_WORDS } from "./coverWords.ts";
import { IMAGE_WORDS } from "./imageWords.ts";
import { PAGE_WORDS } from "./pageWords.ts";

/*
 * One opening of the cover's sheet (docs/design/m4b-covers.md, sections
 * 5.1 and 8, Appendix A, and the review's COV2-ASTRA-01, COV2-ASTRA-02
 * and COV2-FABLE-2): a cancelled upload that ends late, or an image's
 * facts that answer after another pick, change nothing the sheet shows
 * now, a save's answer closes only the sheet that sent it, a pick by
 * paste clears the last words as a tile does, and every device copy the
 * sheet showed is revoked once nothing shows it. Each drives the real
 * cover controller (client/lib/covers.ts) over a transport whose answers
 * the test sends.
 */

const IMAGE = "0b6d2f0e-1d1c-4b7a-8a52-3c1f4e2d7a11";
const OTHER = "1c6d2f0e-1d1c-4b7a-8a52-3c1f4e2d7a12";
const THIRD = "2d6d2f0e-1d1c-4b7a-8a52-3c1f4e2d7a13";
const stored: PageCover = { id: IMAGE, width: 1_024, height: 768, phone: false, x: 0.25, y: 0.75, description: "Mira at the harbor" };

type Held<T> = { resolve: (v: T) => void; reject: (e: unknown) => void };

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function harness(opts: { open?: SheetStep; cover?: PageCover | null; known?: readonly SheetFacts[]; online?: () => boolean; sawAlias?: boolean } = {}) {
  const uploads: Array<Held<ImageFacts> & { signal: AbortSignal }> = [];
  const writes: Array<Held<CoverAnswer> & { sent: CoverWrite | null; saw: boolean }> = [];
  const facts: Array<Held<SheetFacts | null> & { id: string }> = [];
  const blobs = { made: [] as string[], revoked: [] as string[] };
  const calls = { closed: 0, dismissed: 0 };
  const covers = new Covers({
    transport: {
      write: (sent, saw) => new Promise((resolve, reject) => writes.push({ sent, saw, resolve, reject })),
      upload: (_source, signal) => new Promise((resolve, reject) => uploads.push({ signal, resolve, reject })),
    },
    cover: () => opts.cover ?? null,
    sawAlias: () => false,
    changed: () => undefined,
    moved: () => undefined,
    stands: () => true,
    signedOut: () => undefined,
    online: opts.online ?? (() => true),
  });
  const dismiss = covers.dismiss.bind(covers);
  covers.dismiss = () => {
    calls.dismissed += 1;
    dismiss();
  };
  const flow = new CoverSheetFlow(
    {
      covers: () => covers,
      close: () => void (calls.closed += 1),
      known: (id) => opts.known?.find((f) => f.id === id) ?? null,
      factsOf: (id) => new Promise((resolve, reject) => facts.push({ id, resolve, reject })),
      online: opts.online ?? (() => true),
      blobs: {
        make: () => {
          const address = `blob:${blobs.made.length + 1}`;
          blobs.made.push(address);
          return address;
        },
        revoke: (address) => void blobs.revoked.push(address),
      },
    },
    opts.open ?? { step: "choose", mode: "add" },
    opts.cover ?? null,
    opts.sawAlias ?? false,
  );
  return { flow, covers, uploads, writes, facts, blobs, calls };
}

const png = (name: string) => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: "image/png" });
const done = (id: string): ImageFacts => ({ id, width: 400, height: 300, phone: false, still: false });
const byId = (id: string, alt = ""): CoverPaste => ({ kind: "image", id, alt });

test("a cancelled upload that ends after a second one started leaves the second uploading, with its own copy and Cancel (COV2-ASTRA-01)", async () => {
  const h = harness();
  h.flow.choose(png("a.png"));
  assert.equal(h.flow.snapshot().view, "uploading");
  assert.equal(h.flow.snapshot().blob, "blob:1");
  h.flow.cancelUpload();
  assert.equal(h.flow.snapshot().view, "choose");
  assert.equal(h.flow.snapshot().blob, null);
  assert.ok(h.uploads[0]!.signal.aborted, "A's request is aborted");
  h.flow.choose(png("b.png"));
  assert.equal(h.flow.snapshot().view, "uploading");
  // A's browser-side drawing ignores the abort, so its upload ends only now, as a success the controller drops.
  h.uploads[0]!.resolve(done(OTHER));
  await flush();
  assert.deepEqual({ view: h.flow.snapshot().view, blob: h.flow.snapshot().blob }, { view: "uploading", blob: "blob:2" }, "B is still on its way, its copy shown");
  assert.equal(h.covers.snapshot().uploading, true, "and its Cancel still ends it");
  h.uploads[1]!.resolve(done(THIRD));
  await flush();
  assert.equal(h.flow.snapshot().view, "move");
  assert.equal(h.flow.snapshot().picked?.id, THIRD, "B, never A, opens Move");
  assert.deepEqual(h.blobs.revoked.sort(), ["blob:1", "blob:2"], "each copy is revoked once nothing shows it");
});

test("a picture by its address says the server fetches it, with no copy of the device's, and a file chosen after it says it uploads", async () => {
  const h = harness();
  h.flow.paste({ kind: "upload", source: { kind: "address", address: "https://pictures.example.com/a.png" }, alt: "" });
  assert.deepEqual({ view: h.flow.snapshot().view, fetching: h.flow.snapshot().fetching, blob: h.flow.snapshot().blob }, { view: "uploading", fetching: true, blob: null });
  h.flow.cancelUpload();
  h.flow.choose(png("b.png"));
  assert.deepEqual({ view: h.flow.snapshot().view, fetching: h.flow.snapshot().fetching }, { view: "uploading", fetching: false });
});

test("a refused upload that ends after Cancel and another pick says nothing over the new one", async () => {
  const h = harness();
  h.flow.choose(png("a.png"));
  h.flow.cancelUpload();
  h.flow.pick({ id: OTHER, width: 640, height: 480, phone: false, alt: "The harbor at dusk" });
  h.uploads[0]!.reject(new ApiError(0, "network", null));
  await flush();
  assert.equal(h.flow.snapshot().view, "move");
  assert.equal(h.flow.snapshot().picked?.description, "The harbor at dusk");
});

test("an image's facts that answer after another pick change nothing, and those that answer after the sheet went do nothing", async () => {
  const h = harness();
  h.flow.paste(byId(OTHER, "From the archive"));
  assert.equal(h.facts.length, 1, "an image the page does not list is read from its file");
  h.flow.pick({ id: THIRD, width: 640, height: 480, phone: false, alt: "The harbor at dusk" });
  h.facts[0]!.resolve({ id: OTHER, width: 900, height: 300, phone: false });
  await flush();
  assert.equal(h.flow.snapshot().picked?.id, THIRD, "the tile picked since stays");
  assert.equal(h.flow.snapshot().picked?.description, "The harbor at dusk");

  // Answered between Cancel and the sheet leaving the screen, which React does a moment later.
  const left = harness();
  left.flow.paste(byId(OTHER));
  left.flow.leave();
  left.facts[0]!.resolve({ id: OTHER, width: 900, height: 300, phone: false });
  await flush();
  assert.equal(left.flow.snapshot().view, "choose");
  assert.equal(left.calls.closed, 1, "only the leave closed it");
});

test("a pasted image's facts read from its file open Move, and one this account cannot read says the picture isn't available", async () => {
  const h = harness();
  h.flow.paste(byId(OTHER, "From the archive"));
  h.facts[0]!.resolve({ id: OTHER, width: 900, height: 300, phone: false });
  await flush();
  assert.deepEqual(h.flow.snapshot().picked, { id: OTHER, width: 900, height: 300, phone: false, x: 0.5, y: 0.5, description: "From the archive" });

  const refused = harness();
  refused.flow.paste(byId(OTHER));
  refused.facts[0]!.resolve(null);
  await flush();
  assert.deepEqual({ view: refused.flow.snapshot().view, said: refused.flow.snapshot().said }, { view: "choose", said: COVER_WORDS.refused });
});

test("a pick by paste clears the last words and the controller's, as a tile and an upload do (COV2-FABLE-2)", async () => {
  const h = harness({ known: [{ id: OTHER, width: 640, height: 480, phone: false }] });
  h.flow.paste({ kind: "refused", words: IMAGE_WORDS.someDropped });
  assert.equal(h.flow.snapshot().said, IMAGE_WORDS.someDropped);
  const before = h.calls.dismissed;
  h.flow.paste(byId(OTHER, "The harbor"));
  await flush();
  assert.equal(h.flow.snapshot().view, "move");
  assert.equal(h.flow.snapshot().said, null, "the refusal's words go");
  assert.ok(h.calls.dismissed > before, "and so do the controller's");
  assert.equal(h.facts.length, 0, "an image the page lists needs no read");
});

test("a save whose answer lands after its sheet went closes nothing, and the next sheet's own save still closes it (COV2-ASTRA-02)", async () => {
  const first = harness({ open: { step: "move" }, cover: stored });
  const saving = first.flow.save(first.flow.snapshot().picked!);
  first.flow.leave();
  first.flow.hide();
  assert.equal(first.calls.closed, 1, "Cancel closed it");
  first.writes[0]!.resolve({ cover: stored, updatedAt: "t1" });
  await saving;
  assert.equal(first.calls.closed, 1, "the old save's answer closes no sheet");

  // The page took the sheet away itself, as when another tab removed the cover under Move.
  const taken = harness({ open: { step: "move" }, cover: stored });
  const late = taken.flow.save(taken.flow.snapshot().picked!);
  taken.flow.hide();
  taken.writes[0]!.resolve({ cover: stored, updatedAt: "t1" });
  await late;
  assert.equal(taken.calls.closed, 0, "a sheet the page took away is closed by no answer");

  const next = harness({ open: { step: "move" }, cover: stored });
  const saved = next.flow.save({ ...next.flow.snapshot().picked!, x: 0.3 });
  next.writes[0]!.resolve({ cover: stored, updatedAt: "t2" });
  await saved;
  assert.equal(next.calls.closed, 1);
  assert.deepEqual(next.writes[0]!.sent, { image: IMAGE, x: 0.3, y: 0.75, description: "Mira at the harbor" });
});

test("a picture the page can no longer use takes the sheet back to the pick, with the words", async () => {
  const h = harness({ open: { step: "move" }, cover: stored });
  const saving = h.flow.save(h.flow.snapshot().picked!);
  h.writes[0]!.reject(new ApiError(400, "image_refused", null, { ids: [IMAGE] }));
  await saving;
  assert.equal(h.flow.snapshot().view, "choose");
  assert.equal(h.covers.snapshot().error, COVER_WORDS.refused);
  assert.equal(h.calls.closed, 0);
});

test("leaving while a picture is on its way ends its upload and revokes its copy, and its late answer opens nothing", async () => {
  const h = harness();
  h.flow.choose(png("a.png"));
  h.flow.leave();
  assert.ok(h.uploads[0]!.signal.aborted);
  h.flow.hide();
  assert.deepEqual(h.blobs.revoked, ["blob:1"]);
  h.uploads[0]!.resolve(done(OTHER));
  await flush();
  assert.equal(h.flow.snapshot().view, "uploading", "the sheet that went shows nothing new");
  assert.equal(h.calls.closed, 1);
});

test("a file that is no image, or a paste offline, says why and uploads nothing", () => {
  const h = harness();
  h.flow.choose(new File(["hello"], "notes.txt", { type: "text/plain" }));
  assert.equal(h.flow.snapshot().said, IMAGE_WORDS.notImage);
  const offline = harness({ online: () => false });
  offline.flow.paste({ kind: "upload", source: { kind: "file", file: png("a.png") }, alt: "" });
  assert.equal(offline.flow.snapshot().said, COVER_WORDS.offline);
  offline.flow.choose(png("b.png"));
  assert.equal(offline.flow.snapshot().said, COVER_WORDS.offline);
  assert.equal(h.uploads.length + offline.uploads.length, 0);
  assert.equal(offline.flow.snapshot().view, "choose");
});

test("a sheet saves for the cover it showed as it opened, whatever a read shows meanwhile, and one refused as the alias changed closes with the words left in the header's line (M4C3-ASTRA-09)", async () => {
  const cover: PageCover = { id: "0b6d2f0e-1d1c-4b7a-8a52-3c1f4e2d7a11", width: 400, height: 300, phone: false, x: 0.5, y: 0.5, description: "Only the DMs see this" };
  for (const saw of [true, false]) {
    const h = harness({ open: { step: "describe" }, cover, sawAlias: saw });
    const saving = h.flow.save({ ...h.flow.snapshot().picked!, description: "Changed" });
    await flush();
    assert.equal(h.writes.length, 1);
    assert.equal(h.writes[0]!.saw, saw, "the save goes with what the sheet saw as it opened");
    h.writes[0]!.reject(new ApiError(409, "alias_changed", null));
    await saving;
    assert.equal(h.calls.closed, 1, "the sheet closes");
    assert.equal(h.covers.snapshot().error, PAGE_WORDS.aliasChanged, "and the words stay for the header's line");
  }
});
