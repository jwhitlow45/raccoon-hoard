import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import type { BodyJson } from "#shared/editor/check.ts";
import type { LinkMap, Page, PageProperties, PropertiesInput } from "#shared/pages.ts";
import { OTHER_NAMES, type PageType } from "#shared/pageTypes.ts";
import { ApiError } from "./api.ts";
import { initialPage, nextToSend, reducePage, requestOf, TITLE, type Outcome, type PageState, type Request } from "./pageState.ts";

/*
 * The page a screen keeps pairs its labels with its body's mention texts
 * and its pages fields' entry texts (docs/design/m4-audiences.md, section
 * 5.11, M4C3-OPUS-13, M4C3-OPUS-14, M4C3-ASTRA-14, B3-FABLE-26,
 * M4C3-SOL-07). The body drawn without the editor copies each mention's
 * text, and the panel each entry's, so a text from before a hide would
 * give a hidden name. The reducer is driven by random steps: the DM's title, Other
 * names, alias, a copy's properties, **Change type** and body saves, with
 * the editor's mention texts any name, an item's reveal or hide, whose
 * answer sets no page, reads, audience and cover changes, the archive,
 * the device's copy kept or let go, and another DM's hides between any
 * two. Each request is answered with the labels the server
 * stores then, without them, or refused in any of the ways a route
 * refuses. The fake server writes each label into the body and the pages
 * fields a read or a properties write answers, as the real one does: a
 * page-wide Factions, and a Location only the DMs read beside its
 * page-wide one, which a hide rewrites without a revision, so a body
 * save's answer brings labels its fields do not hold. Another DM also
 * takes entries away between any two steps, which deletes their rows and
 * moves no revision either, and two Factions entries' rows hold no label,
 * as the schema allows, one whose page is readable and one in the trash
 * (M4C3-ASTRA-15).
 *
 * Named invariants, LABELED checked after every step and the rest after
 * every answer:
 * - LABELED: every mention in the page's body, a secret's included, and
 *   every entry of its pages fields, in `fields` and in `values.fields`,
 *   whose handle the page's labels name holds that label as its text.
 * - GONE: once the page takes an answer that brings labels, no entry of
 *   its pages fields names a row the server took away.
 * - KEPT: a body save's answer takes away no entry whose row the server
 *   holds, other than one whose row holds no label and whose page the map
 *   leaves out, which no answer can tell from a row taken away.
 * - READ AGAIN: a body save's answer that takes an entry away leaves a
 *   read of the page waiting.
 * - NO LOOP: no other answer that sets the page leaves more reads waiting
 *   than before it, so a row with no label never reads the page without
 *   end.
 */

const PAGE = "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b";
const OTHER = "9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const NAMES = ["Mira Vell", "The Harbormaster", "Ash", "Bree", "The Quiet One"] as const;
const HANDLES = ["a", "b", "c"] as const;
/** The page-wide Factions' entries' handles, one a page in the trash, then the Location's only the DMs read and its page-wide one's. */
const ENTRIES = ["d", "e", "f", "g"] as const;
/** Two more Factions entries, whose rows hold no label, so no hide rewrites them: one's page is readable and the other's in the trash. */
const UNLABELED = ["h", "x"] as const;
/** Every entry another DM may take away. */
const REMOVABLE = [...ENTRIES, ...UNLABELED];
/** The handles whose mentions name the page itself, whose labels its alias and Other names rewrite. */
const SELF = new Set<string>(["a", "c"]);
const FACTION = "0b1c2d3e-4f5a-4b6c-9d7e-8f9a0b1c2d3e";
const PLACE = "1c2d3e4f-5a6b-4c7d-8e8f-9a0b1c2d3e4f";
const LINKS: LinkMap = {
  a: { pageId: PAGE, title: "Mira Vell", type: "person", status: null, part: "body", cover: null },
  b: { pageId: OTHER, title: "Bree", type: "person", status: null, part: "body", cover: null },
  d: { pageId: FACTION, title: "The Tide Wardens", type: "faction", status: null, part: "factions", cover: null },
  f: { pageId: PLACE, title: "Saltmere", type: "place", status: null, part: "location", cover: null },
  g: { pageId: PLACE, title: "Saltmere", type: "place", status: null, part: "location", cover: null },
  h: { pageId: FACTION, title: "The Tide Wardens", type: "faction", status: null, part: "factions", cover: null },
} as unknown as LinkMap;

