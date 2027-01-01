import { Extension } from "@tiptap/core";
import { isHistoryTransaction } from "@tiptap/pm/history";
import { Fragment, Slice, type Node as ProseMirrorNode, type Schema } from "@tiptap/pm/model";
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Mapping, ReplaceAroundStep } from "@tiptap/pm/transform";
import { SECRETS_MAX } from "#shared/editor/check.ts";
import { EDITOR_WORDS } from "../lib/editorWords.ts";
import { SECRET_WORDS } from "../lib/secretWords.ts";
import { MAKES_PLACE } from "./composing.ts";
import { isEmptyLine } from "./content.ts";
import { renewSharedHandles, type HandleTargets, type Renewed } from "./sharedHandles.ts";
import { ofRefusedWord } from "./typeOver.ts";

/*
 * Secrets in a DM's editor (docs/design/m4-audiences.md, section 5.9,
 * D-261206-18, D-261206-20, D-261206-31, D-261206-41): the steps that make
 * one, **Add a secret**, `/secret` and **Make secret**, the one that
 * deletes one, **Delete secret**, its **Undo**, and the rule that keeps
 * every other step from taking a secret away.
 *
 * A secret is deleted only by **Delete secret**, whose step names it, and
 * the save that follows names it in `deleted` (client/lib/secretDeletes.ts).
 * Any other step that would remove a secret's ID from the document does not
 * happen: typing over a selection that holds one, a cut, a join. A step
 * that would hold one ID twice does not happen either, as a drag that
 * copies a secret, since the server keeps one secret for each ID. A step
 * that leaves one link handle in two secrets goes, and the later secrets'
 * copies take handles of their own (client/editor/sharedHandles.ts).
 *
 * Nor does a step happen that takes text over a secret's edge or away from
 * both sides of one, as a deletion from a line before a secret into one in
 * it (D-261225-55). What is left of both lines would be one line, so words
 * of the secret would stand in the page's own text, or the page's in the
 * secret.
 *
 * None of these steps goes into the undo history. An undo of **Add a
 * secret** or **Make secret** would take a secret away, and an undo of
 * **Delete secret** would bring the old ID back, which a save that already
 * named it in `deleted` has deleted. So Ctrl+Z never adds, wraps or
 * removes a secret: **Delete secret** has its own **Undo**, which brings
 * the secret back under a new ID, only you, and the history maps the steps
 * it keeps through these.
 *
 * An older step in the history can still hold a secret **Delete secret**
 * took since, as the redo of a paste one of whose blocks was made a
 * secret, or the undo of a drag that moved one. Such a secret comes back
 * as its own **Undo** brings it back: a new secret, only you, under a new
 * ID with new handles (`renewReturnedSecrets()`), and the line that offers
 * that **Undo** goes, since it would bring a second copy (B2-FABLE-10).
 *
 * An older step in the history can still hold a secret made since, as a
 * paste whose blocks one of was then made a secret, and its undo, mapped
 * through the wrap, would take the secret away with the rest. Refused, the
 * history would try that step again at every press and stop there for
 * good. So an undo or a redo may take a secret away only to have it put
 * back at once where it stood (`keepUndoneSecrets()`): the press undoes the
 * rest of its step and moves past it, every press moves the history, and the
 * steps before it stay undoable.
 */

/** The meta a **Delete secret** step carries: the IDs of the secrets it deletes. */
export const DELETES_SECRET = "hoardDeletesSecret";

/**
 * The meta a transaction applied only to see what it would leave carries,
 * as a paste's check does (client/editor/plugins.ts, `fits()`): the rule
 * says nothing of a step it refuses there, and the paste says why itself
 * (B2-FABLE-11).
 */
export const CHECKING = "hoardChecking";

/** The secrets' IDs at a document's top level, in order. */
export function secretsIn(doc: ProseMirrorNode): string[] {
  const ids: string[] = [];
  doc.forEach((node) => {
    if (node.type.name === "secret") ids.push(String(node.attrs.id));
  });
  return ids;
}

