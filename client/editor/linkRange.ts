import { Fragment, Slice, type Mark, type MarkType, type Node as ProseMirrorNode, type ResolvedPos } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";

/*
 * A link at the cursor as one, from its first words to its last. A mention
 * or a line break in a link holds no mark (D-261225-27), so the link's
 * words are texts of their own on either side, and TipTap's own range of a
 * mark ends at the first of them: **Remove link** and a new address would then
 * reach half of the link. A copy holds each of those texts as a link of
 * its own too, which a paste joins again.
 */

/** The link at a position and its range, over each mention and line break with more of the same link after it, or null where no link stands. */
export function linkRange($at: ResolvedPos, type: MarkType): { from: number; to: number; mark: Mark } | null {
  const line = $at.parent;
  const markOn = (index: number) => (index >= 0 && index < line.childCount ? type.isInSet(line.child(index).marks) : undefined);
  // At a text's edge the link after the position counts first, then the one before it, as TipTap reads it.
  const index = $at.index();
  let at = markOn(index) === undefined && $at.textOffset === 0 ? index - 1 : index;
  // Between two names, or a name and a line break, its words stand further back.
  while (at > 0 && markOn(at) === undefined && !line.child(at).isText) at--;
  const mark = markOn(at);
  if (mark === undefined) return null;
  const edge = (step: 1 | -1) => {
    let last = at;
    for (let i = at + step; i >= 0 && i < line.childCount; i += step) {
      const other = markOn(i);
      if (other?.eq(mark)) last = i;
      else if (other !== undefined || line.child(i).isText) break;
    }
    return last;
  };
  const to = $at.posAtIndex(edge(1) + 1);
  return to < $at.pos ? null : { from: $at.posAtIndex(edge(-1)), to, mark };
}

/** The link with words of its own on both sides of a place, right beside a name in it too, which holds no mark, or null. */
export function linkAround({ $from, $to }: { $from: ResolvedPos; $to: ResolvedPos }): Mark | null {
  const { pageLink, link } = $from.doc.type.schema.marks;
  const inside = [pageLink!, link!].map((type) => linkRange($from, type)).find((range) => range !== null && range.from < $from.pos && $to.pos < range.to);
  return inside?.mark ?? null;
}

/** The link that holds all of a range, its first and last words too, or null. */
export function linkOver({ $from, $to }: { $from: ResolvedPos; $to: ResolvedPos }): Mark | null {
  const { pageLink, link } = $from.doc.type.schema.marks;
  const over = [pageLink!, link!].map((type) => linkRange($from, type)).find((range) => range !== null && range.from <= $from.pos && $to.pos <= range.to);
  return over?.mark ?? null;
}

/** Where the next letter stays out of the link around it, since it comes in place of words between two runs of that link, or null. */
export const APART = new PluginKey<number | null>("hoardTypedInLink");

/**
 * What is typed right beside a name or a line break in a link belongs to
 * the link, as between two of its letters. ProseMirror gives typed text
 * the marks of what stands beside it, and a name holds none. The text goes
 * in with the link at once, so it is no step of its own to undo. A word an
 * input method composes there joins the link letter by letter too.
 */
export function typedInLink(): Plugin {
  return new Plugin<number | null>({
    key: APART,
    state: {
      init: () => null,
      apply: (tr, at) => (tr.getMeta(APART) as number | undefined) ?? (tr.docChanged ? null : at),
    },
    props: {
      handleTextInput(view, from, to, text, deflt) {
        const { doc } = view.state;
        const [$from, $to] = [doc.resolve(from), doc.resolve(to)];
        const link = linkAround({ $from, $to });
        const typed = deflt();
        const marks = typed.doc.nodeAt(from)?.marks ?? [];
        const amongLetters = link !== null && link.isInSet(marks) && link.isInSet($to.nodeAfter?.marks ?? []);
        if (link === null || amongLetters || (from === to && APART.getState(view.state) === from)) return false;
        // A typed space ends an outside link where no more of it follows, and TipTap reads the name as such an end.
        view.dispatch(typed.addMark(from, from + text.length, link).setMeta("preventAutolink", true).scrollIntoView());
        return true;
      },
    },
  });
}

/**
 * The words of the link at a position, each name in them as its stored
 * text and a line break as a space, or none where no link stands: what the
 * link row shows a reader who cannot read the link's page.
 */
export function linkWords($at: ResolvedPos, type: MarkType): string {
  const range = linkRange($at, type);
  return range === null ? "" : $at.doc.textBetween(range.from, range.to, "", (leaf) => String(leaf.attrs.text ?? " "));
}

/** Selects the whole link at the selection's start, unless the selection reaches past it, which then stays as it is. */
export function selectLink(tr: Transaction, type: MarkType): void {
  const { $from, from, to } = tr.selection;
  const range = linkRange($from, type);
  if (range !== null && range.from <= from && range.to >= to) tr.setSelection(TextSelection.create(tr.doc, range.from, range.to));
}

/**
 * A paste with each page link whose words came as several texts, as over a
 * name or into bold, joined under one handle again, since the paste reads
 * each text's link as a new one. `pageOf` names the page a pasted link
 * leads to. Two links to one page join too where nothing but a name or a
 * line break stands between them.
 */
export function joinLinks(slice: Slice, pageOf: (handle: string) => string | null): Slice {
  const joined = (content: Fragment): Fragment => {
    let before: Mark | undefined;
    const nodes: ProseMirrorNode[] = [];
    content.forEach((node) => {
      if (!node.isInline) {
        before = undefined;
        nodes.push(node.copy(joined(node.content)));
        return;
      }
      const link = node.marks.find((m) => m.type.name === "pageLink");
      const page = link === undefined ? null : pageOf(String(link.attrs.link));
      const goesOn = before !== undefined && page !== null && page === pageOf(String(before.attrs.link));
      nodes.push(goesOn ? node.mark(before!.addToSet(node.marks)) : node);
      if (!goesOn && (link !== undefined || node.isText)) before = link;
    });
    return Fragment.fromArray(nodes);
  };
  return new Slice(joined(slice.content), slice.openStart, slice.openEnd);
}
