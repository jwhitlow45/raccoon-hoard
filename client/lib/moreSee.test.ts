import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { widens, type AudienceIds, type Page, type PageAudience, type PropertiesInput } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { idsOf, sameAudience } from "./audienceIds.ts";
import { followProps, type PropsCopy } from "./copyProps.ts";
import type { CopyDrafts, CopyProps, KeptField } from "./deviceStore.ts";
import { dropTyped, keepValue, pageKey, takeTitle, takeValues, typedUnsaved } from "./keptTyped.ts";
import { DMS_ALONE, moreSee, moreSeeWords, withoutMore } from "./moreSee.ts";
import { TITLE, textOf, titleAsks } from "./pageState.ts";
import { closeStore, PageStore } from "./pageStore.ts";
import { signedOut } from "./session.ts";
import { FieldDraft, storeWrites, TrueValues } from "./trueValues.ts";

/*
 * A text typed while its value was set for fewer than see it by the time it
 * is saved (docs/design/m4-audiences.md, D-261225-15): the server refuses
 * it, or the screen that knows holds it back, the field asks once, and the
 * text is neither lost nor shown to anybody the DM has not said yes to.
 */

const party: PageAudience = { kind: "party", readers: [] };
const dms: PageAudience = { kind: "dms", readers: [] };
const chosen = (...names: string[]): PageAudience => ({ kind: "chosen", readers: names.map((name) => ({ id: name.toLowerCase(), displayName: name })) });

type Part = "title" | "status";

/** A page with an alias and a value only the DMs see, on a server that keeps the properties route's rule. */
class Server {
  readonly stored: Record<Part, string> = { title: "Mira Vell", status: "dead" };
  readonly set: Record<Part, PageAudience> = { title: dms, status: dms };
  /** Hears each text stored, before it is. */
  stores: (part: Part, text: string) => void = () => undefined;
  #at = 1;
  readonly #valueAt: Record<Part, number> = { title: 1, status: 1 };

  page(): Page {
    const parts = (["title", "status"] as const).map((part) => ({ part, audience: this.set[part].kind, readers: this.set[part].readers ?? [], valueAt: `${this.#valueAt[part]}.000001` }));
    return { id: "p1", type: "character", title: this.stored.title, audience: party, fields: { status: this.stored.status }, body: null, bodyRev: 0, links: {}, labels: {}, images: {}, secrets: [], cover: null, updatedAt: "", canEdit: true, trashed: false, values: { alias: "The Harbormaster", fields: {}, parts, linkedFrom: 0 } } as unknown as Page;
  }

  /** The route: a value more people read than the write's screen showed is refused, and one that stays the same is not. */
  write(body: PropertiesInput): object {
    for (const [part, text] of [["title", body.title], ["status", body.trueValues?.status]] as const) {
      if (typeof text !== "string" || text === this.stored[part]) continue;
      if (widens(body.saw?.[part] ?? DMS_ALONE, idsOf(this.set[part]))) throw new ApiError(409, "audience_changed", null, { part, audience: this.set[part] });
    }
    for (const [part, text] of [["title", body.title], ["status", body.trueValues?.status]] as const) {
      if (typeof text !== "string" || text === this.stored[part]) continue;
      this.stores(part, text);
      this.stored[part] = text;
      this.#valueAt[part] = ++this.#at;
    }
    const { id, type, title, fields, updatedAt, values } = this.page();
    return { properties: { id, type, title, fields, updatedAt, values }, links: {}, labels: {} };
  }
}

