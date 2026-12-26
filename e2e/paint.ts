import type { Page } from "playwright-core";
import sharp from "sharp";

/**
 * Where a control's words and signs stand up and down, as painted
 * (docs/design/ux-pass.md, section 6).
 *
 * The page can't tell. A range around letters gives their line's box, whose
 * height comes from the font's own numbers rounded to whole pixels, and a
 * picture's box holds air. So this reads pixels, two for each CSS px.
 *
 * Every letter is an H first, so that words have a flat top and a flat foot
 * to read: the height of capitals is what the eye takes for the middle of a
 * word. And every control stands on a whole pixel first. The browser rounds
 * a box, its words and its sign each by itself, so on a fraction, which
 * comes from what stands above, the same control is a pixel off in one place
 * and not in the next, whatever its look.
 *
 * The browser must draw two pixels for each CSS px by itself, since one told
 * to by Playwright rounds to whole CSS px, twice as far as a phone does:
 * launch it with `PAINTED_ARGS`, and open its page with `paintedPage`.
 *
 * A spinner is read as it stands with less motion asked for, since what turns
 * paints nowhere the same for long. So ask for that.
 *
 * Chrome without a window fits the letters to whole pixels on Linux, which
 * moves their top and foot by up to one, and with a window on a screen of
 * two pixels for each CSS px it doesn't, there or on any other system. So
 * the letters are drawn by their exact shape, as in a window, but for a
 * field's, whose line the browser lays out anew with them.
 *
 * It is the last thing to do with a page, whose words are gone.
 *
 * The shape of raccoon-vtt's e2e/helpers/paint.ts at commit f1d4cd27, whose
 * controls stand on a page of samples, while these are found on any page.
 */

export type Painted = {
  /** The control's words before they were letters H. */
  name: string;
  /** Its kind (client/lib/kindLooks.ts), or what else has words beside a sign, such as a chip. */
  kind: string;
  /** Where its top edge stands on the page. */
  top: number;
  /** The middle of its box, of all its words together, and of the first line of each set of them, in px on the screen. */
  box: number;
  words: number | null;
  each: number[];
  /** The room over the words and under them, to the box. */
  over: number;
  under: number;
  /** Its signs, each with the middle of the last line of the words it stands in, as a mark after a name does. The arrow at a row's end says what the row as a whole does. */
  signs: { name: string; middle: number; ends: number | null; whole: boolean }[];
  /** What it holds that no ink was found for, so it was not measured. */
  unread: string[];
  /** What it shows outside its words (client/components/Words.tsx): the further lines of a row, or, where nothing is in words, text that no rule can stand on the line. */
  loose: string;
};

export const PAINTED_ARGS = ["--force-device-scale-factor=2"];

/** How far a sign may stand from the middle of its words. */
const ON_ONE_LINE = 0.5;
/** How far the room over the words may differ from the room under them. */
const SAME_ROOM = 1;

type Rect = { x: number; y: number; width: number; height: number };
/** A sign, or one line of the `set`th of its control's words. A sign in words has their number, and `whole` is the control's own arrow. */
type Part = { control: number; what: "words" | "sign"; name: string; rect: Rect; set: number | null; whole?: boolean };
type Spelled = { name: string; loose: string }[];
type Found = { controls: { kind: string; rect: Rect }[]; parts: Part[]; height: number; width: number; pixels: number };

type El = {
  textContent: string | null;
  innerText: string;
  style: { position: string; top: string; textRendering: string };
  offsetHeight: number;
  value?: string;
  labels?: Iterable<El> | null;
  nodeValue: string | null;
  parentElement: El | null;
  dataset: Record<string, string | undefined>;
  tagName: string;
  getAttribute(name: string): string | null;
  closest(selector: string): El | null;
  cloneNode(): El;
  replaceWith(el: El): void;
  matches(selector: string): boolean;
  checkVisibility(how: { visibilityProperty: boolean }): boolean;
  getBoundingClientRect(): Rect;
  querySelectorAll(selector: string): Iterable<El>;
};
type Dom = {
  scrollY: number;
  innerWidth: number;
  devicePixelRatio: number;
  document: { documentElement: { scrollHeight: number }; querySelectorAll(selector: string): Iterable<El>; createTreeWalker(root: El, show: number): { nextNode(): El | null }; createRange(): { selectNodeContents(node: El): void; getClientRects(): Iterable<Rect> } };
  getComputedStyle(el: El): { position: string };
};

