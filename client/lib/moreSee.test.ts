import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { widens, type AudienceIds, type Page, type PageAudience, type PropertiesInput } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { idsOf, sameAudience } from "./audienceIds.ts";
import { followProps, type PropsCopy } from "./copyProps.ts";
import type { CopyDrafts, CopyProps, KeptField } from "./deviceStore.ts";
import { guardTyped } from "../live/tabReload.ts";
import { campaignAsk, campaignEnded, campaignTold, fenceNow } from "./fence.ts";
import { dropTyped, keepTyped, pageKey, recordedTyped, typedAs, typedLeft, typedUnsaved, unsavedPages } from "./keptTyped.ts";
import { DMS_ALONE, moreSee, withoutMore } from "./moreSee.ts";
import { askedOf, asksWords, saveWords } from "./moreSeeWords.ts";
import { asksOf, reducePage, strays, textOf, textsLeft, textWaits, TITLE, type PageEvent, type PageState } from "./pageState.ts";
import { CLOSE_BOUND_MS, closeStore, drainingStore, PageStore, writing } from "./pageStore.ts";
import { signedOut } from "./session.ts";
import { editsIn, onlyKey } from "./typedEdits.ts";

/*
 * A text typed over something its DM has not seen by the time it is saved
 * (docs/design/m4-audiences.md, D-261225-15, D-261225-21): its value was
 * set for fewer than see it by then, or another DM wrote another. The
 * server refuses it, or the screen that knows holds it back, the field asks
 * once, and the text is neither lost, nor shown to anybody the DM has not
 * said yes to, nor stored over what they have not read.
 */

const party: PageAudience = { kind: "party", readers: [] };
const dms: PageAudience = { kind: "dms", readers: [] };
const chosen = (...names: string[]): PageAudience => ({ kind: "chosen", readers: names.map((name) => ({ id: name.toLowerCase(), displayName: name })) });

type Part = "title" | "status";
const PARTS = ["title", "status"] as const;
const keyOf = (part: Part): string => (part === "title" ? TITLE : onlyKey(part));
const itemOf = (part: Part) => (part === "title" ? { kind: "title" as const } : { kind: "field" as const, key: part });

/** A page with an alias and a value only the DMs see, on a server that keeps the properties route's rules. */
class Server {
  readonly stored: Record<Part, string> = { title: "Mira Vell", status: "dead" };
  readonly set: Record<Part, PageAudience> = { title: dms, status: dms };
  /** The page-wide values, of which the last stored stands. */
  readonly plain: Record<string, unknown> = {};
  /** What another DM's **Change type** makes it. A Lore page has no Status. */
  type: "character" | "lore" = "character";
  /** Whether it is a Player's own page, whose answer names no values only some read. */
  own = false;
  /** The texts it refused, each over another than its write named, or for more to see. */
  readonly refused: string[] = [];
  /** Hears each text stored, before it is. */
  stores: (part: Part, text: string, base: readonly string[] | undefined) => void = () => undefined;
  #at = 1;
  readonly #valueAt: Record<Part, number> = { title: 1, status: 1 };

  page(): Page {
    const has = (part: Part) => part === "title" || this.type === "character";
    const parts = PARTS.filter(has).map((part) => ({ part, audience: this.set[part].kind, readers: this.set[part].readers ?? [], valueAt: `${this.#valueAt[part]}.000001` }));
    return { id: "p1", type: this.type, title: this.stored.title, audience: this.own ? { kind: "author" } : party, fields: has("status") ? { ...this.plain, status: this.stored.status } : {}, body: null, bodyRev: 0, links: {}, labels: {}, images: {}, secrets: [], cover: null, updatedAt: "", canEdit: true, trashed: false, ...(this.own ? {} : { values: { alias: "The Harbormaster", fields: {}, parts, linkedFrom: 0 } }) } as unknown as Page;
  }

  /** Another DM writes `text` on a screen of their own. */
  wrote(part: Part, text: string): void {
    this.stored[part] = text;
    this.#valueAt[part] = ++this.#at;
  }

  /** The route: a value more people read than the write's screen showed is refused, as is one that holds another than the write names, and one that stays the same is not. */
  write(body: PropertiesInput): object {
    const texts = [["title", body.title], ["status", body.trueValues?.status]] as const;
    if (this.type === "lore" && (body.fields ?? body.trueValues) !== undefined) throw new ApiError(400, "invalid_body", null, { field: body.trueValues === undefined ? `fields.${Object.keys(body.fields!)[0]}` : "trueValues.status" });
    for (const [part, text] of texts) {
      if (typeof text !== "string" || text === this.stored[part]) continue;
      const other = body.base?.[part] !== undefined && !body.base[part].includes(this.stored[part]);
      if (other || widens(body.saw?.[part] ?? DMS_ALONE, idsOf(this.set[part]))) {
        this.refused.push(text);
        throw new ApiError(409, "audience_changed", null, { part, audience: this.set[part], value: this.stored[part] });
      }
    }
    Object.assign(this.plain, body.fields);
    for (const [part, text] of texts) {
      if (typeof text !== "string" || text === this.stored[part]) continue;
      this.stores(part, text, body.base?.[part]);
      this.wrote(part, text);
    }
    const { id, type, title, fields, updatedAt, values } = this.page();
    return { properties: { id, type, title, fields, updatedAt, values }, links: {}, labels: {} };
  }
}

/** The page's name in this tab's memory. */
const NAMED = { campaign: "c1", page: "p1", title: "Mira Vell", own: false };

type Opts = {
  online?: () => boolean;
  /** Whether the answer to a write the server took is lost on its way. */
  lost?: () => boolean;
  /** Holds each write until its turn here is run, which answers it. */
  held?: Array<() => void>;
  /** Holds each read of a page that shows already so, or fails it. */
  reads?: Array<(fails?: boolean) => void>;
  /** What the device holds of the page's properties as the screen opens. */
  kept?: CopyProps;
  /** The page's key in this tab, whose memory and closing screen the store then follows, as a screen does. */
  key?: string;
  /** The timers it asks for, by how long each waits. */
  timers?: Array<{ ms: number; run: () => void }>;
};

/** One screen of the page. */
function screen(server: Server, { online, lost, held, reads, kept, key, timers }: Opts = {}) {
  const writes: PropertiesInput[] = [];
  const store = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        read: async (shown) => {
          if (shown && reads !== undefined && (await new Promise<boolean>((go) => reads.push((fails = false) => go(fails))))) throw new ApiError(0, "network", null);
          return server.page();
        },
        write: async (body) => {
          if (online?.() === false) throw new ApiError(0, "network", null);
          writes.push(body);
          if (held !== undefined) await new Promise<void>((go) => held.push(go));
          const answer = server.write(body);
          if (lost?.() === true) throw new ApiError(0, "network", null);
          return answer as never;
        },
        retype: () => Promise.reject(new Error("not asked")),
        saveBody: () => Promise.reject(new Error("not asked")),
      },
      generation: () => 0,
      schedule: (run, ms) => {
        timers?.push({ ms, run });
        return () => undefined;
      },
      signedOut: () => undefined,
      retry: () => undefined,
      ...(kept === undefined ? {} : { kept: () => ({ props: kept }) as never }),
      ...(key === undefined ? {} : { after: drainingStore(key), typed: { left: () => typedLeft(key), keep: (drafts, page, ended) => keepTyped(key, { ...NAMED, ...page }, drafts, ended), recorded: (edits) => recordedTyped(key, edits) } }),
    },
  );
  return {
    store,
    writes,
    type: (part: Part, text: string) => store.dispatch({ type: "type", key: keyOf(part), value: text }),
    save: (part: Part) => store.dispatch({ type: "submit", key: keyOf(part) }),
    yes: (part: Part) => {
      const asks = asksOf(store.snapshot(), keyOf(part))!;
      store.dispatch({ type: "save", key: keyOf(part), saw: idsOf(asks.now), over: asks.stored });
    },
    drop: (part: Part) => store.dispatch({ type: "drop", key: keyOf(part) }),
    asks: (part: Part) => asksOf(store.snapshot(), keyOf(part)),
    more: (part: Part) => asksOf(store.snapshot(), keyOf(part))?.more ?? null,
    text: (part: Part) => textOf(store.snapshot(), keyOf(part)),
    draft: (part: Part) => store.snapshot().drafts[keyOf(part)],
    read: () => store.dispatch({ type: "read" }),
  };
}

const settled = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};

async function opened(server = new Server(), opts: Opts = {}) {
  const s = screen(server, opts);
  await settled();
  return { server, ...s };
}

/** This tab keeps the page's copy on the device, so what meets no answer waits. */
const KEEPS = { sending: async () => true, current: async () => true };

/** The page's copy on the device, as `PageCopy` keeps it. The device takes each write at once, but for one that is `full`, until `flush` once it has room. */
function copy(full = false) {
  const held: { props: CopyProps | null; drafts: CopyDrafts | null; kept: KeptField[] } = { props: null, drafts: null, kept: [] };
  let ended = false;
  let heard: Parameters<NonNullable<PropsCopy["onWritten"]>>[0] = () => undefined;
  const flush = () => heard(editsIn(held), {});
  const hooks: PropsCopy = {
    props: (props) => void (ended || (held.props = props)),
    drafts: (drafts) => {
      if (ended) return;
      held.drafts = drafts;
      if (!full) flush();
    },
    keep: (fields) => void held.kept.push(...fields),
    ended: () => ended,
    onWritten: (told) => void (heard = told),
  };
  return { held, hooks, flush, end: () => void (ended = true) };
}

