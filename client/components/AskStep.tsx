import { useEffect, useId, useLayoutEffect, useRef, type CSSProperties, type ReactNode, type RefObject } from "react";
import { outcomeAwaited } from "../lib/outcomeFocus.ts";
import { inLayout, layoutBox, onScreen, type LayoutBox } from "../lib/scale.ts";
import { stepScroll } from "../lib/stepScroll.ts";
import { color, gap, leading, radius } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { Foot } from "./Foot.tsx";
import { breaksAnywhere } from "./Form.tsx";
import { pressedPlace, useGuardAsTaken } from "./rowsInPlace.ts";

/**
 * The step that asks before something goes for good or changes for others
 * (docs/design/ux-pass.md, section 6). It opens under the button that asks
 * for it, which stays where it is, so a second tap of the same finger
 * closes it again and never answers it.
 *
 * It says what it asks in words, always. The question takes the focus and
 * not the button that acts, so Enter held down does nothing more and a
 * screen reader hears it. Whoever backs out gets the focus back on the
 * `opener`, and so does whoever has it in a step that goes by itself, as
 * once another tab or another DM took away what it asks about. For a
 * moment after that no press by a finger or the mouse counts
 * (`useGuardAsTaken()`).
 *
 * `act` is the button that does it, `children` what else to choose or type
 * first, and `leave` the way out where **Cancel** isn't the word. Where
 * the way out throws away what somebody typed, `discard` is its word and it
 * is red, apart from the rest. `inside` is a step in a raised box of its
 * own, which a line parts from the rest.
 */
export function AskStep({
  question,
  questionId,
  questionRef,
  opener,
  takesFocus = true,
  act,
  leave = "Cancel",
  discard,
  inside = false,
  onLeave,
  children,
}: {
  question: ReactNode;
  questionId?: string;
  /** For a step whose question changes while it is open, or whose control with the focus goes, so its owner can ask again. */
  questionRef?: RefObject<HTMLParagraphElement | null>;
  opener: RefObject<HTMLElement | null>;
  takesFocus?: boolean;
  act?: ReactNode;
  leave?: string;
  discard?: string;
  inside?: boolean;
  onLeave: () => void;
  children?: ReactNode;
}) {
  const own = useId();
  const id = questionId ?? own;
  const step = useRef<HTMLDivElement>(null);
  const ownWords = useRef<HTMLParagraphElement>(null);
  const words = questionRef ?? ownWords;
  useGuardAsTaken(() => step.current);
  useEffect(() => {
    if (takesFocus) words.current?.focus({ preventScroll: true });
    if (step.current !== null && opener.current !== null) return keepShown(step.current, opener.current);
  }, []);
  useLayoutEffect(() => {
    const asked = step.current;
    return () => {
      if (asked === null || !asked.contains(document.activeElement)) return;
      // Once all of this drawing is done, which may put the focus somewhere itself.
      queueMicrotask(() => {
        const active = document.activeElement;
        if (!asked.isConnected && (active === null || active === document.body) && !outcomeAwaited()) opener.current?.focus({ preventScroll: true });
      });
    };
  }, []);
  const out = () => {
    onLeave();
    opener.current?.focus();
  };
  return (
    <div ref={step} role="group" aria-labelledby={id} style={inside ? line : box}>
      <p ref={words} id={id} tabIndex={-1} style={{ margin: 0, lineHeight: leading.body, outline: "none", ...breaksAnywhere }}>
        {question}
      </p>
      {children}
      <Foot
        leave={
          discard === undefined && (
            <Button kind="leave" onClick={out}>
              {leave}
            </Button>
          )
        }
        far={
          discard !== undefined && (
            <Button kind="remove" sign="trash-2" onClick={out}>
              {discard}
            </Button>
          )
        }
      >
        {act}
      </Foot>
    </div>
  );
}

const TOUCHES = ["pointerdown", "keydown", "wheel", "touchmove"] as const;

/**
 * Shows the step as it opens, and again as more of it comes in, such as the
 * field for a password and the red button once it is known what proves who
 * this is. Whoever has done anything since has the page where they want it.
 */
function keepShown(step: HTMLElement, opener: HTMLElement): () => void {
  // A menu's line that opened the step has gone, and stood somewhere else than the opener.
  const finger = pressedPlace() ?? layoutBox(opener.getBoundingClientRect());
  let height = step.offsetHeight;
  let frame = 0;
  const grown = new ResizeObserver(() => {
    if (step.offsetHeight === height) return;
    height = step.offsetHeight;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => showStep(step, finger));
  });
  const stop = () => {
    grown.disconnect();
    cancelAnimationFrame(frame);
    for (const type of TOUCHES) window.removeEventListener(type, stop, true);
  };
  const page = step.closest("main");
  showStep(step, finger);
  grown.observe(step);
  for (const type of TOUCHES) window.addEventListener(type, stop, { capture: true, passive: true });
  return () => {
    stop();
    roomAtEnd(step, page, 0);
  };
}

const boxes = (of: Iterable<Element>): LayoutBox[] => [...of].map((el) => layoutBox(el.getBoundingClientRect()));

/** What each open step needs at its page's end to scroll. */
const ends = new Map<HTMLElement, number>();

function roomAtEnd(step: HTMLElement, page: HTMLElement | null, room: number): void {
  if (page === null) return;
  if (room > 0) ends.set(step, Math.ceil(room));
  else ends.delete(step);
  page.style.paddingBottom = ends.size === 0 ? "" : `${Math.max(...ends.values())}px`;
}

const PRESSED = "button, input, select, textarea, label, a";
/** What comes after a step takes a press as well where it is text that is written in, by its lines, since the step may stand among them. */
const WRITTEN = "[contenteditable='true'] :is(p, h1, h2, h3, img)";

/** Scrolls the page until the step shows, with none of its controls where the finger is, nor of those after it. */
function showStep(step: HTMLElement, finger: LayoutBox): void {
  const seen = window.visualViewport;
  const top = inLayout(seen?.offsetTop ?? 0);
  const page = step.closest("main");
  step.style.marginBottom = "";
  roomAtEnd(step, page, 0);
  const { by, under, end } = stepScroll({
    finger,
    step: layoutBox(step.getBoundingClientRect()),
    controls: boxes(step.querySelectorAll(PRESSED)),
    after: boxes([...(page?.querySelectorAll(`${PRESSED}, ${WRITTEN}`) ?? [])].filter((el) => step.compareDocumentPosition(el) === Node.DOCUMENT_POSITION_FOLLOWING)).filter((box) => box.right > box.left),
    view: { top, bottom: top + inLayout(seen?.height ?? window.innerHeight) },
    room: inLayout(document.documentElement.scrollHeight - window.innerHeight - window.scrollY),
    back: inLayout(window.scrollY),
  });
  if (under > 0) step.style.marginBottom = `${Math.ceil(under)}px`;
  roomAtEnd(step, page, end);
  if (by !== 0) window.scrollBy(0, onScreen(by));
}

const column: CSSProperties = { display: "flex", flexDirection: "column", alignItems: "stretch", gap: gap.between, width: "100%", minWidth: 0, boxSizing: "border-box", borderStyle: "solid", borderColor: color.border };
const box: CSSProperties = { ...column, padding: gap.between, borderWidth: 1, borderRadius: radius.md, background: color.surfaceRaised };
const line: CSSProperties = { ...column, padding: `${gap.between}px 0 0`, borderWidth: "1px 0 0" };
