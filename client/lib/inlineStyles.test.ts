import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSync } from "vite";

const CLIENT = fileURLToPath(new URL("..", import.meta.url));

const SIDES = ["Top", "Right", "Bottom", "Left", "Block", "BlockStart", "BlockEnd", "Inline", "InlineStart", "InlineEnd"];

/** A box shorthand such as `margin`, over its physical and logical sides, and its logical shorthands. */
function boxSides(property: string): Record<string, readonly string[]> {
  return {
    [property]: SIDES.map((side) => `${property}${side}`),
    [`${property}Block`]: [`${property}BlockStart`, `${property}BlockEnd`],
    [`${property}Inline`]: [`${property}InlineStart`, `${property}InlineEnd`],
  };
}

/**
 * No inline style sets a longhand beside a shorthand of the same
 * property, such as `borderColor` beside `border` or `flexBasis` beside
 * `flex`, in any state. React updates a style one key at a time, so when
 * the shorthand changes it resets the longhand, which React does not set
 * again unless it changed too, and when the longhand is dropped it clears
 * what the shorthand set. Its development build warns on each such update
 * ("Updating a style property during rerender"). Each style here uses one
 * form per property instead.
 *
 * The shorthands and the properties they set follow react-dom's list
 * (`shorthandToLonghand` in react-dom 19.3.1), widened to logical
 * properties and the intermediate shorthands. Two keys conflict when they
 * reach a common longhand through it, so `borderWidth` beside `borderLeft`
 * conflicts as `border` beside `borderColor` does, and `whiteSpace` beside
 * `textWrap`, since both set `textWrapMode`.
 */