/** The secret a place stands in, or null in the page's own text. */
function secretAt(doc: ProseMirrorNode, pos: number): string | null {
  const $pos = doc.resolve(pos);
  return $pos.depth > 0 && $pos.node(1).type.name === "secret" ? String($pos.node(1).attrs.id) : null;
}

/** Whether two places stand on different sides of a secret's edge. */
export const edgeBetween = (doc: ProseMirrorNode, one: number, other: number): boolean => secretAt(doc, one) !== secretAt(doc, other);

/** Whether what is selected starts on one side of a secret's edge and ends on the other. */
export const isAcross = (doc: ProseMirrorNode, { from, to }: Selection): boolean => edgeBetween(doc, from, to);

/** The sides the texts, pictures and other leaves of a range stand on: each secret, and null for the page's own text. */
function sidesIn(doc: ProseMirrorNode, from: number, to: number): Set<string | null> {
  const sides = new Set<string | null>();
  doc.nodesBetween(from, to, (node, pos) => void (node.isLeaf && sides.add(secretAt(doc, pos))));
  return sides;
}

/**
 * Whether a step takes anything over a secret's edge: what follows a range
 * it changed stands on another side than before, or text of both sides is
 * in what it took. The range's ends alone don't say it, since ProseMirror
 * often takes a secret's own first or last token along and puts it back.
 * Nor is a range that only puts something in above suspicion, as what it
 * puts in can end a secret before the text that follows.
 */
function crossesEdge(tr: Transaction): boolean {
  return tr.steps.some((step, i) => {
    const [old, now] = [tr.docs[i]!, tr.docs[i + 1] ?? tr.doc];
    let crosses = false;
    step.getMap().forEach((from, to, _start, end) => {
      const [was, is] = [secretAt(old, to), secretAt(now, end)];
      // **Make secret** takes the page's own text into a secret that was not there.
      const made = was === null && is !== null && !secretsIn(old).includes(is);
      crosses ||= (was !== is && !made) || (edgeBetween(old, from, to) && sidesIn(old, from, to).size > 1);
    });
    return crosses;
  });
}

/**
 * What the page says of a step that doesn't happen: one that takes text
 * away over a secret's edge, one that takes a secret away, and one that
 * holds an ID twice, of which it says nothing. A drag of words out of a
 * secret to a place between two blocks is one, since ProseMirror puts the
 * secret around them once more.
 */
export const REFUSED_WORDS = { edge: SECRET_WORDS.acrossEdge, gone: EDITOR_WORDS.secretStays, twice: null } as const;

/**
 * Why a step does not happen, or null for one that does. **Delete secret**
 * takes the secret it names, and an undo or a redo goes over an edge and
 * takes a secret away, which comes back in the same dispatch
 * (`keepUndoneSecrets()`), but for one that holds an ID twice.
 */
export function refusal(tr: Transaction): keyof typeof REFUSED_WORDS | null {
  if (!tr.docChanged) return null;
  const ids = secretsIn(tr.doc);
  const held = new Set(ids);
  const twice = held.size !== ids.length;
  if (!isHistoryTransaction(tr) || twice) {
    if (crossesEdge(tr)) return "edge";
    const deletes = new Set<string>((tr.getMeta(DELETES_SECRET) as string[] | undefined) ?? []);
    if (secretsIn(tr.before).some((id) => !held.has(id) && !deletes.has(id))) return "gone";
  }
  return twice ? "twice" : null;
}

/** `pos` when it is a top-level boundary, else the boundary after the top-level block it is inside, where a secret may stand. */
export function topLevelAt(doc: ProseMirrorNode, pos: number): number {
  const $pos = doc.resolve(pos);
  return $pos.depth === 0 ? pos : $pos.after(1);
}

/**
 * The secrets an undo or a redo took away, put back whole, as they were,
 * where they stood, at the top-level boundary nearest, in their order: the
 * rest of the step stays undone, and the history moves past it. Null when
 * no history step took one.
 */
