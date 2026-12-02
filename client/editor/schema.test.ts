import assert from "node:assert/strict";
import { test } from "node:test";
import { getSchema } from "@tiptap/core";
import { editorExtensions } from "#shared/editor/extensions.ts";
import { editorSchema, schemaShape } from "#shared/editor/schema.ts";
import { HoardEditor } from "./plugins.ts";
import { SlashMenu } from "./slash.ts";

/*
 * The editor's own schema, with the client's extensions beside Appendix
 * C's, is the server's, which shared/editor/schema.test.ts pins
 * (docs/design/m3-pages.md, section 5.4): the client's extensions add
 * behavior and no node, mark or attribute.
 */

test("the editor's schema, client extensions and all, equals the server's, which shared/editor/schema.test.ts pins", () => {
  const client = schemaShape(getSchema([...editorExtensions, HoardEditor, SlashMenu]));
  assert.deepEqual(client, schemaShape(editorSchema));
  assert.ok(Object.keys(client.nodes).length > 10);
});
