import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSync } from "vite";
import { layout, touch } from "./theme.ts";

const CLIENT = fileURLToPath(new URL("..", import.meta.url));

/** Drawn by SignedOutShell, whose one column is the page's width. Join is drawn by it too, and in App's PageColumn once signed in. */
const BEFORE_SIGN_IN = ["Confirm.tsx", "Forgot.tsx", "Join.tsx", "Reset.tsx", "SignIn.tsx", "SignUp.tsx", "Sso.tsx", "Welcome.tsx"];

/** What draws a whole page, or a card over one, outside client/pages. */
const PAGE_PARTS = ["App.tsx", "components/ArchivedBanner.tsx", "components/CampaignHome.tsx", "components/ConfirmBanner.tsx", "components/DayOne.tsx", "components/Preview.tsx", "components/SignOutFailed.tsx", "components/SignedOutShell.tsx"];

/** The properties that set a width, and PageColumn's own for the width that leaves room for what stands beside it. */
const WIDTHS = new Set(["width", "minWidth", "maxWidth", "inlineSize", "minInlineSize", "maxInlineSize", "asideFrom"]);

type Node = { type: string; start: number; [key: string]: unknown };

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

function nodesIn(node: Node): Node[] {
  return [node, ...Object.values(node).flatMap((value) => (Array.isArray(value) ? value : [value]).flatMap((child) => (isNode(child) ? nodesIn(child) : [])))];
}

/** Whether a declared value is a size by itself, a number, a string or a sum of such, and no object, call or function that holds numbers of its own. */
function isConstant(value: Node): boolean {
  if (value.type === "Literal" || value.type === "Identifier") return true;
  if (value.type === "UnaryExpression") return isConstant(value.argument as Node);
  if (value.type === "BinaryExpression") return isConstant(value.left as Node) && isConstant(value.right as Node);
  if (value.type === "ConditionalExpression") return isConstant(value.consequent as Node) && isConstant(value.alternate as Node);
  if (value.type === "TemplateLiteral") return true;
  return value.type === "TSAsExpression" || value.type === "ParenthesizedExpression" ? isConstant(value.expression as Node) : false;
}

/**
 * The widths a source sets in pixels, wider than a touch target: a number,
 * or one in a string or a template such as `min(100%, 480px)`, also where
 * the file names it first in a constant of its own. An icon, a mark and a
 * 44 px target keep their own size, and a width named in the theme is no
 * width of the page's own.
 */
function ownWidths(name: string, source: string): string[] {
  const parsed = parseSync(name, source);
  assert.deepEqual(parsed.errors.map((e) => e.message), [], `${name} parses`);
  const all = nodesIn(parsed.program as unknown as Node);
  const named = new Map(all.flatMap((node) => (node.type === "VariableDeclarator" && isNode(node.id) && node.id.type === "Identifier" && isNode(node.init) ? [[String(node.id.name), node.init] as const] : [])));
  // Each name is followed once, so a constant that leads back to itself ends.
  const followed = (value: Node, seen: ReadonlySet<string>): Node[] =>
    nodesIn(value).flatMap((part) => {
      const at = part.type === "Identifier" && !seen.has(String(part.name)) ? named.get(String(part.name)) : undefined;
      return at !== undefined && isConstant(at) ? [part, ...followed(at, new Set([...seen, String(part.name)]))] : [part];
    });
  return all.flatMap((node) => {
    const key = node.type === "Property" ? node.key : node.type === "JSXAttribute" ? node.name : null;
    if (!isNode(key) || !WIDTHS.has(String(key.name ?? key.value)) || !isNode(node.value)) return [];
    const sizes = followed(node.value, new Set()).flatMap((value) => {
      if (value.type === "Literal" && typeof value.value === "number") return [value.value];
      const text = value.type === "Literal" ? value.value : value.type === "TemplateElement" ? (value.value as { raw: string }).raw : null;
      return typeof text === "string" ? Array.from(text.matchAll(/(\d+(?:\.\d+)?)px/g), (m) => Number(m[1])) : [];
    });
    return sizes.some((size) => size > touch) ? [`${name}:${source.slice(0, node.start).split("\n").length}: ${source.slice(node.start, node.end as number)}`] : [];
  });
}

const read = (file: string) => readFileSync(path.join(CLIENT, file), "utf8");