type Text = (handle: string, at: number) => string;

/** Three bodies, each with mentions in its public text and in a secret, nested as lists and headings nest them. */
function docOf(shape: number, text: Text): BodyJson {
  const mention = (handle: string, at: number) => ({ type: "pageMention", attrs: { link: handle, text: text(handle, at) } });
  const secret = (...content: unknown[]) => ({ type: "secret", attrs: { id: "s" }, content: [{ type: "paragraph", content }] });
  const doc =
    shape === 0
      ? [{ type: "paragraph", content: [mention("a", 0), { type: "text", text: " and " }, mention("b", 1)] }, secret(mention("c", 2), mention("a", 3))]
      : shape === 1
        ? [{ type: "heading", attrs: { level: 2 }, content: [mention("b", 0)] }, { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [mention("c", 1)] }] }] }, secret(mention("b", 2))]
        : [{ type: "paragraph", content: [mention("a", 0)] }];
  return { type: "doc", content: doc } as unknown as BodyJson;
}

/** Every entry of the pages fields in `fields`, as its handle and text. */
function entries(fields: Readonly<Record<string, unknown>> | undefined): Array<{ handle: unknown; text: unknown }> {
  return Object.values(fields ?? {}).flatMap((value) => (Array.isArray(value) ? value.filter((e): e is { link: unknown; text: unknown } => typeof e === "object" && e !== null).map((e) => ({ handle: e.link, text: e.text })) : []));
}

/** Every mention in `doc`, as its handle and text. */
function mentions(doc: unknown, out: Array<{ handle: unknown; text: unknown }> = []): Array<{ handle: unknown; text: unknown }> {
  if (typeof doc !== "object" || doc === null) return out;
  const node = doc as { type?: unknown; attrs?: { link?: unknown; text?: unknown }; content?: unknown };
  if (node.type === "pageMention") out.push({ handle: node.attrs?.link, text: node.attrs?.text });
  if (Array.isArray(node.content)) for (const child of node.content) mentions(child, out);
  return out;
}

type Server = { labels: Record<string, string>; gone: Set<string>; shape: number; rev: number; title: string; names: string[]; type: PageType; archived: boolean };

/** The link map, without the rows taken away. */
function linksOf(server: Server): LinkMap {
  return Object.fromEntries(Object.entries(LINKS).filter(([handle]) => !server.gone.has(handle)));
}

function pageOf(server: Server): Page {
  // The server writes each label into every field and value only the DMs read that holds its handle too.
  const entries = (...handles: string[]) => handles.filter((h) => !server.gone.has(h)).map((handle) => ({ link: handle, text: server.labels[handle] ?? `typed ${handle}` }));
  const [factions, narrow, wide] = [entries("d", "e", "h", "x"), entries("f"), entries("g")];
  // A DM reads the Location only the DMs read here, and the page-wide one in `values`, or the page-wide one here once
  // the other's last entry went with its value. A list with no entry is no field.
  const location = narrow.length > 0 ? narrow : wide;
  return {
    id: PAGE,
    type: server.type,
    title: server.title,
    audience: { kind: "dms", readers: [] },
    fields: { ...(server.names.length === 0 ? {} : { [OTHER_NAMES]: [...server.names] }), ...(factions.length === 0 ? {} : { factions }), ...(location.length === 0 ? {} : { location }) },
    values: { alias: null, fields: narrow.length > 0 && wide.length > 0 ? { location: wide } : {}, parts: narrow.length > 0 ? [{ part: "location", audience: "dms", readers: [], valueAt: "1766620800.000001" }] : [], linkedFrom: 0 },
    // The server writes each label into every body and secret that holds its handle.
    body: docOf(server.shape, (handle, at) => server.labels[handle] ?? `typed ${at}`),
    bodyRev: server.rev,
    links: linksOf(server),
    updatedAt: "",
    canEdit: !server.archived,
    trashed: false,
    trash: null,
    images: [],
    cover: null,
    secrets: [],
    // Labels go to a writer alone.
    ...(server.archived ? {} : { labels: { ...server.labels } }),
  };
}