/** A screen that keeps the page's copy, on what `left` holds of it. */
async function copied(server: Server, left: { props: CopyProps | null; drafts: CopyDrafts | null } = { props: null, drafts: null }, opts: Opts & { full?: boolean } = {}) {
  const s = await opened(server, opts);
  const device = copy(opts.full);
  s.store.keepCopies(KEEPS);
  const { stop } = followProps(s.store, device.hooks, left);
  await settled();
  return { ...s, device, stop };
}

test("only those a text was not typed for are named, and hiding it from them leaves the rest", () => {
  const cases: Array<[AudienceIds, PageAudience, PageAudience | null, AudienceIds, string, string]> = [
    [DMS_ALONE, party, { kind: "party" }, DMS_ALONE, "The party sees Status now. Your change isn't saved yet.", "Save for the party too"],
    [DMS_ALONE, chosen("Corin"), chosen("Corin"), DMS_ALONE, "Corin sees Status now. Your change isn't saved yet.", "Save for Corin too"],
    [idsOf(chosen("Bree")), chosen("Bree", "Corin", "Dana"), chosen("Corin", "Dana"), idsOf(chosen("Bree")), "Corin and Dana see Status now. Your change isn't saved yet.", "Save for them too"],
    [idsOf(chosen("Bree")), chosen("Corin"), chosen("Corin"), DMS_ALONE, "Corin sees Status now. Your change isn't saved yet.", "Save for Corin too"],
    [idsOf(chosen("Bree")), party, { kind: "party" }, idsOf(chosen("Bree")), "The party sees Status now. Your change isn't saved yet.", "Save for the party too"],
    [idsOf(chosen("Bree")), dms, null, DMS_ALONE, "", "Save my change"],
    [idsOf(party), party, null, DMS_ALONE, "", "Save my change"],
    [idsOf(party), chosen("Bree"), null, DMS_ALONE, "", "Save my change"],
  ];
  for (const [saw, now, more, left, words, button] of cases) {
    const found = moreSee(saw, now);
    assert.deepEqual(found, more);
    assert.equal(saveWords(found), button);
    if (found === null) continue;
    assert.deepEqual(withoutMore(saw, now), left);
    assert.equal(asksWords(itemOf("status"), { more: found, stored: "dead", other: false }, { type: "character", audience: party }), words);
    assert.equal(widens(saw, withoutMore(saw, now)), false);
  }
});

test("the question says whose value changed, to what, and who sees it as well, or that nobody of them reads its page yet", () => {
  const says = (part: Part, more: PageAudience | null, stored: string, other: boolean, audience: PageAudience = party) => asksWords(itemOf(part), { more, stored, other }, { type: "character", audience });
  assert.equal(says("title", { kind: "party" }, "Mira Vell", false), "The party sees the real name now. Your change isn't saved yet.");
  assert.equal(says("status", { kind: "party" }, "dead", false, dms), "The party sees Status once they see the page. Your change isn't saved yet.");
  assert.equal(says("status", null, "missing", true), 'Status is now "Missing". Your change isn\'t saved yet.');
  assert.equal(says("title", null, "Mira Vell", true), 'The real name is now "Mira Vell". Your change isn\'t saved yet.');
  assert.equal(says("status", { kind: "party" }, "missing", true), 'Status is now "Missing", and the party sees it. Your change isn\'t saved yet.');
  assert.equal(says("status", chosen("Bree", "Corin"), "missing", true, dms), 'Status is now "Missing", and Bree and Corin see it once they see the page. Your change isn\'t saved yet.');
  assert.equal(says("status", null, "", true), "This value of Status was removed. Your change isn't saved yet.");
  // All of a long value, since two may differ in their last words alone.
  const long = (stored: string) => asksWords({ kind: "field", key: "class" }, { more: null, stored, other: true }, { type: "character", audience: party });
  const words = "word ".repeat(40);
  assert.equal(long(`${words}one`), `Class and level is now "${words}one". Your change isn't saved yet.`);
  assert.notEqual(long(`${words}one`), long(`${words}two`));
  // What a yes is given to says who as well, where two players have one name.
  const sees = (id: string): PageAudience => ({ kind: "chosen", readers: [{ id, displayName: "Bree" }] });
  const [one, other] = ["bree-1", "bree-2"].map((id) => ({ more: sees(id), now: sees(id), stored: "dead", other: false }));
  assert.equal(asksWords(itemOf("status"), one!, { type: "character", audience: party }), asksWords(itemOf("status"), other!, { type: "character", audience: party }));
  assert.notEqual(askedOf(one!), askedOf(other!));
  assert.notEqual(askedOf(one!), askedOf({ ...one!, stored: "another" }));
  assert.equal(askedOf(one!), askedOf({ ...one!, now: { kind: "chosen", readers: [{ id: "bree-1", displayName: "Bree of the Docks" }] } }));
});

test("a text typed while another DM shared its value is refused with nothing stored, stays typed with its question, and goes to whom the DM says yes to", async () => {
  for (const part of PARTS) {
    const s = await opened();
    const before = s.server.stored[part];
    s.type(part, "alive");
    s.server.set[part] = party;
    s.save(part);
    await settled();
    assert.deepEqual([s.server.stored[part], s.text(part), s.asks(part)], [before, "alive", { saw: DMS_ALONE, now: party, more: { kind: "party" }, stored: before, other: false }]);
    assert.deepEqual(s.writes[0], part === "title" ? { title: "alive", sawAlias: true, saw: { title: DMS_ALONE }, base: { title: [before] } } : { trueValues: { status: "alive" }, saw: { status: DMS_ALONE }, base: { status: [before] } });
    assert.deepEqual([s.store.unsaved(), textWaits(s.store.snapshot())], [true, true]);
    // Typed on, left again and again: it stands, and nothing goes.
    s.type(part, "missing");
    assert.notEqual(s.asks(part), null);
    s.save(part);
    s.save(part);
    await settled();
    assert.equal(s.writes.length, 1);
    assert.equal(await s.store.settle(), false, "a share waits for the answer");
    s.yes(part);
    assert.deepEqual([s.asks(part), textWaits(s.store.snapshot())], [null, true], "not stored yet, so the page says so");
    await settled();
    assert.deepEqual([s.server.stored[part], s.asks(part), s.writes.length, textWaits(s.store.snapshot())], ["missing", null, 2, false]);
    // Typed anew, it is typed for those who see it.
    s.type(part, before);
    s.save(part);
    await settled();
    assert.deepEqual([s.server.stored[part], s.asks(part)], [before, null]);
  }
});

test("a text the screen knows more people see since its typing began, or whose value another DM wrote anew, asks without a request, and Discard shows the stored one", async () => {
  for (const part of PARTS) {
    const s = await opened();
    const before = s.server.stored[part];
    s.type(part, "alive");
    s.server.set[part] = chosen("Corin");
    s.read();
    await settled();
    assert.equal(s.asks(part), null, "nothing asks while the DM types");
    s.save(part);
    assert.deepEqual([s.more(part), s.writes.length], [chosen("Corin"), 0]);
    // Shared with one more meanwhile, the question names them too.
    s.server.set[part] = chosen("Corin", "Dana");
    s.read();
    await settled();
    assert.deepEqual(s.more(part), chosen("Corin", "Dana"));
    s.drop(part);
    assert.deepEqual([s.text(part), s.asks(part), s.store.unsaved()], [before, null, false]);
    // Nor does one that would go over another DM's newer value.
    s.type(part, "alive");
    s.server.wrote(part, "retired");
    s.read();
    await settled();
    assert.equal(s.asks(part), null);
    s.save(part);
    assert.deepEqual([s.asks(part)?.stored, s.writes.length], ["retired", 0]);
    s.drop(part);
    s.server.wrote(part, before);
    s.read();
    await settled();
    // The value as stored shows nobody anything new.
    s.type(part, "missing");
    s.server.set[part] = party;
    s.read();
    await settled();
    s.type(part, before);
    s.save(part);
    await settled();
    assert.deepEqual([s.asks(part), s.store.unsaved()], [null, false]);
  }
});

test("a text whose value is hidden from those its question named is saved by itself, and one the DM shared on this very screen asks nothing", async () => {
  for (const part of PARTS) {
    const s = await opened();
    s.type(part, "alive");
    s.server.set[part] = party;
    s.save(part);
    await settled();
    assert.notEqual(s.asks(part), null);
    s.server.set[part] = dms;
    s.store.dispatch({ type: "audience", item: itemOf(part), audience: dms });
    await settled();
    assert.deepEqual([s.server.stored[part], s.asks(part)], ["alive", null]);
    // Typed as the DM's own share is on its way.
    s.type(part, "missing");
    s.server.set[part] = party;
    s.store.dispatch({ type: "audience", item: itemOf(part), audience: party });
    s.save(part);
    await settled();
    assert.deepEqual([s.server.stored[part], s.asks(part)], ["missing", null]);
  }
});