const LONGHANDS: Record<string, readonly string[]> = {
  animation: ["animationDelay", "animationDirection", "animationDuration", "animationFillMode", "animationIterationCount", "animationName", "animationPlayState", "animationTimingFunction"],
  background: ["backgroundAttachment", "backgroundClip", "backgroundColor", "backgroundImage", "backgroundOrigin", "backgroundPosition", "backgroundRepeat", "backgroundSize"],
  backgroundPosition: ["backgroundPositionX", "backgroundPositionY"],
  border: [...SIDES.flatMap((side) => [`border${side}`, `border${side}Color`, `border${side}Style`, `border${side}Width`]), "borderColor", "borderStyle", "borderWidth", "borderImage"],
  ...Object.fromEntries(SIDES.map((side) => [`border${side}`, [`border${side}Color`, `border${side}Style`, `border${side}Width`]])),
  borderBlock: ["borderBlockStart", "borderBlockEnd", "borderBlockColor", "borderBlockStyle", "borderBlockWidth"],
  borderInline: ["borderInlineStart", "borderInlineEnd", "borderInlineColor", "borderInlineStyle", "borderInlineWidth"],
  ...Object.fromEntries(
    ["Block", "Inline"].flatMap((axis) => ["Color", "Style", "Width"].map((part) => [`border${axis}${part}`, [`border${axis}Start${part}`, `border${axis}End${part}`]])),
  ),
  borderColor: ["borderTopColor", "borderRightColor", "borderBottomColor", "borderLeftColor"],
  borderStyle: ["borderTopStyle", "borderRightStyle", "borderBottomStyle", "borderLeftStyle"],
  borderWidth: ["borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth"],
  borderImage: ["borderImageOutset", "borderImageRepeat", "borderImageSlice", "borderImageSource", "borderImageWidth"],
  borderRadius: ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius"],
  colorAdjust: ["printColorAdjust"],
  columnRule: ["columnRuleColor", "columnRuleStyle", "columnRuleWidth"],
  columns: ["columnCount", "columnWidth"],
  containIntrinsicSize: ["containIntrinsicHeight", "containIntrinsicWidth"],
  container: ["containerName", "containerType"],
  flex: ["flexBasis", "flexGrow", "flexShrink"],
  flexFlow: ["flexDirection", "flexWrap"],
  font: ["fontFamily", "fontFeatureSettings", "fontKerning", "fontLanguageOverride", "fontSize", "fontSizeAdjust", "fontStretch", "fontStyle", "fontVariant", "fontWeight", "lineHeight"],
  fontSynthesis: ["fontSynthesisPosition", "fontSynthesisSmallCaps", "fontSynthesisStyle", "fontSynthesisWeight"],
  fontVariant: ["fontVariantAlternates", "fontVariantCaps", "fontVariantEastAsian", "fontVariantLigatures", "fontVariantNumeric", "fontVariantPosition"],
  gap: ["columnGap", "rowGap"],
  gridGap: ["columnGap", "rowGap"],
  gridColumnGap: ["columnGap"],
  gridRowGap: ["rowGap"],
  grid: ["gridAutoColumns", "gridAutoFlow", "gridAutoRows", "gridTemplateAreas", "gridTemplateColumns", "gridTemplateRows"],
  gridArea: ["gridColumnEnd", "gridColumnStart", "gridRowEnd", "gridRowStart"],
  gridColumn: ["gridColumnEnd", "gridColumnStart"],
  gridRow: ["gridRowEnd", "gridRowStart"],
  gridTemplate: ["gridTemplateAreas", "gridTemplateColumns", "gridTemplateRows"],
  inset: ["top", "right", "bottom", "left", "insetBlock", "insetInline"],
  insetBlock: ["insetBlockStart", "insetBlockEnd"],
  insetInline: ["insetInlineStart", "insetInlineEnd"],
  listStyle: ["listStyleImage", "listStylePosition", "listStyleType"],
  ...boxSides("margin"),
  marker: ["markerEnd", "markerMid", "markerStart"],
  mask: ["maskClip", "maskComposite", "maskImage", "maskMode", "maskOrigin", "maskPosition", "maskRepeat", "maskSize"],
  maskPosition: ["maskPositionX", "maskPositionY"],
  offset: ["offsetAnchor", "offsetDistance", "offsetPath", "offsetPosition", "offsetRotate"],
  outline: ["outlineColor", "outlineStyle", "outlineWidth"],
  overflow: ["overflowX", "overflowY"],
  overscrollBehavior: ["overscrollBehaviorX", "overscrollBehaviorY"],
  ...boxSides("padding"),
  pageBreakAfter: ["breakAfter"],
  pageBreakBefore: ["breakBefore"],
  pageBreakInside: ["breakInside"],
  placeContent: ["alignContent", "justifyContent"],
  placeItems: ["alignItems", "justifyItems"],
  placeSelf: ["alignSelf", "justifySelf"],
  ...boxSides("scrollMargin"),
  ...boxSides("scrollPadding"),
  textDecoration: ["textDecorationColor", "textDecorationLine", "textDecorationStyle", "textDecorationThickness"],
  textEmphasis: ["textEmphasisColor", "textEmphasisStyle"],
  textWrap: ["textWrapMode", "textWrapStyle"],
  transition: ["transitionBehavior", "transitionDelay", "transitionDuration", "transitionProperty", "transitionTimingFunction"],
  verticalAlign: ["alignmentBaseline", "baselineShift", "baselineSource"],
  whiteSpace: ["textWrapMode", "whiteSpaceCollapse"],
  wordWrap: ["overflowWrap"],
};

type Node = { type: string; start: number; [key: string]: unknown };

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

/** The properties at the bottom of `key`'s shorthands: itself when it is no shorthand. */
function leaves(key: string): Set<string> {
  const longhands = LONGHANDS[key];
  if (longhands === undefined) return new Set([key]);
  return new Set(longhands.flatMap((longhand) => [...leaves(longhand)]));
}

/** Two style keys that set a property in common, the narrower first, or null. */
function overlap(a: string, b: string): string | null {
  const [narrow, wide] = leaves(a).size <= leaves(b).size ? [a, b] : [b, a];
  const wideLeaves = leaves(wide);
  return [...leaves(narrow)].some((leaf) => wideLeaves.has(leaf)) ? `${narrow} beside ${wide}` : null;
}

/**
 * The names a parameter binds: an identifier, or those inside an object or
 * array pattern, a default or a rest.
 */
function bound(pattern: unknown): string[] {
  if (!isNode(pattern)) return [];
  switch (pattern.type) {
    case "Identifier":
      return [pattern.name as string];
    case "ObjectPattern":
      return (pattern.properties as Node[]).flatMap((p) => bound(p.type === "RestElement" ? p.argument : p.value));
    case "ArrayPattern":
      return (pattern.elements as unknown[]).flatMap(bound);
    case "AssignmentPattern":
      return bound(pattern.left);
    case "RestElement":
      return bound(pattern.argument);
    case "TSParameterProperty":
      return bound(pattern.parameter);
    default:
      return [];
  }
}

