import type { Page } from "playwright-core";

/**
 * Layout checks run inside the page (docs/design/ux-pass.md, rules 10 and
 * 11). The e2e files compile without the DOM's types, so each function
 * names the little of the DOM it reads, and Playwright sends it to the page
 * as source, so it uses nothing from this module's scope.
 *
 * Under the interface size (docs/design/m6-players.md, section 5.12) a
 * rectangle is in the screen's pixels and `scrollWidth`, `clientWidth` and a
 * computed style are in the layout's own, so each check divides the first by
 * the scale the app draws at.
 */

type Rect = { left: number; right: number; top: number; bottom: number; width: number; height: number };
type El = {
  tagName: string;
  id: string;
  textContent: string | null;
  parentElement: El | null;
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
  style: { display: string };
  getBoundingClientRect(): Rect;
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
  closest(selector: string): El | null;
  querySelectorAll(selector: string): ArrayLike<El>;
};
type Style = { display: string; visibility: string; position: string; zIndex: string; overflowX: string; textOverflow: string; fontSize: string; paddingLeft: string; paddingRight: string; borderRightWidth: string; getPropertyValue(name: string): string };
type Doc = {
  documentElement: { scrollWidth: number; clientWidth: number };
  querySelectorAll(selector: string): ArrayLike<El>;
};
type Win = { document: Doc; getComputedStyle(el: El): Style; HTMLElement: abstract new () => unknown };

/**
 * Every element that overflows its container sideways, the page itself
 * when it scrolls sideways, and every many-line field cut below its text,
 * which grows with it instead of scrolling. An element overflows when its content is wider
 * than its own box, or when its box reaches past its parent's. Two shapes
 * are allowed, because they are the tidy answer to a narrow screen: a row
 * marked `data-scrolls-sideways` (tab rows, chip rows), and a box that
 * clips its text with an ellipsis. A control without a box, marked
 * `data-hangs`, may also reach 16 px past its column, since its letters or
 * its drawing stand on the column's edge and its target around them
 * (docs/design/ux-pass.md, section 6). A question that opens over its own
 * line, marked `data-opens-over`, lies past its place on purpose. The
 * window itself never gives.
 */
