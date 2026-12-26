import { useEffect, useLayoutEffect, useRef, useState, type AnchorHTMLAttributes, type ButtonHTMLAttributes, type CSSProperties, type ReactNode, type Ref, type RefObject, type SelectHTMLAttributes } from "react";
import { clicks, drawn, MENU_SIGN, menuLines, stateOf } from "../lib/kinds.ts";
import { screenWidth } from "../lib/scale.ts";
import { color, font, gap, leading, radius, space, touch, weight, wholeLine } from "../lib/theme.ts";
import { Sign } from "./Button.tsx";
import { selectOff, selectStyle } from "./Field.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { Link } from "./Link.tsx";
import { actedHere, underSheet, useMenuGuard, useUnderSheet } from "./rowsInPlace.ts";
import { Words } from "./Words.tsx";

/*
 * What an Open shows over the page (docs/design/ux-pass.md, section 6): a
 * list of lines, each a plain button or link. It is no `role="menu"`, which
 * would take the arrow keys and leave Tab out.
 */

/** A menu's box, wherever it hangs. Its lines touch, and its corners leave them room. */
export const menuBox: CSSProperties = {
  position: "absolute",
  zIndex: 10,
  boxSizing: "border-box",
  width: `min(304px, calc(${screenWidth(100)} - ${space(8)}px))`,
  padding: space(1.75),
  borderRadius: radius.md,
  border: `1px solid ${color.border}`,
  background: color.surfaceRaised,
  color: color.text,
  boxShadow: "0 8px 24px rgba(0, 0, 0, 0.4)",
  display: "flex",
  flexDirection: "column",
};

/** How far a menu stands under what opens it. */
export const UNDER_BUTTON = space(1.5);

/**
 * A menu under the `button` that opens it, over the page, so nothing moves
 * as it opens. It stands right after the button in a box of their own that
 * is `position: relative`, which keeps it next in the tab order, on that
 * box's right edge or on its left one. `style` is for one that stands
 * elsewhere, as over a phone's bar. `itself` is for one that no press
 * opened just now (`useMenuOpen()`).
 */
export function Menu({ id, label, edge = "right", button, itself = false, close, style, children }: { id: string; label: string; edge?: "left" | "right"; button: RefObject<HTMLElement | null>; itself?: boolean; close: () => void; style?: CSSProperties; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const guard = useMenuGuard(true, box, itself);
  useClosesOutside(true, box, button, close);
  return (
    <div ref={box} {...guard} id={id} role="group" aria-label={label} data-opens-over="" style={{ ...menuBox, top: `calc(100% + ${UNDER_BUTTON}px)`, [edge]: 0, ...style }}>
      {children}
    </div>
  );
}

/**
 * Whether a menu is open whose actions may be refused after a tap beside it
 * closed it. Each of the `refusals` then opens it again as it comes, with
 * its words under the line they are about, rather than going unsaid. Never
 * under a sheet, where nobody would see it, nor while one that was asked
 * for still loads: it waits until that closes.
 * `itself` says that the menu came up so, at a moment that nobody chose.
 */
export function useMenuOpen(refusals: readonly (string | null)[]): { open: boolean; itself: boolean; setOpen: (open: boolean) => void } {
  const [open, setOpen] = useState<"pressed" | "refused" | null>(null);
  // Draws again as a sheet closes, for the refusal that waited.
  useUnderSheet();
  const heard = useRef<readonly (string | null)[]>([]);
  const unsaid = useRef(false);
  useLayoutEffect(() => {
    if (refusals.some((words, i) => words !== null && words !== heard.current[i])) unsaid.current = true;
    heard.current = refusals;
    // Read now, since a sheet asked for in this same draw is counted only once it is drawn.
    if (!unsaid.current || underSheet()) return;
    unsaid.current = false;
    if (refusals.some((words) => words !== null)) setOpen((was) => was ?? "refused");
  });
  return { open: open !== null, itself: open === "refused", setOpen: (opens) => setOpen(opens ? "pressed" : null) };
}

type CloseWatcherLike = { onclose: (() => void) | null; destroy: () => void };

/**
 * Closes what hangs over the page: on Escape, which gives the focus back to
 * the `button` that opened it unless it never left the page's text, as over
 * a phone's keyboard, on a press anywhere else, as the focus goes
 * somewhere else, and on the browser's Back. An Android phone's Back closes
 * it and stays on the page, as it does with the app's sheets, where the
 * browser has a CloseWatcher. Anywhere else Back leaves the page. Under a
 * sheet Escape is the sheet's. The person closes it by each of these, so
 * their next press counts at once (`useGuardAsTaken()`).
 */
export function useClosesOutside(open: boolean, box: RefObject<HTMLElement | null>, button: RefObject<HTMLElement | null>, close: () => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const shut = () => {
      actedHere();
      latest.current();
    };
    const outside = (e: Event) => {
      const at = e.target as Node;
      if (!box.current?.contains(at) && !button.current?.contains(at)) shut();
    };
    const back = () => {
      const at = document.activeElement;
      const leaves = at === null || at === document.body || box.current?.contains(at) === true;
      shut();
      if (leaves) button.current?.focus();
    };
    const escape = (e: KeyboardEvent) => {
      // The page's text keeps the browser from every Escape in it, whether or not the text has a use for it, so there that says nothing.
      const taken = e.defaultPrevented && !(e.target as HTMLElement).isContentEditable;
      if (e.key !== "Escape" || taken || underSheet()) return;
      // Handled, so the CloseWatcher does not answer the same key again.
      e.preventDefault();
      back();
    };
    const Watcher = (window as unknown as { CloseWatcher?: new () => CloseWatcherLike }).CloseWatcher;
    const watcher = Watcher === undefined ? null : new Watcher();
    if (watcher !== null) watcher.onclose = back;
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    window.addEventListener("popstate", shut);
    return () => {
      watcher?.destroy();
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("popstate", shut);
    };
  }, [open, box, button]);
}

