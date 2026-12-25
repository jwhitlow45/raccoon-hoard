import assert from "node:assert/strict";
import { test } from "node:test";
import type { AudienceIds, LinkMap, Page, PageProperties, PagesFieldEntry, PropertiesInput } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { PageStore } from "./pageStore.ts";
import { FieldDraft, refusal, storeWrites, TITLE_PART, TrueValues, type TrueValuesDeps } from "./trueValues.ts";
import { valueWords } from "./valueWords.ts";

/*
 * A page screen's alias and the pages its DM picks for the DMs alone
 * (docs/design/m4-audiences.md, sections 5.10 and 5.11, Appendix C): what
 * each write sends, one at a time, the page read again after it, and each
 * refusal in its own words, the limits a hide meets naming no page but
 * the one the DM writes.
 */

function harness(answer: (body: PropertiesInput) => Promise<unknown> = async () => ({})) {
  const sent: PropertiesInput[] = [];
  const calls = { changed: 0, moved: 0, signedOut: 0 };
  let standing = true;
  let title = "Mira Vell";
  let page: Page | null = null;
  let stored = async () => true;
  /** The real names written on this screen, by which one each is. */
  const mine = new Set<string>();
  const deps: TrueValuesDeps = {
    write: (body) => {
      sent.push(body);
      return answer(body);
    },
    title: () => title,
    page: () => page,
    changed: () => void calls.changed++,
    moved: () => void calls.moved++,
    stands: () => standing,
    signedOut: () => void calls.signedOut++,
    stored: () => stored(),
    wrote: (_, valueAt) => mine.has(valueAt),
  };
  const values = new TrueValues(deps);
  return {
    values,
    sent,
    calls,
    fall: () => (standing = false),
    rename: (next: string) => (title = next),
    shows: (next: Page | null) => (page = next),
    settles: (next: () => Promise<boolean>) => (stored = next),
    mine,
  };
}

const DMS: AudienceIds = { kind: "dms", readers: [] };

/** One page picked, as a request names it. */
const picked = (handle: string): PagesFieldEntry[] => [{ link: handle }];

test("Use alias, Remove alias and the pages of a field only you see each send one properties write, and a stored one reads the page again", async () => {
  const h = harness();
  assert.equal(await h.values.setAlias("The Harbormaster"), true);
  assert.equal(await h.values.removeAlias("1.000000"), true);
  assert.equal(await h.values.setPages("status", picked("dead"), DMS), true);
  assert.equal(await h.values.setPages("status", null, DMS), true);
  assert.deepEqual(h.sent, [{ alias: "The Harbormaster" }, { alias: null, valueAt: "1.000000" }, { trueValues: { status: picked("dead") }, saw: { status: DMS } }, { trueValues: { status: null } }]);
  assert.equal(h.calls.changed, 4);
  assert.deepEqual(h.values.snapshot(), { busy: false, error: null, problems: {} });
});

test("the pages picked while another write is out wait for its answer and then go, the newest of each field alone, so a second field's pick is never dropped (M4C3-ASTRA-02, B3-FABLE-6)", async () => {
  const answers: Array<{ resolve: () => void; reject: (err: unknown) => void }> = [];
  const h = harness(() => new Promise<unknown>((resolve, reject) => answers.push({ resolve: () => resolve({}), reject })));
  const first = h.values.setPages("status", picked("dead"), DMS);
  assert.equal(h.values.snapshot().busy, true);
  // The DM picks in a second field, and once more, while the first write is out.
  const second = h.values.setPages("class", picked("Rogue 3"), DMS);
  const again = h.values.setPages("class", picked("Rogue 4"), DMS);
  const alias = h.values.setAlias("The Harbormaster");
  assert.equal(h.sent.length, 1, "nothing more goes while the first is out");
  // The first is refused: its words stay under its field while the next goes.
  answers[0]!.reject(new ApiError(429, "rate_limited", 60, { limit: "names:hide", max: 20 }));
  assert.equal(await first, false);
  await Promise.resolve();
  assert.deepEqual(h.sent.at(-1), { trueValues: { class: picked("Rogue 4") }, saw: { class: DMS } }, "the field's newest value goes, never the older one");
  assert.equal(h.values.snapshot().error?.part, "status");
  answers[1]!.resolve();
  assert.deepEqual([await second, await again], [true, true], "both callers hear the write that stood for them");
  await Promise.resolve();
  assert.deepEqual(h.sent, [{ trueValues: { status: picked("dead") }, saw: { status: DMS } }, { trueValues: { class: picked("Rogue 4") }, saw: { class: DMS } }, { alias: "The Harbormaster" }]);
  answers[2]!.resolve();
  assert.equal(await alias, true);
  assert.equal(h.values.snapshot().busy, false);
  assert.equal(h.calls.changed, 2);
});