export function sidewaysOverflow(): string[] {
  const w = globalThis as unknown as Win;
  const doc = w.document;
  const problems: string[] = [];
  const name = (el: El) => {
    const label = el.getAttribute("aria-label") ?? (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
    return `<${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}> "${label}"`;
  };
  const shown = (el: El, style: Style) => {
    if (style.display === "none" || style.display === "contents" || style.visibility === "hidden") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  };
  const root = doc.querySelectorAll("#root")[0];
  const scale = Number(root && w.getComputedStyle(root).getPropertyValue("--hoard-ui")) || 1;
  /** How far a control without a box reaches past the letters or the drawing that stand on its column's edge: 12 px, and 5 more for the arrow of the way back. */
  const HANGS = 17;
  /** What `el` holds past its end once the controls that hang past it are left out. What lies over its own border, as a picked choice's ring does, is still inside it. */
  const heldPast = (el: El) => {
    // `scrollWidth` starts inside the border.
    const border = Number.parseFloat(w.getComputedStyle(el).borderRightWidth) || 0;
    const over = el.scrollWidth - el.clientWidth - border;
    const end = el.getBoundingClientRect().right;
    // A menu lies over the page and is no part of the box it hangs from, as a face that is narrower than its own menu. Whether it stays in the window is asked of the menu itself.
    if (Array.from(el.querySelectorAll("[data-opens-over]")).some((menu) => Math.abs((menu.getBoundingClientRect().right - end) / scale - over) <= 2)) return 0;
    if (over > HANGS + 1) return over;
    const hanging = Array.from(el.querySelectorAll("[data-hangs]")).map((h) => (h.getBoundingClientRect().right - end) / scale);
    return hanging.some((past) => Math.abs(past - over) <= 2) ? 0 : over;
  };
  const truncates = (style: Style) => style.overflowX !== "visible" && style.textOverflow === "ellipsis";

  const view = doc.documentElement.clientWidth;
  if (doc.documentElement.scrollWidth > view + 1) problems.push(`the page scrolls sideways: ${doc.documentElement.scrollWidth} px of content in ${view} px`);

  for (const el of Array.from(doc.querySelectorAll("body *"))) {
    const style = w.getComputedStyle(el);
    if (!shown(el, style)) continue;
    // A screen reader's words, 1 px and clipped on purpose.
    if (el.getBoundingClientRect().width / scale <= 1.01 && style.position === "absolute") continue;
    const box = el.getBoundingClientRect();
    const sideways = el.hasAttribute("data-scrolls-sideways");

    // A text field scrolls its own text, so a long address in one is no overflow.
    const field = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    if (el instanceof w.HTMLElement && style.display !== "inline" && !sideways && !field && !truncates(style) && heldPast(el) > 1) {
      problems.push(`${name(el)} holds ${el.scrollWidth} px of content in ${el.clientWidth} px`);
    }

    if (el.tagName === "TEXTAREA" && el.scrollHeight > el.clientHeight + 1) problems.push(`${name(el)} shows ${el.clientHeight} px of its ${el.scrollHeight} px of text`);

    if (style.position === "fixed" || el.hasAttribute("data-opens-over")) {
      if (box.left < -1 || box.right > view + 1) problems.push(`${name(el)} reaches past the window: ${Math.round(box.left)} to ${Math.round(box.right)} of ${view} px`);
      continue;
    }
    const parent = el.parentElement;
    if (!parent || parent.tagName === "HTML") continue;
    const parentStyle = w.getComputedStyle(parent);
    if (parent.hasAttribute("data-scrolls-sideways") || truncates(parentStyle)) continue;
    const outer = parent.getBoundingClientRect();
    const give = (el.hasAttribute("data-hangs") ? HANGS * scale : 0) + 1;
    if (box.left < outer.left - give || box.right > outer.right + give) {
      problems.push(`${name(el)} reaches past its container ${name(parent)}: ${Math.round(box.left)} to ${Math.round(box.right)} in ${Math.round(outer.left)} to ${Math.round(outer.right)}`);
    }
  }
  return problems;
}

/** Draws every word of the page twice as large, as a reader's own letters may be, and leaves what is measured in pixels as it is. Runs in the page. */
export function doubleLetters(): void {
  type El = { style: { fontSize: string; lineHeight: string } };
  type Win = { document: { querySelectorAll(s: string): ArrayLike<El> }; getComputedStyle(el: El): { fontSize: string; lineHeight: string } };
  const w = globalThis as unknown as Win;
  const all = Array.from(w.document.querySelectorAll("body *")).map((el) => ({ el, now: w.getComputedStyle(el) }));
  const twice = (px: string) => `${Number.parseFloat(px) * 2}px`;
  const sizes = all.map(({ el, now }) => ({ el, letters: twice(now.fontSize), line: now.lineHeight.endsWith("px") ? twice(now.lineHeight) : now.lineHeight }));
  for (const { el, letters, line } of sizes) {
    el.style.fontSize = letters;
    el.style.lineHeight = line;
  }
}

/** Every button and link drawn as one, whose words reach past it or whose box reaches past its place: any box around it, or the window. And one with a sign among its words. The page's own text is none of theirs, nor is a field, whose words scroll in it, and one that ends in an ellipsis is cut on purpose. */
export function buttonsPast(): string[] {
  const w = globalThis as unknown as Win;
  const root = w.document.querySelectorAll("#root")[0];
  const scale = Number(root && w.getComputedStyle(root).getPropertyValue("--hoard-ui")) || 1;
  const view = w.document.documentElement.clientWidth;
  return Array.from(w.document.querySelectorAll('[data-kind]:not([data-kind="type"])')).flatMap((el) => {
    const box = el.getBoundingClientRect();
    if (box.width === 0 || w.getComputedStyle(el).visibility === "hidden" || el.closest(".ProseMirror, [data-scrolls-sideways]")) return [];
    const said = `"${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 50)}"`;
    // The strip that a finger finds past an asked question's words, up to where its icon stood, counts for as much as words that reach past the button.
    const strips = Array.from(el.querySelectorAll("[data-hangs]:empty"));
    for (const strip of strips) strip.style.display = "none";
    const wide = el.scrollWidth;
    for (const strip of strips) strip.style.display = "";
    const past = [wide - el.clientWidth > 1 ? `${said} holds ${wide} px of words in ${el.clientWidth} px` : ""];
    // Its gaps stand between its parts, so a sign written among the words has none.
    // The mark that ends a name keeps its own room (client/components/MarkedName.tsx).
    if (el.querySelectorAll("[data-words] svg:not([data-ends-name] svg)").length > 0) past.push(`${said} has a sign among its words`);
    // Its target may reach 16 px past the edge that its letters stand on.
    const give = (el.hasAttribute("data-hangs") || el.closest("[data-hangs]") ? 16 * scale : 0) + 1;
    let place = view;
    for (let around = el.parentElement; around && around.tagName !== "BODY"; around = around.parentElement) {
      const { display, position } = w.getComputedStyle(around);
      if (display === "contents") continue;
      place = Math.min(place, around.getBoundingClientRect().right);
      // What lies over the page stands in the window, whatever it is written inside.
      if (position === "fixed") break;
    }
    if (box.right > place + give) past.push(`${said} ends ${Math.round(box.right - place)} px past its place`);
    return past.filter((one) => one !== "");
  });
}

/**
 * Every box that scrolls further than what it shows, because of words drawn
 * nowhere that only a screen reader reads. They are `position: absolute`,
 * so in a box that scrolls and holds no place of its own they count for the
 * page around it, as far down as its content goes, and a focus or a
 * `scrollIntoView` then takes what is on top out of sight. For the
 * measuring a sheet of styles takes them out of every box, since a change
 * of their own attributes inside the editor would be read as an edit, and
 * hiding them would take the focus from one that has it.
 */
export function hiddenRoom(): string[] {
  type Box = { tagName: string; id: string; scrollWidth: number; scrollHeight: number };
  type Sheet = { replaceSync(css: string): void };
  const w = globalThis as unknown as {
    document: { scrollingElement: Box; adoptedStyleSheets: Sheet[]; querySelectorAll(selector: string): ArrayLike<Box> };
    getComputedStyle(el: Box): { overflowX: string; overflowY: string };
    CSSStyleSheet: new () => Sheet;
  };
  const doc = w.document;
  const scrolls = (el: Box) => {
    const { overflowX, overflowY } = w.getComputedStyle(el);
    return [overflowX, overflowY].some((flow) => flow === "auto" || flow === "scroll");
  };
  const boxes = [doc.scrollingElement, ...Array.from(doc.querySelectorAll("body *")).filter(scrolls)];
  const size = (el: Box) => [el.scrollWidth, el.scrollHeight] as const;
  const all = boxes.map(size);
  const away = new w.CSSStyleSheet();
  away.replaceSync('.hoard-sr, [style*="inset(50%)"] { position: fixed !important; top: 0 !important; left: 0 !important }');
  doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, away];
  const seen = boxes.map(size);
  doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter((sheet) => sheet !== away);
  return boxes.flatMap((el, i) => {
    const [wide, tall] = [all[i]![0] - seen[i]![0], all[i]![1] - seen[i]![1]];
    return wide > 1 || tall > 1 ? [`<${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}> scrolls ${wide} by ${tall} px further than what it shows, for words drawn nowhere`] : [];
  });
}