/** A window of this size whose pixels the browser itself draws two to a CSS px. */
export async function paintedPage(page: Page, size: { width: number; height: number }): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 0, mobile: false });
}

/** A field whose words show. A password's dots stand where the browser puts them. */
const FIELD = 'input:not([type="radio"], [type="checkbox"], [type="file"], [type="password"])';

/** Marks every control with its number, makes each letter an H, and says what the words were. */
function spell([root, FIELD, also]: [string, string, string | null]): Spelled {
  const dom = globalThis as unknown as Dom;
  const seen = (el: El) => el.checkVisibility({ visibilityProperty: true });
  // Each field's place is taken by its copy, since React puts back what one of its own held as soon as anything is drawn anew.
  for (const under of dom.document.querySelectorAll(root)) for (const el of [...under.querySelectorAll(FIELD)]) el.replaceWith(el.cloneNode());
  const all = [...dom.document.querySelectorAll(root)].flatMap((under) => [...under.querySelectorAll(`[data-kind], ${FIELD}, label:has(> span > input[type="checkbox"]), :has(> svg):has(> [data-words]):not([data-kind], [data-kind] *)${also === null ? "" : `, ${also}`}`)]).filter((el) => seen(el) && el.getBoundingClientRect().height > 1);
  // A link in a sentence is part of its line, and what only a screen reader hears stands nowhere.
  const loose = all.map((el) => {
    if (el.matches('[data-kind="goLink"], label') || ![...el.querySelectorAll("svg")].some(seen)) return "";
    const texts = dom.document.createTreeWalker(el, 4);
    let found = "";
    for (let t = texts.nextNode(); t; t = texts.nextNode()) if (t.parentElement !== null && !t.parentElement.closest("[data-words], [role=tooltip]") && seen(t.parentElement) && t.parentElement.getBoundingClientRect().width > 1) found += t.nodeValue ?? "";
    return found.trim();
  });
  const names = all.map((el) => (el.getAttribute("aria-label") ?? ([...(el.labels ?? [])][0] ?? el).innerText).replace(/\s+/g, " ").trim());
  all.forEach((el, i) => {
    el.dataset.painted = String(i);
    for (const words of el.querySelectorAll("[data-words]")) {
      words.style.textRendering = "geometricPrecision";
      const texts = dom.document.createTreeWalker(words, 4);
      for (let t = texts.nextNode(); t; t = texts.nextNode()) t.nodeValue = (t.nodeValue ?? "").replace(/\S/g, "H");
    }
    // A field's words are the browser's, with no box of their own to ask for. One for a number takes no letters, and a 1 is as high.
    if (el.matches(FIELD) && el.getAttribute("type") !== "date") el.value = el.getAttribute("type") === "number" ? "111" : "HHH";
  });
  return all.map((_, i) => ({ name: names[i]!, loose: loose[i]! }));
}