test("writes waiting behind one out go nowhere once the screen closes or the sign-in moves", async () => {
  let release!: () => void;
  const h = harness(() => new Promise<unknown>((resolve) => (release = () => resolve({}))));
  const first = h.values.setPages("status", picked("dead"), DMS);
  const waiting = h.values.setPages("class", picked("Rogue 3"), DMS);
  h.fall();
  release();
  assert.deepEqual([await first, await waiting], [false, false]);
  assert.equal(h.sent.length, 1);
  const closed = harness(() => new Promise<unknown>(() => undefined));
  void closed.values.setPages("status", picked("dead"), DMS);
  const behind = closed.values.setPages("class", picked("Rogue 3"), DMS);
  closed.values.end();
  // A write left waiting would never settle, so the check gives it a moment rather than wait forever.
  assert.equal(await Promise.race([behind, new Promise((settle) => setTimeout(() => settle("never settled"), 50))]), false);
  assert.equal(closed.sent.length, 1);
});

test("a field's draft keeps the DM's typing through a read that lands meanwhile, the one after their own write included, and shows the stored value once what they typed went (M4C3-ASTRA-02)", () => {
  const draft = new FieldDraft("Alive");
  draft.typed("Dea");
  draft.stored("Alive");
  assert.equal(draft.text, "Dea", "a read while the DM types keeps their text");
  draft.typed("Dead");
  draft.sent()(true);
  // They type on while their write is out, and the read after it lands with the value they sent.
  draft.typed("Dead, buried");
  draft.stored("Dead");
  assert.equal(draft.text, "Dead, buried");
  draft.sent()(true);
  draft.stored("Dead, buried");
  assert.equal(draft.text, "Dead, buried");
  // Another DM's change shows once nothing typed here waits.
  draft.stored("Missing");
  assert.equal(draft.text, "Missing");
});

test("a refused text the DM types back to the stored value and leaves lets the next stored value show again, another DM's change included (M4C3-ASTRA-13, B3-FABLE-24)", () => {
  const draft = new FieldDraft("Alive");
  draft.typed("Dead");
  draft.sent()(false);
  draft.stored("Alive");
  assert.equal(draft.text, "Dead", "a refused text stays for the DM to fix");
  // They give it up: the stored value typed back and the field left, as OnlyYouValue's blur then sends nothing.
  draft.typed("Alive");
  draft.kept();
  draft.stored("Missing");
  assert.equal(draft.text, "Missing");
});

test("an alias too long for a page that mentions it, and no room for the links, say so, naming only the page the DM writes as it was when the write went (D-261206-47)", async () => {
  const tooLong = harness(async () => {
    throw new ApiError(400, "page_too_big", null, { part: "links" });
  });
  assert.equal(await tooLong.values.setAlias("A very long name"), false);
  assert.deepEqual(tooLong.values.snapshot(), { busy: false, error: { part: TITLE_PART, words: valueWords.aliasTooLong, alias: "A very long name" }, problems: {} });
  let fail!: (err: unknown) => void;
  const full = harness(() => new Promise<unknown>((_resolve, reject) => (fail = reject)));
  const out = full.values.setAlias("The Harbormaster");
  full.rename("A title read after the write went");
  fail(new ApiError(409, "page_space", null, { max: 1, cap: "campaign", part: "links" }));
  assert.equal(await out, false);
  assert.deepEqual(full.values.snapshot().error, { part: TITLE_PART, words: valueWords.noRoomForLinks("Mira Vell"), alias: "The Harbormaster" });
  assert.equal(full.calls.changed, 0);
  // A value's refusal sits under its own field.
  const field = harness(async () => {
    throw new ApiError(429, "rate_limited", 60, { limit: "names:hide", max: 20 });
  });
  assert.equal(await field.values.setPages("status", picked("dead"), DMS), false);
  assert.equal(field.values.snapshot().error?.part, "status");
  field.values.dismiss();
  assert.equal(field.values.snapshot().error, null);
  // Another hide running in the campaign answers at once (M4C3-ASTRA-03), as a server with no database connection
  // free does (POOL-BUSY), so the words name neither cause (WAITING-OPUS-3).
  const busy = harness(async () => {
    throw new ApiError(429, "busy", 2);
  });
  assert.equal(await busy.values.setAlias("The Harbormaster"), false);
  assert.deepEqual(busy.values.snapshot().error, { part: TITLE_PART, words: "This can't be saved right now. Try again in a moment.", alias: "The Harbormaster" });
});

