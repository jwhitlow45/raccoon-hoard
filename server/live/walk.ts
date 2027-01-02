import * as Y from "yjs";
import { BODY_MAX_DEPTH } from "#shared/editor/check.ts";
import { MENTION_TEXT_MAX, TABLE_MAX_COLUMNS } from "#shared/editor/extensions.ts";
import { LINK_MAX } from "#shared/editor/links.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { IMAGE_ALT_MAX } from "#shared/pages.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { type ApplyClock, clocked, lookAtClock } from "./conflicts.ts";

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
 * A text stands only in an element whose schema node holds inline content.
 * y-prosemirror converts an empty one anywhere else to nothing, so the
 * document would hold a child its JSON lacks, and every later reading that
 * finds a block by its place among its parent's children, the corrections'
 * writer and the lines a copy's edit took, would miss by one or fail. No
 * honest editor writes one: y-prosemirror makes a text for text nodes alone.
 *
 * The walk also bounds how deep types nest, at the body's 20 levels
 * (`BODY_MAX_DEPTH`), deleted ones included. Anything deeper fails
 * `checkBody()` anyway, and y-prosemirror converts, and Yjs deletes and
 * collects, a type's children by recursion, so a deeper chain would reach
 * them first.
 *
 * Each attribute's and mark's value is held to what the schema itself
 * holds there, its kind and its length, before the conversion reads it
 * (EDIT-OPUS-27, ruling 78). The conversion copies a mark's value into
 * every text under it, so one long value written once in an edit grew,
 * in the JSON after it, by the number of texts: an href of 250,000
 * letters over 3,600 texts, 326 KB of update, made JSON past the heap. A
 * value outside the schema's own bound fails `checkBody()` anyway, and no
 * honest tab writes one, since each value it writes comes from a node of
 * its own editor that its own check passed.
 */

/** Any shared type. Yjs types each by its event, so only `any` holds the fragment and the types under it in one map. */
type AnyType = Y.AbstractType<any>;

/** Each schema node an element may name, with the attributes it may hold: every node but the document, text and a secret. */
const ELEMENTS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries(editorSchema.nodes)
    .filter(([name]) => name !== "doc" && name !== "text" && name !== "secret")
    .map(([name, type]) => [name, new Set(Object.keys(type.spec.attrs ?? {}))]),
);

/** The schema nodes whose element may hold a text: those with inline content, which no leaf has. */
const HOLDS_TEXT: ReadonlySet<string> = new Set(Object.entries(editorSchema.nodes).flatMap(([name, type]) => (type.inlineContent ? [name] : [])));

/**
 * Each schema mark, with the attributes it may hold, by the key a text's
 * format takes. Every mark excludes itself, so y-prosemirror writes each
 * under its bare name, and its hashed key for a mark that may overlap
 * itself, the name, `--` and 8 characters, names no mark here.
 */
const MARKS: ReadonlyMap<string, ReadonlySet<string>> = new Map(Object.entries(editorSchema.marks).map(([name, type]) => [name, new Set(Object.keys(type.spec.attrs ?? {}))]));

/**
 * What each attribute of the schema's nodes and marks may hold, by its
 * key, which no two of them use for values of different kinds: a string
 * of at most so many UTF-16 units, a number, a boolean, or a cell's
 * column widths. A bound the schema counts in code points is doubled
 * here, since a code point takes two units at most. A handle is a UUID of
 * 36 characters. Null passes for every key. A key the map lacks holds
 * nothing, and a test holds the map to every attribute of the schema.
 */
export const ATTR_VALUES: ReadonlyMap<string, number | "number" | "boolean" | "widths"> = new Map<string, number | "number" | "boolean" | "widths">([
  ["href", LINK_MAX],
  ["link", 36],
  ["asset", 36],
  ["text", 2 * MENTION_TEXT_MAX],
  ["alt", 2 * IMAGE_ALT_MAX],
  ["level", "number"],
  ["start", "number"],
  ["checked", "boolean"],
  ["colspan", "number"],
  ["rowspan", "number"],
  ["colwidth", "widths"],
]);

function isNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Whether a value fits its attribute's key in `ATTR_VALUES`: null, or a
 * scalar of the key's kind and length. The one list is a cell's column
 * widths, at most a table's columns, each a number. JSON holds no other
 * number than a finite one.
 */
function isAttrValue(key: string, value: unknown): boolean {
  if (value === null) return true;
  const kind = ATTR_VALUES.get(key);
  if (typeof kind === "number") return typeof value === "string" && value.length <= kind;
  if (kind === "number") return isNumber(value);
  if (kind === "boolean") return typeof value === "boolean";
  return kind === "widths" && Array.isArray(value) && value.length <= TABLE_MAX_COLUMNS && value.every(isNumber);
}

/** A format's value: null, which ends the mark, or a plain object of the mark's attributes, each value fitting its key. */
function isMarkValue(mark: ReadonlySet<string>, value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.entries(value).every(([key, attr]) => mark.has(key) && isAttrValue(key, attr));
}

/**
 * Whether every struct of a document passes the walk: the root holds the
 * fragment alone, the fragment a list of elements, an element a list of
 * elements, with texts too where its schema node holds inline content, and
 * map entries keyed by its schema node's attributes with values that fit
 * them, a text strings and formats of the schema's marks, and each element
 * names a schema node other than the document, text and a secret. A `GC` struct passes anywhere. A `Skip`, which no
 * store should hold, does not. It runs on `clock`, as an apply does, and
 * looks at it for each struct (ruling 77), so it throws `ApplyPastClock`
 * once the clock is spent.
 */
export function walkPasses(ydoc: Y.Doc, clock: ApplyClock | number | null): boolean {
  if (ydoc.share.size !== 1) return false;
  const fragment = ydoc.share.get(BODY_FRAGMENT);
  if (!(fragment instanceof Y.XmlFragment) || fragment.constructor !== Y.XmlFragment) return false;
  const depths = new Map<AnyType, number>([[fragment, 0]]);
  return clocked(clock, () => {
    for (const structs of ydoc.store.clients.values()) {
      for (const struct of structs) {
        lookAtClock();
        if (struct instanceof Y.GC) continue;
        if (!(struct instanceof Y.Item) || !itemPasses(struct, fragment, depths) || !inOwnList(ydoc, struct, struct.origin) || !inOwnList(ydoc, struct, struct.rightOrigin)) return false;
      }
    }
    return true;
  });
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
    const key = item.parentSub;
    return content instanceof Y.ContentAny && (item.deleted || content.arr.length === 1) && content.arr.every((value) => isAttrValue(key, value));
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
  } else if (type.constructor !== Y.XmlText || parent === fragment || !HOLDS_TEXT.has((parent as Y.XmlElement).nodeName)) return false;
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
 *
 * It runs on the edit's `clock`, which it looks at once the anchor is
 * resolved. Yjs's resolve walks the fragment's top-level items, where the
 * clock never looks, so one anchor's walk passes it unseen.
 */
export function checkAnchor(body: Y.Doc, bytes: Uint8Array, clock: ApplyClock | number | null): CheckedAnchor | "ahead" | null {
  return clocked(clock, () => {
    const checked = anchorIn(body, bytes);
    // Outside the resolve's own catch, which would take the clock's throw for a bad anchor.
    lookAtClock();
    return checked;
  });
}

function anchorIn(body: Y.Doc, bytes: Uint8Array): CheckedAnchor | "ahead" | null {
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