/** Puts every marked control on a whole pixel, unless it is read `inPlace`, and says where it stands with what it holds. */
function find([FIELD, EDGE, inPlace]: [string, number, boolean]): Found {
  const dom = globalThis as unknown as Dom;
  const rectOf = (el: El): Rect => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y: y + dom.scrollY, width, height };
  };
  const seen = (el: El) => el.checkVisibility({ visibilityProperty: true });
  /** Each line of a set of words, by its letters alone: a mark after a name is a sign, and stands in the same box. */
  const linesOf = (words: El): Rect[] => {
    const box = rectOf(words);
    const lines: { left: number; right: number; top: number; bottom: number }[] = [];
    const texts = dom.document.createTreeWalker(words, 4);
    for (let t = texts.nextNode(); t; t = texts.nextNode()) {
      if (t.parentElement === null || !seen(t.parentElement) || t.parentElement.getBoundingClientRect().width <= 1) continue;
      const range = dom.document.createRange();
      range.selectNodeContents(t);
      for (const { x, y, width, height } of range.getClientRects()) {
        // What the box cuts off is painted nowhere.
        const [left, right, top, bottom] = [Math.max(x, box.x), Math.min(x + width, box.x + box.width), y + dom.scrollY, y + dom.scrollY + height];
        const middle = (top + bottom) / 2;
        if (right - left < 1 || middle < box.y || middle > box.y + box.height) continue;
        const line = lines.find((l) => middle > l.top && middle < l.bottom);
        if (line) Object.assign(line, { left: Math.min(line.left, left), right: Math.max(line.right, right), top: Math.min(line.top, top), bottom: Math.max(line.bottom, bottom) });
        else lines.push({ left, right, top, bottom });
      }
    }
    return lines.length === 0 ? [box] : lines.sort((a, b) => a.top - b.top).map(({ left, right, top, bottom }) => ({ x: left, y: top, width: right - left, height: bottom - top }));
  };
  const all = [...dom.document.querySelectorAll("[data-painted]")].sort((a, b) => Number(a.dataset.painted) - Number(b.dataset.painted));
  for (const el of inPlace ? [] : all) {
    if (!["static", "relative"].includes(dom.getComputedStyle(el).position)) continue;
    const { y, height } = rectOf(el);
    const zoom = height / el.offsetHeight;
    el.style.position = "relative";
    el.style.top = `${(Math.round(y) - y) / zoom}px`;
  }
  const parts: Part[] = [];
  all.forEach((el, control) => {
    const sets = [...el.querySelectorAll("[data-words]")].filter(seen);
    sets.forEach((words, set) => parts.push(...linesOf(words).map((rect) => ({ control, what: "words" as const, name: "words", rect, set }))));
    if (el.matches(FIELD)) {
      // Inside its edge, which is ink too, and past its round corners.
      const { x, y, width, height } = rectOf(el);
      parts.push({ control, what: "words", name: "words", set: sets.length, rect: { x: x + 2 * EDGE, y: y + EDGE, width: width - 4 * EDGE, height: height - 2 * EDGE } });
    }
    for (const sign of el.querySelectorAll("svg")) {
      const set = sets.findIndex((words) => words === sign.closest("[data-words]"));
      const whole = sign.closest("[data-arrow]")?.parentElement === el;
      if (seen(sign)) parts.push({ control, what: "sign", name: whole ? "arrow" : sign.closest("[data-hoard-spinner]") ? "spinner" : "sign", rect: rectOf(sign), set: set === -1 ? null : set, whole });
    }
  });
  return { controls: all.map((el) => ({ kind: el.dataset.kind ?? (el.tagName === "LABEL" ? "checkbox" : el.tagName === "INPUT" ? "type" : "words beside a sign"), rect: rectOf(el) })), parts, height: dom.document.documentElement.scrollHeight, width: dom.innerWidth, pixels: dom.devicePixelRatio };
}

/** A field's border, its ring's inner line at 200% and a pixel to spare. */
const FIELD_EDGE = 6;
const PER_PX = 2;
/** As much of the page as one picture takes: Chrome draws no more than 16384 px at once. */
const SLICE = 4000;
/** Less of the ink's own color than this is the shade of an edge or a fill, not a stroke. */
const FAINT = 0.12;

/** The first and the last painted row of a part, in the picture's px, to the share of a pixel its edge covers. */
function inkOf(raw: Buffer, width: number, height: number, from: { left: number; top: number; right: number; bottom: number }): { top: number; bottom: number } | null {
  const at = (x: number, y: number) => {
    const i = (y * width + x) * 3;
    return [raw[i]!, raw[i + 1]!, raw[i + 2]!] as const;
  };
  const left = Math.max(0, from.left);
  const right = Math.min(width, from.right);
  const top = Math.max(0, from.top);
  const bottom = Math.min(height, from.bottom);
  const counts = new Map<string, number>();
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) counts.set(at(x, y).join(), (counts.get(at(x, y).join()) ?? 0) + 1);
  const ground = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0].split(",").map(Number);
  if (!ground) return null;
  const rows = Array.from({ length: bottom - top }, (_, r) => {
    let most = 0;
    for (let x = left; x < right; x++) most = Math.max(most, Math.hypot(...at(x, top + r).map((c, i) => c - ground[i]!)));
    return most;
  });
  const full = Math.max(...rows);
  if (full < 20) return null;
  const share = rows.map((r) => r / full);
  const first = share.findIndex((s) => s > FAINT);
  const last = share.findLastIndex((s) => s > FAINT);
  return { top: top + first + 1 - share[first]!, bottom: top + last + share[last]! };
}