test("a text refused on a closed page stays in its copy as a draft, asks as the page opens again, and the copy's other edits go", async () => {
  for (const part of PARTS) {
    const server = new Server();
    const before = server.stored[part];
    const first = await copied(server);
    first.type(part, "alive");
    server.set[part] = party;
    closeStore(pageKey("c1", "p1"), first.store);
    await settled();
    const { held } = first.device;
    assert.deepEqual([server.stored[part], held.props, held.drafts?.fields, held.drafts?.asks, held.kept], [before, null, { [keyOf(part)]: "alive" }, { [keyOf(part)]: true }, []]);
    const again = await copied(server, { props: { fields: { class: "Rogue 3" }, typed: { class: { id: "c", at: 1 } } }, drafts: held.drafts });
    assert.deepEqual([again.text(part), again.more(part), again.device.held.drafts?.asks, again.device.held.props], ["alive", { kind: "party" }, { [keyOf(part)]: true }, null]);
    assert.deepEqual(again.writes.at(-1)?.fields, { class: "Rogue 3" }, "the rest goes on without it");
    again.yes(part);
    await settled();
    assert.deepEqual([server.stored[part], again.device.held.drafts, again.device.held.props], ["alive", null, null]);
  }
});

test("a value hidden before its page could be read again after the refusal asks no more, and the text is saved", async () => {
  for (const part of PARTS) {
    const s = await opened();
    s.type(part, "alive");
    s.server.set[part] = party;
    const { page } = s.server;
    s.server.page = () => {
      throw new ApiError(0, "network", null);
    };
    s.save(part);
    await settled();
    assert.deepEqual(s.more(part), { kind: "party" }, "the refusal says it, with no read");
    s.server.page = page;
    s.server.set[part] = dms;
    s.store.dispatch({ type: "audience", item: itemOf(part), audience: dms });
    assert.equal(s.asks(part), null);
    await settled();
    assert.equal(s.server.stored[part], "alive");
  }
});

test("a page that takes no writes asks nothing: until it is read again after a change of role, and in an archived campaign, whose text stays in the page's copy", async () => {
  for (const part of PARTS) {
    const s = await copied(new Server());
    s.type(part, "alive");
    s.server.set[part] = party;
    s.save(part);
    await settled();
    s.store.dispatch({ type: "membership", role: "player", archived: false });
    assert.equal(s.asks(part), null);
    await settled();
    assert.notEqual(s.asks(part), null);
    s.store.dispatch({ type: "membership", role: "player", archived: true });
    await settled();
    assert.equal(s.asks(part), null);
    assert.equal(s.device.held.drafts?.fields?.[keyOf(part)], "alive");
  }
});

test("once another tab takes the page's copy, its fields ask and the first one's no more", async () => {
  for (const part of PARTS) {
    const server = new Server();
    const before = server.stored[part];
    const first = await copied(server);
    first.type(part, "alive");
    server.set[part] = party;
    first.save(part);
    await settled();
    assert.notEqual(first.asks(part), null);
    first.device.end();
    first.stop();
    first.store.keepCopies(null);
    assert.deepEqual([first.asks(part), first.text(part)], [null, before]);
    const second = await copied(server, { props: null, drafts: first.device.held.drafts });
    assert.deepEqual([second.more(part), second.text(part), server.stored[part]], [{ kind: "party" }, "alive", before]);
  }
});

test("a text is this tab's to keep and to count until the device says it recorded that very edit, though the page has a copy (SOL-04)", async () => {
  for (const part of PARTS) {
    const key = pageKey("c1", `recorded-${part}`);
    const s = await copied(new Server(), undefined, { key, full: true, online: () => false });
    s.type(part, "alive");
    assert.deepEqual([s.device.held.drafts?.fields, typedLeft(key)?.fields, typedUnsaved()], [{ [keyOf(part)]: "alive" }, { [keyOf(part)]: "alive" }, true]);
    s.device.flush();
    assert.equal(typedUnsaved(), false, "the device has it");
    s.type(part, "missing");
    assert.deepEqual(typedLeft(key)?.fields, { [keyOf(part)]: "missing" }, "it has the older one alone");
    const { drafts } = s.device.held;
    s.save(part);
    await settled();
    assert.equal(typedUnsaved(), true, "a save that met no answer");
    s.device.flush();
    assert.equal(typedUnsaved(), false);
    s.store.end();
    // What the copy held as the page took it up is on the device already.
    const next = await copied(new Server(), { props: null, drafts }, { key, full: true, online: () => false });
    assert.deepEqual([next.text(part), typedUnsaved()], ["missing", false]);
    next.store.end();
  }
});

test("a text is this tab's to lose until the device says it recorded it, and the browser asks before it goes until then (SAY-OPUS-8, WYS-SOL-15)", async () => {
  const heard = new Set<(event: Event) => void>();
  guardTyped({ addEventListener: (_: string, run: (event: Event) => void) => heard.add(run), removeEventListener: (_: string, run: (event: Event) => void) => heard.delete(run) } as unknown as Window);
  const browserAsks = () => {
    const event = new Event("beforeunload", { cancelable: true });
    for (const run of heard) run(event);
    return event.defaultPrevented;
  };
  for (const part of PARTS) {
    // A second tab of the page, or a device that keeps no copy.
    const s = await opened(new Server(), { key: pageKey("c1", `alone-${part}`) });
    assert.equal(browserAsks(), false);
    s.type(part, "alive");
    assert.equal(browserAsks(), true);
    s.drop(part);
    assert.equal(browserAsks(), false);
    s.store.end();
    // The copy takes the text, and has not said so yet.
    const kept = await copied(new Server(), undefined, { key: pageKey("c1", `kept-${part}`), full: true });
    kept.type(part, "alive");
    assert.deepEqual([kept.device.held.drafts?.fields, browserAsks()], [{ [keyOf(part)]: "alive" }, true]);
    kept.device.flush();
    assert.equal(browserAsks(), false);
    kept.type(part, "missing");
    assert.equal(browserAsks(), true, "each key is an edit of its own");
    kept.drop(part);
    kept.stop();
    kept.store.end();
    assert.equal(heard.size, 0);
  }
});

test("a text the device never recorded stays in its field, with its question, as the copy is let go, and one that asks nothing is saved from here (SOL-09)", async () => {
  for (const part of PARTS) {
    const server = new Server();
    const key = pageKey("c1", `let-go-${part}`);
    let online = true;
    const s = await copied(server, undefined, { key, full: true, online: () => online });
    s.type(part, "alive");
    server.set[part] = party;
    s.save(part);
    await settled();
    assert.notEqual(s.asks(part), null);
    s.device.end();
    s.store.keepCopies(null);
    s.stop();
    assert.deepEqual([s.text(part), s.more(part), typedLeft(key)?.fields], ["alive", { kind: "party" }, { [keyOf(part)]: "alive" }]);
    s.drop(part);
    assert.equal(typedUnsaved(), false);
    // One whose save met no answer waits for the connection, and nobody else sends it.
    const next = await copied(server, undefined, { key, full: true, online: () => online });
    online = false;
    next.type(part, "missing");
    next.save(part);
    await settled();
    online = true;
    assert.deepEqual([next.writes, typedUnsaved()], [[], true]);
    next.device.end();
    next.store.keepCopies(null);
    next.stop();
    await settled();
    assert.deepEqual([server.stored[part], next.text(part), typedUnsaved()], ["missing", "missing", false]);
    s.store.end();
    next.store.end();
  }
});

test("a text whose copy is let go while its write asks whether the copy still stands is saved from here where the device never recorded it, and is the copy's where it did (WYS-SOL-09)", async () => {
  for (const part of PARTS) {
    for (const [full, theirs, closes] of [[true, false, false], [true, false, true], [true, true, false], [false, false, false]] as const) {
      const server = new Server();
      const key = pageKey("c1", `asked-${part}-${full}-${theirs}-${closes}`);
      const s = await copied(server, undefined, { key, full });
      const asked: Array<(stands: boolean) => void> = [];
      s.store.keepCopies({ ...KEEPS, current: () => new Promise((resolve) => asked.push(resolve)) });
      s.type(part, "alive");
      s.save(part);
      await settled();
      assert.deepEqual([asked.length, s.writes.length], [1, 0]);
      if (theirs) server.set[part] = party;
      if (closes) closeStore(key, s.store);
      s.device.end();
      s.store.keepCopies(null);
      s.stop();
      asked[0]!(false);
      await settled();
      const stored = part === "title" ? "Mira Vell" : "dead";
      assert.deepEqual(
        [s.text(part), s.more(part), server.stored[part], typedUnsaved()],
        full ? (theirs ? ["alive", { kind: "party" }, stored, true] : ["alive", null, "alive", false]) : [stored, null, stored, false],
      );
      if (theirs) s.drop(part);
      s.store.end();
    }
  }
});

