import { useEffect, useRef, type PointerEvent, type ReactNode } from "react";
import { inLayout, safeArea, screenHeight, screenWidth } from "../lib/scale.ts";
import { color, font, radius, space, touch, weight } from "../lib/theme.ts";
import { Icon } from "./Icon.tsx";
import { useSheetGuard } from "./rowsInPlace.ts";
import { liftsClick, pullCloses, pullOffset, swipeIntent, type SheetClick } from "./sheetSwipe.ts";

/** How long the sheet takes to slide in or out, as globals.css's slide in has it. */
const SLIDE_MS = 200;
/** How much of the backdrop shows, which a pull fades as the sheet goes (globals.css). */
const SHOWN = "--hoard-sheet-shown";

/** A finger on the sheet, from where and when it went down, and what its move turned out to be. */
type Pull = { id: number; x: number; y: number; at: number; intent: "pull" | "scroll" | null; dx: number };

/**
 * The index on a phone: a modal dialog over the page, from the left edge.
 * showModal gives it the browser's own focus trap, Escape and top layer,
 * and its backdrop is styled in globals.css, which an inline style cannot
 * reach. A tap on the backdrop closes it too. It slides in from the edge
 * and, closed by **Close**, the backdrop or a pull, back out, and a finger
 * can pull it back toward the edge, which it follows: let go far or fast
 * enough, it closes, and otherwise it springs back (sheetSwipe.ts).
 * Reduced motion keeps the pull and drops the slides.
 */
export function MenuSheet({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pull = useRef<Pull | null>(null);
  // When a pull's finger last let go, whose lift can still click what was under it, which is not a tap on it (liftsClick).
  const lifted = useRef<number | null>(null);
  const guard = useSheetGuard(open);

  // Closed by the shell, as when a link in it opens another page, it goes at once, with the page it opened.
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (closing.current !== null) clearTimeout(closing.current);
    closing.current = null;
    if (open) {
      lifted.current = null;
      settle(dialog);
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      close(dialog);
    }
  }, [open]);
  useEffect(
    () => () => {
      if (closing.current !== null) clearTimeout(closing.current);
    },
    [],
  );

  /** Closed by the person, with **Close**, the backdrop or a pull, it slides back out to the edge first. */
  const dismiss = () => {
    const dialog = ref.current;
    if (!dialog || closing.current !== null) return;
    if (stillMotion()) return onClose();
    // From wherever a pull left it, so a pull let go goes on out rather than jumping back first.
    dialog.style.transition = `transform ${SLIDE_MS}ms ease-in`;
    dialog.style.transform = "translateX(-100%)";
    dialog.style.setProperty(SHOWN, "0");
    closing.current = setTimeout(() => {
      closing.current = null;
      onClose();
    }, SLIDE_MS);
  };

  const end = (e: PointerEvent<HTMLDialogElement>, cancelled: boolean) => {
    const p = pull.current;
    if (!p || p.id !== e.pointerId) return;
    pull.current = null;
    if (p.intent !== "pull") return;
    lifted.current = cancelled ? null : e.timeStamp;
    if (!cancelled && pullCloses(p.dx, e.timeStamp - p.at, e.currentTarget.getBoundingClientRect().width)) dismiss();
    else springBack(e.currentTarget);
  };

  return (
    <dialog
      ref={ref}
      aria-label="Index"
      data-hoard-sheet="index"
      onClose={onClose}
      onClickCapture={(e) => {
        const lift = liftsClick(e.nativeEvent as unknown as SheetClick, lifted.current);
        lifted.current = null;
        if (!lift) return guard.onClickCapture(e);
        e.preventDefault();
        e.stopPropagation();
      }}
      onClick={(e) => {
        // The dialog's own box fills the screen's height, so a click on it rather than on its content is the backdrop.
        if (e.target === e.currentTarget) dismiss();
      }}
      onPointerDown={(e) => {
        // A new press is no pull's lift, whatever it presses.
        lifted.current = null;
        // A finger or a pen pulls, unless the sheet is already sliding out. A mouse clicks and scrolls as it always has.
        if (e.pointerType === "mouse" || !e.isPrimary || closing.current !== null) return;
        pull.current = { id: e.pointerId, x: e.clientX, y: e.clientY, at: e.timeStamp, intent: null, dx: 0 };
      }}
      onPointerMove={(e) => {
        const p = pull.current;
        if (!p || p.id !== e.pointerId) return;
        const dx = e.clientX - p.x;
        if (p.intent === null) {
          p.intent = swipeIntent(dx, e.clientY - p.y);
          if (p.intent !== "pull") return;
          e.currentTarget.setPointerCapture(e.pointerId);
        }
        if (p.intent !== "pull") return;
        p.dx = dx;
        const dialog = e.currentTarget;
        dialog.style.transition = "none";
        dialog.style.transform = `translateX(${inLayout(pullOffset(dx))}px)`;
        dialog.style.setProperty(SHOWN, String(Math.max(0, 1 + pullOffset(dx) / dialog.getBoundingClientRect().width)));
      }}
      onPointerUp={(e) => end(e, false)}
      onPointerCancel={(e) => end(e, true)}
      style={{
        margin: 0,
        padding: 0,
        borderWidth: "0 1px 0 0",
        borderStyle: "solid",
        borderColor: color.border,
        width: `min(320px, ${screenWidth(88)})`,
        maxWidth: "none",
        height: screenHeight(100),
        maxHeight: "none",
        background: color.surface,
        color: color.text,
        // The list scrolls up and down under a finger, and a move toward the left comes to the pull instead.
        touchAction: "pan-y",
        overscrollBehavior: "contain",
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: space(2), minHeight: "100%", boxSizing: "border-box", padding: `${space(3)}px ${space(2.5)}px calc(${space(4)}px + ${safeArea("bottom")})` }}>
        <button
          type="button"
          onClick={dismiss}
          style={{
            cursor: "pointer",
            alignSelf: "flex-end",
            display: "inline-flex",
            alignItems: "center",
            gap: space(2),
            minHeight: touch,
            minWidth: touch,
            padding: `0 ${space(3)}px`,
            borderRadius: radius.md,
            border: `1px solid ${color.border}`,
            background: color.bg,
            color: color.text,
            fontSize: font.body14,
            fontWeight: weight.strong,
            whiteSpace: "nowrap",
          }}
        >
          <Icon name="close" size={16} />
          Close
        </button>
        {children}
      </div>
    </dialog>
  );
}

/** Whether the person asked for reduced motion, which keeps the sheet from sliding. */
function stillMotion(): boolean {
  return typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** The sheet where it stands open, as globals.css draws it, without what a pull or a slide out left inline. */
function settle(dialog: HTMLDialogElement): void {
  dialog.style.transition = "";
  dialog.style.transform = "";
  dialog.style.removeProperty(SHOWN);
}

function close(dialog: HTMLDialogElement): void {
  dialog.close();
  settle(dialog);
}

/** A pull let go short of closing: the sheet slides back to where it stands open. */
function springBack(dialog: HTMLDialogElement): void {
  dialog.style.transition = stillMotion() ? "none" : `transform ${SLIDE_MS}ms ease-out`;
  dialog.style.transform = "";
  dialog.style.removeProperty(SHOWN);
}
