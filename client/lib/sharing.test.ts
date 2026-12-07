import assert from "node:assert/strict";
import { test } from "node:test";
import type { CampaignMember } from "#shared/campaigns.ts";
import type { AudienceInput, HistoryChange, Page, PageAudience } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { initialPage, reducePage } from "./pageState.ts";
import { bodyOf, idsOf, namesFrom, pickerPlace, Sharing, type SharingDeps } from "./sharing.ts";

/**
 * Sharing a page and hiding it again on one page screen
 * (docs/design/m4-audiences.md, sections 5.2 and 5.5): a change sends the
 * audience picked and leaves its line with **Undo**, which sends the
 * audience before, the page shows the answered audience with a read
 * behind it, refusals say why, the history reads again after each change
 * and shows only its newest answer, and nothing shows once the screen's
 * sign-in ended.
 */

const member = (accountId: string, displayName: string, role: CampaignMember["role"] = "player"): CampaignMember => ({ accountId, displayName, role, you: false });

type Calls = { sent: AudienceInput[]; changed: PageAudience[]; moved: number; signedOut: number; histories: number };

function harness(opts: { audience?: PageAudience; change?: (body: AudienceInput) => Promise<PageAudience>; history?: () => Promise<readonly HistoryChange[]>; stands?: () => boolean } = {}) {
  const calls: Calls = { sent: [], changed: [], moved: 0, signedOut: 0, histories: 0 };
  let audience: PageAudience = opts.audience ?? { kind: "dms", readers: [] };
  const players = [member("b", "Bree"), member("c", "Corin"), member("d", "Dana", "dm")];
  const deps: SharingDeps = {
    transport: {
      change: (body) => {
        calls.sent.push(body);
        return (opts.change ?? defaultChange)(body);
      },
      history: () => {
        calls.histories += 1;
        return opts.history ? opts.history() : Promise.resolve([]);
      },
      members: () => Promise.resolve(players),
    },
    audience: () => audience,
    title: () => "Mira Vell",
    changed: (next) => {
      calls.changed.push(next);
      audience = next;
    },
    moved: () => void (calls.moved += 1),
    stands: opts.stands ?? (() => true),
    signedOut: () => void (calls.signedOut += 1),
  };
  return { sharing: new Sharing(deps), calls };
}

const names: Record<string, string> = { b: "Bree", c: "Corin" };
function defaultChange(body: AudienceInput): Promise<PageAudience> {
  return Promise.resolve({ kind: body.audience, readers: (body.readers ?? []).map((id) => ({ id, displayName: names[id] ?? id })) });
}

test("a share sends the audience picked, shows the answer, says what changed, and Undo sends the audience before", async () => {
  const { sharing, calls } = harness();
  await sharing.readPlayers();
  assert.deepEqual(sharing.snapshot().players?.map((p) => p.displayName), ["Bree", "Corin"], "the picker offers Players alone");
  assert.equal(await sharing.share({ kind: "chosen", readers: ["b", "c"] }), true);
  assert.deepEqual(calls.sent, [{ audience: "chosen", readers: ["b", "c"] }]);
  assert.deepEqual(calls.changed.at(-1), { kind: "chosen", readers: [{ id: "b", displayName: "Bree" }, { id: "c", displayName: "Corin" }] });
  assert.deepEqual(sharing.snapshot().notice, { words: "Shared with Bree and Corin.", undo: { kind: "dms", readers: [] } });
  assert.equal(calls.histories, 1, "the history reads again after the change");
  assert.equal(await sharing.share({ kind: "chosen", readers: ["b"] }), true);
  assert.deepEqual(sharing.snapshot().notice, { words: "Hidden from Corin.", undo: { kind: "chosen", readers: ["b", "c"] } });
  assert.equal(await sharing.undo(), true);
  assert.deepEqual(calls.sent.at(-1), { audience: "chosen", readers: ["b", "c"] });
  assert.deepEqual(sharing.snapshot().notice, { words: "Mira Vell is back as it was.", undo: null });
  assert.equal(await sharing.undo(), false, "an undo is not undone");
  assert.equal(calls.sent.length, 3);
});

test("a second tap while a change is out sends nothing", async () => {
  let answer: (a: PageAudience) => void = () => undefined;
  const { sharing, calls } = harness({ change: () => new Promise((resolve) => (answer = resolve)) });
  const first = sharing.share({ kind: "party", readers: [] });
  assert.equal(sharing.snapshot().busy, true);
  assert.equal(await sharing.share({ kind: "party", readers: [] }), false);
  answer({ kind: "party", readers: [] });
  assert.equal(await first, true);
  assert.equal(calls.sent.length, 1);
  assert.equal(sharing.snapshot().busy, false);
});

