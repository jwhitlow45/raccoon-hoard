import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { kinds } from "../lib/kinds.ts";
import { askWords, SecondTap, type TapClock } from "../lib/secondTap.ts";
import { color, space, touch } from "../lib/theme.ts";
import { IconButton, pastEdge } from "./IconButton.tsx";
import { visuallyHidden } from "./Index.tsx";

const BROWSER_CLOCK: TapClock = { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };

/**
 * What makes it ask first. While it asks, a press anywhere else, Escape
 * and the focus leaving put it back to rest. A press elsewhere is heard on
 * the window, since a tap gives a button no focus to lose in Safari.
 */
function useSecondTap(act: () => void): { armed: boolean; button: RefObject<HTMLButtonElement | null>; on: { onClick: (e: MouseEvent) => void; onBlur: () => void; onKeyDown: (e: KeyboardEvent) => void } } {
  const button = useRef<HTMLButtonElement>(null);
  const [armed, setArmed] = useState(false);
  const latest = useRef(act);
  latest.current = act;
  const spot = useMemo(() => new SecondTap(BROWSER_CLOCK, () => latest.current(), setArmed, () => button.current?.matches(":focus-visible") === true), []);
  useEffect(() => () => spot.dispose(), [spot]);
  useEffect(() => {
    if (!armed) return;
    const press = (e: Event) => {
      if (!button.current?.contains(e.target as Node)) spot.rest();
    };
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Escape answers the question, and leaves open the menu or sheet the button stands in.
      e.preventDefault();
      e.stopPropagation();
      spot.rest();
    };
    window.addEventListener("pointerdown", press, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointerdown", press, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [armed, spot]);
  return {
    armed,
    button,
    on: {
      // A click with no presses to count comes from a key or a screen reader.
      onClick: (e) => spot.tap(e.detail !== 0),
      onBlur: () => spot.rest(),
      onKeyDown: (e) => {
        // Enter held down clicks again and again, which must not answer the question it asked.
        if (e.repeat && e.key === "Enter") e.preventDefault();
      },
    },
  };
}

/** The question for a screen reader, since not every one reads out a change of the words on the button it stands on. At the start of its box, since the end stands at a phone's edge, where 1 px more would let the page scroll sideways. */
function Said({ words }: { words: string }) {
  return (
    <span role="status" style={{ ...visuallyHidden, left: 0 }}>
      {words}
    </span>
  );
}

/**
 * A bin at the end of a line in a list that asks on its own spot: "Remove?"
 * comes up after it, and the next tap acts. For what takes little to make
 * again. What is lost for good opens a step that says so instead. The words
 * open over the line's end, so the line keeps its height and the second tap
 * finds the button under the same finger. A line with something else to tap before the bin hears by `onAsk` which
 * button lies over it, or null once it is a bin again, and hides what would
 * show through. `busy` keeps the question while its answer is on its way.
 * Where what the line names `staysOn` elsewhere, as a page a field names
 * does, a cross stands there and nothing is red, since a bin would say that
 * the page itself goes (D-261223-620).
 */
export function AskTwiceIcon({ label, word = "Remove", of, onAct, onAsk, busy = false, disabled, staysOn = false }: { label: string; word?: string; of: string; onAct: () => void; onAsk?: (over: HTMLElement | null) => void; busy?: boolean; disabled?: boolean; staysOn?: boolean }) {
  const second = useSecondTap(onAct);
  const { button, on } = second;
  const armed = second.armed || busy;
  const latest = useRef(onAsk);
  latest.current = onAsk;
  useLayoutEffect(() => latest.current?.(armed ? button.current : null), [armed, button]);
  const icon = staysOn ? "close" : "trash-2";
  const past = pastEdge(icon, kinds.removeIcon.hang);
  return (
    <span data-hangs="" style={{ position: "relative", flex: "0 0 auto", minWidth: touch, height: touch, marginRight: -past }}>
      <IconButton {...on} {...(armed ? { "data-opens-over": "" } : {})} ref={button} icon={icon} label={label} kind={staysOn ? "leave" : "remove"} hangs={false} disabled={disabled} aria-busy={busy || undefined} asks={armed ? `${word}?` : null} style={armed ? { ...(staysOn ? asked : askedInRed), right: past } : {}}>
        {/* The words end on the column's edge, and the finger that found the bin may be past it. */}
        {armed && <span data-hangs="" style={{ position: "absolute", top: 0, bottom: 0, left: "100%", width: past }} />}
      </IconButton>
      <Said words={second.armed ? askWords(word, of) : ""} />
    </span>
  );
}

/** Over the end of its line, on the ground's own color, or the words below it would show. */
const asked: CSSProperties = { width: "auto", paddingInline: space(3), whiteSpace: "nowrap", position: "absolute", top: 0, zIndex: 1, backgroundColor: color.bg };
const askedInRed: CSSProperties = { ...asked, backgroundImage: `linear-gradient(${color.dangerTint}, ${color.dangerTint})` };
