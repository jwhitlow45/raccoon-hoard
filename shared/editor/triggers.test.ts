import assert from "node:assert/strict";
import { test } from "node:test";
import { findSuggestionMatch } from "@tiptap/suggestion";
import { PAGE_TRIGGERS } from "./extensions.ts";
import { editorSchema } from "./schema.ts";

/*
 * The page menu's two triggers (docs/design/m3-pages.md, section 5.7): `@`
 * and `[[` stay open across spaces, and `[[` closes once `]]` is typed.
 */

/** The text a trigger finds with the cursor at the end of a paragraph holding `text`, or null when the menu is closed. */
function query(char: "@" | "[[", text: string): string | null {
  const trigger = PAGE_TRIGGERS.find((t) => t.char === char)!;
  const doc = editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
  const find = trigger.findSuggestionMatch ?? findSuggestionMatch;
  const match = find({ char, allowSpaces: trigger.allowSpaces ?? false, allowToIncludeChar: false, allowedPrefixes: [" "], startOfLine: false, $position: doc.resolve(text.length + 1) });
  return match?.query ?? null;
}

test("@ asks across a space, so a name of two words still matches", () => {
  assert.equal(query("@", "Ask @Ser Ald"), "Ser Ald");
});

test("[[ asks across a space and closes once ]] is typed", () => {
  assert.equal(query("[[", "near [[Salt mere"), "Salt mere");
  assert.equal(query("[[", "near [[Salt]]"), null);
  assert.equal(query("[[", "near [[Salt]] with"), null, "text typed past ]] opens nothing");
});
