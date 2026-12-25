import assert from "node:assert/strict";
import { test } from "node:test";
import type { CampaignMember } from "#shared/campaigns.ts";
import type { AudienceIds, AudienceInput, HistoryAnswer, HistoryChange, Page, PageAudience } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { idsOf } from "./audienceIds.ts";
import { initialPage, reducePage } from "./pageState.ts";
import { bodyOf, choiceOn, namesFrom, pickerPlace, readsHistory, removalHistory, Sharing, sharesPage, type SharingDeps } from "./sharing.ts";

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

type Calls = { sent: AudienceInput[]; changed: PageAudience[]; moved: number; signedOut: number; histories: number; memberReads: number };

function harness(opts: { audience?: PageAudience; change?: (body: AudienceInput) => Promise<PageAudience>; members?: SharingDeps["transport"]["members"]; history?: () => Promise<readonly HistoryChange[] | HistoryAnswer>; stands?: () => boolean; known?: SharingDeps["known"]; stale?: SharingDeps["stale"] } = {}) {
  const calls: Calls = { sent: [], changed: [], moved: 0, signedOut: 0, histories: 0, memberReads: 0 };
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
        // A bare list of changes is a history the campaign's trim never cut.
        return (opts.history ? opts.history() : Promise.resolve([])).then((answer) => ("changes" in answer ? answer : { changes: [...answer], trimmed: false }));
      },
      members: (newest) => {
        calls.memberReads += 1;
        return opts.members ? opts.members(newest) : Promise.resolve(players);
      },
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
    ...(opts.known ? { known: opts.known } : {}),
    ...(opts.stale ? { stale: opts.stale } : {}),
  };
  return { sharing: new Sharing(deps), calls, audience: () => audience, read: (next: PageAudience) => void (audience = next) };
}

const names: Record<string, string> = { b: "Bree", c: "Corin" };
function defaultChange(body: AudienceInput): Promise<PageAudience> {
  return Promise.resolve({ kind: body.audience, readers: (body.readers ?? []).map((id) => ({ id, displayName: names[id] ?? id })) });
}

test("a share made on an audience a read has replaced since is sent, said and undone as made on that one", async () => {
  const bree = { id: "b", displayName: "Bree" };
  const corin = { id: "c", displayName: "Corin" };
  const picked: PageAudience = { kind: "chosen", readers: [bree] };
  const { sharing, calls, read } = harness({ audience: picked });
  await sharing.readPlayers();
  read({ kind: "chosen", readers: [bree, corin] });
  assert.equal(await sharing.share({ kind: "party", readers: [] }, picked), true);
  assert.deepEqual(calls.sent, [{ audience: "party", from: { kind: "chosen", readers: ["b"] } }]);
  assert.deepEqual(sharing.snapshot().notice, { words: "Shared with the party.", undo: { kind: "chosen", readers: ["b"] }, shows: { valueAt: null, along: null } });
});

test("only the newest read of the Players and the DMs shows, whichever answers last, refused or not", async () => {
  const asked: Array<{ answer: (members: CampaignMember[]) => void; refuse: () => void; newest: () => boolean }> = [];
  const { sharing } = harness({ members: (newest) => new Promise((resolve, reject) => asked.push({ answer: resolve, refuse: () => reject(new ApiError(500, undefined, null)), newest })) });
  const shown = () => [sharing.snapshot().dms, sharing.snapshot().players?.map((p) => p.displayName), sharing.snapshot().playersError];
  const reads = [sharing.readPlayers(), sharing.readPlayers(), sharing.readPlayers()];
  assert.deepEqual(asked.map((a) => a.newest()), [false, false, true], "what the screen takes from an answer goes by the same order");
  asked[2]!.answer([member("b", "Bree"), member("d", "Dana", "dm"), member("e", "Eli", "dm")]);
  asked[0]!.answer([member("b", "Bree"), member("c", "Corin"), member("d", "Dana", "dm")]);
  asked[1]!.refuse();
  await Promise.all(reads);
  assert.deepEqual(shown(), [2, ["Bree"], null]);
});

