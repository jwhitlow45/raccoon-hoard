import type { ChainedCommands, Editor } from "@tiptap/core";

/*
 * The blocks a writer can make (docs/design/m3-pages.md, section 5.4,
 * Appendix G): the formatting bar's text style and buttons and the `/`
 * menu offer the same ones, by the same words. **Image** opens **Add an
 * image** rather than making a block itself, since its block comes once
 * the server answers (docs/design/m4b-images.md, section 5.6), so the bar
 * and the menu each open it their own way.
 */

export type BlockKey = "text" | "heading1" | "heading2" | "heading3" | "bulletList" | "orderedList" | "taskList" | "blockquote" | "table" | "image" | "divider" | "secret";

export type BlockItem = { key: BlockKey; label: string; run: (chain: ChainedCommands) => ChainedCommands; active: (editor: Editor) => boolean };

/** A new table's size, header row included. */
const NEW_TABLE = { rows: 3, cols: 3, withHeaderRow: true };

export const BLOCKS: readonly BlockItem[] = [
  { key: "text", label: "Text", run: (c) => c.setParagraph(), active: (e) => e.isActive("paragraph") },
  { key: "heading1", label: "Heading 1", run: (c) => c.setHeading({ level: 1 }), active: (e) => e.isActive("heading", { level: 1 }) },
  { key: "heading2", label: "Heading 2", run: (c) => c.setHeading({ level: 2 }), active: (e) => e.isActive("heading", { level: 2 }) },
  { key: "heading3", label: "Heading 3", run: (c) => c.setHeading({ level: 3 }), active: (e) => e.isActive("heading", { level: 3 }) },
  { key: "bulletList", label: "Bulleted list", run: (c) => c.toggleBulletList(), active: (e) => e.isActive("bulletList") },
  { key: "orderedList", label: "Numbered list", run: (c) => c.toggleOrderedList(), active: (e) => e.isActive("orderedList") },
  { key: "taskList", label: "Checklist", run: (c) => c.toggleTaskList(), active: (e) => e.isActive("taskList") },
  { key: "blockquote", label: "Quote", run: (c) => c.toggleBlockquote(), active: (e) => e.isActive("blockquote") },
  { key: "table", label: "Table", run: (c) => c.insertTable(NEW_TABLE), active: (e) => e.isActive("table") },
  { key: "image", label: "Image", run: (c) => c, active: () => false },
  { key: "divider", label: "Divider", run: (c) => c.setHorizontalRule(), active: () => false },
];

/**
 * `/secret` (docs/design/m4-audiences.md, section 5.9, Appendix C): a
 * secret after the cursor's top-level block, in a DM's page alone, so the
 * `/` menu adds it to the bar's blocks only there, second, where a menu that
 * scrolls still shows it. Like **Image**, its
 * step is the editor's own (client/editor/secrets.ts), not a block's.
 */
export const SECRET_BLOCK: BlockItem = { key: "secret", label: "Secret", run: (c) => c, active: () => false };

/** The text styles of the bar's select, in its order. */
export const TEXT_STYLES = BLOCKS.slice(0, 4);

/** The `/` menu's blocks whose words start with, or hold a word starting with, what was typed after the slash, in the bar's order, with **Secret** after the first. */
export function matchingBlocks(query: string, secrets = false): BlockItem[] {
  const q = query.trim().toLowerCase();
  const offered = secrets ? [BLOCKS[0]!, SECRET_BLOCK, ...BLOCKS.slice(1)] : [...BLOCKS];
  if (q === "") return offered;
  return offered.filter((b) => b.label.toLowerCase().split(/\s+/).some((word) => word.startsWith(q)) || b.label.toLowerCase().startsWith(q));
}

/** Runs a block's command on the editor, keeping its focus. */
export function makeBlock(editor: Editor, item: BlockItem): boolean {
  return item.run(editor.chain().focus()).run();
}