function propertiesOf(server: Server): PageProperties {
  const { id, type, title, fields, updatedAt, values } = pageOf(server);
  return { id, type, title, fields, updatedAt, ...(values === undefined ? {} : { values }) };
}

type Step =
  | { kind: "hide"; handle: number; name: number }
  | { kind: "hideEntry"; handle: number; name: number }
  | { kind: "removeEntry"; handle: number }
  | { kind: "title"; name: number }
  | { kind: "addName"; name: number }
  | { kind: "removeName" }
  | { kind: "alias"; name: number | null }
  | { kind: "props"; name: number; names: boolean }
  | { kind: "retype" }
  | { kind: "reveal" }
  | { kind: "save"; shape: number; texts: number[] }
  | { kind: "read" }
  | { kind: "audience" }
  | { kind: "cover" }
  | { kind: "archive"; on: boolean }
  | { kind: "keep"; on: boolean }
  | { kind: "resend" }
  | { kind: "send" }
  | { kind: "answer"; how: "labels" | "bare" | "network" | "failed" | "names_changed" | "alias_changed" | "not_found" | "session_changed" };

const name = fc.integer({ min: 0, max: NAMES.length - 1 });
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("hide" as const), handle: fc.integer({ min: 0, max: HANDLES.length - 1 }), name }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("hideEntry" as const), handle: fc.integer({ min: 0, max: ENTRIES.length - 1 }), name }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("removeEntry" as const), handle: fc.integer({ min: 0, max: REMOVABLE.length - 1 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("title" as const), name }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("addName" as const), name }) },
  { weight: 1, arbitrary: fc.constant({ kind: "removeName" as const }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("alias" as const), name: fc.option(name, { nil: null }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("props" as const), name, names: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ kind: "retype" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "reveal" as const }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("save" as const), shape: fc.integer({ min: 0, max: 2 }), texts: fc.array(name, { minLength: 4, maxLength: 4 }) }) },
  { weight: 2, arbitrary: fc.constant({ kind: "read" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "audience" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "cover" as const }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("archive" as const), on: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("keep" as const), on: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ kind: "resend" as const }) },
  { weight: 6, arbitrary: fc.constant({ kind: "send" as const }) },
  {
    weight: 8,
    arbitrary: fc.record({
      kind: fc.constant("answer" as const),
      how: fc.oneof(
        { weight: 12, arbitrary: fc.constant("labels" as const) },
        { weight: 2, arbitrary: fc.constant("bare" as const) },
        { weight: 2, arbitrary: fc.constant("network" as const) },
        { weight: 1, arbitrary: fc.constant("failed" as const) },
        { weight: 1, arbitrary: fc.constant("names_changed" as const) },
        { weight: 1, arbitrary: fc.constant("alias_changed" as const) },
        { weight: 1, arbitrary: fc.constant("not_found" as const) },
        { weight: 1, arbitrary: fc.constant("session_changed" as const) },
      ),
    }),
  },
);

/** The kinds of request whose answer brought labels some mention text of the page lacked, so a generator that never reaches one fails the test. */
const reached = new Set<string>();
/** The same for the entries of the pages fields the page keeps. */
const reachedEntries = new Set<string>();
/** Where a body save's answer took an entry away: from `fields`, from `values.fields`, and one whose row holds no label. */
const reachedGone = new Set<string>();