export function keepUndoneSecrets(transactions: readonly Transaction[], before: EditorState, after: EditorState): Transaction | null {
  if (!transactions.some((tr) => tr.docChanged && isHistoryTransaction(tr))) return null;
  const now = new Set(secretsIn(after.doc));
  const lost: Array<{ node: ProseMirrorNode; pos: number }> = [];
  before.doc.forEach((node, pos) => {
    if (node.type.name === "secret" && !now.has(String(node.attrs.id))) lost.push({ node, pos });
  });
  if (lost.length === 0) return null;
  const mapping = new Mapping();
  for (const tr of transactions) mapping.appendMapping(tr.mapping);
  const tr = after.tr;
  // Each place is found in the document the step left, then mapped past the secrets already put back, so two that
  // fall at one place keep their order.
  for (const { node, pos } of lost) tr.insert(tr.mapping.map(topLevelAt(after.doc, mapping.map(pos, -1))), node);
  return tr;
}

/** Secrets an undo or a redo brought back under new IDs: `ids` old to new, and their links' handles, `renewed` old to new. */
export type Returned = { ids: Map<string, string>; renewed: Map<string, string> };

/**
 * The secrets an undo or a redo brought in whose IDs the document did not
 * hold before: secrets **Delete secret** took, since no other step outside
 * the history removes one (B2-FABLE-10). A save may already have named the
 * old ID in `deleted`, so each comes back in `tr` as its own **Undo**
 * brings it back: a new secret, only you, under a new ID from `fresh`, its
 * links under new handles, which the editor names with their targets for
 * the next save's `newLinks`. Null when none came back. A mention whose
 * target the editor cannot name comes back as its text
 * (`deadMentionsAsText()`), which changes its secret's size, so each
 * place is mapped through the replacements before it.
 */
export function renewReturnedSecrets(transactions: readonly Transaction[], before: EditorState, tr: Transaction, fresh: () => string, known: (handle: string, secret: string) => boolean = () => true, stored: StoredText = asHeld): Returned | null {
  if (!transactions.some((t) => t.docChanged && isHistoryTransaction(t))) return null;
  const had = new Set(secretsIn(before.doc));
  const back: Array<{ node: ProseMirrorNode; pos: number }> = [];
  tr.doc.forEach((node, pos) => {
    if (node.type.name === "secret" && !had.has(String(node.attrs.id))) back.push({ node, pos });
  });
  if (back.length === 0) return null;
  const ids = new Map<string, string>();
  const renewed = new Map<string, string>();
  const start = tr.steps.length;
  for (const { node, pos } of back) {
    const old = String(node.attrs.id);
    const mine = new Map<string, string>();
    const content = deadMentionsAsText(renewLinks((node.content.toJSON() as unknown[] | null) ?? [], mine, fresh), mine, (handle) => known(handle, old), stored) as unknown[];
    for (const [from, to] of mine) renewed.set(from, to);
    const id = fresh();
    ids.set(String(node.attrs.id), id);
    const mapping = tr.mapping.slice(start);
    tr.replaceWith(mapping.map(pos), mapping.map(pos + node.nodeSize), node.type.create({ id }, Fragment.fromJSON(node.type.schema, content)));
  }
  return { ids, renewed };
}

/**
 * What the links of each secret **Delete secret** took pointed at when it
 * went, by the secret's ID, kept for as long as the editor's history can
 * bring that secret back, so the new handles a secret brought back gets
 * name their targets in the next save's `newLinks` (M4C2-ASTRA-07). A
 * save that deleted the secret drops its links from the page's map, and a
 * later deletion takes the "Secret deleted." line, so neither can be all
 * there is: each deletion's record stays, apart from that line's **Undo**.
 */
export class DeletedLinks<T> {
  readonly #bySecret = new Map<string, ReadonlyMap<string, T>>();

  /** **Delete secret** took the secret `id`, whose links' targets by handle were `targets`. */
  took(id: string, targets: ReadonlyMap<string, T>): void {
    this.#bySecret.set(id, targets);
  }

