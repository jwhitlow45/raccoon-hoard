import * as Y from "yjs";
import { yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import { editorSchema } from "#shared/editor/schema.ts";
import { heldStructs } from "../live/scratch.ts";
import { BODY_FRAGMENT, DRAWN_CLIENT_MIN, drawClient } from "../pages/secrets.ts";

/**
 * What tests read of the documents a live message carries
 * (docs/design/m5-coediting.md, section 5.3, Appendix A): `opened`'s body
 * and secrets, `update`'s added secrets and moved anchors, and `reset`.
 */

type Message = Readonly<Record<string, unknown>>;
type Doc = { history: string | null; sv: string; storedSv?: string; state: string | null; diff?: true };
type SecretDoc = Doc & { id: string; anchor?: string };

/** The documents a message carries, `body` or a secret's ID, as sent. */
export function docsOf(msg: Message): Array<{ doc: string; d: Doc }> {
  if (msg.t === "opened") return [{ doc: "body", d: msg.body as Doc }, ...(msg.secrets as SecretDoc[]).map((s) => ({ doc: s.id, d: s }))];
  if (msg.t === "update") return ((msg.secrets as { add?: SecretDoc[] } | undefined)?.add ?? []).map((s) => ({ doc: s.id, d: s }));
  if (msg.t === "reset") return [{ doc: msg.doc as string, d: { history: msg.history as string, sv: "", state: msg.state as string } }];
  return [];
}

/** The updates a relay carries, each of a document the page holds, which decode as a state does. */
function relayedOf(msg: Message): Array<{ doc: string; update: string }> {
  return msg.t === "update" ? ((msg.parts as Array<{ doc: string; update: string }> | undefined) ?? []) : [];
}

/**
 * Every byte string a message carries, decoded from base64: each
 * document's state and state vectors and each anchor. A canary searched
 * in these is searched in what Yjs keeps, deleted text and old names
 * included, never in a document decoded from them.
 */
export function bytesOf(msg: Message): Buffer[] {
  const out: Buffer[] = [];
  const add = (b64: string | null | undefined) => {
    if (typeof b64 === "string" && b64.length > 0) out.push(Buffer.from(b64, "base64"));
  };
  for (const { d } of docsOf(msg)) {
    add(d.state);
    add(d.sv);
    add(d.storedSv);
    add((d as Partial<SecretDoc>).anchor);
  }
  if (msg.t === "update") for (const a of Object.values((msg.secrets as { anchors?: Record<string, string> } | undefined)?.anchors ?? {})) add(a);
  for (const part of relayedOf(msg)) add(part.update);
  for (const sv of storedVectors(msg)) add(sv);
  return out;
}

/** The state vectors a `stored` carries, one for each document it names. */
function storedVectors(msg: Message): string[] {
  return msg.t === "stored" ? Object.values(msg.docs as Record<string, { sv: string }>).map((d) => d.sv) : [];
}

/** Whether any byte string a message carries holds `canary`, as UTF-8, the way Yjs writes every string. */
export function bytesHold(msg: Message, canary: string): boolean {
  const needle = Buffer.from(canary, "utf8");
  return bytesOf(msg).some((b) => b.includes(needle));
}

/** A state's document, decoded. */
export function decoded(state: string): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Buffer.from(state, "base64"));
  return doc;
}

/** A state's document as the editor's JSON, read through the editor's schema, to compare with the JSON it should hold. */
export function jsonOf(state: string): unknown {
  const doc = decoded(state);
  try {
    return yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment(BODY_FRAGMENT), editorSchema).toJSON();
  } finally {
    doc.destroy();
  }
}

/** A JSON document as the editor's schema writes it, adjacent text joined, to compare with `jsonOf()`. */
export function editorJson(json: unknown): unknown {
  return editorSchema.nodeFromJSON(json).toJSON();
}

/** A state's text as XML, the same for one content whatever client or history built it. */
export function contentOf(state: string): string {
  const doc = decoded(state);
  const xml = doc.getXmlFragment(BODY_FRAGMENT).toString();
  doc.destroy();
  return xml;
}

/**
 * A stream of messages with each document's random parts replaced by what
 * they stand for, so two servers that built the same content compare
 * equal, and nothing else: each history by the order it first appears in
 * the stream, and each client a build drew (`DRAWN_CLIENT_MIN` and up) by
 * the order it first appears, while any other client keeps its number,
 * since it came from no draw. Each state is compared by its structs, kind,
 * client, clock, length, origins, parent and content, and its delete set,
 * each state vector by its clients and clocks, and each anchor by its
 * parts and the index it resolves to in the page's body, as the stream
 * last gave it: the whole state of an `opened` or a `reset`, with each
 * `diff` of the same history applied to it, as the tab applies it
 * (ROOMS-ASTRA-06). Then each message's size in bytes, which every drawn
 * client's five bytes keep equal (ROOMS-FABLE-6). No anchor comes beside
 * a body with no state (STORED-DOCS-OPUS-11), so a secret sent with none
 * compares with none, and an anchor whose body the stream holds no state
 * of resolves to nothing.
 */