/** What a parameter's name resolves to: a value no scan can read. */
const PARAMETER: Node = { type: "Parameter", start: 0 };

/** Nodes that open a scope for the names declared directly in them. */
const SCOPES = new Set(["Program", "BlockStatement", "StaticBlock", "ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);
const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);

type File = { name: string; source: string; program: Node; parents: Map<Node, Node>; defined: Map<Node, Map<string, Node>>; imported: Map<string, { file: string; name: string }> };

/**
 * The style keys each source sets, followed through what the client builds
 * its styles from: a spread of a named object, of what a function returns
 * when it is called, both branches of a condition, and a component that
 * spreads its `style` prop into its own, such as Button, whose keys join
 * those of every style passed to it. A name resolves in its own scope and
 * the ones around it, then through its file's imports. Props spread into
 * an element, such as `<div {...props}>`, are past its reach.
 */
function conflicts(sources: ReadonlyMap<string, string>): string[] {
  const files = new Map<string, File>();
  const fileOf = new Map<Node, File>();
  for (const [name, source] of sources) {
    const result = parseSync(name, source);
    assert.deepEqual(result.errors.map((e) => e.message), [], `${name} parses`);
    const file: File = { name, source, program: result.program as unknown as Node, parents: new Map(), defined: new Map(), imported: new Map() };
    files.set(name, file);
    const scopeOf = (node: Node): Node => {
      let at = file.parents.get(node);
      while (at && !SCOPES.has(at.type)) at = file.parents.get(at);
      return at ?? file.program;
    };
    const define = (scope: Node, id: string, value: Node) => {
      const names = file.defined.get(scope) ?? new Map<string, Node>();
      names.set(id, value);
      file.defined.set(scope, names);
    };
    const walk = (node: Node) => {
      fileOf.set(node, file);
      for (const value of Object.values(node)) {
        for (const child of Array.isArray(value) ? value : [value]) {
          if (!isNode(child)) continue;
          file.parents.set(child, node);
          walk(child);
        }
      }
    };
    walk(file.program);
    for (const node of fileOf.keys()) {
      if (fileOf.get(node) !== file) continue;
      if (node.type === "VariableDeclarator" && isNode(node.id) && node.id.type === "Identifier" && isNode(node.init)) define(scopeOf(node), node.id.name as string, node.init);
      // A function declaration's name belongs to the scope around it, which `scopeOf()` finds from its parent, not the function's own.
      if (node.type === "FunctionDeclaration" && isNode(node.id)) define(scopeOf(node), node.id.name as string, node);
      // A parameter hides a name from the scopes around its function, and names no style the scan can read.
      if (FUNCTIONS.has(node.type)) for (const param of node.params as Node[]) for (const id of bound(param)) define(node, id, PARAMETER);
      if (node.type === "ImportDeclaration" && isNode(node.source) && typeof node.source.value === "string" && node.source.value.startsWith(".")) {
        const from = path.posix.normalize(path.posix.join(path.posix.dirname(name), node.source.value));
        for (const spec of node.specifiers as Node[]) {
          if (spec.type === "ImportSpecifier" && isNode(spec.local) && isNode(spec.imported)) file.imported.set(spec.local.name as string, { file: from, name: spec.imported.name as string });
        }
      }
    }
  }

  /** What `name` names where `at` stands: the nearest scope's definition, none for a parameter, or an import's in its own file. */
  const resolve = (name: string, at: Node): Node | null => {
    const file = fileOf.get(at);
    if (!file) return null;
    for (let scope = file.parents.get(at); scope; scope = file.parents.get(scope)) {
      const value = file.defined.get(scope)?.get(name);
      if (value) return value === PARAMETER ? null : value;
    }
    const value = file.defined.get(file.program)?.get(name);
    if (value) return value;
    const imported = file.imported.get(name);
    const from = imported ? files.get(imported.file) : undefined;
    return from && imported ? (from.defined.get(from.program)?.get(imported.name) ?? null) : null;
  };

  /** The objects a function returns: an arrow's body, or its returns, leaving out those of functions inside it. */
  const returned = (fn: Node): Node[] => {
    if (fn.type === "ArrowFunctionExpression" && isNode(fn.body) && fn.body.type !== "BlockStatement") return [fn.body];
    const found: Node[] = [];
    const visit = (node: Node) => {
      if (node.type === "ReturnStatement" && isNode(node.argument)) found.push(node.argument);
      for (const value of Object.values(node)) {
        for (const child of Array.isArray(value) ? value : [value]) if (isNode(child) && !FUNCTIONS.has(child.type)) visit(child);
      }
    };
    if (isNode(fn.body)) visit(fn.body);
    return found;
  };

  const keysOf = (expr: unknown, seen: Set<Node> = new Set()): Set<string> => {
    const keys = new Set<string>();
    if (!isNode(expr) || seen.has(expr)) return keys;
    seen.add(expr);
    const add = (more: Set<string>) => more.forEach((k) => keys.add(k));
    switch (expr.type) {
      case "ObjectExpression":
        for (const p of expr.properties as Node[]) {
          if (p.type === "SpreadElement") add(keysOf(p.argument, seen));
          else if (p.type === "Property" && !p.computed && isNode(p.key)) {
            const key = p.key.type === "Identifier" ? (p.key.name as string) : p.key.type === "Literal" ? String(p.key.value) : null;
            if (key !== null) keys.add(key);
          }
        }
        break;
      case "ConditionalExpression":
        add(keysOf(expr.consequent, seen));
        add(keysOf(expr.alternate, seen));
        break;
      case "LogicalExpression":
        add(keysOf(expr.left, seen));
        add(keysOf(expr.right, seen));
        break;
      case "Identifier": {
        const value = resolve(expr.name as string, expr);
        // A function named where a style belongs is no style.
        if (value && !FUNCTIONS.has(value.type)) add(keysOf(value, seen));
        break;
      }
      case "CallExpression":
        if (isNode(expr.callee) && expr.callee.type === "Identifier") {
          const fn = resolve(expr.callee.name as string, expr.callee);
          if (fn && FUNCTIONS.has(fn.type)) for (const value of returned(fn)) add(keysOf(value, seen));
        }
        break;
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "ParenthesizedExpression":
        add(keysOf(expr.expression, seen));
        break;
    }
    return keys;
  };

  /** The style a component builds from its own keys and its `style` prop, which every style passed to it joins. */
  const ownStyle = (component: Node): Node | null => {
    if (!FUNCTIONS.has(component.type) || !isNode(component.body)) return null;
    const stack: Node[] = [component.body];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.type === "ObjectExpression" && (node.properties as Node[]).some((p) => p.type === "SpreadElement" && isNode(p.argument) && p.argument.type === "Identifier" && p.argument.name === "style")) return node;
      for (const value of Object.values(node)) for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) stack.push(child);
    }
    return null;
  };

  const found: string[] = [];
  for (const file of files.values()) {
    const report = (at: Node, keys: Set<string>) => {
      const list = [...keys];
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const pair = overlap(list[i]!, list[j]!);
          if (pair) found.push(`${file.name}:${file.source.slice(0, at.start).split("\n").length}: ${pair}`);
        }
      }
    };
    for (const node of fileOf.keys()) {
      if (fileOf.get(node) !== file) continue;
      if (node.type === "ObjectExpression") report(node, keysOf(node));
      if (node.type === "JSXOpeningElement") {
        const style = (node.attributes as Node[]).find((a) => a.type === "JSXAttribute" && isNode(a.name) && a.name.name === "style");
        if (!style || !isNode(style.value) || style.value.type !== "JSXExpressionContainer") continue;
        const keys = keysOf(style.value.expression);
        // A lowercase name is an element of the page, such as `p`, not a component, whatever the file names so.
        const component = isNode(node.name) && node.name.type === "JSXIdentifier" && /^[A-Z]/.test(node.name.name as string) ? resolve(node.name.name as string, node) : null;
        const own = component ? ownStyle(component) : null;
        if (own) keysOf(own).forEach((k) => keys.add(k));
        report(style, keys);
      }
    }
  }
  return [...new Set(found)].sort();
}