test("a text whose copy is let go and taken again while its write asks whether the first one still stands goes once, whether the device recorded it or not (WYS-SOL-16)", async () => {
  for (const part of PARTS) {
    for (const [full, stands] of [[true, false], [true, true], [false, false], [false, true]] as const) {
      const server = new Server();
      const key = pageKey("c1", `again-${part}-${full}-${stands}`);
      const s = await copied(server, undefined, { key, full });
      const asked: Array<(stands: boolean) => void> = [];
      s.store.keepCopies({ ...KEEPS, current: () => new Promise((resolve) => asked.push(resolve)) });
      s.type(part, "alive");
      s.save(part);
      await settled();
      assert.deepEqual([asked.length, s.writes.length], [1, 0]);
      const { props, drafts } = s.device.held;
      s.device.end();
      s.store.keepCopies(null);
      s.stop();
      const again = copy();
      s.store.keepCopies(KEEPS);
      const { stop } = followProps(s.store, again.hooks, full ? { props: null, drafts: null } : { props, drafts });
      asked[0]!(stands);
      await settled();
      assert.deepEqual([s.writes.length, server.stored[part], s.text(part), s.asks(part)], [1, "alive", "alive", null]);
      assert.deepEqual([again.held.props, again.held.drafts, writing(s.store.snapshot()), textWaits(s.store.snapshot()), typedUnsaved()], [null, null, false, false, false]);
      stop();
      s.store.end();
    }
  }
});

test("a page picked in a field whose copy is let go and taken again while its write asks whether the first one still stands is stored once (NEVER-OPUS-3)", async () => {
  for (const stands of [true, false]) {
    const s = await copied(new Server());
    const asked: Array<(stands: boolean) => void> = [];
    s.store.keepCopies({ ...KEEPS, current: () => new Promise((resolve) => asked.push(resolve)) });
    const picked = [{ link: "h1", text: "Saltmere" }];
    const outcome = s.store.sendProperties({ fields: { home: picked } }).then(() => "stored", String);
    await settled();
    const { props, drafts } = s.device.held;
    s.device.end();
    s.store.keepCopies(null);
    s.stop();
    const again = copy();
    s.store.keepCopies(KEEPS);
    followProps(s.store, again.hooks, { props, drafts });
    asked[0]!(stands);
    await settled();
    assert.deepEqual([await outcome, s.writes.length, s.server.plain.home, again.held.props], ["stored", 1, picked, null]);
  }
});

test("a text refused on a closed page whose tab kept no copy waits in the tab, counted, and asks on the page's next screen", async () => {
  for (const part of PARTS) {
    const server = new Server();
    const key = pageKey("c1", `closed-${part}`);
    const first = await opened(server, { key });
    first.type(part, "alive");
    assert.equal(typedUnsaved(), true, "from the first key");
    server.set[part] = party;
    closeStore(key, first.store);
    await settled();
    assert.deepEqual([typedUnsaved(), typedLeft(key)?.fields], [true, { [keyOf(part)]: "alive" }]);
    const again = await opened(server, { key });
    assert.deepEqual([again.text(part), again.more(part), again.writes.length], ["alive", { kind: "party" }, 0]);
    // Left once more without a word, it waits on.
    closeStore(key, again.store);
    assert.deepEqual(typedLeft(key)?.fields, { [keyOf(part)]: "alive" });
    const last = await opened(server, { key });
    last.yes(part);
    await settled();
    assert.deepEqual([server.stored[part], typedUnsaved()], ["alive", false]);
    last.store.close();
  }
});

test("a text whose field another DM's Change type takes away waits apart, asking nothing, for its copy, its tab and its page's next screen, until it is discarded or the field is back (SOL-10, SAY-OPUS-7)", async () => {
  const status = keyOf("status");
  const typed = [[status, "alive"], ["class", "Rogue 3"]] as const;
  for (const keeps of [false, true]) {
    const server = new Server();
    const key = pageKey("c1", `type-${keeps}`);
    const s = keeps ? await copied(server, undefined, { key }) : { ...(await opened(server, { key })), device: null };
    const waiting = () => strays(s.store.snapshot());
    // One asks, one is typed on, and one picked is stored.
    s.type("status", "alive");
    server.set.status = party;
    s.save("status");
    await settled();
    assert.notEqual(s.asks("status"), null);
    s.store.dispatch({ type: "type", key: "class", value: "Rogue 3" });
    assert.deepEqual(waiting(), []);
    server.type = "lore";
    s.read();
    await settled();
    assert.deepEqual([waiting(), s.asks("status"), textWaits(s.store.snapshot()), s.store.snapshot().notice, s.writes.length], [typed, null, true, null, 1]);
    if (s.device !== null) assert.deepEqual([s.device.held.drafts?.fields, s.device.held.drafts?.asks], [Object.fromEntries(typed), { [status]: true, class: true }], "the header leads there from another page");
    else assert.deepEqual(typedLeft(key)?.fields, Object.fromEntries(typed));
    // The field left, as it leaves the page, and another read change nothing.
    s.store.dispatch({ type: "leave", key: "class" });
    s.read();
    await settled();
    assert.deepEqual([waiting(), s.writes.length], [typed, 1]);
    s.drop("status");
    s.store.dispatch({ type: "drop", key: "class" });
    assert.deepEqual([waiting(), textWaits(s.store.snapshot()), s.device?.held.drafts ?? null, typedUnsaved()], [[], false, null, false]);
    s.store.end();
  }
});

test("a text whose field is gone from a Player's own page stays with a tab that keeps no copy once the page is left, and what a DM alone may write does not (WYS-SOL-10)", async () => {
  const server = new Server();
  server.own = true;
  const key = pageKey("c1", "own");
  const s = await opened(server, { key });
  s.store.dispatch({ type: "type", key: "class", value: "Rogue 3" });
  assert.equal(typedLeft(key), null, "one the page has a field for goes as the page is left");
  server.type = "lore";
  s.read();
  await settled();
  assert.deepEqual(strays(s.store.snapshot()), [["class", "Rogue 3"]]);
  closeStore(key, s.store);
  await settled();
  // The next screen's first read, which is not made for a DM.
  dropTyped(key, true);
  const next = await opened(server, { key });
  assert.deepEqual([strays(next.store.snapshot()), typedUnsaved()], [[["class", "Rogue 3"]], true]);
  next.store.dispatch({ type: "drop", key: "class" });
  assert.equal(typedUnsaved(), false);
  next.store.end();
  const texts = { [TITLE]: "Mira", [keyOf("status")]: "alive" };
  keepTyped(key, NAMED, { fields: { ...texts, class: "Rogue 3" }, sawAlias: true }, true);
  dropTyped(key, true);
  assert.deepEqual(typedLeft(key), { fields: { class: "Rogue 3" } });
  keepTyped(key, NAMED, { fields: texts, sawAlias: true }, true);
  dropTyped(key, true);
  assert.equal(typedUnsaved(), false);
});

test("a text refused for its field as its page is left, before the screen read that the field is gone, waits for the page's next screen, whose read tells (NL-02, NEVER-OPUS-4)", async () => {
  for (const back of [false, true]) {
    for (const mine of [true, false]) {
      const server = new Server();
      server.own = mine;
      const key = pageKey("c1", `unread-${back}-${mine}`);
      const s = await opened(server, { key });
      s.store.dispatch({ type: "type", key: "class", value: "Rogue 3" });
      server.type = "lore";
      closeStore(key, s.store);
      await settled();
      assert.deepEqual([typedLeft(key)?.fields, s.store.snapshot().ended, s.writes.length], [{ class: "Rogue 3" }, true, 1]);
      if (back) server.type = "character";
      const next = await opened(server, { key });
      assert.deepEqual([strays(next.store.snapshot()), server.plain.class, next.writes.length, typedUnsaved()], back ? [[], "Rogue 3", 1, false] : [[["class", "Rogue 3"]], undefined, 0, true]);
      next.store.dispatch({ type: "drop", key: "class" });
      assert.equal(typedUnsaved(), false);
      next.store.end();
    }
  }
});

test("a text refused for its field waits in the tab while the read that tells is on its way or in its turn, and the page's next screen shows it whatever becomes of that read (NEVER-OPUS-7)", async () => {
  for (const early of [false, true]) {
    for (const fails of [false, true]) {
      const server = new Server();
      server.own = true;
      const key = pageKey("c1", `on-its-way-${early}-${fails}`);
      const reads: NonNullable<Opts["reads"]> = [];
      const s = await opened(server, { key, reads });
      s.store.dispatch({ type: "type", key: "class", value: "Rogue 3" });
      server.type = "lore";
      s.store.dispatch({ type: "submit", key: "class" });
      await settled();
      assert.deepEqual([reads.length, typedLeft(key)?.fields], [1, { class: "Rogue 3" }]);
      closeStore(key, s.store);
      if (early) {
        reads[0]!(fails);
        await settled();
      }
      assert.deepEqual(typedLeft(key)?.fields, { class: "Rogue 3" });
      const next = await opened(server, { key });
      if (!early) reads[0]!(fails);
      await settled();
      next.read();
      await settled();
      assert.deepEqual([strays(next.store.snapshot()), typedLeft(key)?.fields], [[["class", "Rogue 3"]], { class: "Rogue 3" }], `${early} ${fails}`);
      next.store.dispatch({ type: "drop", key: "class" });
      next.store.end();
    }
  }
  // A page left before that read went.
  const after = (state: PageState, ...events: PageEvent[]) => events.reduce(reducePage, state);
  const typed = after((await opened()).store.snapshot(), { type: "type", key: "class", value: "Rogue 3" }, { type: "submit", key: "class" });
  const { id } = typed.queue[0]!;
  const refused = after(typed, { type: "sending", id }, { type: "answer", id, outcome: { error: new ApiError(400, "invalid_body", null, { field: "fields.class" }) } });
  assert.deepEqual(refused.queue.map((op) => op.kind), ["read"]);
  const out = after(refused, { type: "sending", id: refused.queue[0]!.id });
  for (const state of [refused, after(refused, { type: "close" }), after(out, { type: "close" }, { type: "end" })]) assert.deepEqual(textsLeft(state, new Set())?.fields, { class: "Rogue 3" });
});

