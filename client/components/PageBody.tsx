import { color, leading, space } from "../lib/theme.ts";

/**
 * A page's body before the editor arrives (docs/design/m3-pages.md,
 * section 13, commit 2): every page holds its one possible value then, an
 * empty paragraph, drawn without TipTap. Each paragraph's text is drawn as
 * text, so anything else a body could hold draws nothing rather than
 * something unchecked.
 */
export function PageBody({ body }: { body: unknown }) {
  const paragraphs = paragraphsOf(body);
  return (
    <div aria-label="Page text" role="region" style={{ display: "flex", flexDirection: "column", gap: space(3), minHeight: 96, color: color.text, lineHeight: leading.body }}>
      {paragraphs.map((text, i) => (
        <p key={i} style={{ margin: 0, minHeight: `${leading.body}em`, overflowWrap: "anywhere" }}>
          {text}
        </p>
      ))}
    </div>
  );
}

/** The text of each top-level paragraph, its text nodes joined. */
function paragraphsOf(body: unknown): string[] {
  const content = (body as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((node: unknown) => {
    const block = node as { type?: unknown; content?: unknown } | null;
    if (block?.type !== "paragraph") return [];
    const inline = Array.isArray(block.content) ? block.content : [];
    return [inline.map((n: unknown) => ((n as { type?: unknown; text?: unknown } | null)?.type === "text" ? String((n as { text: unknown }).text) : "")).join("")];
  });
}