test("a refusal that means the page or the campaign changed reads both again, and a lost sign-in signs out", async () => {
  for (const code of ["not_found", "read_only", "campaign_archived", "page_in_trash"] as const) {
    const h = harness(async () => {
      throw new ApiError(code === "not_found" ? 404 : 409, code, null);
    });
    assert.equal(await h.values.setAlias("The Harbormaster"), false);
    assert.deepEqual([h.calls.moved, h.calls.signedOut], [1, 0], code);
  }
  const out = harness(async () => {
    throw new ApiError(401, "no_session", null);
  });
  assert.equal(await out.values.removeAlias("1.000000"), false);
  assert.deepEqual([out.calls.moved, out.calls.signedOut], [0, 1]);
});

test("an answer that comes once the screen closed, or under another sign-in, changes nothing", async () => {
  let release!: () => void;
  const h = harness(() => new Promise<unknown>((resolve) => (release = () => resolve({}))));
  const out = h.values.setAlias("The Harbormaster");
  const before = h.values.snapshot();
  h.fall();
  release();
  assert.equal(await out, false);
  assert.equal(h.calls.changed, 0);
  assert.equal(h.values.snapshot(), before);
  const closed = harness(async () => {
    throw new ApiError(400, "page_too_big", null, { part: "links" });
  });
  let heard = 0;
  closed.values.subscribe(() => heard++);
  const going = closed.values.setAlias("x");
  closed.values.end();
  assert.equal(await going, false);
  assert.equal(heard, 1, "only the busy state before the end was heard");
});

test("the words never call a real name a true title, nor a value only you see a true value or a DM-only field, and hold no em dash", () => {
  const all = [...Object.values(valueWords as Record<string, unknown>).filter((w): w is string => typeof w === "string"), valueWords.noRoomForLinks("X"), valueWords.aliasLine("X", 2), valueWords.textSays(null, "X", 2), valueWords.showInText("X"), valueWords.showNextInText("X"), valueWords.removeStep("X"), valueWords.forPlayers("Y"), valueWords.onlyDmsSee(1), valueWords.onlyDmsSee(2)];
  for (const words of all) {
    assert.ok(!/true (title|value)|dm-only/i.test(words), words);
    assert.ok(!words.includes("\u2014"), words);
  }
});

test("the line under a first alias claims the title and the links alone, and the one under it says where the text says the name (D-261225-20)", () => {
  const rest = "Anyone who already read Mira Vell may remember it.";
  assert.equal(valueWords.aliasLine("Mira Vell", 0), `Players see this name in place of Mira Vell in this page's title and in the links to it. ${rest}`);
  assert.equal(valueWords.aliasLine("Mira Vell", 1), `Players see this name in place of Mira Vell in this page's title and in the links to it on 1 page. ${rest}`);
  assert.equal(valueWords.aliasLine("Mira Vell", 1200), `Players see this name in place of Mira Vell in this page's title and in the links to it on 1,200 pages. ${rest}`);
  assert.equal(valueWords.textSays("Maren", "Maren", 2), "The alias doesn't change the text, which says Maren in 2 places.");
  assert.equal(valueWords.textSays("Mira", "Mira Vell", 1), "The alias doesn't change the text, which says Mira in 1 place.");
  assert.equal(valueWords.textSays(null, "Mira Vell", 3), "The alias doesn't change the text, which says Mira Vell, or a part of it, in 3 places.");
  assert.equal(valueWords.shownPlace(2, 3), "Place\u00a02\u00a0of\u00a03.");
  assert.equal(valueWords.removeStep("Sabine Orrel, the ferry's owner"), "Remove this alias? From now on, players who read this page see Sabine Orrel, the ferry's owner.", "nothing after a name that holds a comma");
});