  /**
   * Each new handle of a link history brought back with a secret, and its
   * target: the one `current` still names for the old handle, as the
   * page's map while no save has dropped it, or the one its deletion kept.
   * A handle with neither stays the dead link it was.
   */
  /** Whether the deletion of the secret `id` recorded where its link `handle` pointed. */
  knows(id: string, handle: string): boolean {
    return this.#bySecret.get(id)?.has(handle) === true;
  }

  targets(back: Returned, current: (handle: string) => T | null): Array<[string, T]> {
    const kept = [...back.ids.keys()].flatMap((id) => {
      const targets = this.#bySecret.get(id);
      return targets === undefined ? [] : [targets];
    });
    const out: Array<[string, T]> = [];
    for (const [old, handle] of back.renewed) {
      const target = current(old) ?? kept.find((targets) => targets.has(old))?.get(old);
      if (target !== undefined) out.push([handle, target]);
    }
    return out;
  }
}

/**
 * Puts the cursor back into the secret it stood in, in `tr`, where the
 * text or the block it was in went, or where a paste ends the secret.
 * ProseMirror looks for its next place behind that, and at a secret's end
 * that is the page's own next line, where the person's next letter would
 * be public. Only a place in text will do, since a picture would be
 * selected whole and the next letter would replace it. A secret with no
 * such place gets an empty line, as after a pasted picture. A step that
 * puts the cursor elsewhere by itself, as **Add a secret** does, is left
 * alone, and so are a drop and an undo, whose selection goes where the
 * text goes.
 */
function keepCursorIn(tr: Transaction, transactions: readonly Transaction[], before: EditorState): void {
  const { from, to, empty } = before.selection;
  const secret = secretAt(before.doc, from);
  if (secret === null || transactions.some((one) => one.getMeta("uiEvent") === "drop" || isHistoryTransaction(one))) return;
  const pasted = transactions.some((one) => one.getMeta("paste") === true);
  const moves = empty && transactions.some((one) => one.selectionSet);
  if (!pasted && (moves || !new Mapping(transactions.flatMap((one) => one.mapping.maps)).mapResult(to).deletedBefore)) return;
  // Where it went, or behind what was pasted.
  let at = from;
  for (const one of [...transactions, tr]) {
    at = one.mapping.map(at, -1);
    if (one.getMeta("paste") === true) one.mapping.maps.at(-1)?.forEach((_from, _to, _start, end) => (at = end));
  }
  let start = -1;
  tr.doc.forEach((node, pos) => void (node.type.name === "secret" && node.attrs.id === secret && (start = pos + 1)));
  if (start === -1 || secretAt(tr.doc, tr.selection.from) === secret) return;
  const end = start + tr.doc.nodeAt(start - 1)!.content.size;
  const $at = tr.doc.resolve(Math.min(Math.max(at, start), end));
  for (const way of pasted ? [1] : [1, -1]) {
    const place = Selection.findFrom($at, way, true);
    if (place !== null && secretAt(tr.doc, place.from) === secret) return void tr.setSelection(place);
  }
  const line = $at.depth > 1 ? $at.after(2) : $at.pos;
  tr.insert(line, tr.doc.type.schema.nodes.paragraph!.create());
  tr.setSelection(TextSelection.create(tr.doc, line + 1));
}

