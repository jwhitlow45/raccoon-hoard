import type { BodyJson } from "#shared/editor/check.ts";

const p = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

/** A body with every kind of node and mark the editor writes, so its build holds each struct kind y-prosemirror makes. */
export const RICH_BODY: BodyJson = {
  type: "doc",
  content: [
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "The harbor" }] },
    {
      type: "paragraph",
      content: [
        { type: "text", text: "The tide ", marks: [{ type: "bold" }] },
        { type: "text", text: "turns", marks: [{ type: "link", attrs: { href: "https://example.com/" } }, { type: "italic" }] },
        { type: "hardBreak" },
        { type: "pageMention", attrs: { link: "6c1f8f3d-2e4b-4d9f-8a32-8b7c6d5e4f30", text: "Mira" } },
        { type: "text", text: " at 東 dawn \u{1F600}", marks: [{ type: "pageLink", attrs: { link: "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f" } }] },
      ],
    },
    { type: "bulletList", content: [{ type: "listItem", content: [p("one")] }, { type: "listItem", content: [p("two"), { type: "orderedList", attrs: { start: 3 }, content: [{ type: "listItem", content: [p("three")] }] }] }] },
    { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [p("done")] }] },
    {
      type: "table",
      content: [
        {
          type: "tableRow",
          content: [
            { type: "tableHeader", attrs: { colspan: 1, rowspan: 1, colwidth: [120] }, content: [p("a")] },
            { type: "tableCell", content: [p("b")] },
          ],
        },
      ],
    },
    { type: "image", attrs: { asset: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", alt: "a map" } },
    { type: "blockquote", content: [p("quoted")] },
    { type: "horizontalRule" },
    p("last"),
  ],
};

