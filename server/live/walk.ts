import * as Y from "yjs";
import { BODY_MAX_DEPTH } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";

/*
 * The structure walk of an edit's scratch (docs/design/m5-coediting.md,
 * section 5.5 step 3 and Appendix L step 4, D-261222-134): an allowlist of
 * what each type may hold, over every struct of the scratch, deleted ones
 * included, since a deleted item keeps its key and its parent. The
 * conversion to ProseMirror reads only what the schema knows and leaves
 * the rest in the document, so without the walk an edit could store and
 * relay a root, an attribute or a mark no check ever reads.
 *
 * An item whose origin or right origin stands in another list than its own
 * is refused too: Yjs takes the parent from the origin and links the item
 * beside the right origin, so the two lists cross, and the room and its
 * open tabs then show the page otherwise than a tab that opens it later
 * (EDIT-OPUS-9).
 *
 * The walk also bounds how deep types nest, at the body's 20 levels
 * (`BODY_MAX_DEPTH`), deleted ones included. Anything deeper fails
 * `checkBody()` anyway, and y-prosemirror converts, and Yjs deletes and
 * collects, a type's children by recursion, so a deeper chain would reach
 * them first.
 */

/** Any shared type. Yjs types each by its event, so only `any` holds the fragment and the types under it in one map. */
type AnyType = Y.AbstractType<any>;

/** Each schema node an element may name, with the attributes it may hold: every node but the document, text and a secret. */
const ELEMENTS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries(editorSchema.nodes)
    .filter(([name]) => name !== "doc" && name !== "text" && name !== "secret")
    .map(([name, type]) => [name, new Set(Object.keys(type.spec.attrs ?? {}))]),
);

/**
 * Each schema mark, with the attributes it may hold, by the key a text's
 * format takes. Every mark excludes itself, so y-prosemirror writes each
 * under its bare name, and its hashed key for a mark that may overlap
 * itself, the name, `--` and 8 characters, names no mark here.
 */
const MARKS: ReadonlyMap<string, ReadonlySet<string>> = new Map(Object.entries(editorSchema.marks).map(([name, type]) => [name, new Set(Object.keys(type.spec.attrs ?? {}))]));

