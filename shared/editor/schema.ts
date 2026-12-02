import { getSchema } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import { editorExtensions } from "./extensions.ts";

/**
 * The ProseMirror schema a body is checked against
 * (docs/design/m3-pages.md, section 5.4). It loads under Node with no DOM,
 * so the server checks the same schema the editor writes (Appendix A).
 */
export const editorSchema: Schema = getSchema([...editorExtensions]);

/** A schema's shape as plain data: what each node holds and its attributes with their defaults, and each mark's attributes and what it excludes. */
export type SchemaShape = {
  nodes: Record<string, { content: string; group: string; inline: boolean; atom: boolean; marks: string | null; attrs: Record<string, unknown> }>;
  marks: Record<string, { excludes: string | null; attrs: Record<string, unknown> }>;
};

/**
 * A schema's shape, by name, so a test can pin it and compare the client's
 * with the server's: a TipTap update that adds a node, a mark or an
 * attribute changes it.
 */
export function schemaShape(schema: Schema): SchemaShape {
  const attrsOf = (spec: { attrs?: Record<string, { default?: unknown }> | null }) =>
    Object.fromEntries(Object.entries(spec.attrs ?? {}).map(([name, attr]) => [name, attr.default ?? null]));
  const nodes: SchemaShape["nodes"] = {};
  for (const [name, type] of Object.entries(schema.nodes)) {
    const spec = type.spec;
    nodes[name] = { content: spec.content ?? "", group: spec.group ?? "", inline: spec.inline === true, atom: spec.atom === true, marks: spec.marks ?? null, attrs: attrsOf(spec) };
  }
  const marks: SchemaShape["marks"] = {};
  for (const [name, type] of Object.entries(schema.marks)) marks[name] = { excludes: type.spec.excludes ?? null, attrs: attrsOf(type.spec) };
  return { nodes, marks };
}
