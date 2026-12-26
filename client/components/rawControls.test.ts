import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSync } from "vite";

const CLIENT = fileURLToPath(new URL("..", import.meta.url));

/**
 * Every control of the app is drawn by its kind (docs/design/ux-pass.md,
 * section 6): an element that is tapped, typed in, picked or turned on takes
 * its whole look from `drawn()` of client/lib/kinds.ts, in a shared part or
 * where it stands, or as a field or a list from `fieldLook()` or
 * `selectLook()` of Field.tsx. One drawn by hand misses what a kind gains
 * later, as a state, a hover or a size, and nobody sees that in a review. So
 * one without any of them fails here, unless `OWN_LOOK` says why it has a
 * look of its own. A link may be plain words, whose look globals.css gives to
 * every `a`, but one with colors, an edge, a shadow or a line of its own
 * counts as drawn by hand. So does a kind beside a `style`, since one of the
 * two looks is lost: a place's own style goes into the kind's call.
 *
 * Names are read once a file, so two of the same name in one file count as
 * one, and a tag or a role that is computed is not seen. Nor is the box of
 * a checklist in the text being written, whose elements TipTap makes and
 * body.css draws, so theme.test.ts holds it to the look of `TickBox`.
 */
const OWN_LOOK: Readonly<Record<string, { sites: number; why: string }>> = {
  "components/Link.tsx a": { sites: 1, why: "the one link of the app, whose look globals.css gives, or the kind that its caller spreads" },
  "components/OnOff.tsx input": { sites: 1, why: "the browser's own control with no look, over the box, the switch or the circle drawn for it" },
  "components/CoverSheet.tsx button": { sites: 2, why: "a picture to pick, which is its own sign, and the round marker on the picture, in white and black so it shows on any of them" },
  "components/CoverSheet.tsx input file": { sites: 1, why: "hidden, opened by a Main" },
  "editor/AddImage.tsx input file": { sites: 1, why: "hidden, opened by a Main" },
  "components/PageCover.tsx button": { sites: 1, why: "the cover itself, with a pencil on its corner and a light ring while its menu is open" },
  "pages/PageView.tsx textarea": { sites: 1, why: "the page's title, typed in where it is read, in the title's own letters" },
  "components/PageMenuList.tsx div option": { sites: 2, why: "a line of the list at the cursor, which the field's keys move through and which never has the focus" },
  "editor/SlashMenuView.tsx div option": { sites: 1, why: "a line of the list at the cursor, which the text's keys move through and which never has the focus" },
  "editor/FormattingBar.tsx a": { sites: 1, why: "a plain link to another site, in the look of globals.css" },
  "components/bodyElements.ts a": { sites: 3, why: "a link inside a page's text, in the look of body.css" },
  "components/bodyElements.ts input checkbox": { sites: 1, why: "a checklist's box in a text that somebody only reads, which no tap changes" },
  "lib/markdown.ts a": { sites: 1, why: "a link inside a line of Markdown" },
  "editor/pageLinks.ts a": { sites: 1, why: "a page's name inside the text being written" },
  "components/Index.tsx Link": { sites: 2, why: "the index, a list where every line goes somewhere: 36 px beside a mouse, with a ring on the one that is open" },
  "components/PagesField.tsx Link": { sites: 1, why: "a page's name beside its cover, as a link in a text" },
  "pages/Account.tsx Link": { sites: 1, why: "a campaign's name in a sentence, in a box of its own so it is 44 px to tap, with only the name underlined" },
};