type Line = { sign: IconName | null; end?: ReactNode; children: ReactNode };

const oneLine: CSSProperties = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };

/** A line's sign, its words and what ends it. The sign and what ends the line are quieter than the words, unless they are as red or as dim as those. Without a sign the words still start where the others' do. They keep to one line and end in an ellipsis, unless a line `wraps`. */
function Parts({ sign, quiet = true, wraps = false, end, busy = false, doing, children }: Line & { quiet?: boolean; wraps?: boolean; busy?: boolean; doing?: string | undefined }) {
  return (
    <>
      <span style={{ flex: `0 0 ${MENU_SIGN}px`, display: "inline-flex", color: quiet ? color.textMuted : "inherit" }}>
        {sign !== null && <Sign name={sign} size={MENU_SIGN} busy={busy} doing={doing} />}
      </span>
      <Words style={{ flex: "1 1 auto", ...(wraps ? { whiteSpace: "normal" } : oneLine) }}>{children}</Words>
      {end !== undefined && <span style={{ flex: "0 0 auto", display: "inline-flex", color: quiet ? color.textMuted : "inherit" }}>{end}</span>}
    </>
  );
}

/** From a menu's inner edge to the end of what stands in it as a form does: a list on its line, a step's button. */
export const MENU_STEP_EDGE = space(2.5);

/** From a menu's inner edge to its lines' words. */
export const MENU_WORDS_EDGE = menuLines.actLine.box.paddingInline + 1 + MENU_SIGN + space(3);

const across: CSSProperties = { width: "100%", minWidth: 0, justifyContent: "flex-start", gap: space(3), textAlign: "left" };