test("a share sends the audience picked, shows the answer, says what changed, and Undo sends the audience before", async () => {
  const { sharing, calls } = harness();
  await sharing.readPlayers();
  assert.deepEqual(sharing.snapshot().players?.map((p) => p.displayName), ["Bree", "Corin"], "the picker offers Players alone");
  assert.equal(sharing.snapshot().dms, 1, "and its DMs are counted in the same answer");
  assert.equal(await sharing.share({ kind: "chosen", readers: ["b", "c"] }), true);
  assert.deepEqual(calls.sent, [{ audience: "chosen", readers: ["b", "c"], from: { kind: "dms", readers: [] } }], "on the audience the page showed");
  assert.deepEqual(calls.changed.at(-1), { kind: "chosen", readers: [{ id: "b", displayName: "Bree" }, { id: "c", displayName: "Corin" }] });
  assert.deepEqual(sharing.snapshot().notice, { words: "Shared with Bree and Corin.", undo: { kind: "dms", readers: [] }, shows: { valueAt: null, along: null } });
  assert.equal(calls.histories, 1, "the history reads again after the change");
  assert.equal(await sharing.share({ kind: "chosen", readers: ["b"] }), true);
  assert.deepEqual(sharing.snapshot().notice, { words: "Hidden from Corin.", undo: { kind: "chosen", readers: ["b", "c"] }, shows: { valueAt: null, along: null } });
  assert.deepEqual(calls.sent.at(-1), { audience: "chosen", readers: ["b"], from: { kind: "chosen", readers: ["b", "c"] } }, "a hide says it too");
  assert.equal(await sharing.undo(), true);
  assert.deepEqual(calls.sent.at(-1), { audience: "chosen", readers: ["b", "c"], from: { kind: "chosen", readers: ["b"] } }, "and Undo says what the change left");
  assert.deepEqual(sharing.snapshot().notice, { words: "Mira Vell is back as it was.", undo: null, shows: { valueAt: null, along: null } });
  assert.equal(await sharing.undo(), false, "an undo is not undone");
  assert.equal(calls.sent.length, 3);
});

test("a page's share made after somebody else hid it is refused and leaves no Undo, and one that changes nothing leaves none either (MFL-SOL-05)", async () => {
  let stored: PageAudience = { kind: "dms", readers: [] };
  let again = 0;
  const { sharing, calls, read } = harness({
    audience: { kind: "party", readers: [] },
    // The server's own rule: a change is made only on the audience it says it was made on.
    change: async (body) => {
      if (body.from?.kind !== stored.kind) throw new ApiError(409, "audience_changed", null, { error: "audience_changed" });
      return (stored = await defaultChange(body));
    },
    stale: { words: () => "changed", then: () => void (again += 1) },
  });
  assert.equal(await sharing.share({ kind: "chosen", readers: ["b"] }), false);
  assert.deepEqual([sharing.snapshot().notice, sharing.snapshot().error, again], [null, "changed", 1], "nothing to undo that would give the page to the party again, and the page reads again");
  read(stored);
  assert.equal(await sharing.share({ kind: "dms", readers: [] }), true, "the audience it has already");
  assert.equal(sharing.snapshot().notice, null);
  assert.equal(await sharing.undo(), false);
  assert.equal(calls.sent.length, 2);
});