test("the read of a page left, answered once the page's next screen stands, brings back no text discarded or gone over there (NEVER-OPUS-9)", async () => {
  for (const fails of [false, true]) {
    for (const newer of [null, "Rogue 4"]) {
      const server = new Server();
      server.own = true;
      const key = pageKey("c1", `brings-back-${fails}-${newer}`);
      const reads: NonNullable<Opts["reads"]> = [];
      const s = await opened(server, { key, reads });
      s.store.dispatch({ type: "type", key: "class", value: "Rogue 3" });
      server.type = "lore";
      s.store.dispatch({ type: "submit", key: "class" });
      await settled();
      closeStore(key, s.store);
      const next = await opened(server, { key });
      assert.deepEqual(strays(next.store.snapshot()), [["class", "Rogue 3"]]);
      next.store.dispatch(newer === null ? { type: "drop", key: "class" } : { type: "type", key: "class", value: newer });
      closeStore(key, next.store);
      await settled();
      reads[0]!(fails);
      await settled();
      const last = await opened(server, { key });
      assert.deepEqual([strays(last.store.snapshot()), typedUnsaved()], [newer === null ? [] : [["class", newer]], newer !== null], `${fails} ${newer}`);
      last.store.dispatch({ type: "drop", key: "class" });
      last.store.end();
    }
  }
});

test("a text whose answer was lost waits for no other screen once the read of the page left shows it stored, but a newer one does, and it stays if that read fails (NL-13)", async () => {
  for (const part of PARTS) {
    for (const [fails, newer] of [[false, false], [false, true], [true, false]] as const) {
      const net = { lost: true };
      const reads: NonNullable<Opts["reads"]> = [];
      const server = new Server();
      const before = server.stored[part];
      const key = pageKey("c1", `stored-late-${part}-${fails}-${newer}`);
      const s = await opened(server, { key, reads, lost: () => net.lost });
      s.type(part, "alive");
      s.save(part);
      await settled();
      net.lost = false;
      s.read();
      closeStore(key, s.store);
      await settled();
      assert.deepEqual([reads.length, typedLeft(key)?.fields], [1, { [keyOf(part)]: "alive" }]);
      const next = newer ? await opened(server, { key }) : null;
      next?.type(part, "missing");
      reads[0]!(fails);
      await settled();
      const left = newer ? "missing" : fails ? "alive" : undefined;
      assert.deepEqual([typedLeft(key)?.fields?.[keyOf(part)], typedUnsaved()], [left, left !== undefined], `${part} ${fails} ${newer}`);
      next?.drop(part);
      next?.store.end();
      if (left === undefined) {
        // Another DM puts back what stood before it, and the page opened again leaves theirs alone.
        server.wrote(part, before);
        const last = await opened(server, { key });
        assert.deepEqual([last.writes.length, server.stored[part]], [0, before]);
        last.store.end();
      }
      dropTyped(key);
    }
  }
});

test("a text the device records once its page was left is the device's alone from then on", async () => {
  for (const part of PARTS) {
    const server = new Server();
    const key = pageKey("c1", `records-late-${part}`);
    const s = await copied(server, undefined, { key, full: true });
    s.type(part, "alive");
    server.set[part] = party;
    closeStore(key, s.store);
    await settled();
    assert.deepEqual([s.store.snapshot().ended, typedUnsaved()], [true, true]);
    s.device.flush();
    assert.deepEqual([typedLeft(key), typedUnsaved()], [null, false]);
    s.stop();
  }
});

test("a text whose write finds its field gone stands in its line alone, and a value stored or a field emptied by then leaves none (SOL-10)", async () => {
  const status = keyOf("status");
  const server = new Server();
  const s = await opened(server);
  s.type("status", "alive");
  server.type = "lore";
  s.save("status");
  await settled();
  assert.deepEqual([strays(s.store.snapshot()), s.store.snapshot().notice, s.store.snapshot().server?.type], [[[status, "alive"]], null, "lore"]);
  s.drop("status");
  server.type = "character";
  s.read();
  await settled();
  s.type("status", "missing");
  s.save("status");
  await settled();
  assert.deepEqual([server.stored.status, s.store.snapshot().drafts[status]?.state], ["missing", "saved"]);
  s.store.dispatch({ type: "type", key: "class", value: "Rogue 3" });
  s.store.dispatch({ type: "type", key: "class", value: "" });
  server.type = "lore";
  s.read();
  await settled();
  assert.deepEqual([strays(s.store.snapshot()), textWaits(s.store.snapshot())], [[], false]);
  s.store.end();
});

test("a text whose field is back is saved, or asks again, and one its page's copy or its tab held is shown once as the page opens again, a page-wide one too (WYS-SOL-10)", async () => {
  const status = keyOf("status");
  for (const asks of [false, true]) {
    const server = new Server();
    const key = pageKey("c1", `back-${asks}`);
    const s = await copied(server, undefined, { key });
    s.type("status", "alive");
    server.type = "lore";
    s.read();
    await settled();
    assert.deepEqual(strays(s.store.snapshot()), [[status, "alive"]]);
    if (asks) server.set.status = party;
    server.type = "character";
    s.read();
    await settled();
    assert.deepEqual([server.stored.status, s.more("status"), s.text("status"), strays(s.store.snapshot())], asks ? ["dead", { kind: "party" }, "alive", []] : ["alive", null, "alive", []]);
    s.store.end();
  }
  for (const keeps of [false, true]) {
    const server = new Server();
    const key = pageKey("c1", `again-${keeps}`);
    const s = keeps ? await copied(server, undefined, { key }) : { ...(await opened(server, { key })), device: null };
    s.type("status", "alive");
    s.store.dispatch({ type: "type", key: "class", value: "Rogue 3" });
    server.type = "lore";
    s.read();
    await settled();
    const left = s.device?.held.drafts ?? null;
    closeStore(key, s.store);
    await settled();
    const next = keeps ? await copied(server, { props: null, drafts: left }, { key }) : { ...(await opened(server, { key })), device: null };
    const shown = [...strays(next.store.snapshot()), ...(next.device?.held.kept ?? []).map((field) => [field.key, field.value])];
    assert.deepEqual([shown, server.stored.status, server.plain], [[[status, "alive"], ["class", "Rogue 3"]], "dead", {}]);
    next.drop("status");
    next.store.dispatch({ type: "drop", key: "class" });
    assert.equal(typedUnsaved(), false);
    next.store.end();
  }
});

test("a text whose answer was lost is saved once the page is read with it, in a tab that keeps no copy (SAY-OPUS-12)", async () => {
  for (const part of [...PARTS, "class"] as const) {
    const net = { lost: true };
    const key = pageKey("c1", `lost-${part}`);
    const s = await opened(new Server(), { key, lost: () => net.lost });
    const [field, waits] = [part === "class" ? part : keyOf(part), () => textWaits(s.store.snapshot())];
    s.store.dispatch({ type: "type", key: field, value: "alive " });
    s.store.dispatch({ type: "submit", key: field });
    await settled();
    net.lost = false;
    assert.deepEqual([waits(), s.store.snapshot().drafts[field]?.error !== null, typedUnsaved()], [true, true, part !== "class"]);
    s.read();
    await settled();
    assert.deepEqual([waits(), s.store.snapshot().drafts[field]?.error, textOf(s.store.snapshot(), field), typedUnsaved(), s.writes.length], [false, null, "alive ", false, 1]);
    s.store.end();
  }
});

test("a field emptied, or a value taken away, whose answer was lost waits no more once the page is read without it (NL-03, NEVER-OPUS-2)", async () => {
  for (const field of ["class", keyOf("status")]) {
    const net = { lost: false };
    const s = await opened(new Server(), { key: pageKey("c1", `emptied-${field}`), lost: () => net.lost });
    s.store.dispatch({ type: "type", key: "class", value: "Rogue" });
    s.store.dispatch({ type: "submit", key: "class" });
    await settled();
    net.lost = true;
    s.store.dispatch({ type: "type", key: field, value: "" });
    s.store.dispatch({ type: "submit", key: field, clears: true });
    await settled();
    assert.deepEqual([s.writes.length, textWaits(s.store.snapshot())], [2, true]);
    if (field !== "class") s.server.wrote("status", "");
    s.read();
    await settled();
    assert.deepEqual([s.store.snapshot().drafts[field], textOf(s.store.snapshot(), field), textWaits(s.store.snapshot()), s.store.unsaved()], [undefined, "", false, false]);
    s.store.end();
  }
});