test("no inline style in the client sets a longhand beside a shorthand of the same property, in any state", () => {
  const files = readdirSync(CLIENT, { recursive: true, encoding: "utf8" })
    .map((f) => f.split(path.sep).join("/"))
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.ts$/.test(f) && !f.includes("node_modules"));
  assert.ok(files.length > 10, "the scan found the client's source");
  assert.deepEqual(conflicts(new Map(files.map((f) => [f, readFileSync(path.join(CLIENT, f), "utf8")]))), []);
});

test("the scan follows spreads, called style functions, both branches of a condition, imports and a component's own style", () => {
  const probe = new Map([
    ["lib/a.tsx", 'export const base = { border: "1px solid" };\nexport function item(long: boolean) { return { flex: `0 ${long ? 1 : 0} auto` } as const; }'],
    [
      "pages/b.tsx",
      [
        'import { base, item } from "../lib/a.tsx";',
        "export function Box({ style }: { style?: object }) { return <div style={{ margin: 0, ...style }} />; }",
        'export const Field = ({ bad }: { bad: boolean }) => <input style={{ ...base, ...(bad ? { borderColor: "red" } : {}) }} />;',
        "export const Crumb = ({ w }: { w: number }) => <li style={{ ...item(true), flexBasis: `${w}px` }} />;",
        "export const Spaced = () => <Box style={{ marginTop: 4 }} />;",
        "export const Fine = () => <Box style={{ padding: 4 }} />;",
        'const box = () => ({ border: "1px solid" });',
        'export const Called = () => <p style={{ ...box(), borderColor: "red" }} />;',
        // Two shorthands that reach a common longhand, neither in the other's own list.
        'export const Sides = ({ on }: { on: boolean }) => <p style={{ borderWidth: 1, ...(on ? { borderLeft: "2px solid" } : {}) }} />;',
        'export const Edges = () => <p style={{ borderTop: "1px solid", borderColor: "red" }} />;',
        // Two shorthands from react-dom's list that both set textWrapMode.
        'export const Wrapped = ({ on }: { on: boolean }) => <p style={{ whiteSpace: "nowrap", ...(on ? { textWrap: "balance" } : {}) }} />;',
      ].join("\n"),
    ],
  ]);
  assert.deepEqual(conflicts(probe), [
    "pages/b.tsx:10: borderTop beside borderColor",
    "pages/b.tsx:11: whiteSpace beside textWrap",
    "pages/b.tsx:3: borderColor beside border",
    "pages/b.tsx:4: flexBasis beside flex",
    "pages/b.tsx:5: marginTop beside margin",
    "pages/b.tsx:8: borderColor beside border",
    "pages/b.tsx:9: borderLeft beside borderWidth",
  ]);
});

