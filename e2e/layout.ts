import type { Page } from "playwright-core";

/**
 * Layout checks run inside the page (docs/design/ux-pass.md, rules 10 and
 * 11). The e2e files compile without the DOM's types, so each function
 * names the little of the DOM it reads, and Playwright sends it to the page
 * as source, so it uses nothing from this module's scope.
 */

type Rect = { left: number; right: number; width: number; height: number };
type El = {
  tagName: string;
  id: string;
  textContent: string | null;
  parentElement: El | null;
  scrollWidth: number;
  clientWidth: number;
  getBoundingClientRect(): Rect;
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
  closest(selector: string): El | null;
};
type Style = { display: string; visibility: string; position: string; overflowX: string; textOverflow: string; fontSize: string };
type Doc = {
  documentElement: { scrollWidth: number; clientWidth: number };
  querySelectorAll(selector: string): ArrayLike<El>;
};
type Win = { document: Doc; getComputedStyle(el: El): Style; HTMLElement: abstract new () => unknown };

/**
 * Every element that overflows its container sideways, and the page itself
 * when it scrolls sideways. An element overflows when its content is wider
 * than its own box, or when its box reaches past its parent's. Two shapes
 * are allowed, because they are the tidy answer to a narrow screen: a row
 * marked `data-scrolls-sideways` (tab rows, chip rows), and a box that
 * clips its text with an ellipsis.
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
  const truncates = (style: Style) => style.overflowX !== "visible" && style.textOverflow === "ellipsis";

  const view = doc.documentElement.clientWidth;
  if (doc.documentElement.scrollWidth > view + 1) problems.push(`the page scrolls sideways: ${doc.documentElement.scrollWidth} px of content in ${view} px`);

  for (const el of Array.from(doc.querySelectorAll("body *"))) {
    const style = w.getComputedStyle(el);
    if (!shown(el, style)) continue;
    // A screen reader's words, 1 px and clipped on purpose.
    if (el.getBoundingClientRect().width <= 1 && style.position === "absolute") continue;
    const box = el.getBoundingClientRect();
    const sideways = el.hasAttribute("data-scrolls-sideways");

    // A text field scrolls its own text, so a long address in one is no overflow.
    const field = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    if (el instanceof w.HTMLElement && style.display !== "inline" && !sideways && !field && !truncates(style) && el.scrollWidth > el.clientWidth + 1) {
      problems.push(`${name(el)} holds ${el.scrollWidth} px of content in ${el.clientWidth} px`);
    }

    if (style.position === "fixed") {
      if (box.left < -1 || box.right > view + 1) problems.push(`${name(el)} reaches past the window: ${Math.round(box.left)} to ${Math.round(box.right)} of ${view} px`);
      continue;
    }
    const parent = el.parentElement;
    if (!parent || parent.tagName === "HTML") continue;
    const parentStyle = w.getComputedStyle(parent);
    if (parent.hasAttribute("data-scrolls-sideways") || truncates(parentStyle)) continue;
    const outer = parent.getBoundingClientRect();
    if (box.left < outer.left - 1 || box.right > outer.right + 1) {
      problems.push(`${name(el)} reaches past its container ${name(parent)}: ${Math.round(box.left)} to ${Math.round(box.right)} in ${Math.round(outer.left)} to ${Math.round(outer.right)}`);
    }
  }
  return problems;
}

/** Every control smaller than a 44 px target, and every field under 16 px text, which iOS zooms into. */
export function smallTargets(): string[] {
  const w = globalThis as unknown as Win;
  const problems: string[] = [];
  for (const el of Array.from(w.document.querySelectorAll("a[href], button, input, select, textarea, [role=button], [role=tab]"))) {
    const style = w.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || el.closest("[hidden]")) continue;
    const box = el.getBoundingClientRect();
    if (box.width === 0 && box.height === 0) continue;
    const label = `<${el.tagName.toLowerCase()}> "${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40)}"`;
    if (box.height < 44 - 0.5 || box.width < 44 - 0.5) problems.push(`${label} is ${Math.round(box.width)} by ${Math.round(box.height)} px`);
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) && Number.parseFloat(style.fontSize) < 16) problems.push(`${label} has ${style.fontSize} text`);
  }
  return problems;
}

export function checkSideways(page: Page): Promise<string[]> {
  return page.evaluate(sidewaysOverflow);
}

export function checkTargets(page: Page): Promise<string[]> {
  return page.evaluate(smallTargets);
}
