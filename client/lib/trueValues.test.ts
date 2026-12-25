import assert from "node:assert/strict";
import { test } from "node:test";
import type { LinkMap, Page, PageAudience, PageProperties, PropertiesInput } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import type { TypedValue } from "./keptTyped.ts";
import { PageStore } from "./pageStore.ts";
import { FieldDraft, refusal, storeWrites, TITLE_PART, TrueValues, type TrueValuesDeps } from "./trueValues.ts";
import { pageRefusal } from "./pageWords.ts";
import { valueWords } from "./valueWords.ts";

/*
 * A page screen's alias and values only the DMs see
 * (docs/design/m4-audiences.md, sections 5.10 and 5.11, Appendix C): what
 * each write sends, one at a time, the page read again after it, and each
 * refusal in its own words, the limits a hide meets naming no page but
 * the one the DM writes.
 */

function harness(answer: (body: PropertiesInput) => Promise<unknown> = async () => ({}), left: ReadonlyMap<string, TypedValue> = new Map()) {
  const sent: PropertiesInput[] = [];
  const calls = { changed: 0, moved: 0, signedOut: 0 };
  let standing = true;
  let title = "Mira Vell";
  let page: Page | null = null;
  let stored = async () => true;
  /** Whom each value is set for as the page shows it, whom this screen set it for itself, and what it leaves for the page's next screen. */
  const set = new Map<string, PageAudience>();
  const given = new Map<string, string>();
  const kept = new Map<string, TypedValue>();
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
    sees: (key) => set.get(key) ?? null,
    gave: (key, audience) => given.get(key) === JSON.stringify(audience),
    kept: () => left,
    keep: (key, typed) => void kept.set(key, typed),
  };
  const values = new TrueValues(deps);
  return {
    values,
    sent,
    set,
    given,
    kept,
    calls,
    fall: () => (standing = false),
    rename: (next: string) => (title = next),
    shows: (next: Page | null) => (page = next),
    settles: (next: () => Promise<boolean>) => (stored = next),
    mine,
  };
}

test("Use alias, Remove alias and a value only you see each send one properties write, and a stored one reads the page again", async () => {
  const h = harness();
  assert.equal(await h.values.setAlias("The Harbormaster"), true);
  assert.equal(await h.values.removeAlias("1.000000"), true);
  assert.equal(await h.values.setValue("status", "dead"), true);
  assert.equal(await h.values.setValue("status", null), true);
  assert.deepEqual(h.sent, [{ alias: "The Harbormaster" }, { alias: null, valueAt: "1.000000" }, { trueValues: { status: "dead" } }, { trueValues: { status: null } }]);
  assert.equal(h.calls.changed, 4);
  assert.deepEqual(h.values.snapshot(), { busy: false, error: null, problems: {}, asks: {} });
});

test("a value written while another write is out waits for its answer and then goes, the newest of each field alone, so a second field's blur is never dropped (M4C3-ASTRA-02, B3-FABLE-6)", async () => {
  const answers: Array<{ resolve: () => void; reject: (err: unknown) => void }> = [];
  const h = harness(() => new Promise<unknown>((resolve, reject) => answers.push({ resolve: () => resolve({}), reject })));
  const first = h.values.setValue("status", "dead");
  assert.equal(h.values.snapshot().busy, true);
  // The DM blurs a second field, then types it again and blurs once more, while the first write is out.
  const second = h.values.setValue("class", "Rogue 3");
  const again = h.values.setValue("class", "Rogue 4");
  const alias = h.values.setAlias("The Harbormaster");
  assert.equal(h.sent.length, 1, "nothing more goes while the first is out");
  // The first is refused: its words stay under its field while the next goes.
  answers[0]!.reject(new ApiError(429, "rate_limited", 60, { limit: "names:hide", max: 20 }));
  assert.equal(await first, false);
  await Promise.resolve();
  assert.deepEqual(h.sent.at(-1), { trueValues: { class: "Rogue 4" } }, "the field's newest value goes, never the older one");
  assert.equal(h.values.snapshot().error?.part, "status");
  answers[1]!.resolve();
  assert.deepEqual([await second, await again], [true, true], "both callers hear the write that stood for them");
  await Promise.resolve();
  assert.deepEqual(h.sent, [{ trueValues: { status: "dead" } }, { trueValues: { class: "Rogue 4" } }, { alias: "The Harbormaster" }]);
  answers[2]!.resolve();
  assert.equal(await alias, true);
  assert.equal(h.values.snapshot().busy, false);
  assert.equal(h.calls.changed, 2);
});

