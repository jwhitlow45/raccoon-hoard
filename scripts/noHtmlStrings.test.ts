import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSync, Visitor } from "vite";

/**
 * No HTML from strings (docs/development.md, coding standards): the shipped
 * code never hands text to the browser's HTML parser, so text a person wrote
 * can never become markup. The page's Content Security Policy also requires
 * Trusted Types (server/http/security.ts), which makes the browser refuse
 * these sinks, and this test keeps them out of the source before a browser
 * ever runs it.
 *
 * Parsed rather than matched, so a comment that names a sink, such as this
 * one, is left out.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SHIPPED = ["client", "server", "shared", "core"];
const SINKS = new Set(["dangerouslySetInnerHTML", "innerHTML", "outerHTML", "insertAdjacentHTML", "createContextualFragment", "srcdoc"]);

function htmlSinks(file: string, source: string): string[] {
  const parsed = parseSync(file, source);
  assert.deepEqual(parsed.errors.map((e) => e.message), [], `${file} parses`);
  const found: string[] = [];
  const note = (start: number, what: string) => found.push(`${file}:${source.slice(0, start).split("\n").length}: ${what}`);
  new Visitor({
    Identifier(node) {
      if (SINKS.has(node.name)) note(node.start, node.name);
    },
    JSXIdentifier(node) {
      if (SINKS.has(node.name)) note(node.start, node.name);
    },
    Literal(node) {
      if (typeof node.value === "string" && SINKS.has(node.value)) note(node.start, node.value);
    },
    MemberExpression(node) {
      const object = node.object.type === "Identifier" ? node.object.name : "";
      const property = node.property.type === "Identifier" ? node.property.name : "";
      if (object === "document" && (property === "write" || property === "writeln")) note(node.start, `document.${property}`);
    },
  }).visit(parsed.program);
  return found;
}

function shippedFiles(): string[] {
  return SHIPPED.filter((dir) => existsSync(path.join(ROOT, dir))).flatMap((dir) =>
    readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })
      .map((f) => `${dir}/${f.split(path.sep).join("/")}`)
      .filter((f) => /\.tsx?$/.test(f) && !/\.(i?test|prop\.test)\.ts$/.test(f)),
  );
}

test("the shipped code hands no text to an HTML sink", () => {
  const files = shippedFiles();
  assert.ok(files.length > 10, "the scan found the shipped source");
  const found = files.flatMap((file) => htmlSinks(file, readFileSync(path.join(ROOT, file), "utf8")));
  assert.deepEqual(found, [], "build the elements with React or the DOM's element API instead");
});

test("the scan finds each sink and skips comments", () => {
  const source = [
    "// innerHTML in a comment",
    "el.innerHTML = text;",
    'el["outerHTML"] = text;',
    "el.insertAdjacentHTML('beforeend', text);",
    "document.write(text);",
    "export const View = () => <div dangerouslySetInnerHTML={{ __html: text }} />;",
  ].join("\n");
  const found = htmlSinks("probe.tsx", source).map((line) => line.replace(/^probe\.tsx:\d+: /, ""));
  assert.deepEqual(found.sort(), ["dangerouslySetInnerHTML", "document.write", "innerHTML", "insertAdjacentHTML", "outerHTML"]);
});