test("a text the device refused to keep, as when it is full, waits in the tab as its page is left, whether its save was refused or failed", async () => {
  for (const part of PARTS) {
    for (const online of [true, false]) {
      const server = new Server();
      const before = server.stored[part];
      const key = pageKey("c1", `full-${part}-${online}`);
      const s = await opened(server, { key, online: () => online });
      s.store.keepCopies(KEEPS);
      const { stop } = followProps(s.store, copy(true).hooks, { props: null, drafts: null });
      s.type(part, "alive");
      server.set[part] = party;
      closeStore(key, s.store);
      await settled();
      // As PageEditor lets the copy of a closed page go.
      s.store.keepCopies(null);
      stop();
      assert.deepEqual([server.stored[part], typedLeft(key)?.fields], [before, { [keyOf(part)]: "alive" }]);
      const next = await opened(server, { key });
      assert.deepEqual([next.text(part), next.more(part)], ["alive", { kind: "party" }]);
      next.drop(part);
      next.store.close();
      assert.equal(typedUnsaved(), false);
    }
  }
});

test("a refusal that comes late leaves the newer text the DM typed since, on the screen and on the page's next one (SOL-01)", async () => {
  for (const part of PARTS) {
    const server = new Server();
    const key = pageKey("c1", `late-${part}`);
    const held: Array<() => void> = [];
    const s = await opened(server, { key, held });
    s.type(part, "alive");
    s.save(part);
    await settled();
    server.set[part] = party;
    s.type(part, "missing");
    held.shift()!();
    await settled();
    assert.deepEqual([s.text(part), s.draft(part)?.state], ["missing", "typing"]);
    s.save(part);
    await settled();
    assert.deepEqual([s.text(part), s.more(part), s.writes.length], ["missing", { kind: "party" }, 1]);
    s.drop(part);
    // The same, with the page left and opened again before the refusal comes: the next screen waits for it, and asks.
    server.set[part] = dms;
    s.read();
    await settled();
    s.type(part, "alive");
    server.set[part] = party;
    s.save(part);
    await settled();
    closeStore(key, s.store);
    const next = await opened(server, { key });
    assert.equal(next.store.snapshot().view, "loading", "the page waits for its last screen's answer");
    held.shift()!();
    await settled();
    assert.deepEqual([next.text(part), next.more(part)], ["alive", { kind: "party" }]);
    next.drop(part);
    next.store.close();
    assert.equal(typedUnsaved(), false);
  }
});

test("a text whose save fails after its page was left is not lost: its copy keeps it to send, and with none this tab does (SOL-02)", async () => {
  for (const part of PARTS) {
    const server = new Server();
    const key = pageKey("c1", `lost-${part}`);
    const s = await opened(server, { key, online: () => false });
    s.type(part, "alive");
    closeStore(key, s.store);
    await settled();
    assert.deepEqual(typedLeft(key)?.fields, { [keyOf(part)]: "alive" });
    const next = await opened(server, { key });
    assert.deepEqual([server.stored[part], typedUnsaved(), next.asks(part)], ["alive", false, null], "it goes by itself as the page opens again");
    next.store.close();
    const other = new Server();
    const kept = await copied(other, { props: null, drafts: null }, { online: () => false });
    kept.type(part, "alive");
    closeStore(pageKey("c1", "p1"), kept.store);
    await settled();
    const left = { props: kept.device.held.props, drafts: kept.device.held.drafts };
    assert.deepEqual(part === "title" ? left.props?.title : left.props?.fields?.[keyOf(part)], "alive");
    assert.deepEqual([left.props?.saw, left.props?.base?.[keyOf(part)]?.[0], left.drafts], [{ [keyOf(part)]: DMS_ALONE }, other.stored[part], null]);
    await copied(other, left);
    assert.equal(other.stored[part], "alive");
  }
});

test("a page opened again while its last screen's save meets no answer reads itself and saves after 10 seconds, and neither that save nor its own goes over a newer text (SOL-03, SOL-08)", async () => {
  for (const part of PARTS) {
    const server = new Server();
    const key = pageKey("c1", `stuck-${part}`);
    const held: Array<() => void> = [];
    const timers: NonNullable<Opts["timers"]> = [];
    const s = await opened(server, { key, held });
    s.type(part, "alive");
    s.store.dispatch({ type: "type", key: "class", value: "Rogue 3" });
    closeStore(key, s.store);
    await settled();
    const next = await opened(server, { key, timers });
    assert.equal(next.store.snapshot().view, "loading");
    timers.find((t) => t.ms === CLOSE_BOUND_MS)!.run();
    await settled();
    assert.deepEqual([next.store.snapshot().view, next.text(part), next.asks(part), server.stored[part], typedUnsaved()], ["ready", "alive", null, "alive", false]);
    next.type(part, "missing");
    next.save(part);
    next.store.dispatch({ type: "choose", key: "class", value: "Rogue 4" });
    await settled();
    // That save comes through at last, and what stood behind it is older than what was typed since.
    held.shift()!();
    await settled();
    assert.deepEqual([server.stored[part], next.asks(part), typedUnsaved(), s.writes.length, held.length], ["missing", null, false, 1, 0]);
    // Another DM writes, and this screen has not read it.
    server.wrote(part, "retired");
    next.type(part, "gone");
    next.save(part);
    await settled();
    assert.deepEqual([server.stored[part], next.asks(part)?.stored, next.text(part)], ["retired", "retired", "gone"]);
    next.drop(part);
    next.store.close();
  }
});

test("a save that comes through once the page's next screen reads and writes takes nothing from it, and what it stored shows there", async () => {
  for (const [part, stays] of PARTS.flatMap((part) => [[part, true], [part, false]] as const)) {
    const server = new Server();
    const key = pageKey("c1", `late-end-${part}-${stays}`);
    const held: Array<() => void> = [];
    const timers: NonNullable<Opts["timers"]> = [];
    const s = await opened(server, { key, held });
    s.store.dispatch({ type: "choose", key: "class", value: "Rogue 3" });
    s.type(part, "alive");
    server.set[part] = party;
    closeStore(key, s.store);
    const next = await opened(server, { key, timers });
    timers.find((t) => t.ms === CLOSE_BOUND_MS)!.run();
    await settled();
    assert.deepEqual([next.more(part), textOf(next.store.snapshot(), "class")], [{ kind: "party" }, ""]);
    next.type(part, "missing");
    if (!stays) {
      next.drop(part);
      next.store.close();
    }
    while (held.length > 0) {
      held.shift()!();
      await settled();
    }
    assert.deepEqual([typedLeft(key)?.fields, textOf(next.store.snapshot(), "class")], stays ? [{ [keyOf(part)]: "missing" }, "Rogue 3"] : [undefined, ""]);
    next.drop(part);
    next.store.close();
    assert.equal(typedUnsaved(), false);
  }
});

test("a text saved behind a slow save never goes over what another DM wrote between the two, and asks, and the page has a write on its way until then (SAY-OPUS-6)", async () => {
  for (const part of PARTS) {
    const held: Array<() => void> = [];
    const s = await opened(new Server(), { held });
    const saving = () => writing(s.store.snapshot());
    s.read();
    assert.equal(saving(), false, "a read is none");
    await settled();
    s.type(part, "alive");
    s.save(part);
    await settled();
    assert.deepEqual([saving(), textWaits(s.store.snapshot())], [true, false]);
    s.type(part, "missing");
    s.save(part);
    held.shift()!();
    await settled();
    assert.deepEqual([s.server.stored[part], saving()], ["alive", true]);
    s.server.wrote(part, "retired");
    held.shift()!();
    await settled();
    assert.deepEqual([s.server.stored[part], s.asks(part)?.stored, s.text(part), saving()], ["retired", "retired", "missing", false]);
  }
});

test("two DMs are both asked before either's text goes over a newer value, each about the one stored by then, whether it waited or goes at once (D-261225-21)", async () => {
  for (const part of PARTS) {
    const server = new Server();
    const nets = [{ online: false }, { online: false }];
    const [ana, ben] = await Promise.all(nets.map((net) => copied(server, { props: null, drafts: null }, { online: () => net.online })));
    assert.ok(ana !== undefined && ben !== undefined);
    ana.type(part, "alive");
    ana.save(part);
    ben.type(part, "retired");
    ben.save(part);
    await settled();
    assert.deepEqual([textWaits(ana.store.snapshot()), textWaits(ben.store.snapshot())], [true, true]);
    // A third DM writes another while both are away. Nothing asks about a text that is still on its way.
    server.wrote(part, "missing");
    ana.read();
    await settled();
    assert.equal(ana.asks(part), null);
    for (const [i, dm] of [ana, ben].entries()) {
      nets[i]!.online = true;
      dm.store.resend();
    }
    await settled();
    const asked = { saw: DMS_ALONE, now: dms, more: null, stored: "missing", other: true };
    assert.deepEqual([server.stored[part], ana.asks(part), ben.asks(part)], ["missing", asked, asked]);
    assert.deepEqual([ana.text(part), ben.text(part)], ["alive", "retired"]);
    ana.yes(part);
    await settled();
    assert.equal(server.stored[part], "alive");
    // Ben said yes to going over "missing", which is no longer there.
    ben.yes(part);
    await settled();
    assert.deepEqual([server.stored[part], ben.asks(part)?.stored, ben.text(part)], ["alive", "alive", "retired"]);
    ben.yes(part);
    await settled();
    assert.equal(server.stored[part], "retired");
    // Ana types on a screen that has not read that, and saves at once: she is asked too.
    ana.type(part, "missing");
    ana.save(part);
    await settled();
    assert.deepEqual([server.stored[part], ana.asks(part)?.stored, ana.text(part)], ["retired", "retired", "missing"]);
    ana.yes(part);
    await settled();
    assert.equal(server.stored[part], "missing");
  }
});