/** What happens beside the rule for secrets. */
export type SecretHooks = {
  /** A step did not happen, as typing over a selection that holds a secret, for the reason `words` says. */
  refused?: (words: string) => void;
  /** An undo or a redo brought back secrets **Delete secret** took, under new IDs with new link handles (`renewReturnedSecrets()`). */
  returned?: (back: Returned) => void;
  /** A new random ID, for a secret brought back and its handles. */
  fresh?: () => string;
  /**
   * Whether the editor can name the target of a link a secret brought back
   * held, by its old handle and the secret's old ID: one it cannot comes
   * back as text, since a mention with a new handle and no target is no
   * link the server takes (docs/design/m4-audiences.md, section 5.11).
   */
  known?: (handle: string, secret: string) => boolean;
  /** The stored text a mention under an old handle turns into, when it comes back as text (`deadMentionsAsText()`). */
  stored?: StoredText;
  /**
   * The page each link names and its stored text, for a step that left
   * one handle in two secrets (`renewSharedHandles()`): a later secret's
   * copy takes a new handle, and one whose page the editor cannot name
   * becomes text.
   */
  targets?: HandleTargets;
  /** A step left one handle in two secrets, and the later secrets' copies took these handles, to name in the next save's `newLinks`. */
  renewed?: (renewed: Renewed[]) => void;
};

/**
 * The editor's rule for secrets, as a plugin: a step that would take one
 * away, but **Delete secret** or an undo that puts it back, take text away
 * over the edge of one, or hold one twice, does not happen. Of the first
 * two, as typing over a selection that holds a secret or ends in one, the
 * page says why (`REFUSED_WORDS`), as it says why a paste went in whole
 * or not at all, but for a step applied only to be checked (`CHECKING`)
 * and the letters of a word refused as it began. An undo
 * or a redo that brings back a secret **Delete secret** took brings it
 * back as a new one (`renewReturnedSecrets()`) and calls `returned`. A
 * step that leaves one handle in two secrets, as **Make secret** on each
 * half of a page link split by Enter, gives the later secrets' copies
 * handles of their own (`renewSharedHandles()`) and calls `renewed`, but
 * for a step only checked. That renewal follows its step: into the
 * history with a step the history keeps, so an undo takes both back, and
 * outside it with **Make secret**, which no history holds.
 */
export function secretRulesPlugin(hooks: SecretHooks = {}): Plugin {
  const fresh = hooks.fresh ?? (() => crypto.randomUUID());
  return new Plugin({
    key: new PluginKey("hoardSecrets"),
    filterTransaction: (tr, state) => {
      // A word is composed where a letter could be typed, and not where the selection alone could go.
      const why = refusal(tr) ?? (tr.getMeta(MAKES_PLACE) === true ? refusal(state.tr.insertText("x")) : null);
      if (why === null) return true;
      const words = REFUSED_WORDS[why];
      if (words !== null && tr.getMeta(CHECKING) !== true && !ofRefusedWord(tr, state)) hooks.refused?.(words);
      return false;
    },
    appendTransaction: (transactions, before, after) => {
      const kept = keepUndoneSecrets(transactions, before, after);
      const tr = kept ?? after.tr;
      const returned = renewReturnedSecrets(transactions, before, tr, fresh, hooks.known, hooks.stored);
      if (returned !== null) hooks.returned?.(returned);
      if (transactions.some((t) => t.docChanged)) {
        const renewed = renewSharedHandles(tr, hooks.targets);
        if (renewed.length > 0 && !transactions.some((t) => t.getMeta(CHECKING) === true)) hooks.renewed?.(renewed);
      }
      keepCursorIn(tr, transactions, before);
      return tr.docChanged || tr.selectionSet ? tr : null;
    },
  });
}

/** The editor's rule for secrets (`secretRulesPlugin()`), with what the page says and does beside it. */
export const SecretRules = Extension.create<{ refused: (words: string) => void; returned: (back: Returned) => void; known: (handle: string, secret: string) => boolean; stored: StoredText; targets: HandleTargets | undefined; renewed: (renewed: Renewed[]) => void }>({
  name: "hoardSecretRules",
  addOptions() {
    return { refused: () => undefined, returned: () => undefined, known: () => true, stored: asHeld, targets: undefined, renewed: () => undefined };
  },
  addProseMirrorPlugins() {
    const targets = this.options.targets;
    return [
      secretRulesPlugin({
        refused: (words) => this.options.refused(words),
        returned: (back) => this.options.returned(back),
        known: (handle, secret) => this.options.known(handle, secret),
        stored: (handle, text) => this.options.stored(handle, text),
        ...(targets === undefined ? {} : { targets }),
        renewed: (renewed) => this.options.renewed(renewed),
      }),
    ];
  },
});