/**
 * Every control smaller than a 44 px target of the layout, which the
 * interface size makes smaller or larger with everything else, and every
 * field under 16 px text on the screen, which iOS zooms into. A radio
 * button or a checkbox holds no text. A checklist's box alone is as tall as its
 * line of text, at least 24 px, since a taller one would tick the next
 * item (docs/design/ux-pass.md, section 5).
 */
export function smallTargets(): string[] {
  const w = globalThis as unknown as Win;
  const problems: string[] = [];
  const root = w.document.querySelectorAll("#root")[0];
  const scale = Number(root && w.getComputedStyle(root).getPropertyValue("--hoard-ui")) || 1;
  for (const el of Array.from(w.document.querySelectorAll("a[href], button, input, select, textarea, [role=button], [role=tab]"))) {
    const style = w.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || el.closest("[hidden]")) continue;
    const box = el.getBoundingClientRect();
    if (box.width === 0 && box.height === 0) continue;
    const label = `<${el.tagName.toLowerCase()}> "${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40)}"`;
    const tall = el.tagName === "INPUT" && el.closest('ul[data-type="taskList"]') !== null ? 24 : 44;
    const [width, height] = [box.width / scale, box.height / scale];
    if (height < tall - 0.5 || width < 44 - 0.5) problems.push(`${label} is ${Math.round(width)} by ${Math.round(height)} px`);
    const letters = Number.parseFloat(style.fontSize) * scale;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) && !/^(radio|checkbox)$/.test(el.getAttribute("type") ?? "") && letters < 16 - 0.01) problems.push(`${label} has ${letters.toFixed(1)} px text`);
  }
  return problems;
}

