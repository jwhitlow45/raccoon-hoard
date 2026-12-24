import { useEffect, useId, useRef, type CSSProperties, type ReactNode, type RefObject } from "react";
import { inLayout, layoutBox, onScreen } from "../lib/scale.ts";
import { stepScroll } from "../lib/stepScroll.ts";
import { color, gap, leading, radius } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { Foot } from "./Foot.tsx";
import { breaksAnywhere } from "./Form.tsx";

/**
 * The step that asks before something goes for good or changes for others
 * (docs/design/ux-pass.md, section 6). It opens under the button that asks
 * for it, which stays where it is, so a second tap of the same finger
 * closes it again and never answers it.
 *
 * It says what it asks in words, always. The question takes the focus and
 * not the button that acts, so Enter held down does nothing more and a
 * screen reader hears it. Whoever backs out gets the focus back on the
 * `opener`.
 *
 * `act` is the button that does it, `children` what else to choose or type
 * first, and `leave` the way out where **Cancel** isn't the word. `inside`
 * is a step in a raised box of its own, which a line parts from the rest.
 */
export function AskStep({
  question,
  questionId,
  questionRef,
  opener,
  takesFocus = true,
  act,
  leave = "Cancel",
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
  inside?: boolean;
  onLeave: () => void;
  children?: ReactNode;
}) {
  const own = useId();
  const id = questionId ?? own;
  const step = useRef<HTMLDivElement>(null);
  const ownWords = useRef<HTMLParagraphElement>(null);
  const words = questionRef ?? ownWords;
  useEffect(() => {
    if (takesFocus) words.current?.focus({ preventScroll: true });
    if (step.current !== null && opener.current !== null) showStep(step.current, opener.current);
  }, []);
  return (
    <div ref={step} role="group" aria-labelledby={id} style={inside ? line : box}>
      <p ref={words} id={id} tabIndex={-1} style={{ margin: 0, lineHeight: leading.body, outline: "none", ...breaksAnywhere }}>
        {question}
      </p>
      {children}
      <Foot
        leave={
          <Button
            kind="leave"
            onClick={() => {
              onLeave();
              opener.current?.focus();
            }}
          >
            {leave}
          </Button>
        }
      >
        {act}
      </Foot>
    </div>
  );
}

/** Scrolls the page until the step shows, and stops short of putting one of its controls where the finger is. */
function showStep(step: HTMLElement, opener: HTMLElement): void {
  const seen = window.visualViewport;
  const top = inLayout(seen?.offsetTop ?? 0);
  const by = stepScroll({
    opener: layoutBox(opener.getBoundingClientRect()),
    step: layoutBox(step.getBoundingClientRect()),
    controls: [...step.querySelectorAll("button, input, select, label, a")].map((el) => layoutBox(el.getBoundingClientRect())),
    view: { top, bottom: top + inLayout(seen?.height ?? window.innerHeight) },
    room: inLayout(document.documentElement.scrollHeight - window.innerHeight - window.scrollY),
  });
  if (by > 0) window.scrollBy(0, onScreen(by));
}

const column: CSSProperties = { display: "flex", flexDirection: "column", alignItems: "stretch", gap: gap.between, width: "100%", minWidth: 0, boxSizing: "border-box", borderStyle: "solid", borderColor: color.border };
const box: CSSProperties = { ...column, padding: gap.between, borderWidth: 1, borderRadius: radius.md, background: color.surfaceRaised };
const line: CSSProperties = { ...column, padding: `${gap.between}px 0 0`, borderWidth: "1px 0 0" };