export function comparableStream(messages: readonly Message[]): unknown[] {
  const labels = new Map<string, string>();
  const label = (h: string | null) => {
    if (h === null) return null;
    let l = labels.get(h);
    if (l === undefined) labels.set(h, (l = `history ${labels.size + 1}`));
    return l;
  };
  const clients = new Map<number, string>();
  const client = (n: number) => {
    if (n < DRAWN_CLIENT_MIN) return `fixed ${n}`;
    let l = clients.get(n);
    if (l === undefined) clients.set(n, (l = `client ${clients.size + 1}`));
    return l;
  };
  const id = (x: Y.ID | null) => (x === null ? null : [client(x.client), x.clock]);
  const vector = (sv: string | undefined) => (sv === undefined ? undefined : [...Y.decodeStateVector(Buffer.from(sv, "base64"))].map(([c, clock]) => [client(c), clock]));
  const structs = (state: string) => {
    const { structs: all, ds } = Y.decodeUpdate(Buffer.from(state, "base64"));
    return {
      structs: all.map((x) => {
        const head = { client: client(x.id.client), clock: x.id.clock, length: x.length };
        if (!(x instanceof Y.Item)) return { kind: x instanceof Y.GC ? "gc" : "skip", ...head };
        const parent = x.parent === null ? null : typeof x.parent === "string" ? x.parent : x.parent instanceof Y.ID ? id(x.parent) : "type";
        return { kind: "item", ...head, origin: id(x.origin), rightOrigin: id(x.rightOrigin), parent, parentSub: x.parentSub, content: contentOfItem(x.content) };
      }),
      deleted: [...ds.clients].map(([c, items]) => [client(c), items.map((d) => [d.clock, d.len])]),
    };
  };
  const bodies = new Map<string, { history: string | null; doc: Y.Doc }>();
  const anchorIn = (page: string, anchor: string | undefined) => {
    if (anchor === undefined) return undefined;
    const pos = Y.decodeRelativePosition(Buffer.from(anchor, "base64"));
    const parts = { type: id(pos.type), tname: pos.tname, item: id(pos.item), assoc: pos.assoc };
    const body = bodies.get(page);
    if (!body) return { ...parts, at: null };
    const at = Y.createAbsolutePositionFromRelativePosition(pos, body.doc);
    return { ...parts, at: at === null ? "unresolved" : at.index };
  };
  const doc = (d: Doc) => {
    const out: Record<string, unknown> = { history: label(d.history), sv: vector(d.sv), state: d.state === null ? null : structs(d.state) };
    if (d.storedSv !== undefined) out.storedSv = vector(d.storedSv);
    if (d.diff) out.diff = true;
    return out;
  };
  const keepBody = (page: string, d: { history: string | null; state: string | null; diff?: boolean }) => {
    const held = bodies.get(page);
    if (d.diff && d.state !== null && held && held.history === d.history) {
      Y.applyUpdate(held.doc, Buffer.from(d.state, "base64"));
      return;
    }
    held?.doc.destroy();
    if (d.state === null) bodies.delete(page);
    else bodies.set(page, { history: d.history, doc: decoded(d.state) });
  };
  const out = messages.map((m) => {
    const page = m.page as string;
    const bytes = Buffer.byteLength(JSON.stringify(m));
    if (m.t === "opened") {
      const body = m.body as Doc;
      keepBody(page, body);
      return { ...m, bytes, body: doc(body), secrets: (m.secrets as SecretDoc[]).map((s) => ({ id: s.id, anchor: anchorIn(page, s.anchor), ...doc(s) })) };
    }
    if (m.t === "update") {
      // A relay's parts carry its edit's structs, which name the build's clients, and the body's change moves the anchors after it.
      const parts = m.parts as Array<{ doc: string; update: string }> | undefined;
      const held = bodies.get(page);
      for (const part of parts ?? []) if (part.doc === "body" && held) Y.applyUpdate(held.doc, Buffer.from(part.update, "base64"));
      const secrets = m.secrets as { add?: SecretDoc[]; anchors?: Record<string, string> } | undefined;
      return {
        ...m,
        bytes,
        ...(parts ? { parts: parts.map((part) => ({ doc: part.doc, update: structs(part.update) })) } : {}),
        ...(secrets
          ? {
              secrets: {
                ...secrets,
                ...(secrets.add ? { add: secrets.add.map((s) => ({ id: s.id, anchor: anchorIn(page, s.anchor), ...doc(s) })) } : {}),
                ...(secrets.anchors ? { anchors: Object.fromEntries(Object.entries(secrets.anchors).map(([id, a]) => [id, anchorIn(page, a)])) } : {}),
              },
            }
          : {}),
      };
    }
    if (m.t === "reset") {
      if (m.doc === "body") keepBody(page, { history: m.history as string, state: m.state as string });
      return { ...m, bytes, history: label(m.history as string), state: structs(m.state as string) };
    }
    if (m.t === "stored") {
      // A state vector is encoded by client number, which each build draws at random, so its entries compare by label.
      const docs = m.docs as Record<string, { sv: string; n?: number }>;
      return { ...m, bytes, docs: Object.fromEntries(Object.entries(docs).map(([doc, d]) => [doc, { ...d, sv: vector(d.sv)!.sort((x, y) => String(x[0]).localeCompare(String(y[0]))) }])) };
    }
    return { ...m, bytes };
  });
  for (const body of bodies.values()) body.doc.destroy();
  return out;
}