/** A DM's page whose Status only the DMs read, "alive" for everyone else. */
function dmPage(): Page {
  return {
    id: "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b",
    type: "person",
    title: "Mira Vell",
    audience: { kind: "dms", readers: [] },
    fields: { status: "alive" },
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

/** A page on a server each of whose answers is held until the test lets it come, as a slow connection does. */
function slowServer() {
  const out: Array<{ kind: "read" | "write"; answer: () => void }> = [];
  const properties = (): { properties: PageProperties; links: LinkMap; labels: Record<string, string> } => {
    const { id, type, title, fields, updatedAt, values } = dmPage();
    return { properties: { id, type, title, fields, updatedAt, ...(values === undefined ? {} : { values }) }, links: {}, labels: {} };
  };
  const store = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        read: () => new Promise((resolve) => out.push({ kind: "read", answer: () => resolve(dmPage()) })),
        write: () => new Promise((resolve) => out.push({ kind: "write", answer: () => resolve(properties()) })),
        retype: () => Promise.reject(new Error("not asked")),
        saveBody: () => Promise.reject(new Error("not asked")),
      },
      generation: () => 0,
      schedule: () => () => undefined,
      signedOut: () => undefined,
      retry: () => undefined,
    },
  );
  return { store, out };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a value's write in the page's queue settles with its own refusal, which its control acts on, and none is asked while the page cannot be written", async () => {
  let refuse: ApiError | null = new ApiError(429, "rate_limited", 60, { limit: "page:writes", max: 60 });
  let page = dmPage();
  let retried = 0;
  let writes = 0;
  const store = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        read: async () => page,
        write: async () => {
          writes++;
          if (refuse !== null) throw refuse;
          return { properties: { id: page.id, type: "person", title: "Mira Vell", fields: {}, updatedAt: "" }, links: {} };
        },
        retype: () => Promise.reject(new Error("not asked")),
        saveBody: () => Promise.reject(new Error("not asked")),
      },
      generation: () => 0,
      schedule: () => () => undefined,
      signedOut: () => undefined,
      retry: () => void retried++,
    },
  );
  await settled();
  let moved = 0;
  const values = new TrueValues({ ...storeWrites(store), title: () => "Mira Vell", page: () => null, moved: () => void moved++, stands: () => true, signedOut: () => undefined });
  assert.equal(await values.setPages("status", picked("dead"), DMS), false);
  assert.deepEqual(values.snapshot().error, { part: "status", words: refusal(refuse, "Mira Vell") }, "the route's own refusal, in its words");
  assert.deepEqual([moved, retried], [0, 0]);
  // A refusal that means the page moved asks for the campaign again, once: the store leaves that to the control.
  refuse = new ApiError(409, "page_in_trash", null);
  assert.equal(await values.setPages("status", picked("dead"), DMS), false);
  assert.deepEqual([moved, retried], [1, 0]);
  refuse = null;
  assert.equal(await values.setPages("status", picked("dead"), DMS), true, "the queue goes on after a refusal");
  // A page in the trash, or an archived campaign's, takes no write: none is asked, and the control hears why.
  page = { ...dmPage(), trashed: true };
  store.dispatch({ type: "read" });
  await settled();
  const before = writes;
  await assert.rejects(store.sendValues({ trueValues: { status: "missing" } }), (err: unknown) => err instanceof ApiError && err.code === "page_in_trash");
  page = dmPage();
  store.dispatch({ type: "read" });
  await settled();
  store.dispatch({ type: "membership", role: "dm", archived: true });
  await assert.rejects(store.sendValues({ trueValues: { status: "missing" } }), (err: unknown) => err instanceof ApiError && err.code === "campaign_archived");
  await settled();
  assert.equal(writes, before);
});

test("before a widening, the values wait until no write of theirs is queued or out, then say whether every value's field shows what is stored (B4-FABLE-2)", async () => {
  const answers: Array<{ resolve: () => void; reject: (err: unknown) => void }> = [];
  const h = harness(() => new Promise<unknown>((resolve, reject) => answers.push({ resolve: () => resolve({}), reject })));
  const status = new FieldDraft("Dead");
  const cls = new FieldDraft("Rogue");
  const stop = h.values.track("status", status, () => undefined);
  h.values.track("class", cls, () => undefined);
  const tick = () => new Promise((r) => setTimeout(r, 0));
  assert.equal(await h.values.settle(), true, "nothing typed and nothing out");

  // A write out and another waiting behind it: settle answers only once both are answered.
  status.typed("Alive");
  void h.values.setPages("status", picked("alive"), DMS).then(status.sent());
  cls.typed("Bard");
  void h.values.setPages("class", picked("Bard"), DMS).then(cls.sent());
  let answer: boolean | "waiting" = "waiting";
  void h.values.settle().then((stored) => (answer = stored));
  answers.shift()!.resolve();
  await tick();
  await tick();
  assert.equal(answer, "waiting", "the second write is out now");
  answers.shift()!.resolve();
  await tick();
  await tick();
  assert.equal(answer, true);

  // Text typed and not sent, then a refused write, each leave the field showing what is not stored.
  status.typed("Missing");
  assert.equal(await h.values.settle(), false, "typed and not sent");
  void h.values.setPages("status", picked("missing"), DMS).then(status.sent());
  const refused = h.values.settle();
  answers.shift()!.reject(new ApiError(400, "invalid_body", null));
  assert.equal(await refused, false, "refused, its text still on screen");
  // The DM types the stored value back and leaves: the field shows what is stored again.
  status.kept();
  assert.equal(await h.values.settle(), true);
  // A field that no longer shows counts no more.
  cls.typed("Cleric");
  assert.equal(await h.values.settle(), false);
  stop();
  status.typed("Alive");
  assert.equal(await h.values.settle(), false, "a field still on screen counts");
});

