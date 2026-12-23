import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { onLook } from "../lib/look.ts";
import { layoutBox, layoutView, type LayoutBox } from "../lib/scale.ts";
import { color, font, leading, radius, space } from "../lib/theme.ts";
import { hideFromTop, placeBeside, placeTip, showOnTop, TipStage, TipTimer, tipMaxWidth, type TipClick, type TipClock } from "./tooltip.ts";

/*
 * A formatting bar button's name as a tooltip (D-261207-1), from
 * RaccoonVTT's `useTooltip()` in client/components/Tooltip.tsx at commit
 * 282963d130ec, without its description. The rules of when
 * and where are tooltip.ts's.
 */

const BROWSER_CLOCK: TipClock = { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };

const BAR_TIPS = new TipStage();

/** Whether focus came from the keyboard, as the browser judges `:focus-visible`. The bar's buttons keep the body's focus from a pointer, so focus on one is the keyboard's. */
function keyboardFocus(el: Element): boolean {
  try {
    return el.matches(":focus-visible");
  } catch {
    // A browser without the selector: every focus counts.
    return true;
  }
}

export type TipAnchor = {
  onPointerEnter: (e: PointerEvent<HTMLElement>) => void;
  onPointerLeave: (e: PointerEvent<HTMLElement>) => void;
  onPointerDown: (e: PointerEvent<HTMLElement>) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onClickCapture: (e: MouseEvent<HTMLElement>) => void;
  onFocus: (e: FocusEvent<HTMLElement>) => void;
  onBlur: () => void;
};

/**
 * The name of an icon-only button, shown beside it on hover, on keyboard
 * focus and on a long press. It replaces the native `title`, which a
 * keyboard never shows, a phone never shows, and which waits a second.
 * The button keeps its own `aria-label`, and the tip says nothing more,
 * so no reader hears it twice.
 *
 * The tip opens in the browser's top layer (a manual popover, which takes
 * no focus), so it draws over the page and never moves the cursor out of
 * the body. `beside` places it level with the button rather than above or
 * below, for a phone, where text runs on both sides of the bar. A long
 * press that showed the name keeps the click its lift makes from reaching
 * the button.
 */
export function useTooltip(text: string, beside: boolean): { anchor: TipAnchor; tip: ReactNode } {
  const [at, setAt] = useState<LayoutBox | null>(null);
  const anchorEl = useRef<HTMLElement | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const besideRef = useRef(beside);
  besideRef.current = beside;
  const timer = useMemo(() => new TipTimer(BROWSER_CLOCK, (shown) => setAt(shown && anchorEl.current ? layoutBox(anchorEl.current.getBoundingClientRect()) : null), BAR_TIPS), []);
  useEffect(() => () => timer.dispose(), [timer]);
  // Before paint, so a tip never draws a frame where it would cover what it must not.
  useLayoutEffect(() => {
    if (!at) return;
    const tip = tipRef.current;
    if (!tip) return;
    showOnTop(tip);
    const view = layoutView();
    // Capped before it is measured, so the width placed is the width drawn.
    tip.style.maxWidth = `${tipMaxWidth(view)}px`;
    const place = (besideRef.current ? placeBeside : placeTip)(at, layoutBox(tip.getBoundingClientRect()), view);
    tip.style.top = `${place.top}px`;
    tip.style.left = `${place.left}px`;
    tip.style.visibility = "visible";
    // Heard only while the tip is up, the only time a hold can have armed takeClick, so every key before a keyboard's click reaches the timer.
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent) timer.send({ t: e.key === "Escape" ? "escape" : "key" });
      else timer.send({ t: "scroll" });
    };
    window.addEventListener("keydown", close, true);
    window.addEventListener("scroll", close, true);
    // Another size moves the button from under its tip, as a scroll does.
    const forget = onLook(() => timer.send({ t: "scroll" }));
    return () => {
      forget();
      window.removeEventListener("keydown", close, true);
      window.removeEventListener("scroll", close, true);
      if (tip.isConnected) hideFromTop(tip);
    };
  }, [at, timer]);
  const arm = (el: HTMLElement, e: Parameters<TipTimer["send"]>[0]) => {
    anchorEl.current = el;
    timer.send(e);
  };
  return {
    anchor: {
      onPointerEnter: (e) => arm(e.currentTarget, { t: "enter", pointer: e.pointerType }),
      onPointerLeave: (e) => timer.send({ t: "leave", pointer: e.pointerType }),
      onPointerDown: (e) => arm(e.currentTarget, { t: "down", pointer: e.pointerType }),
      onPointerUp: () => timer.send({ t: "up" }),
      onPointerCancel: () => timer.send({ t: "cancel" }),
      // Capture, so the button's own onClick never hears the click a long press's lift makes.
      onClickCapture: (e) => {
        if (timer.takeClick(e.nativeEvent as TipClick)) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      onFocus: (e) => arm(e.currentTarget, { t: "focus", visible: keyboardFocus(e.currentTarget) }),
      onBlur: () => timer.send({ t: "blur" }),
    },
    tip: at && (
      <div
        ref={tipRef}
        role="tooltip"
        popover="manual"
        style={{
          visibility: "hidden",
          position: "fixed",
          // Above the bar riding over a phone's keyboard, for a browser that draws the tip outside the top layer.
          zIndex: 30,
          inset: "auto",
          margin: 0,
          overflow: "visible",
          padding: `${space(1)}px ${space(2)}px`,
          border: `1px solid ${color.controlBorder}`,
          borderRadius: radius.sm,
          background: color.surfaceRaised,
          color: color.text,
          fontSize: font.small,
          lineHeight: leading.tight,
          // On one line while it fits, wherever the button stands, and on more once it is as wide as a tip may be.
          width: "max-content",
          boxSizing: "border-box",
          pointerEvents: "none",
        }}
      >
        {text}
      </div>
    ),
  };
}