/**
 * Two controls whose targets overlap, where a tap near the edge of one
 * lands on the other. A target can reach past the line it is drawn on
 * (docs/design/ux-pass.md, section 5), which `smallTargets()` cannot see,
 * and words without a box reach 12 px past their letters, over a control
 * that stands right before them. No row here starts so. In RaccoonVTT the
 * target of such words ends 8 px before them (`follows` of its `Line`).
 * A link inside a page's text is as tall as its line, as WCAG 2.5.8 allows.
 * The parts of one choice share the edge between them, and what lies over
 * the page or stays while it scrolls hides what is under it.
 */
export function overlappingTargets(): string[] {
  const w = globalThis as unknown as Win;
  const layers = new Map<El, El | null>();
  /** What an element lies in that stands apart from the page's flow: a menu, a sheet, or a foot that stays. */
  const layer = (el: El): El | null => {
    if (!layers.has(el)) {
      const { position, zIndex } = w.getComputedStyle(el);
      const apart = position === "fixed" || position === "sticky" || (position === "absolute" && zIndex !== "auto");
      layers.set(el, apart || el.parentElement === null ? el : layer(el.parentElement));
    }
    return layers.get(el)!;
  };
  const targets = Array.from(w.document.querySelectorAll("a[href], button, input, select, textarea, [role=button], [role=tab]")).filter((el) => {
    const box = el.getBoundingClientRect();
    return w.getComputedStyle(el).visibility !== "hidden" && box.width > 1 && box.height > 1 && !(el.tagName === "A" && el.closest(".hoard-editor, .hoard-body") !== null);
  });
  const name = (el: El) => `<${el.tagName.toLowerCase()}> "${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40)}"`;
  return targets.flatMap((el, i) => {
    const a = el.getBoundingClientRect();
    return targets.slice(i + 1).flatMap((other) => {
      const choice = el.closest('[role="radiogroup"]');
      if (layer(el) !== layer(other) || (choice !== null && choice === other.closest('[role="radiogroup"]'))) return [];
      const b = other.getBoundingClientRect();
      const wide = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const tall = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      return wide > 0.5 && tall > 0.5 ? [`${name(el)} and ${name(other)} overlap by ${Math.round(wide)} by ${Math.round(tall)} px`] : [];
    });
  });
}

/**
 * Breadcrumbs that lose a crumb (docs/design/m2-campaigns.md, section 8,
 * and docs/design/ux-pass.md, rule 11): a crumb of more than 3 characters
 * drawn narrower than 3ch, about one character and its ellipsis, or than
 * its whole words when they are narrower, a crumb of 3 or fewer cut at all,
 * a "/" with no crumb drawn just before it, and the page's own crumb cut
 * while a crumb before it still has room to give. On a phone it is the
 * other way round: the step before is the way back, so it is cut only once
 * the page's own crumb, which its title below repeats, has given its room.
 */