test("a widening's wait for the values ends false after its bound, and at once when the screen closes", async () => {
  const h = harness(() => new Promise<unknown>(() => undefined));
  void h.values.setPages("status", picked("dead"), DMS);
  assert.equal(await h.values.settle(5), false, "a write still out after the bound");
  const waiting = h.values.settle(60_000);
  h.values.end();
  assert.equal(await Promise.race([waiting, new Promise((r) => setTimeout(() => r("still waiting"), 200))]), false, "the close answers at once");
  assert.equal(await h.values.settle(), false, "a closed screen widens nothing");
});

test("Remove alias waits for the page's own writes, sends the real name its question showed, or the one written here since, and one refused for another reads the page again (D-261225-16)", async () => {
  let refuse = false;
  const h = harness(async () => {
    if (refuse) throw new ApiError(409, "audience_changed", null);
    return {};
  });
  const named = (valueAt: string): Page => ({ ...dmPage(), values: { alias: "The Harbormaster", fields: {}, parts: [{ part: "title", audience: "dms", readers: [], valueAt }], linkedFrom: 0 } });
  h.shows(named("1.000000"));
  // The name typed just before is written first, and is the one that goes out.
  let stored!: (ok: boolean) => void;
  h.settles(() => new Promise((r) => (stored = r)));
  const typed = h.values.removeAlias("1.000000");
  assert.deepEqual(h.sent, []);
  h.shows(named("2.000000"));
  h.mine.add("2.000000");
  stored(true);
  assert.equal(await typed, true);
  assert.deepEqual(h.sent.shift(), { alias: null, valueAt: "2.000000" });
  // Another DM's, read while it waited, is not what the question said.
  h.settles(async () => {
    h.shows(named("3.000000"));
    return true;
  });
  refuse = true;
  const reads = h.calls.changed;
  assert.equal(await h.values.removeAlias("2.000000"), false);
  assert.deepEqual(h.sent.shift(), { alias: null, valueAt: "2.000000" });
  assert.deepEqual([h.values.snapshot().error, h.calls.changed], [{ part: TITLE_PART, words: "This, or who sees it, changed since this page was read. Check it, then try again." }, reads + 1]);
  // Nothing goes while the page's writes aren't stored.
  h.settles(async () => false);
  assert.equal(await h.values.removeAlias("3.000000"), false);
  assert.deepEqual([h.sent, h.values.snapshot().error], [[], { part: TITLE_PART, words: valueWords.notRemovedUnsaved }]);
});

test("the values count for Reload's question while a write is out or waits, or a field on screen shows text not stored", async () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const answers: Array<{ resolve: () => void; reject: (err: unknown) => void }> = [];
  const h = harness(() => new Promise<unknown>((resolve, reject) => answers.push({ resolve: () => resolve({}), reject })));
  assert.equal(h.values.unsaved(), false);
  const status = new FieldDraft("Alive");
  const stop = h.values.track("status", status, () => undefined);
  status.typed("Dead");
  assert.equal(h.values.unsaved(), true, "typed and not sent");
  void h.values.setPages("status", picked("dead"), DMS).then(status.sent());
  void h.values.removeAlias("1.000000");
  assert.equal(h.values.unsaved(), true, "one out and one waiting");
  answers.shift()!.resolve();
  await tick();
  assert.equal(h.values.unsaved(), true, "the waiting one is out now");
  answers.shift()!.resolve();
  await tick();
  assert.equal(h.values.unsaved(), false, "both stored");
  status.typed("Missing");
  void h.values.setPages("status", picked("missing"), DMS).then(status.sent());
  answers.shift()!.reject(new ApiError(400, "invalid_body", null));
  await tick();
  assert.equal(h.values.unsaved(), true, "refused, its text still on screen");
  status.kept();
  assert.equal(h.values.unsaved(), false, "the stored value typed back");
  status.typed("Lost");
  stop();
  assert.equal(h.values.unsaved(), false, "a field no longer on screen counts no more");
});

