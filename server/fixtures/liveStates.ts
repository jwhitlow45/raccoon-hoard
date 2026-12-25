import * as Y from "yjs";
import { BODY_FRAGMENT } from "../pages/secrets.ts";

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
  if (msg.t === "update") return ((msg.secrets as { add?: SecretDoc[] }).add ?? []).map((s) => ({ doc: s.id, d: s }));
  if (msg.t === "reset") return [{ doc: msg.doc as string, d: { history: msg.history as string, sv: "", state: msg.state as string } }];
  return [];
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
  if (msg.t === "update") for (const a of Object.values((msg.secrets as { anchors?: Record<string, string> }).anchors ?? {})) add(a);
  return out;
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
 * equal: each history by the order it first appears in the stream, each
 * state by its content, each state vector by its clocks without their
 * clients, and each anchor by the index it resolves to in the page's body,
 * as the stream last gave it. No anchor comes beside a body with no
 * state (STORED-DOCS-OPUS-11), so a secret sent with none compares with
 * none, and an anchor whose body the stream holds no state of stays as
 * sent.
 */
export function comparableStream(messages: readonly Message[]): unknown[] {
  const labels = new Map<string, string>();
  const label = (h: string | null) => {
    if (h === null) return null;
    let l = labels.get(h);
    if (l === undefined) labels.set(h, (l = `history ${labels.size + 1}`));
    return l;
  };
  const bodies = new Map<string, Y.Doc>();
  const clocks = (sv: string | undefined) => (sv === undefined ? undefined : [...Y.decodeStateVector(Buffer.from(sv, "base64")).values()].sort((x, y) => x - y));
  const anchorIn = (page: string, anchor: string | undefined) => {
    if (anchor === undefined) return undefined;
    const body = bodies.get(page);
    if (!body) return anchor;
    const at = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(Buffer.from(anchor, "base64")), body);
    return at === null ? "unresolved" : `index ${at.index}`;
  };
  const doc = (d: Doc) => {
    const out: Record<string, unknown> = { history: label(d.history), sv: clocks(d.sv), state: d.state === null ? null : contentOf(d.state) };
    if (d.storedSv !== undefined) out.storedSv = clocks(d.storedSv);
    if (d.diff) out.diff = true;
    return out;
  };
  const keepBody = (page: string, state: string | null) => {
    bodies.get(page)?.destroy();
    if (state === null) bodies.delete(page);
    else bodies.set(page, decoded(state));
  };
  const out = messages.map((m) => {
    const page = m.page as string;
    if (m.t === "opened") {
      const body = m.body as Doc;
      keepBody(page, body.state);
      return { ...m, body: doc(body), secrets: (m.secrets as SecretDoc[]).map((s) => ({ id: s.id, anchor: anchorIn(page, s.anchor), ...doc(s) })) };
    }
    if (m.t === "update") {
      const secrets = m.secrets as { add?: SecretDoc[]; anchors?: Record<string, string> };
      return {
        ...m,
        secrets: {
          ...secrets,
          ...(secrets.add ? { add: secrets.add.map((s) => ({ id: s.id, anchor: anchorIn(page, s.anchor), ...doc(s) })) } : {}),
          ...(secrets.anchors ? { anchors: Object.fromEntries(Object.entries(secrets.anchors).map(([id, a]) => [id, anchorIn(page, a)])) } : {}),
        },
      };
    }
    if (m.t === "reset") {
      if (m.doc === "body") keepBody(page, m.state as string);
      return { ...m, history: label(m.history as string), state: contentOf(m.state as string) };
    }
    return m;
  });
  for (const body of bodies.values()) body.destroy();
  return out;
}