/** Whether a document may hold one more secret: 100 at most (section 7). */
export function roomForSecret(doc: ProseMirrorNode): boolean {
  return secretsIn(doc).length < SECRETS_MAX;
}

/** The position before the top-level node at `index`, or the document's end past the last. */
export function blockStart(doc: ProseMirrorNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < Math.min(index, doc.childCount); i++) pos += doc.child(i).nodeSize;
  return pos;
}

function secretType(schema: Schema) {
  const type = schema.nodes.secret;
  if (type === undefined) throw new Error("the editor's schema has no secret");
  return type;
}

/** A step that goes into no history: the steps of this file never do, as the comment at its top says. */
function outsideHistory(tr: Transaction): Transaction {
  return tr.setMeta("addToHistory", false);
}

/** Where a secret at `at` stands: after that many public blocks and every secret before the next one. */
function atPublic(doc: ProseMirrorNode, at: number): number {
  let pos = 0;
  let seen = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    if (child.type.name !== "secret") {
      if (seen === at) return pos;
      seen++;
    }
    pos += child.nodeSize;
  }
  return pos;
}

/**
 * Puts back the stored secrets a save kept without the document holding
 * them, from a fresh read of the page, each at its index among the public
 * blocks, where the server keeps it (docs/design/m4-audiences.md, section
 * 5.9, M4C2-SEC-06): the editor shows a secret the page holds rather than
 * leave the DM unaware of it, and never deletes one by leaving it out. A
 * secret the document holds already, or past the page's 100, stays out.
 * Outside the history, as every step of this file. Null when none comes back.
 */
export function showKept(state: EditorState, kept: ReadonlyArray<{ id: string; at: number; body: unknown }>): Transaction | null {
  const held = new Set(secretsIn(state.doc));
  const back = kept.filter((s) => !held.has(s.id));
  if (back.length === 0) return null;
  let tr = state.tr;
  // From the last index to the first, so each insert leaves the places of those before it where they were.
  for (const secret of [...back].sort((a, b) => b.at - a.at)) {
    if (!roomForSecret(tr.doc)) break;
    const content = (secret.body as { content?: unknown }).content;
    const node = secretType(state.schema).create({ id: secret.id }, Fragment.fromJSON(state.schema, Array.isArray(content) ? content : []));
    tr = tr.insert(atPublic(tr.doc, secret.at), node);
  }
  return tr.docChanged ? outsideHistory(tr) : null;
}

/**
 * An empty secret, one empty paragraph, as the top-level node at `index`,
 * with the cursor in it: **Add a secret** at the end, `/secret` after the
 * cursor's top-level block. An empty line right before it gives it its
 * place, or that line would stay above the secret as a gap that players
 * see. Null when the page holds 100 already.
 */
export function addSecret(state: EditorState, index: number, id: string): Transaction | null {
  if (!roomForSecret(state.doc)) return null;
  const before = index > 0 ? state.doc.child(index - 1) : null;
  const end = blockStart(state.doc, index);
  const pos = isEmptyLine(before) ? end - before!.nodeSize : end;
  const node = secretType(state.schema).create({ id }, state.schema.nodes.paragraph!.create());
  const tr = state.tr.replaceWith(pos, end, node);
  // Inside the secret's paragraph: past the secret's start and the paragraph's.
  tr.setSelection(TextSelection.create(tr.doc, pos + 2)).scrollIntoView();
  return outsideHistory(tr);
}

/** The index after the top-level block that holds the cursor, where `/secret` adds one. */
export function afterCursor(state: EditorState): number {
  return state.selection.$from.index(0) + 1;
}

/**
 * The top-level blocks a selection touches, by index, first and last, so
 * a list or a table moves whole (D-261206-41). A selection that ends just
 * before a block, between two top-level nodes, does not touch it.
 */