test("no page sets a width of its own (docs/design/ux-pass.md, section 5)", () => {
  const pages = readdirSync(path.join(CLIENT, "pages")).filter((f) => f.endsWith(".tsx"));
  assert.ok(pages.length > 10, "the scan found the pages");
  assert.deepEqual([...pages.map((f) => `pages/${f}`), ...PAGE_PARTS].flatMap((f) => ownWidths(f, read(f))), []);
});

test("every page a signed-in person opens stands in the shared column", () => {
  const pages = readdirSync(path.join(CLIENT, "pages")).filter((f) => f.endsWith(".tsx") && !BEFORE_SIGN_IN.includes(f));
  const without = pages.filter((f) => !read(`pages/${f}`).includes("<PageColumn "));
  assert.deepEqual(without, []);
  assert.match(read("App.tsx"), /<PageColumn [^>]*>\s*<Join /);
});

/** The links with a button's height that stand alone in a notice's row without `linkAlone`, which would leave 12 px more over and under their words than any other line has. */
function unpulledLinks(name: string, source: string): string[] {
  const nameOf = (node: Node) => String((node.openingElement as { name: { name?: string } }).name.name);
  return nodesIn(parseSync(name, source).program as unknown as Node).flatMap((node) => {
    if (node.type !== "JSXElement" || nameOf(node) !== "NoticeActions") return [];
    const inside = (node.children as Node[]).filter((child) => child.type !== "JSXText" || String(child.value).trim() !== "");
    const only = inside[0];
    if (inside.length !== 1 || only === undefined || only.type !== "JSXElement" || nameOf(only) !== "Link") return [];
    const opening = source.slice(only.start, (only.openingElement as { end: number }).end);
    return opening.includes("linkAlone") ? [] : [`${name}:${source.slice(0, only.start).split("\n").length}: ${opening}`];
  });
}

test("a link alone in a notice's row stands as far from the words over it as any other line", () => {
  const files = readdirSync(path.join(CLIENT, "pages")).filter((f) => f.endsWith(".tsx")).map((f) => `pages/${f}`);
  assert.deepEqual([...files, ...PAGE_PARTS, "components/Notice.tsx"].flatMap((f) => unpulledLinks(f, read(f))), []);
  assert.ok(files.filter((f) => read(f).includes("linkAlone}")).length >= 5, "the scan's pages hold such links");
  const probe = ["const a = <NoticeActions><Link href=\"/a\" style={linkTarget}>One</Link></NoticeActions>;", "const b = <NoticeActions><Button>Two</Button><Link href=\"/b\" style={linkTarget}>Three</Link></NoticeActions>;"].join("\n");
  assert.deepEqual(unpulledLinks("probe.tsx", probe), ['probe.tsx:1: <Link href="/a" style={linkTarget}>']);
});

test("the line of an ended preview takes its place from the shared column", () => {
  const source = read("components/Preview.tsx");
  assert.match(source.slice(source.indexOf("export function PreviewEnded")), /<PageNews /);
});

test("the scan reads a width as a number, in a string, on either side of a condition and through a constant of the file, and leaves small marks, shares and the theme's own", () => {
  const probe = [
    "const a = { maxWidth: 400 };",
    'const b = { width: "min(100%, 480px)" };',
    "const c = (on: boolean) => ({ maxWidth: on ? 560 : undefined });",
    'const d = { width: 8, minWidth: touch, maxWidth: "100%" };',
    "const e = { maxWidth: layout.formWidth };",
    "const WHEN = 280;",
    "const LEAST = `${WHEN}px`;",
    "const f = { maxWidth: WHEN };",
    "const g = <PageColumn asideFrom={480} width=\"list\" />;",
    "const h = { width: `min(${LEAST}, 100%)` };",
    "const SMALL = 24;",
    "const i = { width: SMALL };",
  ].join("\n");
  assert.deepEqual(ownWidths("probe.tsx", probe), ["probe.tsx:1: maxWidth: 400", 'probe.tsx:2: width: "min(100%, 480px)"', "probe.tsx:3: maxWidth: on ? 560 : undefined", "probe.tsx:8: maxWidth: WHEN", "probe.tsx:9: asideFrom={480}", "probe.tsx:10: width: `min(${LEAST}, 100%)`"]);
  assert.ok(layout.formWidth < layout.textWidth && layout.textWidth < layout.listWidth);
});