/** A plain value an attribute holds: null, a string, a finite number or a boolean. JSON holds no other number. */
function isScalar(value: unknown): boolean {
  return value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

/** An attribute's value: a scalar or an array of them, as a column's widths are. */
function isPlainValue(value: unknown): boolean {
  return isScalar(value) || (Array.isArray(value) && value.every(isScalar));
}

/** A format's value: null, which ends the mark, or an object of the mark's attributes with plain values. */
function isMarkValue(mark: ReadonlySet<string>, value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.entries(value).every(([key, attr]) => mark.has(key) && isPlainValue(attr));
}

/**
 * Whether every struct of a document passes the walk: the root holds the
 * fragment alone, the fragment and each element a list of elements and
 * texts, an element map entries keyed by its schema node's attributes
 * with plain values, a text strings and formats of the schema's marks,
 * and each element names a schema node other than the document, text and
 * a secret. A `GC` struct passes anywhere. A `Skip`, which no store
 * should hold, does not.
 */
export function walkPasses(ydoc: Y.Doc): boolean {
  if (ydoc.share.size !== 1) return false;
  const fragment = ydoc.share.get(BODY_FRAGMENT);
  if (!(fragment instanceof Y.XmlFragment) || fragment.constructor !== Y.XmlFragment) return false;
  const depths = new Map<AnyType, number>([[fragment, 0]]);
  for (const structs of ydoc.store.clients.values()) {
    for (const struct of structs) {
      if (struct instanceof Y.GC) continue;
      if (!(struct instanceof Y.Item) || !itemPasses(struct, fragment, depths) || !inOwnList(ydoc, struct, struct.origin) || !inOwnList(ydoc, struct, struct.rightOrigin)) return false;
    }
  }
  return true;
}

/**
 * Whether an origin names nothing, or an item of the same parent and key.
 * A GC passes: Yjs makes an item beside one a GC itself, and a store
 * collects the items of a deleted type into one.
 */
function inOwnList(ydoc: Y.Doc, item: Y.Item, id: Y.ID | null): boolean {
  if (id === null) return true;
  const other = Y.getItem(ydoc.store, id);
  return !(other instanceof Y.Item) || (other.parent === item.parent && other.parentSub === item.parentSub);
}

function itemPasses(item: Y.Item, fragment: Y.XmlFragment, depths: Map<AnyType, number>): boolean {
  const parent = item.parent;
  if (!(parent instanceof Y.AbstractType) || depthOf(parent, fragment, depths) === null) return false;
  const content = item.content;
  if (item.parentSub !== null) {
    if (parent.constructor !== Y.XmlElement) return false;
    if (ELEMENTS.get((parent as Y.XmlElement).nodeName)?.has(item.parentSub) !== true) return false;
    if (content instanceof Y.ContentDeleted) return true;
    // An attribute's values set one after another merge into one item once deleted, as a scratch keeps them, and only a live one is read.
    return content instanceof Y.ContentAny && (item.deleted || content.arr.length === 1) && content.arr.every(isPlainValue);
  }
  if (parent.constructor === Y.XmlText) {
    if (content instanceof Y.ContentDeleted || content instanceof Y.ContentString) return true;
    if (!(content instanceof Y.ContentFormat)) return false;
    const mark = MARKS.get(content.key);
    return mark !== undefined && isMarkValue(mark, content.value);
  }
  if (parent !== fragment && parent.constructor !== Y.XmlElement) return false;
  if (content instanceof Y.ContentDeleted) return true;
  if (!(content instanceof Y.ContentType)) return false;
  const type = content.type;
  if (type.constructor === Y.XmlElement) {
    if (!ELEMENTS.has((type as Y.XmlElement).nodeName)) return false;
  } else if (type.constructor !== Y.XmlText) return false;
  const depth = depthOf(type, fragment, depths);
  return depth !== null && depth <= BODY_MAX_DEPTH;
}

/**
 * How deep a type sits under the fragment, the fragment at 0, or null for
 * one outside it, found by its parents in a loop and kept for each type
 * on the way, so a long chain is followed once.
 */
function depthOf(type: AnyType, fragment: Y.XmlFragment, depths: Map<AnyType, number>): number | null {
  const path: Array<AnyType> = [];
  let at: AnyType = type;
  let known = depths.get(at);
  while (known === undefined) {
    const item = at._item;
    if (item === null || !(item.parent instanceof Y.AbstractType)) return null;
    path.push(at);
    at = item.parent;
    known = depths.get(at);
  }
  for (let i = path.length - 1; i >= 0; i--) depths.set(path[i]!, ++known);
  return known;
}

/** An anchor that passed: its bytes as the server encodes them again, and the top-level index it resolves to. */
export type CheckedAnchor = { anchor: Uint8Array; at: number };

/**
 * An anchor checked against a body (Appendix L step 4): it decodes as a
 * relative position, is encoded again, and resolves to a top-level index
 * of the body's fragment, else null. A position that names a root by
 * name names the fragment's, since resolving another would make that
 * root in the body. One that stands beside an item past the body's state
 * for its client is `"ahead"`, which the room answers as it does structs
 * waiting on others: an edit it answered `busy` can hold that item, and
 * the tab sends both again as copies' edits, the body first.
 */
export function checkAnchor(body: Y.Doc, bytes: Uint8Array): CheckedAnchor | "ahead" | null {
  const fragment = body.getXmlFragment(BODY_FRAGMENT);
  try {
    // A copy of its own, so the decoder never reads the pooled buffer a base64 anchor is a view of, whatever the lib0
    // under Yjs checks: 0.2.120 checks each read against the view's length (EDIT-FABLE-14).
    const position = Y.decodeRelativePosition(Uint8Array.from(bytes));
    if (position.tname !== null && position.tname !== BODY_FRAGMENT) return null;
    // Bytes that decode can still name nothing, which the encoder throws for.
    const anchor = Y.encodeRelativePosition(position);
    const at = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(anchor), body);
    if (at !== null) return at.type === fragment ? { anchor, at: at.index } : null;
    // A position inside a type the body lacks is inside a block whenever that type comes, so only an item can wait.
    const item = position.type === null ? position.item : null;
    return item !== null && item.clock >= Y.getState(body.store, item.client) ? "ahead" : null;
  } catch {
    return null;
  }
}