test("Undo goes once the page shows another audience than its change left, and stays gone when that one comes back (MEMBERS-FIRST-OPUS-10)", async () => {
  const { sharing, calls, read } = harness({ audience: { kind: "party", readers: [] } });
  await sharing.share({ kind: "dms", readers: [] });
  const hidden = { words: "Hidden from the party.", undo: { kind: "party", readers: [] }, shows: { valueAt: null, along: null } };
  sharing.shows();
  assert.deepEqual(sharing.snapshot().notice, hidden, "the page as the change left it");
  read({ kind: "party", readers: [] });
  sharing.shows();
  assert.equal(sharing.snapshot().notice, null, "another DM shared it");
  read({ kind: "dms", readers: [] });
  sharing.shows();
  assert.equal(sharing.snapshot().notice, null, "and hid it again, which this Undo is not about");
  assert.equal(await sharing.undo(), false);
  assert.equal(calls.sent.length, 1);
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

test("an answer after the screen's sharing ended, as a demotion ends it, reaches nothing, the page's audience included", async () => {
  // The DM shares, then a read under the role of a Player answers before the share does (M4C-SOL-01).
  const asPlayer: PageAudience = { kind: "chosen", you: true };
  let answer: (a: PageAudience) => void = () => undefined;
  const shared = harness({ change: () => new Promise((resolve) => (answer = resolve)) });
  const out = shared.sharing.share({ kind: "chosen", readers: ["b", "c"] });
  shared.read(asPlayer);
  shared.sharing.end();
  answer({ kind: "chosen", readers: [{ id: "b", displayName: "Bree" }, { id: "c", displayName: "Corin" }] });
  assert.equal(await out, false);
  assert.deepEqual(shared.calls.changed, [], "the DM's answer, naming the readers, never reaches the page");
  assert.deepEqual(shared.audience(), asPlayer);
  assert.equal(shared.calls.histories, 0, "no history read follows");

  for (const [error, what] of [
    [new ApiError(404, "not_found", null), "moved"],
    [new ApiError(401, "no_session", null), "signedOut"],
    [new ApiError(409, "readers_changed", null, { error: "readers_changed", ids: ["c"] }), "memberReads"],
  ] as const) {
    let refuse: (err: unknown) => void = () => undefined;
    const refused = harness({ change: () => new Promise((_, reject) => (refuse = reject)) });
    const sent = refused.sharing.share({ kind: "party", readers: [] });
    refused.sharing.end();
    refuse(error);
    assert.equal(await sent, false);
    assert.equal(refused.calls[what], 0, `${error.code} after the end calls nothing`);
  }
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

test("the history shows whether the campaign's history was ever trimmed as its newest read answered, never an older read's (B4-FABLE-20)", async () => {
  const answers: Array<(h: HistoryAnswer) => void> = [];
  const { sharing } = harness({ history: () => new Promise((resolve) => answers.push(resolve)) });
  assert.equal(sharing.snapshot().historyTrimmed, false, "nothing read yet");
  const first = sharing.readHistory();
  const second = sharing.readHistory();
  answers[1]!({ changes: [], trimmed: true });
  await second;
  answers[0]!({ changes: [], trimmed: false });
  await first;
  assert.deepEqual([sharing.snapshot().history, sharing.snapshot().historyTrimmed], [[], true]);
});

test("a value removed asks first while the page's history cannot tell whether it was shared: before the first read answers, once a read failed, and while the read after an item's change on this screen is out (M4C4-ASTRA-13)", async () => {
  const row = (id: string): HistoryChange => ({ id, item: "field", key: "status", at: "2026-12-06T21:41:00.000Z", by: "Ash", from: { kind: "dms", readers: [] }, to: { kind: "party", readers: [] } });
  const dmPage = { audience: { kind: "party", readers: [] } } as unknown as Page;
  const answers: Array<{ resolve: (h: readonly HistoryChange[]) => void; reject: (err: unknown) => void }> = [];
  const { sharing } = harness({ history: () => new Promise((resolve, reject) => answers.push({ resolve, reject })) });
  assert.equal(removalHistory(dmPage, null), null, "no sharing on screen yet");
  // A delayed first read.
  const first = sharing.readHistory();
  assert.equal(removalHistory(dmPage, sharing.snapshot()), null, "the first read is out");
  answers[0]!.resolve([]);
  await first;
  assert.deepEqual(removalHistory(dmPage, sharing.snapshot()), [], "read: a value with no change kept was never shared");
  // An item changed on this screen: its change is in no history read until the next read answers.
  const changed = sharing.readHistory(true);
  assert.equal(removalHistory(dmPage, sharing.snapshot()), null, "the read after this screen's change is out");
  answers[1]!.resolve([row("r1")]);
  await changed;
  assert.deepEqual(removalHistory(dmPage, sharing.snapshot())?.map((c) => c.id), ["r1"]);
  // A failed read: the history kept on screen may be older than the page's.
  const failed = sharing.readHistory();
  answers[2]!.reject(new ApiError(503, "internal", null));
  await failed;
  assert.equal(removalHistory(dmPage, sharing.snapshot()), null, "the last read failed");
  const again = sharing.readHistory();
  answers[3]!.resolve([row("r1")]);
  await again;
  assert.deepEqual(removalHistory(dmPage, sharing.snapshot())?.map((c) => c.id), ["r1"], "a read that answers tells again");
  // A failed read after an item's change leaves it unknown too, and an only-me page has no history to read.
  const behind = sharing.readHistory(true);
  answers[4]!.reject(new ApiError(503, "internal", null));
  await behind;
  assert.equal(removalHistory(dmPage, sharing.snapshot()), null);
  assert.deepEqual(removalHistory({ audience: { kind: "author" } } as unknown as Page, null), [], "no history to read, so none to lose");
});

test("an audience in the form a change sends", () => {
  assert.deepEqual(idsOf({ kind: "chosen", readers: [{ id: "c", displayName: "Corin" }, { id: "b", displayName: "Bree" }] }), { kind: "chosen", readers: ["b", "c"] });
  assert.deepEqual(idsOf({ kind: "chosen", you: true }), { kind: "chosen", readers: [] });
  assert.deepEqual(bodyOf({ kind: "party", readers: [] }), { audience: "party" });
  assert.deepEqual(bodyOf({ kind: "chosen", readers: ["b"] }), { audience: "chosen", readers: ["b"] });
  assert.throws(() => bodyOf({ kind: "author", readers: [] }));
  assert.deepEqual([...namesFrom({ kind: "chosen", readers: [{ id: "z", displayName: "Zed" }] }, [member("b", "Bree")])], [["z", "Zed"], ["b", "Bree"]]);
});

test("a choice in an open picker goes on from an audience another DM changed: their Players stay in, those they hid stay out (D-261223-41)", () => {
  const dms: AudienceIds = { kind: "dms", readers: [] };
  const party: AudienceIds = { kind: "party", readers: [] };
  const chosen = (...readers: string[]): AudienceIds => ({ kind: "chosen", readers });
  assert.deepEqual(choiceOn(chosen("c", "d"), chosen("c"), chosen("b", "c")), chosen("b", "c", "d"), "Dana, added since, is not dropped");
  assert.deepEqual(choiceOn(dms, chosen("c"), chosen("b", "c")), chosen("b"), "Corin, hidden since, is not shared with again");
  assert.deepEqual(choiceOn(chosen("c", "d"), chosen("b", "c"), chosen("c")), chosen("c", "d"), "an untick stays one");
  assert.deepEqual(choiceOn(chosen("d"), dms, chosen("b")), chosen("b", "d"));
  assert.deepEqual(choiceOn(chosen("d"), dms, party), party, "the party picked stays picked");
  assert.deepEqual(choiceOn(chosen("d"), dms, dms), chosen("d"), "a choice not touched follows the audience");
  assert.deepEqual(choiceOn(party, dms, chosen("b")), party, "Bree reads it with the party now");
  assert.deepEqual(choiceOn(dms, chosen("c"), chosen("c")), dms);
});

test("the page shows the audience a change answered, with a read queued behind any out, and nothing once it closes", () => {
  const page: Page = { id: "p", type: "place", title: "Saltmere", audience: { kind: "dms", readers: [] }, fields: {}, body: { type: "doc", content: [{ type: "paragraph" }] }, bodyRev: 2, links: {}, updatedAt: "", canEdit: true, trashed: false, trash: null, images: [], cover: null, secrets: [] };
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

test("a read sent before the page was shared here and answered after it shows the page as shared, and everything else as read", () => {
  const page: Page = { id: "p", type: "place", title: "Saltmere", audience: { kind: "dms", readers: [] }, fields: {}, body: { type: "doc", content: [{ type: "paragraph" }] }, bodyRev: 2, links: {}, updatedAt: "", canEdit: true, trashed: false, trash: null, images: [], cover: null, secrets: [] };
  let state = initialPage({ role: "dm", archived: false });
  const sends = () => {
    const { id } = state.queue[0]!;
    state = reducePage(state, { type: "sending", id });
    return (now: Page) => void (state = reducePage(state, { type: "answer", id, outcome: { page: now } }));
  };
  sends()(page);
  state = reducePage(state, { type: "read" });
  const before = sends();
  const shared: PageAudience = { kind: "party", readers: [] };
  state = reducePage(state, { type: "audience", audience: shared });
  before({ ...page, title: "Saltmere Docks" });
  assert.deepEqual([state.server?.title, state.server?.audience], ["Saltmere Docks", shared], "never the old audience for a moment, which would take Undo away");
  sends()(page);
  assert.equal(state.server?.audience.kind, "dms", "the read behind the change says who sees the page now");
  // One that a player's read answers names nobody.
  state = reducePage(state, { type: "read" });
  const player = sends();
  state = reducePage(state, { type: "audience", audience: { kind: "chosen", readers: [{ id: "b", displayName: "Bree" }] } });
  player({ ...page, audience: { kind: "chosen", you: true }, canEdit: false });
  assert.deepEqual(state.server?.audience, { kind: "chosen", you: true });
});

test("a share answered after a read that no longer writes the page, or names no readers, leaves that read's audience", () => {
  const dmPage: Page = { id: "p", type: "place", title: "Saltmere", audience: { kind: "dms", readers: [] }, fields: {}, body: { type: "doc", content: [{ type: "paragraph" }] }, bodyRev: 2, links: {}, updatedAt: "", canEdit: true, trashed: false, trash: null, images: [], cover: null, secrets: [] };
  const answered = (page: Page, membership: { role: "dm" | "player"; archived: boolean }) => {
    let state = initialPage({ role: "dm", archived: false });
    let read = state.queue[0]!;
    state = reducePage(state, { type: "sending", id: read.id });
    state = reducePage(state, { type: "answer", id: read.id, outcome: { page: dmPage } });
    // The membership changes while a share is out, and its read answers first.
    state = reducePage(state, { type: "membership", ...membership });
    read = state.queue[0]!;
    state = reducePage(state, { type: "sending", id: read.id });
    return reducePage(state, { type: "answer", id: read.id, outcome: { page } });
  };
  const late: PageAudience = { kind: "chosen", readers: [{ id: "b", displayName: "Bree" }, { id: "c", displayName: "Corin" }] };

  // Demoted to Player: the page shared with the party reads in a Player's shape, which the DM's answer must not replace (M4C-SOL-01).
  const demoted = answered({ ...dmPage, audience: { kind: "party" }, bodyRev: null, canEdit: false }, { role: "player", archived: false });
  assert.deepEqual(demoted.server?.audience, { kind: "party" });
  assert.equal(reducePage(demoted, { type: "audience", audience: late }), demoted, "a Player's page takes no DM's answer");

  // Archived: still a DM's shape, but nothing is written, so a late answer waits for the next read instead.
  const archived = answered({ ...dmPage, audience: { kind: "party", readers: [] }, bodyRev: null, canEdit: false }, { role: "dm", archived: true });
  assert.equal(reducePage(archived, { type: "audience", audience: late }), archived, "a page no longer written takes no answer");

  // Written, but in a shape that names no readers: only a DM's answer carries them, so no DM's answer goes over it.
  const unnamed = answered({ ...dmPage, audience: { kind: "author" } }, { role: "player", archived: false });
  assert.equal(reducePage(unnamed, { type: "audience", audience: late }), unnamed, "a shape with no readers takes no DM's answer");
});

test("a DM reads the history of any page but an only-me one, and shares it only while writing it", () => {
  const page = (audience: PageAudience, canEdit: boolean): Page => ({ id: "p", type: "place", title: "Saltmere", audience, fields: {}, body: null, bodyRev: canEdit ? 1 : null, links: {}, updatedAt: "", canEdit, trashed: false, trash: null, images: [], cover: null, secrets: [] });
  const dm = page({ kind: "party", readers: [] }, true);
  assert.deepEqual([readsHistory(dm), sharesPage(dm)], [true, true]);
  // A DM of an archived campaign reads the history and changes nothing (M4C-SOL-02).
  const archived = page({ kind: "chosen", readers: [{ id: "b", displayName: "Bree" }] }, false);
  assert.deepEqual([readsHistory(archived), sharesPage(archived)], [true, false]);
  for (const reader of [page({ kind: "party" }, false), page({ kind: "chosen", you: true }, false), page({ kind: "author" }, true)]) {
    assert.deepEqual([readsHistory(reader), sharesPage(reader)], [false, false], JSON.stringify(reader.audience));
  }
});

test("the picker from 1,024 px: under the box while it fits, moved up as far as its content needs, inside the window", () => {
  const view = { width: 1280, height: 800 };
  assert.deepEqual(pickerPlace({ bottom: 300, left: 600 }, 400, view, 400, 16), { top: 308, left: 600, maxHeight: 476 });
  assert.deepEqual(pickerPlace({ bottom: 300, left: 600 }, 700, view, 400, 16), { top: 84, left: 600, maxHeight: 700 }, "taller content moves up");
  assert.deepEqual(pickerPlace({ bottom: 300, left: 600 }, 2000, view, 400, 16), { top: 16, left: 600, maxHeight: 768 }, "content past the window scrolls inside it");
  assert.deepEqual(pickerPlace({ bottom: 300, left: 1100 }, 400, view, 400, 16), { top: 308, left: 864, maxHeight: 476 }, "kept inside the right edge");
  assert.deepEqual(pickerPlace({ bottom: 300, left: 2 }, 400, view, 400, 16).left, 16, "and the left");
  assert.deepEqual(pickerPlace({ bottom: 300, left: 600 }, 400, { width: 300, height: 800 }, 400, 16).left, 16, "a narrow window takes a narrower picker");
});

test("a line names a Player the screen knows of whom the Players read no longer hold, as Who knows what shares again with one who left", async () => {
  const refused = () => Promise.reject(new ApiError(409, "readers_changed", null, { error: "readers_changed", ids: ["e"] }));
  const named = harness({ change: refused, known: () => new Map([["e", "Eli"]]) });
  await named.sharing.readPlayers();
  assert.equal(await named.sharing.share({ kind: "chosen", readers: ["e"] }), false);
  assert.equal(named.sharing.snapshot().error, "Eli isn't a player here any more. Pick again.");
  const unnamed = harness({ change: refused });
  await unnamed.sharing.readPlayers();
  await unnamed.sharing.share({ kind: "chosen", readers: ["e"] });
  assert.equal(unnamed.sharing.snapshot().error, "A player you picked isn't a player here any more. Pick again.");
  // A share that lands names the known Player too, and the Players' own names come first.
  const shared = harness({ known: () => new Map([["e", "Eli"], ["b", "Not Bree"]]) });
  await shared.sharing.readPlayers();
  await shared.sharing.share({ kind: "chosen", readers: ["b", "e"] });
  assert.equal(shared.sharing.snapshot().notice?.words, "Shared with Bree and Eli.");
});

test("a change refused because the page's audience changed since it was read says so by the page's title and moves nothing (D-261207-7)", async () => {
  const { sharing, calls } = harness({ change: () => Promise.reject(new ApiError(409, "audience_changed", null, { error: "audience_changed" })) });
  assert.equal(await sharing.share({ kind: "chosen", readers: ["b"] }), false);
  assert.equal(sharing.snapshot().error, "Who sees Mira Vell, or what it holds for them, changed since this list was read. Check it, then share it again.");
  assert.equal(sharing.snapshot().notice, null);
  assert.deepEqual([calls.changed.length, calls.moved, calls.memberReads], [0, 0, 0]);
});

test("the picker says a refusal itself and takes it along as it shuts, and one that comes after that is the page's to say", async () => {
  const answers: Array<(err: unknown) => void> = [];
  const { sharing } = harness({ change: () => new Promise((_, reject) => answers.push(reject)) });
  const shares = (answered: () => void) => {
    const going = sharing.share({ kind: "chosen", readers: ["b"] });
    answered();
    answers.at(-1)!(new ApiError(429, "rate_limited", null, { error: "rate_limited" }));
    return going;
  };
  sharing.picker(true);
  await shares(() => undefined);
  assert.deepEqual([sharing.snapshot().picking, sharing.snapshot().error !== null], [true, true]);
  sharing.picker(false);
  assert.deepEqual([sharing.snapshot().picking, sharing.snapshot().error], [false, null]);
  sharing.picker(true);
  await shares(() => sharing.picker(false));
  assert.deepEqual([sharing.snapshot().picking, sharing.snapshot().error !== null], [false, true], "shut while the change was out");
});

test("an Undo of a page somebody else changed since goes out on what its change left, is refused, says why and is gone, and the page reads again (MEMBERS-FIRST-OPUS-2)", async () => {
  let changed = false;
  let again = 0;
  const { sharing, calls, read } = harness({
    audience: { kind: "party", readers: [] },
    change: (body) => (changed && body.from?.kind === "dms" ? Promise.reject(new ApiError(409, "audience_changed", null, { error: "audience_changed" })) : defaultChange(body)),
    stale: { words: () => "Changed since.", then: () => void (again += 1) },
  });
  assert.equal(await sharing.share({ kind: "dms", readers: [] }), true);
  assert.deepEqual(sharing.snapshot().answered, { kind: "dms", readers: [] });
  // Another DM shares it with Corin, and this screen reads that before the press.
  changed = true;
  read({ kind: "chosen", readers: [{ id: "c", displayName: "Corin" }] });
  assert.equal(await sharing.undo(), false);
  assert.deepEqual(calls.sent.at(-1), { audience: "party", from: { kind: "dms", readers: [] } }, "never on what the screen shows, which would publish the page over the other choice");
  assert.deepEqual([sharing.snapshot().error, sharing.snapshot().notice, again], ["Changed since.", null, 1]);
  assert.equal(await sharing.undo(), false, "nothing is left to undo");
  assert.equal(calls.sent.length, 2);
});
