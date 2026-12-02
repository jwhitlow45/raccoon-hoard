import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSync, Visitor } from "vite";

/*
 * Every TipTap content call takes JSON (docs/design/m3-pages.md, section
 * 5.4, OPUS-11). TipTap reads a string, the empty string included, as HTML
 * through `DOMParser`, which Trusted Types refuses, so one string would
 * break the editor. client/editor/content.ts holds every content call,
 * each typed to take an object, and every editor starts from its
 * `startingContent()`, since TipTap's own default content is `''`. This
 * test keeps it so: parsed, so a comment that names a call is left out.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CONTENT = "client/editor/content.ts";
/** TipTap's calls that take content, or read or write HTML. */
const CONTENT_CALLS = new Set(["setContent", "insertContent", "insertContentAt", "createNodeFromContent", "createDocument", "elementFromString", "generateJSON", "generateHTML", "getHTML", "getHTMLFromFragment"]);

function shipped(): string[] {
  return ["client", "shared"].flatMap((dir) =>
    readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })
      .map((f) => `${dir}/${f.split(path.sep).join("/")}`)
      .filter((f) => /\.tsx?$/.test(f) && !/\.(i?test|prop\.test)\.ts$/.test(f)),
  );
}

type Finding = { call: string; line: number; detail: string };

/** Each content call in a file, and each editor made without `content: startingContent(...)`. */
function contentCalls(file: string, source: string): Finding[] {
  const parsed = parseSync(file, source);
  assert.deepEqual(parsed.errors.map((e) => e.message), [], `${file} parses`);
  const found: Finding[] = [];
  const line = (start: number) => source.slice(0, start).split("\n").length;
  type Node = { type: string; start: number; [key: string]: unknown };
  const nameOf = (callee: Node): string => {
    if (callee.type === "Identifier") return callee.name as string;
    if (callee.type === "MemberExpression" || callee.type === "StaticMemberExpression") {
      const property = callee.property as Node;
      return property.type === "Identifier" ? (property.name as string) : "";
    }
    return "";
  };
  /** Whether an options object starts the editor from `startingContent()`. */
  const startsFromJson = (options: Node | undefined): boolean => {
    if (options?.type !== "ObjectExpression") return false;
    return (options.properties as Node[]).some((p) => {
      const key = p.key as Node | undefined;
      const value = p.value as Node | undefined;
      return key?.type === "Identifier" && key.name === "content" && value?.type === "CallExpression" && nameOf(value.callee as Node) === "startingContent";
    });
  };
  const visitCall = (node: Node, callee: Node, args: Node[]) => {
    const name = nameOf(callee);
    if (CONTENT_CALLS.has(name)) {
      const first = args.find((a, i) => (name === "insertContentAt" ? i === 1 : i === 0));
      found.push({ call: name, line: line(node.start), detail: first?.type ?? "none" });
    }
    if (name === "useEditor" || (node.type === "NewExpression" && name === "Editor")) {
      if (!startsFromJson(args[0])) found.push({ call: name, line: line(node.start), detail: "no content: startingContent(...)" });
    }
  };
  new Visitor({
    CallExpression(node) {
      visitCall(node as unknown as Node, node.callee as unknown as Node, node.arguments as unknown as Node[]);
    },
    NewExpression(node) {
      visitCall(node as unknown as Node, node.callee as unknown as Node, node.arguments as unknown as Node[]);
    },
  }).visit(parsed.program);
  return found;
}

test("no file but client/editor/content.ts makes a TipTap content call, and every editor starts from startingContent()", () => {
  const files = shipped();
  assert.ok(files.includes(CONTENT) && files.includes("client/editor/PageEditor.tsx"), "the scan reaches the editor");
  const outside: string[] = [];
  for (const file of files) {
    for (const f of contentCalls(file, readFileSync(path.join(ROOT, file), "utf8"))) {
      if (file !== CONTENT || f.call === "useEditor" || f.call === "Editor") outside.push(`${file}:${f.line}: ${f.call} (${f.detail})`);
    }
  }
  assert.deepEqual(outside, []);
});

test("content.ts passes each content call an object, never a string or a template", () => {
  const calls = contentCalls(CONTENT, readFileSync(path.join(ROOT, CONTENT), "utf8"));
  assert.ok(calls.length >= 2, "the scan finds content.ts's calls");
  for (const call of calls) assert.ok(!["Literal", "StringLiteral", "TemplateLiteral", "none"].includes(call.detail), `${CONTENT}:${call.line}: ${call.call} takes ${call.detail}`);
});

test("the scan finds a content call with a string, an editor with no content, and one whose content is not JSON", () => {
  const probe = [
    "// editor.commands.setContent('<p>in a comment</p>')",
    "editor.commands.setContent('');",
    "editor.chain().insertContent(`<b>${name}</b>`).run();",
    "const a = useEditor({ extensions });",
    "const b = new Editor({ content: '<p>x</p>' });",
    "const c = useEditor({ content: startingContent(body) });",
  ].join("\n");
  const found = contentCalls("probe.ts", probe).map((f) => `${f.call}:${f.line}:${f.detail}`);
  assert.deepEqual(found, ["setContent:2:Literal", "insertContent:3:TemplateLiteral", "useEditor:4:no content: startingContent(...)", "Editor:5:no content: startingContent(...)"]);
});