/** The outcome the fake server answers `request` with, the server changed as the request asks. */
function served(server: Server, request: Request, how: "labels" | "bare", shapes: ReadonlyMap<string, number>): Outcome {
  if (request.kind === "read") return { page: pageOf(server) };
  if (request.kind === "body") {
    server.rev += 1;
    server.shape = shapes.get(request.req.saveId) ?? server.shape;
    const labels = how === "labels" ? { labels: { ...server.labels } } : {};
    return { bodySaved: { body: request.req.doc, bodyRev: server.rev }, links: linksOf(server), ...labels };
  }
  // The audience route answers the item's audience alone, which the reducer sets nowhere.
  if (request.kind === "reveal") return { revealed: true };
  if (request.kind === "retype") server.type = request.to;
  else {
    const body: PropertiesInput = request.body;
    if (typeof body.title === "string") server.title = body.title;
    // An alias, or a name taken off the page-wide list, sets each label of a link to the page to its page-wide title.
    const removed = body.otherNames === undefined ? [] : server.names.filter((n) => !body.otherNames!.includes(n));
    if (Array.isArray(body.otherNames)) server.names = [...body.otherNames];
    if (body.alias !== undefined || removed.length > 0) {
      const wide = typeof body.alias === "string" ? body.alias : server.title;
      for (const handle of SELF) if (body.alias !== undefined || removed.includes(server.labels[handle] ?? "")) server.labels[handle] = wide;
    }
  }
  return { properties: propertiesOf(server), links: linksOf(server), ...(how === "labels" ? { labels: { ...server.labels } } : {}) };
}

function refusal(server: Server, how: Exclude<Extract<Step, { kind: "answer" }>["how"], "labels" | "bare">): ApiError {
  switch (how) {
    case "network":
      return new ApiError(0, "network", null);
    case "failed":
      return new ApiError(500, undefined, null);
    case "names_changed":
      return new ApiError(409, "names_changed", null, { names: [...server.names] });
    case "alias_changed":
      return new ApiError(409, "alias_changed", null);
    case "not_found":
      return new ApiError(404, "not_found", null);
    case "session_changed":
      return new ApiError(409, "session_changed", null);
  }
}

function labeledHolds(state: PageState, where: string): void {
  const page = state.server;
  if (page === null || page.labels === undefined) return;
  for (const [what, held] of [
    ["mention", mentions(page.body)],
    ["entry", entries(page.fields)],
    ["page-wide entry", entries(page.values?.fields)],
  ] as const) {
    for (const { handle, text } of held) {
      if (typeof handle !== "string" || !Object.hasOwn(page.labels, handle)) continue;
      assert.equal(text, page.labels[handle], `LABELED: ${what} ${handle} ${where}`);
    }
  }
}

/** Whether `outcome` brings labels that some mention text of the page it lands on lacks. */
function differs(state: PageState, outcome: Outcome): boolean {
  if (!("labels" in outcome) || outcome.labels === undefined || state.server === null) return false;
  const labels = outcome.labels;
  const body = "bodySaved" in outcome ? outcome.bodySaved.body : state.server.body;
  return mentions(body).some(({ handle, text }) => typeof handle === "string" && Object.hasOwn(labels, handle) && labels[handle] !== text);
}

/** Whether `outcome` brings labels that some entry of the pages fields the page then keeps lacks, as a body save's does after a hide. */
function entriesDiffer(state: PageState, outcome: Outcome): boolean {
  if (!("labels" in outcome) || outcome.labels === undefined || state.server === null) return false;
  const labels = outcome.labels;
  const kept = "properties" in outcome ? outcome.properties : state.server;
  return [...entries(kept.fields), ...entries(kept.values?.fields)].some(({ handle, text }) => typeof handle === "string" && Object.hasOwn(labels, handle) && labels[handle] !== text);
}

/** Each pages field entry's handle the page keeps, as `where` it is held. */
function heldEntries(state: PageState): Array<{ where: string; handle: string }> {
  const page = state.server;
  if (page === null) return [];
  return [...entries(page.fields).map((e) => ({ where: "fields", handle: String(e.handle) })), ...entries(page.values?.fields).map((e) => ({ where: "values.fields", handle: String(e.handle) }))];
}