/** One device's screen of the page, whose requests each answer only when the test says so, or at once with `quick`. */
function screen(server: Server, opts: { online?: () => boolean } = {}) {
  const writes: PropertiesInput[] = [];
  const store = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        read: async () => server.page(),
        write: async (body) => {
          if (opts.online?.() === false) throw new ApiError(0, "network", null);
          writes.push(body);
          return server.write(body) as never;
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
  const type = (text: string) => store.dispatch({ type: "type", key: TITLE, value: text });
  const save = () => store.dispatch({ type: "submit", key: TITLE });
  return { store, writes, type, save, asks: () => titleAsks(store.snapshot())?.more ?? null, title: () => textOf(store.snapshot(), TITLE), read: () => store.dispatch({ type: "read" }) };
}

const settled = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

async function opened(server = new Server()) {
  const s = screen(server);
  await settled();
  return { server, ...s };
}

/** This tab keeps the page's copy on the device, so what meets no answer waits. */
const KEEPS = { sending: async () => true, current: async () => true };

/** The page's copy on the device, as `PageCopy` keeps it. */
function copy() {
  const held: { props: CopyProps | null; drafts: CopyDrafts | null; kept: KeptField[] } = { props: null, drafts: null, kept: [] };
  let ended = false;
  const hooks: PropsCopy = { props: (props) => void (ended || (held.props = props)), drafts: (drafts) => void (ended || (held.drafts = drafts)), keep: (fields) => void held.kept.push(...fields), ended: () => ended };
  return { held, hooks, end: () => void (ended = true) };
}

test("only those a text was not typed for are named, and hiding it from them leaves the rest", () => {
  const cases: Array<[AudienceIds, PageAudience, PageAudience | null, AudienceIds, string]> = [
    [DMS_ALONE, party, { kind: "party" }, DMS_ALONE, "The party sees this now. Save it for them too?"],
    [DMS_ALONE, chosen("Corin"), chosen("Corin"), DMS_ALONE, "Corin sees this now. Save it for them too?"],
    [idsOf(chosen("Bree")), chosen("Bree", "Corin", "Dana"), chosen("Corin", "Dana"), idsOf(chosen("Bree")), "Corin and Dana see this now. Save it for them too?"],
    [idsOf(chosen("Bree")), chosen("Corin"), chosen("Corin"), DMS_ALONE, "Corin sees this now. Save it for them too?"],
    [idsOf(chosen("Bree")), party, { kind: "party" }, idsOf(chosen("Bree")), "The party sees this now. Save it for them too?"],
    [idsOf(chosen("Bree")), dms, null, DMS_ALONE, ""],
    [idsOf(party), party, null, DMS_ALONE, ""],
    [idsOf(party), chosen("Bree"), null, DMS_ALONE, ""],
  ];
  for (const [saw, now, more, left, words] of cases) {
    const found = moreSee(saw, now);
    assert.deepEqual(found, more);
    if (found === null) continue;
    assert.deepEqual(withoutMore(saw, now), left);
    assert.equal(moreSeeWords(found, party), words);
    assert.equal(widens(saw, withoutMore(saw, now)), false);
  }
  assert.equal(moreSeeWords(party, dms), `The party sees this once they see the page. Save it for them too?`, "nobody reads the page yet");
});

test("a real name typed while another DM shared it is refused with nothing stored, stays typed with its question, and goes to whom the DM says yes to", async () => {
  const s = await opened();
  s.type("Mira the Elder");
  s.server.set.title = party;
  s.save();
  await settled();
  assert.deepEqual([s.server.stored.title, s.title(), s.asks()], ["Mira Vell", "Mira the Elder", { kind: "party" }]);
  assert.deepEqual(s.writes[0], { title: "Mira the Elder", sawAlias: true, saw: { title: DMS_ALONE } });
  assert.equal(s.store.unsaved(), true);
  // Typed on, left again and again: it stands, and nothing goes.
  s.type("Mira the Eldest");
  assert.notEqual(s.asks(), null);
  s.save();
  s.save();
  await settled();
  assert.equal(s.writes.length, 1);
  assert.equal(await s.store.settle(), false, "a share waits for the answer");
  s.store.dispatch({ type: "saveTitle", saw: idsOf(party) });
  await settled();
  assert.deepEqual([s.server.stored.title, s.asks(), s.writes.length], ["Mira the Eldest", null, 2]);
  // Typed anew, it is typed for those who see it.
  s.type("Mira Vell");
  s.save();
  await settled();
  assert.deepEqual([s.server.stored.title, s.asks()], ["Mira Vell", null]);
});

test("a real name the screen knows to be shared since its typing began asks without a request, and Cancel shows the stored one", async () => {
  const s = await opened();
  s.type("Mira the Elder");
  s.server.set.title = chosen("Corin");
  s.read();
  await settled();
  assert.equal(s.asks(), null, "nothing asks while the DM types");
  s.save();
  assert.deepEqual([s.asks(), s.writes.length], [chosen("Corin"), 0]);
  // Shared with one more meanwhile, the question names them too.
  s.server.set.title = chosen("Corin", "Dana");
  s.read();
  await settled();
  assert.deepEqual(s.asks(), chosen("Corin", "Dana"));
  s.store.dispatch({ type: "dropTitle" });
  assert.deepEqual([s.title(), s.asks(), s.store.unsaved()], ["Mira Vell", null, false]);
  // The name as stored shows nobody anything new.
  s.type("Mira Vel");
  s.server.set.title = party;
  s.read();
  await settled();
  s.type("Mira Vell");
  s.save();
  await settled();
  assert.deepEqual([s.asks(), s.store.unsaved()], [null, false]);
});

test("a real name hidden from those its question named is saved by itself, and one the DM shared on this very screen asks nothing", async () => {
  const s = await opened();
  s.type("Mira the Elder");
  s.server.set.title = party;
  s.save();
  await settled();
  assert.notEqual(s.asks(), null);
  s.server.set.title = dms;
  s.store.dispatch({ type: "audience", item: { kind: "title" }, audience: dms });
  await settled();
  assert.deepEqual([s.server.stored.title, s.asks()], ["Mira the Elder", null]);
  // Typed as the DM's own share is on its way.
  s.type("Mira Vell");
  s.server.set.title = party;
  s.store.dispatch({ type: "audience", item: { kind: "title" }, audience: party });
  s.save();
  await settled();
  assert.deepEqual([s.server.stored.title, s.asks()], ["Mira Vell", null]);
});

test("a real name refused on a closed page stays in its copy as a draft, asks as the page opens again, and the copy's other edits go", async () => {
  const server = new Server();
  const first = await opened(server);
  const device = copy();
  first.store.keepCopies(KEEPS);
  followProps(first.store, device.hooks, { props: null, drafts: null });
  first.type("Mira the Elder");
  server.set.title = party;
  closeStore(pageKey("c1", "p1"), first.store);
  await settled();
  assert.equal(server.stored.title, "Mira Vell");
  assert.deepEqual([device.held.props, device.held.drafts?.fields, device.held.drafts?.asks, device.held.kept], [null, { title: "Mira the Elder" }, true, []]);
  assert.equal(takeTitle(pageKey("c1", "p1")), null, "the copy has it");
  const again = await opened(server);
  again.store.keepCopies(KEEPS);
  const next = copy();
  followProps(again.store, next.hooks, { props: { fields: { class: "Rogue 3" }, typed: { class: { id: "c", at: 1 } } }, drafts: device.held.drafts });
  await settled();
  assert.deepEqual([again.title(), again.asks(), next.held.drafts?.asks, next.held.props], ["Mira the Elder", { kind: "party" }, true, null]);
  assert.deepEqual(again.writes.at(-1)?.fields, { class: "Rogue 3" }, "the rest goes on without it");
  again.store.dispatch({ type: "saveTitle", saw: idsOf(party) });
  await settled();
  assert.deepEqual([server.stored.title, next.held.drafts, next.held.props], ["Mira the Elder", null, null]);
});

test("once another tab takes the page's copy, its field asks about the title and the first one's no more", async () => {
  const server = new Server();
  const first = await opened(server);
  const device = copy();
  first.store.keepCopies(KEEPS);
  const { stop } = followProps(first.store, device.hooks, { props: null, drafts: null });
  first.type("Mira the Elder");
  server.set.title = party;
  first.save();
  await settled();
  assert.notEqual(first.asks(), null);
  device.end();
  stop();
  first.store.keepCopies(null);
  assert.deepEqual([first.asks(), first.title()], [null, "Mira Vell"]);
  const second = await opened(server);
  second.store.keepCopies(KEEPS);
  const next = copy();
  followProps(second.store, next.hooks, { props: null, drafts: device.held.drafts });
  await settled();
  assert.deepEqual([second.asks(), second.title(), server.stored.title], [{ kind: "party" }, "Mira the Elder", "Mira Vell"]);
});

test("a real name refused on a closed page whose tab kept no copy waits in the tab for the page's next screen", async () => {
  const server = new Server();
  const first = await opened(server);
  first.type("Mira the Elder");
  server.set.title = party;
  closeStore(pageKey("c1", "p2"), first.store);
  await settled();
  assert.equal(typedUnsaved(), true);
  const title = takeTitle(pageKey("c1", "p2"));
  assert.ok(title !== null);
  assert.equal(typedUnsaved(), false);
  const again = screen(server);
  again.store.carryTitle(title);
  await settled();
  assert.deepEqual([again.title(), again.asks(), again.writes.length], ["Mira the Elder", { kind: "party" }, 0]);
  // Left once more without a word, it waits on.
  closeStore(pageKey("c1", "p2"), again.store);
  assert.deepEqual(takeTitle(pageKey("c1", "p2"))?.fields, { title: "Mira the Elder" });
});

/** The values of a screen, with the field of Status as `OnlyYouValue` drives it. */
function field(s: { store: PageStore }, key: string) {
  const values = new TrueValues({ ...storeWrites(s.store), title: () => "Mira Vell", page: () => s.store.snapshot().server, kept: () => takeValues(key), keep: (name, typed) => keepValue(key, name, typed), moved: () => undefined, stands: () => true, signedOut: () => undefined });
  const stored = () => String(s.store.snapshot().server?.fields.status);
  const draft = new FieldDraft(stored());
  const left = values.snapshot().asks.status;
  if (left !== undefined) draft.cameRefused(left.text, left.saw);
  const setFor = (): AudienceIds => {
    const part = s.store.snapshot().server!.values!.parts.find((p) => p.part === "status")!;
    return idsOf({ kind: part.audience, readers: part.readers });
  };
  const asks = () => {
    const asked = values.snapshot().asks.status;
    return asked === undefined ? null : values.moreSee("status", asked.saw);
  };
  const save = () => {
    const typed = { text: draft.text, saw: draft.saw };
    const settle = draft.sent();
    void values.setValue("status", draft.text, typed).then(settle);
  };
  s.store.subscribe(() => {
    draft.stored(stored());
    if (values.snapshot().asks.status !== undefined && asks() === null) save();
  });
  values.track("only-status", draft, save);
  return { values, draft, asks, save, type: (text: string) => draft.typed(text, setFor()), for: (saw: AudienceIds) => draft.for(saw) };
}

test("a value typed while another DM shared it stays in its field with its question, and goes to whom the DM says yes to", async () => {
  const s = await opened();
  const f = field(s, pageKey("c1", "p3"));
  f.type("missing");
  s.server.set.status = chosen("Corin");
  f.save();
  await settled();
  assert.deepEqual([s.server.stored.status, f.draft.text, f.asks(), f.values.snapshot().error], ["dead", "missing", chosen("Corin"), null]);
  assert.equal(f.values.unsaved(), true);
  f.save();
  await settled();
  assert.equal(s.writes.length, 1, "left again, it asks without a request");
  f.for(idsOf(chosen("Corin")));
  f.save();
  await settled();
  assert.deepEqual([s.server.stored.status, f.asks(), f.values.unsaved()], ["missing", null, false]);
  assert.deepEqual(s.writes.at(-1), { trueValues: { status: "missing" }, saw: { status: idsOf(chosen("Corin")) } });
});

test("a value typed on after another DM's share was read is still what its first key saw, and one the DM shared here while typing asks nothing", async () => {
  const s = await opened();
  const f = field(s, pageKey("c1", "p6"));
  f.type("miss");
  s.server.set.status = party;
  s.read();
  await settled();
  f.type("missing");
  f.save();
  assert.deepEqual([f.asks(), s.writes.length], [{ kind: "party" }, 0]);
  f.for(idsOf(party));
  f.save();
  await settled();
  s.server.set.status = dms;
  s.read();
  await settled();
  // The DM's own share lands while they type.
  f.type("alive");
  s.server.set.status = party;
  s.store.dispatch({ type: "audience", item: { kind: "field", key: "status" }, audience: party });
  f.save();
  await settled();
  assert.deepEqual([f.asks(), s.server.stored.status], [null, "alive"]);
});

test("a refusal that names nobody the text was not typed for is said in words, and nothing is sent again by itself", async () => {
  const s = await opened();
  const f = field(s, pageKey("c1", "p8"));
  const write = s.server.write.bind(s.server);
  s.server.write = (body) => {
    throw new ApiError(409, "audience_changed", null, { part: body.title === undefined ? "status" : "title", audience: dms });
  };
  s.type("Mira the Elder");
  s.save();
  f.type("missing");
  f.save();
  await settled();
  assert.deepEqual([s.writes.length, s.asks(), f.asks()], [2, null, null]);
  assert.equal(s.title(), "Mira the Elder");
  assert.equal(typeof s.store.snapshot().drafts[TITLE]?.error, "string");
  assert.deepEqual([f.draft.text, f.values.snapshot().error?.part], ["missing", "status"]);
  // Tried again, both go.
  s.server.write = write;
  s.type("Mira the Eldest");
  s.save();
  f.save();
  await settled();
  assert.deepEqual([s.server.stored.title, s.server.stored.status], ["Mira the Eldest", "missing"]);
});

test("a value whose question nobody answered waits in the tab as its page is left", async () => {
  const server = new Server();
  const key = pageKey("c1", "p7");
  const s = await opened(server);
  const f = field(s, key);
  f.type("missing");
  server.set.status = party;
  f.save();
  await settled();
  assert.notEqual(f.asks(), null);
  f.values.leave();
  f.values.end();
  assert.deepEqual([...takeValues(key)], [["status", { text: "missing", saw: DMS_ALONE }]]);
});

test("a value refused after its page was left waits in the tab, asks on the page's next screen, and is saved by itself once nobody more sees it", async () => {
  const server = new Server();
  const key = pageKey("c1", "p4");
  const first = await opened(server);
  const f = field(first, key);
  f.type("missing");
  server.set.status = party;
  f.values.leave();
  f.values.end();
  closeStore(key, first.store);
  await settled();
  assert.deepEqual([server.stored.status, typedUnsaved()], ["dead", true]);
  const again = await opened(server);
  const next = field(again, key);
  assert.deepEqual([next.draft.text, next.asks()], ["missing", { kind: "party" }]);
  assert.equal(typedUnsaved(), false);
  server.set.status = dms;
  again.read();
  await settled();
  assert.deepEqual([server.stored.status, next.asks()], ["missing", null]);
});

test("a text left for the page's next screen is its sign-in's alone", () => {
  const key = pageKey("c1", "p5");
  const typed = { text: "missing", saw: DMS_ALONE };
  keepValue(key, "status", typed);
  signedOut();
  assert.equal(typedUnsaved(), false);
  assert.deepEqual([takeValues(key).size, takeValues(pageKey("c1", "p5")).size], [0, 0]);
  // A write of the sign-in before that is answered late leaves nothing either.
  keepValue(key, "status", typed);
  assert.equal(typedUnsaved(), false);
  const now = pageKey("c1", "p5");
  keepValue(now, "status", typed);
  assert.equal(typedUnsaved(), true);
  dropTyped(now);
  assert.equal(typedUnsaved(), false);
});

test("a DM alone on two devices is never asked, unless they shared the value on the other one since the typing began, and shows nobody a text they did not say yes to", async () => {
  type Step = { on: 0 | 1; part: Part; do: "type" | "save" | "read" | "offline" | "online" | "settle" | "set"; to?: PageAudience };
  const on = fc.constantFrom<0 | 1>(0, 1);
  const part = fc.constantFrom<Part>("title", "status");
  const step: fc.Arbitrary<Step> = fc.oneof(
    { weight: 6, arbitrary: fc.record({ on, part, do: fc.constantFrom("type" as const, "save" as const) }) },
    { weight: 3, arbitrary: fc.record({ on, part, do: fc.constantFrom("read" as const, "settle" as const, "offline" as const, "online" as const) }) },
    { weight: 3, arbitrary: fc.record({ on, part, do: fc.constant("set" as const), to: fc.constantFrom(dms, party, chosen("Bree"), chosen("Bree", "Corin")) }) },
  );
  let asked = 0;
  await fc.assert(
    fc.asyncProperty(fc.array(step, { maxLength: 40 }), async (steps) => {
      const server = new Server();
      const devices = await Promise.all(
        [0, 1].map(async (_, i) => {
          const net = { online: true };
          const s = screen(server, { online: () => net.online });
          await settled();
          s.store.keepCopies(KEEPS);
          return { ...s, net, status: field(s, pageKey("c2", `device${i}`)) };
        }),
      );
      // Which parts the other device set for more people since each device's typing of it began, or that its screen had not read by then.
      const widened = [new Set<Part>(), new Set<Part>()];
      const dirty = (d: (typeof devices)[number], p: Part) => (p === "title" ? !["saved", undefined].includes(d.store.snapshot().drafts[TITLE]?.state) : d.status.draft.unsaved());
      const check = () => {
        devices.forEach((d, i) => {
          for (const [p, asks] of [["title", d.asks()], ["status", d.status.asks()]] as const) {
            if (asks === null) continue;
            asked += 1;
            assert.ok(widened[i]!.has(p), `device ${i} asks about ${p}, which nobody shared on the other`);
          }
        });
      };
      // Whom each text was typed for: whom its device showed as the typing began, or whom the DM set it for there since.
      const typedFor = new Map<string, AudienceIds>();
      const textNow = (d: (typeof devices)[number], p: Part) => (p === "title" ? d.title() : d.status.draft.text);
      server.stores = (p, text) => assert.equal(widens(typedFor.get(text)!, idsOf(server.set[p])), false, `${text} went to more than it was typed for`);
      let n = 0;
      for (const s of steps) {
        const d = devices[s.on]!;
        if (s.do === "type") {
          const shown = d.store.snapshot().server!.values!.parts.find((p) => p.part === s.part)!;
          const behind = !sameAudience(idsOf({ kind: shown.audience, readers: shown.readers }), idsOf(server.set[s.part]));
          if (!dirty(d, s.part) && !behind) widened[s.on]!.delete(s.part);
          const text = s.part === "title" ? `Name ${++n}` : `value ${++n}`;
          typedFor.set(text, dirty(d, s.part) ? typedFor.get(textNow(d, s.part))! : idsOf({ kind: shown.audience, readers: shown.readers }));
          if (s.part === "title") d.type(text);
          else d.status.type(text);
        } else if (s.do === "save") {
          if (s.part === "title") d.save();
          else if (d.status.draft.typing()) d.status.save();
        } else if (s.do === "read") d.read();
        else if (s.do === "settle") await settled();
        else if (s.do === "offline") d.net.online = false;
        else if (s.do === "online") {
          d.net.online = true;
          d.store.resend();
        } else if (s.to !== undefined) {
          // As `Sharing` does, a widening waits until what is typed here is stored, and builds on the audience shown.
          const shown = d.store.snapshot().server?.values?.parts.find((p) => p.part === s.part);
          if (!d.net.online || shown === undefined) continue;
          if (widens(idsOf({ kind: shown.audience, readers: shown.readers }), idsOf(s.to))) {
            d.save();
            if (d.status.draft.typing()) d.status.save();
            await settled();
            if (d.store.unsaved() || d.status.values.unsaved()) continue;
          }
          const now = d.store.snapshot().server!.values!.parts.find((p) => p.part === s.part)!;
          if (!sameAudience(idsOf({ kind: now.audience, readers: now.readers }), idsOf(server.set[s.part]))) continue;
          if (widens(idsOf(server.set[s.part]), idsOf(s.to))) widened[1 - s.on]!.add(s.part);
          server.set[s.part] = s.to;
          if (dirty(d, s.part)) typedFor.set(textNow(d, s.part), idsOf(s.to));
          d.store.dispatch({ type: "audience", item: s.part === "title" ? { kind: "title" } : { kind: "field", key: "status" }, audience: s.to });
        }
        check();
      }
      for (const d of devices) {
        d.net.online = true;
        d.store.resend();
        d.read();
      }
      await settled();
      check();
    }),
    { numRuns: 300 },
  );
  assert.ok(asked > 0, "no run met the question");
});