test("a text saved as its page is left never goes over the value another DM wrote meanwhile, and asks as the page opens again (SOL-08)", async () => {
  for (const part of PARTS) {
    const server = new Server();
    const key = pageKey("c1", `over-${part}`);
    const s = await opened(server, { key });
    s.type(part, "alive");
    server.wrote(part, "missing");
    closeStore(key, s.store);
    await settled();
    assert.equal(server.stored[part], "missing");
    const next = await opened(server, { key });
    assert.deepEqual([next.text(part), next.asks(part)?.stored, next.asks(part)?.other], ["alive", "missing", true]);
    next.drop(part);
    next.store.close();
  }
});

test("a text typed while two of its screen's own are on their way names both, though the first one's answer comes before it goes (SAY-OPUS-9)", async () => {
  for (const part of PARTS) {
    for (const texts of [["one", "two", "three"], ["one", "two", "three", "four"]]) {
      const held: Array<() => void> = [];
      const s = await opened(new Server(), { held });
      // Each text is typed while the one before it is out and those before that are answered, and goes after the next answer.
      for (const [i, text] of texts.entries()) {
        s.type(part, text);
        await settled();
        if (i > 1) held.shift()!();
        await settled();
        s.save(part);
        await settled();
        assert.equal(held.length, 1, "one request at a time");
      }
      while (held.length > 0) {
        held.shift()!();
        await settled();
      }
      assert.deepEqual([s.server.refused, s.server.stored[part], s.text(part), s.asks(part)], [[], texts.at(-1), texts.at(-1), null]);
      assert.equal(textWaits(s.store.snapshot()), false);
    }
  }
});

test("a text waiting behind another of its screen's own goes over that one once it is stored, and asks where another DM put back what stood before it (NL-01)", async () => {
  for (const part of PARTS) {
    const held: Array<() => void> = [];
    const s = await opened(new Server(), { held });
    const stood = s.server.stored[part];
    for (const text of ["missing", "alive", "retired"]) {
      s.type(part, text);
      s.save(part);
    }
    await settled();
    held[0]!();
    await settled();
    s.server.wrote(part, stood);
    held[1]!();
    await settled();
    assert.deepEqual([s.server.refused, s.server.stored[part]], [["alive"], stood], part);
    held[2]!();
    await settled();
    assert.deepEqual([s.server.refused, s.server.stored[part], s.text(part), s.asks(part)?.stored], [["alive", "retired"], stood, "retired", stood], part);
  }
});

test("a text typed over a value the device sends again as the page opens goes without a question, and asks about that text once one of its own was stored since (SAY-OPUS-10)", async () => {
  for (const part of PARTS) {
    const s = await opened(new Server(), { kept: part === "title" ? { title: "alive" } : { fields: { [keyOf(part)]: "alive" } } });
    const stands = s.server.stored[part];
    s.type(part, "missing");
    // The tab's sender, before this screen has read it.
    s.server.wrote(part, "alive");
    s.save(part);
    await settled();
    assert.deepEqual([s.server.refused, s.server.stored[part], s.writes[0]?.base?.[part]], [[], "missing", [stands, "alive"]]);
    // Another DM puts it back.
    s.server.wrote(part, "alive");
    s.type(part, "retired");
    s.save(part);
    await settled();
    assert.deepEqual([s.server.stored[part], s.asks(part)?.stored, s.text(part)], ["alive", "alive", "retired"]);
  }
});

test("a text the device held as the page opened is asked about like any other once the page was read with it, or with another DM's, and one typed before that read still goes over it (NEVER-OPUS-1)", async () => {
  const held = (part: Part) => ({ kept: part === "title" ? { title: "alive" } : { fields: { [keyOf(part)]: "alive" } } });
  for (const part of PARTS) {
    for (const lands of [true, false]) {
      const s = await opened(new Server(), held(part));
      // Its save comes through, or another DM's came first and it never does.
      if (lands) s.server.wrote(part, "alive");
      s.read();
      await settled();
      s.server.wrote(part, "missing");
      s.read();
      await settled();
      s.type(part, "retired");
      s.server.wrote(part, "alive");
      s.save(part);
      await settled();
      assert.deepEqual([s.writes.at(-1)?.base?.[part], s.server.stored[part], s.asks(part)?.stored, s.text(part)], [["missing"], "alive", "alive", "retired"], `${part} ${lands}`);
    }
    const s = await opened(new Server(), held(part));
    const stands = s.server.stored[part];
    s.type(part, "missing");
    s.server.wrote(part, "alive");
    s.read();
    await settled();
    s.save(part);
    await settled();
    assert.deepEqual([s.writes[0]?.base?.[part], s.server.stored[part], s.asks(part)], [[stands, "alive"], "missing", null], part);
  }
});

test("a name the device held, which a title typed meanwhile goes over, is another DM's to one typed after that title was discarded, stored or refused (NL-07)", async () => {
  for (const ends of ["discarded", "stored", "refused"]) {
    const net = { online: true, lost: false };
    const s = await opened(new Server(), { kept: { title: "alive" }, online: () => net.online, lost: () => net.lost });
    s.type("title", "missing");
    s.server.wrote("title", "alive");
    s.read();
    await settled();
    if (ends === "discarded") s.drop("title");
    else {
      Object.assign(net, ends === "stored" ? { lost: true } : { online: false });
      s.save("title");
      await settled();
      Object.assign(net, { online: true, lost: false });
    }
    s.server.wrote("title", ends === "stored" ? "missing" : "retired");
    s.read();
    await settled();
    s.type("title", "gone");
    s.server.wrote("title", "alive");
    s.save("title");
    await settled();
    assert.deepEqual([s.server.stored.title, s.asks("title")?.stored, s.text("title")], ["alive", "alive", "gone"], ends);
  }
});

test("a DM alone on one screen is never asked, however fast they type and whatever becomes of the answers, and their last text is stored", async () => {
  const step = fc.record({ part: fc.constantFrom<Part>(...PARTS), do: fc.constantFrom("type", "type", "save", "save", "answer", "answer", "offline", "lost", "online", "read") });
  await fc.assert(
    // Long runs, since a text goes over another of its own only after two of it are on their way.
    fc.asyncProperty(fc.array(step, { minLength: 20, maxLength: 60, size: "max" }), fc.boolean(), async (steps, keeps) => {
      const net = { online: true, lost: false };
      const held: Array<() => void> = [];
      const s = await opened(new Server(), { online: () => net.online, lost: () => net.lost, held });
      if (keeps) s.store.keepCopies(KEEPS);
      let n = 0;
      const check = () => assert.deepEqual([PARTS.map(s.asks), s.server.refused], [[null, null], []]);
      for (const { part, do: what } of steps) {
        if (what === "type") s.type(part, `text ${++n}`);
        else if (what === "save") s.save(part);
        else if (what === "read") s.read();
        else if (what === "answer") held.shift()?.();
        else {
          net.online = what !== "offline";
          net.lost = what === "lost";
          if (what === "online") s.store.resend();
        }
        await settled();
        check();
      }
      Object.assign(net, { online: true, lost: false });
      // A text whose save failed for good on a page with no copy is sent again as it is typed again.
      const last = PARTS.map((part) => (s.draft(part) === undefined || s.draft(part)?.state === "saved" ? null : `${s.text(part)}!`));
      PARTS.forEach((part, i) => {
        if (last[i] === null) return;
        s.type(part, last[i]!);
        s.save(part);
      });
      s.store.resend();
      for (let i = 0; i < 60; i++) {
        held.shift()?.();
        await settled();
      }
      check();
      PARTS.forEach((part, i) => assert.equal(s.server.stored[part], last[i] ?? s.text(part)));
      assert.equal(s.store.unsaved(), false);
    }),
    { numRuns: 300 },
  );
});

test("a text typed over a value its own device stored since goes without a question, though it waited", async () => {
  for (const part of PARTS) {
    const net = { online: true };
    const s = await copied(new Server(), { props: null, drafts: null }, { online: () => net.online });
    s.type(part, "alive");
    s.save(part);
    await settled();
    net.online = false;
    s.type(part, "missing");
    s.save(part);
    await settled();
    s.type(part, "retired");
    s.save(part);
    net.online = true;
    s.store.resend();
    await settled();
    assert.deepEqual([s.server.stored[part], s.asks(part), s.store.unsaved()], ["retired", null, false]);
  }
});

test("an emptied value goes only on the DM's word, and one left empty, or whose write waited while another DM wrote, keeps what the page holds", async () => {
  const s = await opened();
  s.type("status", "");
  s.save("status");
  await settled();
  assert.deepEqual([s.writes.length, s.draft("status")?.state], [0, "typing"], "its own question stands first");
  s.store.dispatch({ type: "leave", key: keyOf("status") });
  assert.deepEqual([s.draft("status"), s.text("status")], [undefined, "dead"], "a field left empty keeps its value");
  s.type("status", "");
  s.store.dispatch({ type: "submit", key: keyOf("status"), clears: true });
  await settled();
  assert.deepEqual(s.writes, [{ trueValues: { status: null }, saw: { status: DMS_ALONE }, base: { status: ["dead"] } }]);
  const net = { online: false };
  const away = await copied(new Server(), { props: null, drafts: null }, { online: () => net.online });
  away.type("status", "");
  away.store.dispatch({ type: "submit", key: keyOf("status"), clears: true });
  await settled();
  away.server.wrote("status", "missing");
  net.online = true;
  away.store.resend();
  await settled();
  assert.deepEqual([away.server.stored.status, away.text("status"), away.asks("status"), away.store.unsaved()], ["missing", "missing", null, false]);
});