/** A line that does something now, or with `kind="remove"` takes something away, which stays red with its bin. One that opens more says so with `aria-expanded` and an arrow at its `end`. */
export function MenuLine({ kind = "act", sign, end, wraps = false, disabled = false, doing, onClick, style, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & Line & { kind?: "act" | "remove"; wraps?: boolean; doing?: string; ref?: Ref<HTMLButtonElement> }) {
  const busy = rest["aria-busy"] === true;
  const off = disabled || rest["aria-disabled"] === true;
  return (
    <button type="button" {...rest} aria-disabled={off || undefined} onClick={clicks(disabled || busy, onClick)} {...drawn(menuLines[`${kind}Line`], stateOf({ off, busy }), { ...across, ...style })}>
      <Parts sign={sign} quiet={kind === "act" && !off} wraps={wraps} end={end} busy={busy} doing={doing}>
        {children}
      </Parts>
    </button>
  );
}

/** One of a few to pick in a menu, with what it means under its word. The one that stands wears the ring of a pick. */
export function MenuChoice({ chosen, says, onClick, children }: { chosen: boolean; says: string; onClick: () => void; children: string }) {
  return (
    <button type="button" aria-pressed={chosen} onClick={onClick} {...drawn(menuLines.chooseLine, stateOf({ chosen }), { ...across, flexDirection: "column", alignItems: "flex-start", gap: 0, paddingBlock: space(2) })}>
      <Words>{children}</Words>
      <span style={{ fontSize: font.small, fontWeight: weight.regular, lineHeight: wholeLine(font.small, leading.body), color: color.textMuted, whiteSpace: "normal" }}>{says}</span>
    </button>
  );
}

/** A line that goes somewhere else, as a real link, with the arrow that says so. */
export function MenuLink({ sign, style, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & Omit<Line, "end"> & { href: string }) {
  return (
    <Link {...rest} {...drawn(menuLines.actLine, "rest", { ...across, ...style })}>
      <Parts sign={sign} end={<Icon name="chevron-right" size={16} />}>
        {children}
      </Parts>
    </Link>
  );
}

/** The keys that open a list. Chrome opens it whatever is held with them, so none of them passes as a shortcut. */
const OPENS_A_LIST = ["ArrowUp", "ArrowDown", " ", "F4"];

/** Whether a key pressed on a list is none of the list's own: it leaves the list, or is a shortcut of the browser's. */
const passesList = ({ key, metaKey, ctrlKey, altKey }: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">): boolean =>
  !OPENS_A_LIST.includes(key) && (metaKey || ctrlKey || altKey || key === "Tab" || key === "Escape" || /^F\d+$/.test(key));

/** A list that waits: it takes no choice and no key of its own. */
const WAITS = {
  "aria-disabled": true,
  onChange: () => {},
  onKeyDown: (e) => {
    if (!passesList(e)) e.preventDefault();
  },
} satisfies SelectHTMLAttributes<HTMLSelectElement>;

/**
 * A line with a list to pick from at its end, whose `options` it holds.
 * Where its words don't fit beside the list, it fills the line under them.
 * While it `waits` for the answer to a choice it takes no other. It isn't
 * `disabled` then, which would take the focus from it.
 */
export function MenuPick({ sign, id, label, options, disabled = false, waits = false, ...select }: SelectHTMLAttributes<HTMLSelectElement> & { sign: IconName; id: string; label: string; options: ReactNode; waits?: boolean }) {
  const { box, off } = menuLines.actLine;
  return (
    <div style={{ ...across, display: "flex", boxSizing: "border-box", paddingInline: `${box.paddingInline + 1}px ${MENU_STEP_EDGE}px`, fontSize: box.fontSize, fontWeight: box.fontWeight, color: disabled ? off.color : undefined }}>
      <span aria-hidden="true" style={{ flex: `0 0 ${MENU_SIGN}px`, display: "inline-flex", alignItems: "center", height: touch, color: disabled ? "inherit" : color.textMuted }}>
        <Icon name={sign} size={MENU_SIGN} />
      </span>
      <span style={{ flex: "1 1 auto", minWidth: 0, display: "flex", flexWrap: "wrap", columnGap: across.gap }}>
        <label htmlFor={id} style={{ flex: "1000 1 auto", display: "flex", alignItems: "center", minHeight: touch }}>
          <Words>{label}</Words>
        </label>
        {/* Beside the words, which take a thousand times as much of the room that is left, it stays as wide as it is, and on a line of its own it fills that.
            120 px hold the longest type, and leave it beside the words on a 320 px phone. */}
        <select {...select} {...(waits ? WAITS : {})} disabled={disabled} id={id} style={{ ...selectStyle, flex: "1 0 120px", minWidth: 0, pointerEvents: waits ? "none" : undefined, ...(disabled ? selectOff(off.color) : {}) }}>
          {options}
        </select>
      </span>
    </div>
  );
}

/** Words in a menu, as why a line can't act, under it and at its words' edge. */
export function MenuWords({ id, tone = "quiet", children }: { id?: string; tone?: "quiet" | "refused"; children: ReactNode }) {
  return (
    <p
      id={id}
      role="status"
      style={{ margin: 0, padding: `0 ${menuLines.actLine.box.paddingInline + 1}px ${gap.within}px ${MENU_WORDS_EDGE}px`, lineHeight: leading.body, color: tone === "refused" ? color.dangerText : color.textMuted, overflowWrap: "anywhere" }}
    >
      {children}
    </p>
  );
}

/** The one line in a menu, over what takes something away. */
export function MenuDivider() {
  return <div aria-hidden="true" style={{ height: 1, margin: `${gap.within}px ${menuLines.actLine.box.paddingInline}px`, background: color.border }} />;
}