/** How many reads wait in the queue, apart from a field's check. */
function readsWaiting(state: PageState): number {
  return state.queue.filter((op) => op.kind === "read" && op.check === undefined).length;
}

/** GONE, KEPT, READ AGAIN and NO LOOP, for the answer `outcome` that took `before` to `after`. */
function goneHolds(server: Server, before: PageState, after: PageState, outcome: Outcome, where: string): void {
  const labels = "page" in outcome ? outcome.page.labels : "error" in outcome || "revealed" in outcome ? undefined : outcome.labels;
  // Taken: every answer that sets the page keeps its labels' object.
  if (labels !== undefined && after.server !== null && after.server.labels === labels) {
    for (const { handle } of heldEntries(after)) assert.ok(!server.gone.has(handle), `GONE: entry ${handle} ${where}`);
  }
  if ("error" in outcome) return;
  if ("bodySaved" in outcome) {
    const kept = new Set(heldEntries(after).map((e) => `${e.where} ${e.handle}`));
    const dropped = heldEntries(before).filter((e) => !kept.has(`${e.where} ${e.handle}`));
    for (const { handle } of dropped) assert.ok(server.gone.has(handle) || handle === "x", `KEPT: entry ${handle} ${where}`);
    if (dropped.length > 0) assert.ok(readsWaiting(after) > 0, `READ AGAIN ${where}`);
    for (const { where: at, handle } of dropped) reachedGone.add(handle === "x" ? "unlabeled" : at);
  } else {
    assert.ok(readsWaiting(after) <= readsWaiting(before), `NO LOOP ${where}`);
  }
}