export function touchedBlocks(state: EditorState): { first: number; last: number } {
  const { from, to } = state.selection;
  const first = state.doc.resolve(from).index(0);
  const $to = state.doc.resolve(to);
  const last = to > from && $to.depth === 0 ? Math.max(first, $to.index(0) - 1) : $to.index(0);
  return { first, last: Math.min(last, state.doc.childCount - 1) };
}

/**
 * **Make secret**: the top-level blocks the selection touches go into a
 * new secret, whole, so a list or a table never splits around one
 * (D-261206-41). A selection that touches a secret makes none, since a
 * secret holds no secret, and so does a page that holds 100 already. The
 * blocks move by a wrap, so the cursor and the history's earlier steps
 * follow them inside.
 */
export function makeSecret(state: EditorState, id: string): Transaction | null {
  if (!roomForSecret(state.doc)) return null;
  const { first, last } = touchedBlocks(state);
  for (let i = first; i <= last; i++) if (state.doc.child(i).type.name === "secret") return null;
  const start = blockStart(state.doc, first);
  const end = blockStart(state.doc, last + 1);
  const wrapper = Fragment.from(secretType(state.schema).create({ id }));
  const tr = state.tr.step(new ReplaceAroundStep(start, end, start, end, new Slice(wrapper, 0, 0), 1, true));
  return outsideHistory(tr.scrollIntoView());
}

/**
 * Why **Make secret** has nothing to move, or null when it has: text
 * selected, outside every secret, on a page with room for one. A node
 * selected alone, as an image is while its own bar shows, is no text
 * selected.
 */
export function makeSecretOff(state: EditorState): "full" | "unselected" | "inside" | null {
  if (!roomForSecret(state.doc)) return "full";
  const { first, last } = touchedBlocks(state);
  for (let i = first; i <= last; i++) if (state.doc.child(i).type.name === "secret") return "inside";
  return state.selection.empty || state.selection instanceof NodeSelection ? "unselected" : null;
}

/** A secret **Delete secret** took away: where it stood among the top-level nodes, and its blocks as JSON, for its **Undo**. */
export type RemovedSecret = { index: number; content: unknown[] };

/**
 * **Delete secret** (D-261206-31): the secret goes, in a step that names
 * it. Null when the document holds no such secret.
 */
export function deleteSecret(state: EditorState, id: string): { tr: Transaction; removed: RemovedSecret } | null {
  let found: { pos: number; node: ProseMirrorNode; index: number } | null = null;
  state.doc.forEach((node, pos, index) => {
    if (found === null && node.type.name === "secret" && node.attrs.id === id) found = { pos, node, index };
  });
  if (found === null) return null;
  const { pos, node, index } = found as { pos: number; node: ProseMirrorNode; index: number };
  // The page's only block leaves the empty paragraph ProseMirror fills a document with, as the schema asks for a block.
  const tr = state.tr.delete(pos, pos + node.nodeSize);
  tr.setMeta(DELETES_SECRET, [id]);
  return { tr: outsideHistory(tr), removed: { index, content: (node.content.toJSON() as unknown[] | null) ?? [] } };
}

/**
 * **Delete secret** as the editor runs it: `record` hears the secret, so
 * the deletion is kept for the saves, and only then is the step
 * dispatched. A dispatch reaches autosave at once, and a save due then, as
 * the first after a halt the secret's own size caused, goes before
 * anything after the dispatch runs: recorded after, it would leave the
 * secret out without naming it, and the server would keep it. False when
 * the document holds no such secret.
 */
export function runDeleteSecret(state: EditorState, id: string, record: (removed: RemovedSecret) => void, dispatch: (tr: Transaction) => void): boolean {
  const done = deleteSecret(state, id);
  if (done === null) return false;
  record(done.removed);
  dispatch(done.tr);
  return true;
}

/**
 * **Undo** of **Delete secret** (D-261206-31, OPUS-19): the secret's
 * blocks back where it stood, in a new secret, only you, since the old ID
 * is deleted once a save names it. Its links come back under new handles,
 * `renewed`, old to new, so each is a new link whose target the next save
 * sends in `newLinks`, as a paste's are. Null when the page holds 100.
 */