/** Every control inside `root`, as painted. */
export async function readPainted(page: Page, root = "body", { also = null, inPlace = false }: { also?: string | null; inPlace?: boolean } = {}): Promise<Painted[]> {
  const spelled = await page.evaluate(spell, [root, FIELD, also] as [string, string, string | null]);
  // The words are wider now, and what the page measures to lay itself out by follows them a drawing later.
  await page.waitForTimeout(200);
  const { controls, parts, height, width, pixels } = await page.evaluate(find, [FIELD, FIELD_EDGE, inPlace] as [string, number, boolean]);
  if (controls.length !== spelled.length) throw new Error(`the page changed as it was measured: ${spelled.length} controls, then ${controls.length}`);
  if (pixels !== PER_PX) throw new Error(`the browser draws ${pixels} pixels for each CSS px, not ${PER_PX}`);
  const ink = new Map<Part, { top: number; bottom: number }>();
  // Slices overlap by more than the highest control, so each part is whole in one of them.
  for (let y = 0; y < height; y += SLICE - 400) {
    const { data, info } = await sharp(await page.screenshot({ fullPage: true, clip: { x: 0, y, width, height: Math.min(SLICE, height - y) } })).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    for (const part of parts) {
      const { rect } = part;
      if (ink.has(part) || rect.y - 2 < y || rect.y + rect.height + 2 > y + info.height / PER_PX) continue;
      const found = inkOf(data, info.width, info.height, {
        left: Math.floor(rect.x * PER_PX),
        right: Math.ceil((rect.x + rect.width) * PER_PX),
        top: Math.floor((rect.y - 1 - y) * PER_PX),
        bottom: Math.ceil((rect.y + rect.height + 1 - y) * PER_PX),
      });
      if (found) ink.set(part, { top: found.top / PER_PX + y, bottom: found.bottom / PER_PX + y });
    }
  }
  return controls.map(({ kind, rect }, i) => {
    const { name, loose } = spelled[i]!;
    const mine = parts.filter((p) => p.control === i && ink.has(p));
    const middle = (part: Part) => (ink.get(part)!.top + ink.get(part)!.bottom) / 2;
    const lines = mine.filter((p) => p.what === "words");
    const words = lines.map((p) => ink.get(p)!);
    const top = Math.min(...words.map((w) => w.top));
    const bottom = Math.max(...words.map((w) => w.bottom));
    return {
      name,
      kind,
      top: rect.y,
      box: rect.y + rect.height / 2,
      words: words.length ? (top + bottom) / 2 : null,
      each: lines.filter((line) => line === lines.find((first) => first.set === line.set)).map(middle),
      over: top - rect.y,
      under: rect.y + rect.height - bottom,
      signs: mine
        .filter((p) => p.what === "sign")
        .map((p) => {
          const last = p.set === null ? undefined : lines.findLast((line) => line.set === p.set);
          return { name: p.name, middle: middle(p), ends: last ? middle(last) : null, whole: p.whole === true };
        }),
      unread: parts.filter((p) => p.control === i && !ink.has(p)).map((p) => p.name),
      loose,
    };
  });
}

/**
 * What stands off the middle line, in words. A sign alone is held to its
 * box. In a row of several lines each sign belongs to one of them, as a
 * mark to the name, or to the row as a whole, and the arrow at its end to
 * the row alone. Over several lines a name has its type's icon beside the
 * first, and the mark that follows its last word on the last.
 */
export function offTheLine(painted: readonly Painted[], where: string): string[] {
  return painted.flatMap(({ name, kind, box, words, each, over, under, signs, unread, loose }) => {
    const row = loose !== "" && words !== null;
    const lines = row ? [...each, box] : [words ?? box];
    const off = ({ middle, ends, whole }: Painted["signs"][number]) => Math.min(...(ends !== null ? [ends] : row && whole ? [box] : lines).map((line) => Math.abs(middle - line)));
    const at = `${where}: ${kind} "${name}"`;
    return [
      ...(unread.length === 0 ? [] : [`${at}: no ink found for its ${unread.join(" and ")}`]),
      ...(loose === "" || row ? [] : [`${at} shows "${loose}" outside its words`]),
      ...(words !== null && !row && Math.abs(over - under) > SAME_ROOM ? [`${at} has ${over.toFixed(2)} px over its words and ${under.toFixed(2)} under`] : []),
      ...signs.filter((sign) => off(sign) > ON_ONE_LINE).map((sign) => `${at}: its ${sign.name} stands ${off(sign).toFixed(2)} px off the middle of its ${words === null ? "box" : row && sign.whole ? "row" : "words"}`),
    ];
  });
}
