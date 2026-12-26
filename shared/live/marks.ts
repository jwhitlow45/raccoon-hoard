import type { MarkType } from "@tiptap/pm/model";
import { editorSchema } from "../editor/schema.ts";

function markType(name: unknown): MarkType | undefined {
  return typeof name === "string" && Object.hasOwn(editorSchema.marks, name) ? editorSchema.marks[name] : undefined;
}

/**
 * A text's marks as ProseMirror's `Mark.addToSet()` folds them, one after
 * another, so of two that exclude each other only one stays. Yjs keeps each
 * mark under its own key and knows nothing of the schema's `excludes`, so
 * two writers' honest edits merge into a text holding both a link and a
 * page link, which the schema refuses. The page link excludes the link and
 * the link does not exclude it, so the page link stays whatever the order.
 * The room corrects a part with it and the tab draws a merged block with
 * it, so the tab shows what the room stores (docs/design/m5-coediting.md,
 * section 5.7). It answers the same array when nothing goes, and leaves a
 * mark the schema does not have to the checks that refuse it.
 */
export function foldMarks<M extends { type?: unknown }>(marks: readonly M[]): readonly M[] {
  let kept: readonly M[] = [];
  let dropped = false;
  for (const mark of marks) {
    const type = markType(mark.type);
    if (type === undefined) {
      kept = [...kept, mark];
      continue;
    }
    const next: M[] = [];
    let excluded = false;
    for (const other of kept) {
      const otherType = markType(other.type);
      if (otherType !== undefined && type.excludes(otherType)) {
        dropped = true;
        continue;
      }
      if (otherType !== undefined && otherType.excludes(type)) {
        excluded = true;
        break;
      }
      next.push(other);
    }
    if (excluded) {
      dropped = true;
      continue;
    }
    next.push(mark);
    kept = next;
  }
  return dropped ? kept : marks;
}