export function restoreSecret(state: EditorState, removed: RemovedSecret, id: string, fresh: () => string = () => crypto.randomUUID(), known: (old: string) => boolean = () => true, stored: StoredText = asHeld): { tr: Transaction; renewed: Map<string, string> } | null {
  if (!roomForSecret(state.doc)) return null;
  const renewed = new Map<string, string>();
  const content = deadMentionsAsText(renewLinks(removed.content, renewed, fresh), renewed, known, stored) as unknown[];
  const node = secretType(state.schema).create({ id }, Fragment.fromJSON(state.schema, content));
  const pos = blockStart(state.doc, removed.index);
  const tr = state.tr.insert(pos, node);
  return { tr: outsideHistory(tr), renewed };
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The text a mention under an old handle stands for when the editor turns
 * it into words: its row's stored label where the editor knows one, else
 * the text it held (`LinkView.storedText()`), never a name only its
 * reader reads (docs/design/m4-audiences.md, section 5.11, M4C3-OPUS-1).
 */
export type StoredText = (handle: string, text: string) => string;

const asHeld: StoredText = (_handle, text) => text;

/**
 * JSON whose renewed mentions the editor cannot name a target for turned
 * into text, as a paste turns a mention of a page it cannot name: a new
 * handle with no target and no row is no link the server takes, so a
 * mention under one would hold the save (docs/design/m4-audiences.md,
 * section 5.11, D-261206-46). Each keeps its stored text (`stored`, by its
 * old handle) and its other marks. A page link under such a handle stays,
 * since a save keeps a page link with no row as the dead link it was.
 * `renewed` maps old handles to new.
 */
export function deadMentionsAsText(value: unknown, renewed: ReadonlyMap<string, string>, known: (old: string) => boolean, stored: StoredText = asHeld): unknown {
  const dead = new Map([...renewed].filter(([old]) => !known(old)).map(([old, handle]) => [handle, old]));
  if (dead.size === 0) return value;
  const walk = (item: unknown): unknown => {
    if (Array.isArray(item)) {
      return item.flatMap((child) => {
        if (isPlain(child) && child.type === "pageMention" && isPlain(child.attrs) && typeof child.attrs.link === "string" && dead.has(child.attrs.link)) {
          const text = stored(dead.get(child.attrs.link)!, typeof child.attrs.text === "string" ? child.attrs.text : "");
          if (text === "") return [];
          return [Array.isArray(child.marks) && child.marks.length > 0 ? { type: "text", text, marks: child.marks } : { type: "text", text }];
        }
        return [walk(child)];
      });
    }
    if (!isPlain(item)) return item;
    return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, key === "attrs" ? child : walk(child)]));
  };
  return walk(value);
}

/** The link handles a secret's blocks hold, each once, in order: what **Undo** must name again once a save forgot them. */
export function linkHandles(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) linkHandles(item, into);
  } else if (isPlain(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === "attrs" && isPlain(item) && typeof item.link === "string") {
        if (!into.includes(item.link)) into.push(item.link);
      } else linkHandles(item, into);
    }
  }
  return into;
}

/**
 * JSON with a new handle in place of each mention's and page link's, the
 * same handle always taking the same new one, so a page link over several
 * text nodes stays one link. A body is at most 20 levels deep, so the walk
 * recurses.
 */
export function renewLinks(value: unknown, renewed: Map<string, string>, fresh: () => string): unknown {
  if (Array.isArray(value)) return value.map((item) => renewLinks(item, renewed, fresh));
  if (!isPlain(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "attrs" && isPlain(item) && typeof item.link === "string") {
      let handle = renewed.get(item.link);
      if (handle === undefined) {
        handle = fresh();
        renewed.set(item.link, handle);
      }
      out[key] = { ...item, link: handle };
    } else {
      out[key] = renewLinks(item, renewed, fresh);
    }
  }
  return out;
}