test("a text typed and not sent goes out as the screen goes, and what waits behind a write goes after it, before the page's store ends (MEMBERS-FIRST-OPUS-3)", async () => {
  const s = slowServer();
  s.out.shift()!.answer();
  await settled();
  const sent: PropertiesInput[] = [];
  const queue = storeWrites(s.store);
  const write = (body: PropertiesInput) => {
    sent.push(body);
    return queue.write(body);
  };
  const values = new TrueValues({ ...queue, write, title: () => "Mira Vell", page: () => null, moved: () => undefined, stands: () => true, signedOut: () => undefined });
  s.store.beforeClose(() => values.leave());
  const alias = new FieldDraft("");
  const untouched = new FieldDraft("Rogue");
  const saves: string[] = [];
  values.track("alias-new", alias, () => {
    saves.push(alias.text);
    void values.setAlias(alias.text).then(alias.sent());
  });
  values.track("only-class", untouched, () => saves.push("class"));
  void values.setPages("species", picked("Tiefling"), DMS);
  const waited = values.setPages("status", picked("missing"), DMS);
  alias.typed("The Harbormaster");
  // As React ends a page's screen: its store first, then what writes through it.
  s.store.close();
  values.leave();
  values.end();
  assert.deepEqual(saves, ["The Harbormaster"], "once, and no field nobody typed in");
  assert.deepEqual(sent, [{ trueValues: { species: picked("Tiefling") }, saw: { species: DMS } }, { trueValues: { status: picked("missing") }, saw: { status: DMS } }, { alias: "The Harbormaster" }]);
  const answered: string[] = [];
  while (s.out.length > 0) {
    const { kind, answer } = s.out.shift()!;
    answered.push(kind);
    answer();
    await settled();
  }
  assert.deepEqual(answered, ["write", "write", "write"], "each in its turn, and no read of a page that closed");
  assert.deepEqual([await waited, s.store.snapshot().ended], [true, true]);
});

test("a page that a changed role took from the screen for a moment is read again once what was typed there is stored, and nothing goes under another sign-in (MEMBERS-FIRST-OPUS-3)", async () => {
  const h = harness();
  const draft = new FieldDraft("");
  h.values.track("alias-new", draft, () => void h.values.setAlias(draft.text).then(draft.sent()));
  draft.typed("The Harbormaster");
  h.values.leave();
  h.values.end();
  await settled();
  assert.deepEqual([h.sent, h.calls.changed], [[{ alias: "The Harbormaster" }], 1]);
  const other = harness();
  other.values.track("alias-new", draft, () => void other.values.setAlias(draft.text));
  draft.typed("The Lamplighter");
  other.fall();
  other.values.leave();
  assert.deepEqual(other.sent, []);
});

test("a field taken off the page saves what is typed in it, and one whose text can't be used stays and says why until it can (MEMBERS-FIRST-OPUS-3)", async () => {
  const h = harness();
  const draft = new FieldDraft("The Harbormaster");
  const save = () => {
    h.values.problem("alias-name", draft.text === "" ? valueWords.aliasMissing : null);
    if (draft.text !== "") void h.values.setAlias(draft.text).then(draft.sent());
  };
  const gone = h.values.track("alias-name", draft, save);
  assert.equal(h.values.finish("alias-name"), true, "nothing was typed");
  draft.typed("");
  assert.equal(h.values.finish("alias-name"), false);
  assert.deepEqual([h.sent, h.values.snapshot().problems], [[], { "alias-name": "Type the name players see." }]);
  draft.typed("The Lamplighter");
  assert.equal(h.values.finish("alias-name"), true);
  assert.deepEqual([h.sent, h.values.snapshot().problems], [[{ alias: "The Lamplighter" }], {}]);
  draft.typed("The Ferryman");
  gone();
  await settled();
  assert.deepEqual(h.sent.at(-1), { alias: "The Ferryman" });
  assert.equal(h.values.finish("alias-name"), true, "no such field any more");
});