/** An item's content as a test compares it: its kind and what it holds, a type by its kind and name. */
function contentOfItem(content: Y.Item["content"]): unknown {
  if (content instanceof Y.ContentString) return { string: content.str };
  if (content instanceof Y.ContentFormat) return { format: content.key, value: content.value };
  if (content instanceof Y.ContentDeleted) return { deleted: content.len };
  if (content instanceof Y.ContentType) return { type: content.type.constructor.name, name: content.type instanceof Y.XmlElement ? content.type.nodeName : null };
  if (content instanceof Y.ContentEmbed) return { embed: content.embed };
  if (content instanceof Y.ContentAny) return { any: content.arr };
  return { other: content.constructor.name };
}

/**
 * What a tab holds of a page's documents after `messages`, as `have` names it: each document's history and state
 * vector, from each `opened`, `update` and `reset` of the page, and none for a document it holds no state of.
 */
export function haveOf(messages: readonly Message[], page: string): Array<[string, { history: string; sv: string }]> {
  const held = new Map<string, { history: string; sv: string }>();
  for (const m of messages) {
    if (m.page !== page) continue;
    if (m.t === "update") for (const id of (m.secrets as { remove?: string[] } | undefined)?.remove ?? []) held.delete(id);
    // A relay moves the document's state vector by what it carries, which follows what the tab held.
    for (const part of relayedOf(m)) {
      const had = held.get(part.doc);
      if (had === undefined) continue;
      const sv = Y.decodeStateVector(Buffer.from(had.sv, "base64"));
      for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVectorFromUpdate(Buffer.from(part.update, "base64")))) sv.set(client, Math.max(sv.get(client) ?? 0, clock));
      held.set(part.doc, { history: had.history, sv: Buffer.from(Y.encodeStateVector(sv)).toString("base64") });
    }
    for (const { doc, d } of docsOf(m)) {
      if (d.history === null || d.state === null) {
        held.delete(doc);
        continue;
      }
      const sv = m.t === "reset" ? Buffer.from(Y.encodeStateVectorFromUpdate(Buffer.from(d.state, "base64"))).toString("base64") : d.sv;
      held.set(doc, { history: d.history, sv });
    }
  }
  return [...held];
}

/**
 * Every client number a message carries, in each state's structs and delete set, each state vector and each anchor,
 * each of which a test holds to be one its rooms' draw gave out (`recordedDraw()`), so a number that came from data,
 * even one from `DRAWN_CLIENT_MIN` up, shows (ROOMS-FABLE-14).
 */
export function clientsOf(msg: Message): number[] {
  const out: number[] = [];
  for (const { d } of docsOf(msg)) {
    if (d.state !== null) {
      const { structs, ds } = Y.decodeUpdate(Buffer.from(d.state, "base64"));
      for (const x of structs) out.push(x.id.client);
      out.push(...ds.clients.keys());
    }
    for (const sv of [d.sv, d.storedSv]) if (sv) out.push(...Y.decodeStateVector(Buffer.from(sv, "base64")).keys());
  }
  for (const sv of storedVectors(msg)) out.push(...Y.decodeStateVector(Buffer.from(sv, "base64")).keys());
  for (const part of relayedOf(msg)) {
    const { structs, ds } = Y.decodeUpdate(Buffer.from(part.update, "base64"));
    for (const x of structs) out.push(x.id.client);
    out.push(...ds.clients.keys());
  }
  const anchors = [...docsOf(msg).map(({ d }) => (d as Partial<SecretDoc>).anchor), ...(msg.t === "update" ? Object.values((msg.secrets as { anchors?: Record<string, string> } | undefined)?.anchors ?? {}) : [])];
  for (const a of anchors) {
    if (a === undefined) continue;
    const pos = Y.decodeRelativePosition(Buffer.from(a, "base64"));
    for (const x of [pos.type, pos.item]) if (x !== null) out.push(x.client);
  }
  return out;
}

/** A draw of each build's client for the rooms, `live.rooms.draw`, that records every number it gives out. */
export function recordedDraw(): { draw: () => number; drawn: ReadonlySet<number> } {
  const drawn = new Set<number>();
  return {
    draw: () => {
      const n = drawClient();
      drawn.add(n);
      return n;
    },
    drawn,
  };
}

/**
 * Writes structs into `ydoc` until it holds more than `to`: two other clients taking turns, each inserting a letter in
 * its first text and deleting it, as edits no store took yet leave a history, while its JSON stays as it was.
 */
export function grow(ydoc: Y.Doc, to: number): void {
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
  const text = (other.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText;
  for (let i = 0; heldStructs(ydoc) <= to; i++) {
    other.clientID = 100 + (i % 2);
    text.insert(i % 3, "a");
    text.delete(i % 3, 1);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other, Y.encodeStateVector(ydoc)));
  }
  other.destroy();
}