test("a refusal that names nothing its DM has not seen, or that the page's next read denies, ends in words, and nothing is sent again without end", async () => {
  for (const part of PARTS) {
    for (const [audience, more, sent] of [[dms, null, 1], [party, null, 2]] as const) {
      const s = await opened();
      const write = s.server.write.bind(s.server);
      s.server.write = () => {
        throw new ApiError(409, "audience_changed", null, { part, audience, value: s.server.stored[part] });
      };
      s.type(part, "alive");
      s.save(part);
      await settled();
      assert.deepEqual([s.writes.length, s.more(part), s.text(part), typeof s.draft(part)?.error], [sent, more, "alive", "string"]);
      // Tried again, it goes.
      s.server.write = write;
      s.type(part, "missing");
      s.save(part);
      await settled();
      assert.equal(s.server.stored[part], "missing");
    }
  }
});

test("a text left for the page's next screen is its sign-in's alone, and its page is listed once beside its copy", () => {
  const drafts = { fields: { [keyOf("status")]: "alive" }, typed: { [keyOf("status")]: { id: "a", at: 1 } } };
  const { own: _own, ...named } = NAMED;
  const listing = { ...named, stuck: null, kept: 0, asks: true };
  const copyOf = { ...listing, asks: false };
  assert.deepEqual(unsavedPages([], [listing]), [listing]);
  assert.deepEqual(unsavedPages([copyOf], [listing]), [listing], "a page of both is one page, which asks");
  assert.deepEqual(unsavedPages([copyOf], []), [copyOf]);
  const key = pageKey("c1", "p5");
  keepTyped(key, NAMED, drafts, true);
  assert.equal(typedUnsaved(), true);
  signedOut();
  assert.deepEqual([typedUnsaved(), typedLeft(key), typedLeft(pageKey("c1", "p5"))], [false, null, null]);
  // A write of the sign-in before that is answered late leaves nothing either.
  keepTyped(key, NAMED, drafts, true);
  assert.equal(typedUnsaved(), false);
  const now = pageKey("c1", "p5");
  keepTyped(now, NAMED, drafts, true);
  assert.equal(typedUnsaved(), true);
  dropTyped(now);
  assert.equal(typedUnsaved(), false);
});

test("texts this tab keeps of a campaign go once its read says the account is no DM there, but for the page-wide ones of its own pages, all of them once it is out, and a screen still closing brings none back (NL-04)", async () => {
  const [dms, own, other] = [pageKey("c1", "p1"), pageKey("c1", "p2"), pageKey("c2", "p3")];
  const left = () => [dms, own, other].map((key) => Object.keys(typedLeft(key)?.fields ?? {}));
  const texts = { fields: { [TITLE]: "Vesper", [keyOf("status")]: "alive", class: "Rogue" }, sawAlias: true };
  const keep = () => {
    keepTyped(dms, NAMED, texts, true);
    keepTyped(own, { ...NAMED, page: "p2", own: true }, texts, true);
    keepTyped(other, { ...NAMED, campaign: "c2", page: "p3" }, texts, true);
  };
  const all = Object.keys(texts.fields);
  typedAs("c1", "dm");
  keep();
  assert.deepEqual(left(), [all, all, all]);
  // A write on its way as its page is left, whose answer comes once the read said it.
  const held: Array<() => void> = [];
  const closing = await opened(new Server(), { key: pageKey("c1", "p4"), held });
  closing.type("status", "alive");
  closeStore(pageKey("c1", "p4"), closing.store);
  typedAs("c1", "player");
  assert.deepEqual(left(), [[], ["class"], all]);
  closing.server.wrote("status", "missing");
  held[0]!();
  await settled();
  assert.equal(typedLeft(pageKey("c1", "p4")), null);
  campaignTold("c1", null, campaignAsk());
  assert.deepEqual(left(), [[], [], all]);
  keep();
  assert.deepEqual(left(), [[], [], all]);
  // In again, and made a DM again.
  typedAs("c1", "dm");
  keep();
  assert.deepEqual(left(), [all, all, all]);
  for (const key of [dms, own, other]) dropTyped(key);
});

test("answers about a campaign change what this tab keeps in the order their requests began, whichever comes first, and none begun before it was left does (NL-09, NL-11)", () => {
  const key = pageKey("c9", "p1");
  const keep = () => keepTyped(key, { ...NAMED, campaign: "c9" }, { fields: { [TITLE]: "Vesper" }, sawAlias: true }, true);
  const [first, second, third, fourth] = [campaignAsk(), campaignAsk(), campaignAsk(), campaignAsk()];
  campaignTold("c9", "dm", second);
  keep();
  for (const older of ["player", null] as const) campaignTold("c9", older, first);
  assert.equal(typedUnsaved(), true);
  // Another campaign's answers have an order of their own.
  campaignTold("c8", null, fourth);
  // An address may write the campaign's ID in capitals (NEVER-OPUS-10).
  campaignTold("C9", "player", third);
  assert.equal(typedUnsaved(), false);
  campaignTold("c9", "dm", second);
  keep();
  assert.equal(typedUnsaved(), false);
  campaignTold("c9", "dm", fourth);
  keep();
  assert.equal(typedUnsaved(), true);
  const [leaves, reads] = [fenceNow(), campaignAsk()];
  campaignEnded("c9", leaves);
  campaignTold("c9", "dm", reads);
  keep();
  assert.equal(typedUnsaved(), false);
  // In again.
  campaignTold("c9", "dm", campaignAsk());
  keep();
  assert.equal(typedUnsaved(), true);
  dropTyped(key);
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
        [0, 1].map(async () => {
          const net = { online: true };
          const s = await opened(server, { online: () => net.online });
          s.store.keepCopies(KEEPS);
          return { ...s, net };
        }),
      );
      type Device = (typeof devices)[number];
      // Which parts the other device set for more people since each device's typing of it began, or that its screen had not read by then.
      const widened = [new Set<Part>(), new Set<Part>()];
      const dirty = (d: Device, p: Part) => !["saved", undefined].includes(d.draft(p)?.state);
      const check = () => {
        devices.forEach((d, i) => {
          for (const p of PARTS) {
            if (d.asks(p)?.other === true) assert.ok(newer[i]!.has(p), `device ${i} asks about ${p}, which nobody wrote on the other`);
            if (d.more(p) === null) continue;
            asked += 1;
            assert.ok(widened[i]!.has(p), `device ${i} asks about ${p}, which nobody shared on the other`);
          }
        });
      };
      // Whom each text was typed for: whom its device showed as the typing began, or whom the DM set it for there since.
      const typedFor = new Map<string, AudienceIds>();
      // Which device typed each text, and the parts the other one wrote since each device's typing began, or that its screen had not read by then.
      const typedOn = new Map<string, 0 | 1>();
      const newer = [new Set<Part>(), new Set<Part>()];
      server.stores = (p, text, base) => {
        assert.equal(widens(typedFor.get(text)!, idsOf(server.set[p])), false, `${text} went to more than it was typed for`);
        assert.ok(base?.includes(server.stored[p]), `${text} went over ${server.stored[p]}, which its device never showed`);
        newer[1 - typedOn.get(text)!]!.add(p);
      };
      let n = 0;
      for (const s of steps) {
        const d = devices[s.on]!;
        if (s.do === "type") {
          const shown = d.store.snapshot().server!.values!.parts.find((p) => p.part === s.part)!;
          const behind = !sameAudience(idsOf({ kind: shown.audience, readers: shown.readers }), idsOf(server.set[s.part]));
          if (!dirty(d, s.part) && !behind) widened[s.on]!.delete(s.part);
          if (!dirty(d, s.part) && d.text(s.part) === server.stored[s.part]) newer[s.on]!.delete(s.part);
          const text = s.part === "title" ? `Name ${++n}` : `value ${++n}`;
          typedOn.set(text, s.on);
          typedFor.set(text, dirty(d, s.part) ? typedFor.get(d.text(s.part))! : idsOf({ kind: shown.audience, readers: shown.readers }));
          d.type(s.part, text);
        } else if (s.do === "save") d.save(s.part);
        else if (s.do === "read") d.read();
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
            for (const p of PARTS) d.save(p);
            await settled();
            if (d.store.unsaved()) continue;
          }
          const now = d.store.snapshot().server!.values!.parts.find((p) => p.part === s.part)!;
          if (!sameAudience(idsOf({ kind: now.audience, readers: now.readers }), idsOf(server.set[s.part]))) continue;
          if (widens(idsOf(server.set[s.part]), idsOf(s.to))) widened[1 - s.on]!.add(s.part);
          server.set[s.part] = s.to;
          if (dirty(d, s.part)) typedFor.set(d.text(s.part), idsOf(s.to));
          d.store.dispatch({ type: "audience", item: itemOf(s.part), audience: s.to });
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