const TAPPED = new Set(["button", "input", "select", "textarea", "a", "summary"]);
const ROLES = new Set(["button", "checkbox", "combobox", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "radio", "slider", "spinbutton", "switch", "tab", "textbox"]);
/** What draws by a kind: `drawn()` itself, and what gives the row of a Go, a field or a list its kind with a place's own room. */
const BY_KIND = /\b(drawn|goRow|fieldLook|selectLook)\(/;
/** What a link sets once it has a look of its own rather than the one of every link. */
const LOOK = /\b(color|background|backgroundColor|border\w*|boxShadow|outline\w*|textDecoration\w*)\s*:/;

type Node = { type: string; start: number; end: number; [key: string]: unknown };
type Site = { key: string; at: string };

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && typeof (value as Node).type === "string";

/** Every control of a file that no kind draws. */
function handDrawn(file: string, text: string): Site[] {
  const { program, errors } = parseSync(file, text);
  assert.deepEqual(errors, [], file);
  const words = (node: unknown): string => (isNode(node) ? text.slice(node.start, node.end) : "");
  const at = (node: Node): string => `client/${file}:${text.slice(0, node.start).split("\n").length}`;
  const plain = (node: unknown): string => /^\{?\s*["'`]([\w-]+)["'`]\s*\}?$/.exec(words(node))?.[1] ?? "";

  // What the file's own names stand for, so a style or a look kept in a constant is read where it is used.
  const named = new Map<string, string>();
  const everyNode = (value: unknown, visit: (node: Node) => void): void => {
    if (Array.isArray(value)) return value.forEach((item) => everyNode(item, visit));
    if (!isNode(value)) return;
    visit(value);
    for (const key in value) if (key !== "parent") everyNode(value[key], visit);
  };
  // The elements made without React, by where they are made, and the ones among them that `drawElement()` gives a kind.
  const madeAt = new Map<number, string>();
  const byKind = new Set<string>();
  everyNode(program, (node) => {
    if (node.type === "VariableDeclarator" && isNode(node.id) && node.id.type === "Identifier" && isNode(node.init)) {
      named.set(node.id.name as string, words(node.init));
      madeAt.set(node.init.start, node.id.name as string);
    }
    if (node.type === "CallExpression" && words(node.callee) === "drawElement" && BY_KIND.test(words(node))) byKind.add(words((node.arguments as unknown[])[0]));
  });
  const inFull = (source: string, deep = 0): string => (deep > 2 ? source : `${source} ${[...new Set(source.match(/\b[a-zA-Z_]\w*\b/g) ?? [])].flatMap((name) => (named.has(name) ? [inFull(named.get(name)!, deep + 1)] : [])).join(" ")}`);

  const sites: Site[] = [];
  everyNode(program, (node) => {
    if (node.type === "JSXOpeningElement") {
      const name = words(node.name);
      const own = name === "Link";
      // A tap beside a dialog's box shuts it, which makes the dialog no control.
      if (name === "dialog" || (!own && !/^[a-z]/.test(name))) return;
      const given = node.attributes as Node[];
      const value = (attribute: string): unknown => given.find((a) => a.type === "JSXAttribute" && words(a.name) === attribute)?.value;
      const has = (attribute: string): boolean => given.some((a) => a.type === "JSXAttribute" && words(a.name) === attribute);
      const role = plain(value("role"));
      const type = name === "input" ? plain(value("type")) : "";
      if (!own && !TAPPED.has(name) && !ROLES.has(role) && !has("onClick")) return;
      const spread = given.filter((a) => a.type === "JSXSpreadAttribute").map((a) => inFull(words(a.argument)));
      const byItsKind = spread.some((look) => BY_KIND.test(look));
      if (byItsKind && !has("style")) return;
      if (own && !byItsKind && ![inFull(words(value("style"))), ...spread].some((look) => LOOK.test(look))) return;
      sites.push({ key: [file, name, type, TAPPED.has(name) ? "" : role].filter(Boolean).join(" "), at: at(node) });
    }
    if (node.type === "CallExpression" && /(^|\.)createElement$/.test(words(node.callee))) {
      const [made, given] = node.arguments as unknown[];
      const name = plain(made);
      if (TAPPED.has(name) && !byKind.has(madeAt.get(node.start) ?? "")) sites.push({ key: [file, name, name === "input" ? (/type:\s*"(\w+)"/.exec(words(given))?.[1] ?? "") : ""].filter(Boolean).join(" "), at: at(node) });
    }
  });
  return sites;
}

const files = readdirSync(CLIENT, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$|Testing\.tsx?$|controlSamples\.tsx$/.test(file));
const sites = files.sort().flatMap((file) => handDrawn(file, readFileSync(path.join(CLIENT, file), "utf8")));

test("every control is drawn by its kind, or OWN_LOOK says why not", () => {
  const left = sites.filter(({ key }) => !(key in OWN_LOOK));
  assert.equal(left.length, 0, `${left.length} controls are drawn by hand:\n${left.map(({ at, key }) => `  ${at}  ${key.slice(key.indexOf(" ") + 1)}`).join("\n")}`);
});

test("a look by hand is found in each shape it can take, and one by a kind is not", () => {
  const byHand = {
    "a look of its own": '<button style={{ background: "red" }}>Go</button>',
    "a style after the kind, which takes the whole look away": '<button {...drawn(kinds.act)} style={{ background: "red" }}>Go</button>',
    "a style before the kind, which the look takes away": '<button style={{ flexShrink: 0 }} {...drawn(kinds.act)}>Go</button>',
    "a link's kind and a style": '<Link to="/" {...drawn(kinds.goLine)} style={{ flexShrink: 0 }}>Go</Link>',
    "a link's edge": '<Link to="/" style={{ borderWidth: 2, borderStyle: "solid" }}>Go</Link>',
    "a link's shadow": '<Link to="/" style={{ boxShadow: "0 0 0 1px red" }}>Go</Link>',
    "a link's outline": '<Link to="/" style={{ outlineOffset: 4 }}>Go</Link>',
    "a link's line under its words": '<Link to="/" style={{ textDecorationLine: "none" }}>Go</Link>',
    "a link's spread": '<Link to="/" {...{ style: { background: "red", color: "white" } }}>Go</Link>',
  };
  const byKind = {
    "a kind with the place's own room": '<button {...drawn(kinds.act, "rest", { flexShrink: 0 })}>Go</button>',
    "a plain link with a finger's room": '<Link to="/" style={{ padding: 12, minHeight: 44 }}>Go</Link>',
  };
  const found = (samples: Readonly<Record<string, string>>) => Object.entries(samples).flatMap(([name, text]) => (handDrawn("sample.tsx", `export const sample = ${text};`).length > 0 ? [name] : []));
  assert.deepEqual(found(byHand), Object.keys(byHand));
  assert.deepEqual(found(byKind), []);
});

test("OWN_LOOK names what is there and no more", () => {
  const found = Object.fromEntries(Object.keys(OWN_LOOK).map((key) => [key, sites.filter((site) => site.key === key).length]));
  assert.deepEqual(found, Object.fromEntries(Object.entries(OWN_LOOK).map(([key, own]) => [key, own.sites])));
});