export function crumbProblems(): string[] {
  type Node = {
    tagName: string;
    textContent: string | null;
    previousElementSibling: Node | null;
    style: Record<string, string>;
    getBoundingClientRect(): Rect;
    getAttribute(name: string): string | null;
    querySelectorAll(selector: string): ArrayLike<Node>;
    append(node: Node): void;
    remove(): void;
  };
  const w = globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<Node>; createElement(t: string): Node; createRange(): { selectNodeContents(node: Node): void; getBoundingClientRect(): Rect } }; getComputedStyle(el: Node): Style; matchMedia(query: string): { matches: boolean } };
  const problems: string[] = [];
  const root = w.document.querySelectorAll("#root")[0];
  const scale = Number(root && w.getComputedStyle(root).getPropertyValue("--hoard-ui")) || 1;
  const phone = w.matchMedia(`(width < ${640 * scale}px)`).matches;
  const widthOf = (el: { getBoundingClientRect(): Rect }) => el.getBoundingClientRect().width / scale;
  /** All that a box holds, also where it is cut. `scrollWidth` says it in whole pixels alone, which hides a cut of less than one. */
  const heldWidth = (el: Node) => {
    const held = w.document.createRange();
    held.selectNodeContents(el);
    return widthOf(held);
  };
  const hidden = '[aria-hidden="true"]';
  for (const nav of Array.from(w.document.querySelectorAll('nav[aria-label="Breadcrumb"]'))) {
    const probe = w.document.createElement("span");
    probe.style.display = "inline-block";
    probe.style.width = "3ch";
    nav.append(probe);
    const threeCh = widthOf(probe);
    probe.remove();
    for (const separator of Array.from(nav.querySelectorAll(hidden))) {
      const before = separator.previousElementSibling;
      if (!before || widthOf(before) < 1) problems.push(`a breadcrumb "/" has no crumb drawn before it`);
    }
    const spare: boolean[] = [];
    const cut: boolean[] = [];
    const short: string[] = [];
    let taken = 0;
    for (const item of Array.from(nav.querySelectorAll("li"))) {
      taken += widthOf(item);
      const words = [item, ...Array.from(item.querySelectorAll("*"))].find((el) => el.getAttribute("aria-hidden") !== "true" && w.getComputedStyle(el).textOverflow === "ellipsis");
      if (!words) continue;
      const separators = Array.from(words.querySelectorAll(hidden));
      const between = separators.reduce((sum, el) => sum + widthOf(el), 0);
      const text = separators.reduce((t, el) => t.replace(el.textContent ?? "", ""), words.textContent ?? "").trim();
      // What a finger hits past a step that goes somewhere is none of its words.
      const { paddingLeft, paddingRight } = w.getComputedStyle(words);
      const around = between + Number.parseFloat(paddingLeft) + Number.parseFloat(paddingRight);
      const drawn = widthOf(words) - around;
      const whole = heldWidth(words) - between;
      const least = [...text].length > 3 ? Math.min(threeCh, whole) : whole;
      if (drawn + 1 < least) problems.push(`the breadcrumb "${text.slice(0, 20)}" is ${Math.round(drawn)} px, under its least of ${Math.round(least)} px`);
      // The room a step's 44 px target needs is none that it could give.
      spare.push(drawn > Math.max(least, words.tagName === "A" ? 44 - around : 0) + 1);
      cut.push(drawn + 1 < whole);
      if (drawn + 0.1 < whole) short.push(text.slice(0, 20));
    }
    if (short.length > 0 && taken + 1 < widthOf(nav)) problems.push(`the breadcrumb "${short[0]}" is cut beside ${Math.round(widthOf(nav) - taken)} px of free room`);
    if (!phone && cut.at(-1) && spare.slice(0, -1).some(Boolean)) problems.push("the page's own breadcrumb is cut while a crumb before it has room to give");
    if (phone && spare.at(-1) && cut.slice(0, -1).some(Boolean)) problems.push("the way back is cut while the page's own breadcrumb has room to give");
  }
  return problems;
}

/**
 * Every word of the page's title and of a list's rows that breaks inside
 * itself, but for one of more than 12 letters, which no phone has the room
 * for. A writer's title is a field, whose lines nothing in a page can read,
 * so its words are laid out once more in a box like it.
 */
export function brokenWords(): string[] {
  type Range = { setStart(n: Node, i: number): void; setEnd(n: Node, i: number): void; getClientRects(): ArrayLike<Rect> };
  type Node = { nodeType: number; textContent: string | null; value?: string; clientWidth: number; childNodes: ArrayLike<Node>; previousSibling: Node | null; parentElement: Node; style: Record<string, string>; getBoundingClientRect(): Rect; append(n: Node): void; remove(): void };
  const w = globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<Node>; createElement(t: string): Node; createRange(): Range }; getComputedStyle(el: Node): Record<string, string> };
  const problems: string[] = [];
  const read = (el: Node, what: string) => {
    for (const node of Array.from(el.childNodes).filter((n) => n.nodeType === 3)) {
      for (const word of (node.textContent ?? "").matchAll(/\S+/g)) {
        if (word[0].length > 12) continue;
        const range = w.document.createRange();
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        if (new Set(Array.from(range.getClientRects()).map((r) => Math.round(r.top))).size > 1) problems.push(`${what} breaks inside "${word[0]}"`);
      }
    }
  };
  for (const title of Array.from(w.document.querySelectorAll('main h1, main textarea[aria-label="Title"]'))) {
    if (title.value === undefined) {
      read(title, "the title");
      continue;
    }
    const { fontFamily, fontSize, fontWeight, letterSpacing } = w.getComputedStyle(title);
    const like = w.document.createElement("div");
    Object.assign(like.style, { position: "absolute", visibility: "hidden", width: `${title.clientWidth}px`, overflowWrap: "anywhere", whiteSpace: "pre-wrap", fontFamily, fontSize, fontWeight, letterSpacing });
    like.textContent = title.value;
    title.parentElement.append(like);
    read(like, "the title");
    like.remove();
  }
  // A name's mark goes with its last word, over the room that holds for it (client/components/MarkedName.tsx).
  for (const mark of Array.from(w.document.querySelectorAll("[data-ends-name]"))) {
    const name = mark.previousSibling!.childNodes[0]!;
    const range = w.document.createRange();
    range.setStart(name, name.textContent!.length - 1);
    range.setEnd(name, name.textContent!.length);
    const [letter, sign] = [range.getClientRects()[0]!, mark.getBoundingClientRect()];
    if (letter.width > 0 && (sign.top + sign.bottom < 2 * letter.top || sign.top + sign.bottom > 2 * letter.bottom || Math.abs(sign.left - letter.right) > 12)) problems.push(`a mark stands apart from "${name.textContent!.slice(-20)}"`);
  }
  // What shows nothing now holds the room of other words.
  for (const words of Array.from(w.document.querySelectorAll("main li [data-words], main li [data-words] span"))) if (w.getComputedStyle(words).visibility !== "hidden") read(words, "a row");
  return problems;
}