test("a refusal says why: a picked Player who left by name, read only, and the page or campaign moved, which reads them again", async () => {
  const gone = harness({ change: () => Promise.reject(new ApiError(409, "readers_changed", null, { error: "readers_changed", ids: ["c"] })) });
  await gone.sharing.readPlayers();
  assert.equal(await gone.sharing.share({ kind: "chosen", readers: ["c"] }), false);
  assert.equal(gone.sharing.snapshot().error, "Corin isn't a player here any more. Pick again.");
  assert.equal(gone.sharing.snapshot().notice, null);
  assert.equal(gone.calls.moved, 0);

  const reader = harness({ change: () => Promise.reject(new ApiError(403, "read_only", null)) });
  await reader.sharing.share({ kind: "party", readers: [] });
  assert.equal(reader.sharing.snapshot().error, "You can read this page but not change it.");
  assert.equal(reader.calls.moved, 1);

  for (const code of ["not_found", "campaign_archived"] as const) {
    const moved = harness({ change: () => Promise.reject(new ApiError(code === "not_found" ? 404 : 409, code, null)) });
    await moved.sharing.share({ kind: "party", readers: [] });
    assert.equal(moved.calls.moved, 1, code);
    assert.equal(moved.calls.changed.length, 0);
  }

  const out = harness({ change: () => Promise.reject(new ApiError(401, "no_session", null)) });
  await out.sharing.share({ kind: "party", readers: [] });
  assert.equal(out.calls.signedOut, 1);

  const full = harness({ change: () => Promise.reject(new ApiError(507, "storage_full", null)) });
  await full.sharing.share({ kind: "party", readers: [] });
  assert.equal(full.sharing.snapshot().error, "The server is short of space, so this change isn't saved. Try again later.");
  assert.equal(full.calls.moved, 0);
});

test("an answer after the screen's sign-in ended shows nothing", async () => {
  let standing = true;
  let answer: (a: PageAudience) => void = () => undefined;
  const { sharing, calls } = harness({ stands: () => standing, change: () => new Promise((resolve) => (answer = resolve)) });
  const out = sharing.share({ kind: "party", readers: [] });
  standing = false;
  answer({ kind: "party", readers: [] });
  assert.equal(await out, false);
  assert.equal(calls.changed.length, 0);
  assert.equal(sharing.snapshot().notice, null);
});

test("only the newest history read shows", async () => {
  const answers: Array<(h: readonly HistoryChange[]) => void> = [];
  const { sharing } = harness({ history: () => new Promise((resolve) => answers.push(resolve)) });
  const first = sharing.readHistory();
  const second = sharing.readHistory();
  const row = (id: string): HistoryChange => ({ id, item: "page", at: "2026-12-06T21:41:00.000Z", by: "Ash", from: { kind: "dms", readers: [] }, to: { kind: "party", readers: [] } });
  answers[1]!([row("new")]);
  await second;
  answers[0]!([row("old")]);
  await first;
  assert.deepEqual(sharing.snapshot().history?.map((h) => h.id), ["new"]);
});

test("an audience in the form a change sends", () => {
  assert.deepEqual(idsOf({ kind: "chosen", readers: [{ id: "c", displayName: "Corin" }, { id: "b", displayName: "Bree" }] }), { kind: "chosen", readers: ["b", "c"] });
  assert.deepEqual(idsOf({ kind: "chosen", you: true }), { kind: "chosen", readers: [] });
  assert.deepEqual(bodyOf({ kind: "party", readers: [] }), { audience: "party" });
  assert.deepEqual(bodyOf({ kind: "chosen", readers: ["b"] }), { audience: "chosen", readers: ["b"] });
  assert.throws(() => bodyOf({ kind: "author", readers: [] }));
  assert.deepEqual([...namesFrom({ kind: "chosen", readers: [{ id: "z", displayName: "Zed" }] }, [member("b", "Bree")])], [["z", "Zed"], ["b", "Bree"]]);
});

test("the page shows the audience a change answered, with a read queued behind any out, and nothing once it closes", () => {
  const page: Page = { id: "p", type: "place", title: "Saltmere", audience: { kind: "dms", readers: [] }, fields: {}, body: { type: "doc", content: [{ type: "paragraph" }] }, bodyRev: 2, links: {}, updatedAt: "", canEdit: true, trashed: false, trash: null };
  let state = initialPage({ role: "dm", archived: false });
  const read = state.queue[0]!;
  state = reducePage(state, { type: "sending", id: read.id });
  state = reducePage(state, { type: "answer", id: read.id, outcome: { page } });
  assert.equal(state.queue.length, 0);
  const shared: PageAudience = { kind: "party", readers: [] };
  const next = reducePage(state, { type: "audience", audience: shared });
  assert.deepEqual(next.server?.audience, shared);
  assert.equal(next.server?.bodyRev, 2, "nothing else of the page moves");
  assert.deepEqual(next.queue.map((op) => op.kind), ["read"]);
  assert.equal(reducePage(reducePage(state, { type: "close" }), { type: "audience", audience: shared }).server?.audience.kind, "dms");
  assert.equal(reducePage(initialPage({ role: "dm", archived: false }), { type: "audience", audience: shared }).server, null);
});

test("the picker from 1,024 px: under the chip while it fits, moved up as far as its content needs, inside the window", () => {
  const view = { width: 1280, height: 800 };
  assert.deepEqual(pickerPlace({ bottom: 300, left: 600 }, 400, view, 400, 16), { top: 308, left: 600, maxHeight: 476 });
  assert.deepEqual(pickerPlace({ bottom: 300, left: 600 }, 700, view, 400, 16), { top: 84, left: 600, maxHeight: 700 }, "taller content moves up");
  assert.deepEqual(pickerPlace({ bottom: 300, left: 600 }, 2000, view, 400, 16), { top: 16, left: 600, maxHeight: 768 }, "content past the window scrolls inside it");
  assert.deepEqual(pickerPlace({ bottom: 300, left: 1100 }, 400, view, 400, 16), { top: 308, left: 864, maxHeight: 476 }, "kept inside the right edge");
  assert.deepEqual(pickerPlace({ bottom: 300, left: 2 }, 400, view, 400, 16).left, 16, "and the left");
  assert.deepEqual(pickerPlace({ bottom: 300, left: 600 }, 400, { width: 300, height: 800 }, 400, 16).left, 16, "a narrow window takes a narrower picker");
});