test("the scan reads a name in its own file and scope, so a name two files, two functions, two blocks or a parameter use apart never meets", () => {
  const probe = new Map([
    ["a.tsx", 'const box = { border: "1px solid" };\nexport const A = () => <p style={box} />;'],
    ["b.tsx", 'const box = { borderColor: "red" };\nexport const B = () => <p style={{ ...box, margin: 0 }} />;'],
    [
      "c.tsx",
      [
        'export function C() { const look = { padding: 4 }; return <p style={{ ...look, paddingTop: 1 }} />; }',
        'export function D() { const look = { margin: 0 }; return <p style={{ ...look, paddingTop: 1 }} />; }',
      ].join("\n"),
    ],
    [
      "d.tsx",
      [
        // Each branch's own box(), the first with a real conflict.
        "export function E({ on }: { on: boolean }) {",
        '  if (on) { function box() { return { border: "1px solid" }; } return <p style={{ ...box(), borderColor: "red" }} />; }',
        "  else { function box() { return { margin: 0 }; } return <p style={{ ...box(), borderColor: \"red\" }} />; }",
        "}",
      ].join("\n"),
    ],
    [
      "e.tsx",
      [
        'const look = { border: "1px solid" };',
        // The parameter, not the file's look, is what this spreads.
        'export function F({ look }: { look: object }) { return <p style={{ ...look, borderColor: "red" }} />; }',
        // The same through an array pattern, a default, an object's rest and a rest parameter.
        'export const H = ([look]: object[]) => <p style={{ ...look, borderColor: "red" }} />;',
        'export const I = ({ look = {} }: { look?: object }) => <p style={{ ...look, borderColor: "red" }} />;',
        'export const J = ({ ...look }: object) => <p style={{ ...look, borderColor: "red" }} />;',
        'export const K = (...look: object[]) => <p style={{ ...look, borderColor: "red" }} />;',
        // A function named p spreads a style prop, but <p> is the page's own element.
        "function p({ style }: { style?: object }) { return <b style={{ margin: 0, ...style }} />; }",
        "export const G = () => <p style={{ marginTop: 1 }} />;",
      ].join("\n"),
    ],
  ]);
  assert.deepEqual(conflicts(probe), ["c.tsx:1: paddingTop beside padding", "d.tsx:2: borderColor beside border"]);
});