/**
 * Waits for what is moving to settle, such as the phone's index sliding in
 * from the edge, which stands past the window until it has. An animation
 * that never ends, such as a blinking cursor, is not waited for.
 */
async function settled(page: Page): Promise<void> {
  await page.evaluate(() => {
    type Moving = { finished: Promise<unknown>; effect: { getComputedTiming(): { endTime?: number | string } } | null };
    const moving = (globalThis as unknown as { document: { getAnimations(): Moving[] } }).document.getAnimations();
    return Promise.all(moving.filter((a) => Number.isFinite(Number(a.effect?.getComputedTiming().endTime))).map((a) => a.finished.catch(() => undefined)));
  });
}

/** Words that hold a box of words (client/components/Words.tsx), whose lines after the first would lie under what comes next. */
export function wordsInWords(): string[] {
  const w = globalThis as unknown as Win;
  return Array.from(w.document.querySelectorAll("[data-words] [data-words]"), (el) => `the words "${(el.textContent ?? "").slice(0, 40)}" stand in other words`);
}

/** Every control that a screen reader has no words for: a field without a label, and a button or a link that shows a sign alone and has none either. */
export function namelessControls(): string[] {
  type Control = El & { labels?: ArrayLike<El> | null };
  const w = globalThis as unknown as Win & { document: { getElementById(id: string): El | null } };
  const problems: string[] = [];
  for (const el of Array.from(w.document.querySelectorAll("a[href], button, input, select, textarea, [role=textbox], [role=combobox]")) as Control[]) {
    const box = el.getBoundingClientRect();
    if ((box.width === 0 && box.height === 0) || w.getComputedStyle(el).visibility === "hidden" || el.closest("[aria-hidden=true]")) continue;
    // What a field holds is its value and not its name.
    const field = /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) || /^(textbox|combobox)$/.test(el.getAttribute("role") ?? "");
    const named = (el.getAttribute("aria-labelledby") ?? "").split(" ").map((id) => w.document.getElementById(id)?.textContent);
    const pictures = Array.from(el.querySelectorAll("img"), (img) => img.getAttribute("alt"));
    const words = [el.getAttribute("aria-label"), ...named, ...Array.from(el.labels ?? [], (label) => label.textContent), ...(field ? [] : [el.textContent, ...pictures])];
    if (words.every((text) => (text ?? "").trim() === "")) problems.push(`<${el.tagName.toLowerCase()}${el.id === "" ? "" : ` id="${el.id}"`}> has no name`);
  }
  return problems;
}

/** What stands past its place, anything sideways, what only hidden words make room to scroll to and words in words, and every control without a name. */
export async function checkSideways(page: Page): Promise<string[]> {
  await settled(page);
  return [...(await page.evaluate(sidewaysOverflow)), ...(await page.evaluate(hiddenRoom)), ...(await page.evaluate(wordsInWords)), ...(await page.evaluate(namelessControls))];
}

export function checkTargets(page: Page): Promise<string[]> {
  return page.evaluate(smallTargets);
}

export function checkOverlaps(page: Page): Promise<string[]> {
  return page.evaluate(overlappingTargets);
}

export function checkCrumbs(page: Page): Promise<string[]> {
  return page.evaluate(crumbProblems);
}

export function checkWords(page: Page): Promise<string[]> {
  return page.evaluate(brokenWords);
}