test("writes waiting behind one out go nowhere once the screen closes or the sign-in moves", async () => {
  let release!: () => void;
  const h = harness(() => new Promise<unknown>((resolve) => (release = () => resolve({}))));
  const first = h.values.setValue("status", "dead");
  const waiting = h.values.setValue("class", "Rogue 3");
  h.fall();
  release();
  assert.deepEqual([await first, await waiting], [false, false]);
  assert.equal(h.sent.length, 1);
  const closed = harness(() => new Promise<unknown>(() => undefined));
  void closed.values.setValue("status", "dead");
  const behind = closed.values.setValue("class", "Rogue 3");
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
  assert.deepEqual(tooLong.values.snapshot(), { busy: false, error: { part: TITLE_PART, words: valueWords.aliasTooLong, alias: "A very long name" }, problems: {}, asks: {} });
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
  assert.equal(await field.values.setValue("status", "dead"), false);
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

test("a Remove the free-disk floor stops says the value isn't removed, as the floor's other refusals word it, and a value it stops from being written says the change isn't saved", async () => {
  const full = harness(async () => {
    throw new ApiError(507, "storage_full", null);
  });
  assert.equal(await full.values.setValue("status", null), false);
  assert.deepEqual(full.values.snapshot().error, { part: "status", words: valueWords.notRemovedShortOfSpace });
  assert.equal(await full.values.setValue("status", "dead"), false);
  assert.deepEqual(full.values.snapshot().error, { part: "status", words: "The server is short of space, so this change isn't saved. Try again later." });
});

test("a value only the DMs see that the server refuses as too long says so with the field's limit, as the page-wide field's check does, and one it cannot hold says which characters to use", async () => {
  const refused = harness(async (body) => {
    throw new ApiError(400, "invalid_body", null, { field: `trueValues.${Object.keys(body.trueValues ?? {})[0] ?? ""}` });
  });
  assert.equal(await refused.values.setValue("class", "x".repeat(201)), false);
  assert.deepEqual(refused.values.snapshot().error, { part: "class", words: "Use at most 200 characters." });
  assert.equal(await refused.values.setValue("class", "Two\nlines"), false);
  assert.deepEqual(refused.values.snapshot().error, { part: "class", words: "Use letters, numbers, spaces, punctuation and symbols only, on one line." });
  // A value refused for anything its text does not explain keeps the page's own words.
  assert.equal(await refused.values.setValue("status", "unknown"), false);
  assert.deepEqual(refused.values.snapshot().error, { part: "status", words: pageRefusal(new ApiError(400, "invalid_body", null, { field: "trueValues.status" }), { change: true }) });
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
  const all = [...Object.values(valueWords as Record<string, unknown>).filter((w): w is string => typeof w === "string"), valueWords.noRoomForLinks("X"), valueWords.aliasLine("X", 2), valueWords.removeStep("X"), valueWords.forPlayers("Y"), valueWords.bothValues("Status", "Alive", "Dead")];
  for (const words of all) {
    assert.ok(!/true (title|value)|dm-only/i.test(words), words);
    assert.ok(!words.includes("\u2014"), words);
  }
  assert.equal(valueWords.bothValues("Status", "Alive", "Dead"), "Status: Alive ·\u00a0Only you: Dead");
  assert.equal(valueWords.aliasLine("Mira Vell", 0), "Players see this name in place of Mira Vell. Anyone who already read Mira Vell may remember it.");
});

test("a newer text submitted while an older write is out stays through that write's read, and refused stays for the DM to fix, until they type or send again (M4C3-ASTRA-10)", async () => {
  const outs: Array<(err?: unknown) => void> = [];
  const h = harness(() => new Promise<unknown>((resolve, reject) => outs.push((err) => (err === undefined ? resolve(undefined) : reject(err)))));
  const draft = new FieldDraft("");
  // As OnlyYouValue sends each, settling the draft with the write's outcome.
  const send = (text: string) => {
    draft.typed(text);
    const settle = draft.sent();
    return h.values.setValue("class", text).then(settle);
  };
  const a = send("Rogue 3");
  const b = send("Rogue 4");
  assert.equal(draft.waiting(), true);
  // A's write is stored and its read lands, while B waits behind it.
  outs.shift()!();
  await a;
  draft.stored("Rogue 3");
  assert.equal(draft.text, "Rogue 4", "an older write's read never replaces newer text");
  // B is refused: its text stays, with its words, for the DM to fix, through any read.
  await Promise.resolve();
  outs.shift()!(new ApiError(429, "rate_limited", 60, { limit: "page:writes", max: 60 }));
  await b;
  assert.equal(draft.waiting(), false);
  draft.stored("Rogue 3");
  assert.equal(draft.text, "Rogue 4", "a refused text stays");
  assert.equal(h.values.snapshot().error?.part, "class");
  // Sent again and stored, the next read shows the stored value.
  const again = send("Rogue 4");
  outs.shift()!();
  await again;
  draft.stored("Rogue 4");
  draft.stored("Rogue 5");
  assert.equal(draft.text, "Rogue 5", "once the newest write is stored, another DM's change shows");
  // An older write refused after a newer one went changes nothing of the newer one's outcome.
  const older = send("Rogue 6");
  const newer = send("Rogue 7");
  outs.shift()!(new ApiError(500, "internal", null));
  await older;
  await Promise.resolve();
  outs.shift()!();
  await newer;
  draft.stored("Rogue 7");
  draft.stored("Rogue 8");
  assert.equal(draft.text, "Rogue 8");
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

/**
 * A page whose Status only the DMs read the server holds, each request
 * answered with the server as it stood when the request went, held until
 * the test lets it answer, as a slow connection does.
 */
function slowServer(first: string) {
  let status = first;
  const out: Array<{ kind: "read" | "write"; answer: () => void }> = [];
  const page = (): Page => ({ ...dmPage(), fields: { status } });
  const properties = (): { properties: PageProperties; links: LinkMap; labels: Record<string, string> } => {
    const { id, type, title, fields, updatedAt, values } = page();
    return { properties: { id, type, title, fields, updatedAt, ...(values === undefined ? {} : { values }) }, links: {}, labels: {} };
  };
  const store = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        read: () => {
          const now = page();
          return new Promise((resolve) => out.push({ kind: "read", answer: () => resolve(now) }));
        },
        write: (body) => {
          const next = body.trueValues?.status;
          if (typeof next === "string") status = next;
          const now = properties();
          return new Promise((resolve) => out.push({ kind: "write", answer: () => resolve(now) }));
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
  return { store, out, held: () => status, shown: () => store.snapshot().server?.fields.status };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a value written while the read after an older write is out goes after that read, so the read never shows the older value once the newer is stored, on the panel, the header or the field's own control (M4C3-ASTRA-12)", async () => {
  const s = slowServer("alive");
  s.out.shift()!.answer();
  await settled();
  const values = new TrueValues({ ...storeWrites(s.store), title: () => "Mira Vell", page: () => null, kept: () => new Map(), keep: () => undefined, moved: () => undefined, stands: () => true, signedOut: () => undefined });
  const draft = new FieldDraft("alive");
  // What the page shows, each time it changes, and the field's control as OnlyYouValue's effect feeds it.
  const shown: unknown[] = [];
  s.store.subscribe(() => {
    const now = s.shown();
    if (shown.at(-1) !== now) shown.push(now);
    draft.stored(String(now));
  });
  const send = (text: string) => {
    draft.typed(text);
    const settle = draft.sent();
    return values.setValue("status", text).then(settle);
  };
  const a = send("dead");
  await settled();
  assert.deepEqual(s.out.map((o) => o.kind), ["write"]);
  s.out.shift()!.answer();
  assert.equal(await a, undefined);
  await settled();
  // A is stored, and the read after it went with the server as A left it, an answer that is slow to come.
  assert.deepEqual(s.out.map((o) => o.kind), ["read"]);
  const b = send("missing");
  await settled();
  assert.deepEqual(s.out.map((o) => o.kind), ["read"], "B waits for the read out, which then can never answer after it");
  assert.equal(s.held(), "dead");
  s.out.shift()!.answer();
  await settled();
  assert.equal(draft.text, "missing", "the read shows A while B waits, and the DM's text stays");
  s.out.shift()!.answer();
  await b;
  await settled();
  assert.equal(s.held(), "missing");
  assert.equal(s.shown(), "missing", "B's own answer shows it at once");
  s.out.shift()!.answer();
  await settled();
  assert.deepEqual(shown, ["alive", "dead", "missing"], "once B is stored nothing shows A again");
  assert.equal(draft.text, "missing");
  assert.equal(s.out.length, 0);
  assert.deepEqual(values.snapshot(), { busy: false, error: null, problems: {}, asks: {} }, "both writes were stored");
});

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
  const values = new TrueValues({ ...storeWrites(store), title: () => "Mira Vell", page: () => null, kept: () => new Map(), keep: () => undefined, moved: () => void moved++, stands: () => true, signedOut: () => undefined });
  assert.equal(await values.setValue("status", "dead"), false);
  assert.deepEqual(values.snapshot().error, { part: "status", words: refusal(refuse, "Mira Vell") }, "the route's own refusal, in its words");
  assert.deepEqual([moved, retried], [0, 0]);
  // A refusal that means the page moved asks for the campaign again, once: the store leaves that to the control.
  refuse = new ApiError(409, "page_in_trash", null);
  assert.equal(await values.setValue("status", "dead"), false);
  assert.deepEqual([moved, retried], [1, 0]);
  refuse = null;
  assert.equal(await values.setValue("status", "dead"), true, "the queue goes on after a refusal");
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
  void h.values.setValue("status", "alive").then(status.sent());
  cls.typed("Bard");
  void h.values.setValue("class", "Bard").then(cls.sent());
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
  void h.values.setValue("status", "missing").then(status.sent());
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
  void h.values.setValue("status", "dead");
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
  void h.values.setValue("status", "dead").then(status.sent());
  void h.values.removeAlias("1.000000");
  assert.equal(h.values.unsaved(), true, "one out and one waiting");
  answers.shift()!.resolve();
  await tick();
  assert.equal(h.values.unsaved(), true, "the waiting one is out now");
  answers.shift()!.resolve();
  await tick();
  assert.equal(h.values.unsaved(), false, "both stored");
  status.typed("Missing");
  void h.values.setValue("status", "missing").then(status.sent());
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
  const s = slowServer("alive");
  s.out.shift()!.answer();
  await settled();
  const sent: PropertiesInput[] = [];
  const queue = storeWrites(s.store);
  const write = (body: PropertiesInput) => {
    sent.push(body);
    return queue.write(body);
  };
  const values = new TrueValues({ ...queue, write, title: () => "Mira Vell", page: () => null, kept: () => new Map(), keep: () => undefined, moved: () => undefined, stands: () => true, signedOut: () => undefined });
  s.store.beforeClose(() => values.leave());
  const alias = new FieldDraft("");
  const untouched = new FieldDraft("Rogue");
  const saves: string[] = [];
  values.track("alias-new", alias, () => {
    saves.push(alias.text);
    void values.setAlias(alias.text).then(alias.sent());
  });
  values.track("only-class", untouched, () => saves.push("class"));
  void values.setValue("species", "Tiefling");
  const waited = values.setValue("status", "missing");
  alias.typed("The Harbormaster");
  // As React ends a page's screen: its store first, then what writes through it.
  s.store.close();
  values.leave();
  values.end();
  assert.deepEqual(saves, ["The Harbormaster"], "once, and no field nobody typed in");
  assert.deepEqual(sent, [{ trueValues: { species: "Tiefling" } }, { trueValues: { status: "missing" } }, { alias: "The Harbormaster" }]);
  const answered: string[] = [];
  while (s.out.length > 0) {
    const { kind, answer } = s.out.shift()!;
    answered.push(kind);
    answer();
    await settled();
  }
  assert.deepEqual(answered, ["write", "write", "write"], "each in its turn, and no read of a page that closed");
  assert.equal(await waited, true);
  assert.deepEqual([s.held(), s.store.snapshot().ended], ["missing", true]);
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