function run(steps: readonly Step[]): void {
  const server: Server = { labels: { a: "Mira Vell", b: "Bree", d: "The Tide Wardens", e: "The Quiet One", f: "Saltmere", g: "Saltmere" }, gone: new Set(), shape: 0, rev: 1, title: "Mira Vell", names: [], type: "person", archived: false };
  let state = reducePage(initialPage({ role: "dm", archived: false }), { type: "sending", id: 1 });
  state = reducePage(state, { type: "answer", id: 1, outcome: { page: pageOf(server) } });
  const requests = new Map<number, Request>();
  /** Each body save's shape, by its save's ID, which the server stores. */
  const shapes = new Map<string, number>();
  let asks = 0;
  for (const [i, s] of steps.entries()) {
    switch (s.kind) {
      case "hide":
        // Another DM's hide rewrites the label in the stored body as it goes.
        server.labels[HANDLES[s.handle]!] = NAMES[s.name]!;
        break;
      case "hideEntry":
        // And in the stored fields, with no revision of the body. A hide rewrites only a label a row holds.
        if (!server.gone.has(ENTRIES[s.handle]!)) server.labels[ENTRIES[s.handle]!] = NAMES[s.name]!;
        break;
      case "removeEntry":
        // Another DM's write takes an entry out of its field, which deletes its row and its label, again with no revision.
        server.gone.add(REMOVABLE[s.handle]!);
        delete server.labels[REMOVABLE[s.handle]!];
        break;
      case "title":
        state = reducePage(reducePage(state, { type: "type", key: TITLE, value: NAMES[s.name]! }), { type: "submit", key: TITLE });
        break;
      case "addName":
        state = reducePage(reducePage(reducePage(state, { type: "openName" }), { type: "typeName", value: NAMES[s.name]! }), { type: "submitName" });
        break;
      case "removeName": {
        const shown = state.names ?? (state.server === null ? [] : ((state.server.fields[OTHER_NAMES] as string[] | undefined) ?? []));
        if (shown[0] !== undefined) state = reducePage(state, { type: "removeName", name: shown[0] });
        break;
      }
      case "alias":
        state = reducePage(state, { type: "sendValues", body: { alias: s.name === null ? null : NAMES[s.name]! }, ask: ++asks });
        break;
      case "props":
        state = reducePage(state, { type: "sendProps", input: { title: NAMES[s.name]! }, ask: ++asks, names: s.names });
        break;
      case "retype":
        // Both types hold Location and Factions, so the fields stay.
        state = reducePage(state, { type: "changeType", to: server.type === "person" ? "character" : "person" });
        break;
      case "reveal":
        state = reducePage(state, { type: "sendReveal", ask: ++asks });
        break;
      case "save": {
        // The editor's document holds whatever texts it last had, a name from before a hide among them.
        const saveId = `save ${i}`;
        shapes.set(saveId, s.shape);
        const doc = docOf(s.shape, (_handle, at) => NAMES[s.texts[at] ?? 0]!);
        state = reducePage(state, { type: "saveBody", req: { baseRev: server.rev, saveId, doc, newLinks: {} }, ask: ++asks });
        break;
      }
      case "read":
        state = reducePage(state, { type: "read" });
        break;
      case "audience":
        state = reducePage(state, { type: "audience", audience: { kind: "dms", readers: [] } });
        break;
      case "cover":
        state = reducePage(state, { type: "cover", cover: null, updatedAt: `${i}` });
        break;
      case "archive":
        server.archived = s.on;
        state = reducePage(state, { type: "membership", role: "dm", archived: s.on });
        break;
      case "keep":
        state = reducePage(state, { type: "keep", on: s.on });
        break;
      case "resend":
        state = reducePage(state, { type: "resend" });
        break;
      case "send": {
        if (state.sent.length > 0) break;
        const op = nextToSend(state);
        if (op === null) break;
        const request = requestOf(state, op);
        if (request === null) {
          state = reducePage(state, { type: "skip", id: op.id });
          break;
        }
        requests.set(op.id, request);
        state = reducePage(state, { type: "sending", id: op.id });
        break;
      }
      case "answer": {
        const op = state.sent[0];
        const request = op === undefined ? undefined : requests.get(op.id);
        if (op === undefined || request === undefined) break;
        let outcome: Outcome;
        if (s.how === "labels" || s.how === "bare") {
          // An archived campaign's page takes no write.
          outcome = server.archived && request.kind !== "read" ? { error: new ApiError(409, "campaign_archived", null) } : served(server, request, s.how, shapes);
        } else {
          outcome = { error: refusal(server, s.how) };
        }
        if (differs(state, outcome)) reached.add(op.kind);
        if (entriesDiffer(state, outcome)) reachedEntries.add(op.kind);
        const before = state;
        state = reducePage(state, { type: "answer", id: op.id, outcome });
        goneHolds(server, before, state, outcome, `after step ${i}, answer ${s.how}`);
        break;
      }
    }
    labeledHolds(state, `after step ${i}, ${s.kind}${s.kind === "answer" ? ` ${s.how}` : ""}`);
  }
}

test("every answer, of any kind, leaves each mention of the page's body and each entry of its pages fields holding the label the page's labels give it, a secret's and a value's only the DMs read too, so neither the body drawn without the editor nor the panel copies a name from before a hide, and an entry another DM took away goes once the page takes labels, with a read after a body save's, while no answer reads the page without end (M4C3-ASTRA-14, B3-FABLE-26, M4C3-SOL-07, M4C3-ASTRA-15)", () => {
  holds(
    fc.property(fc.array(step, { minLength: 10, maxLength: 60, size: "max" }), (steps) => run(steps)),
    400,
  );
  // A read's body holds its labels already, so only the writes are counted.
  for (const kind of ["set", "names", "props", "values", "type", "body"]) assert.ok(reached.has(kind), `no answer to a ${kind} request brought new labels`);
  // A properties answer brings the fields with their labels, so only a body save's leaves the entries kept behind them.
  assert.ok(reachedEntries.has("body"), "no answer to a body save brought labels the fields kept lacked");
  for (const where of ["fields", "values.fields", "unlabeled"]) assert.ok(reachedGone.has(where), `no body save's answer took an entry away from ${where}`);
});
