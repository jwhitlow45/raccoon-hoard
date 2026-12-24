import { useEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { ICON_ALONE, kinds } from "../lib/kinds.ts";
import { askWords, SecondTap, type TapClock } from "../lib/secondTap.ts";
import { color, space, touch } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { EMPTY, IconButton } from "./IconButton.tsx";
import { visuallyHidden } from "./Index.tsx";

const BROWSER_CLOCK: TapClock = { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };

/**
 * What both looks of it share. While it asks, a press anywhere else, Escape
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

/** The question for a screen reader, since not every one reads out a change of the words on the button it stands on. */
function Said({ words }: { words: string }) {
  return (
    <span role="status" style={visuallyHidden}>
      {words}
    </span>
  );
}

/**
 * A Remove that asks on its own spot: "Revoke" becomes "Revoke?" in place
 * and as wide, and the next tap acts. For what takes little to make again.
 * What is lost for good opens a step that says so instead.
 */
export function AskTwiceButton({ word, of, onAct, lost, sign = "trash-2", ...rest }: Omit<ComponentProps<typeof Button>, "children" | "kind" | "armed" | "onClick" | "ref"> & { word: string; /** What it takes away, said to a screen reader with the question. */ of?: string; /** What a screen reader says of the loss after it, where the line has no room to show it. */ lost?: string; onAct: () => void }) {
  const { armed, button, on } = useSecondTap(onAct);
  // The answer sets off what makes it busy, and keeps the red it was given in until that is done.
  const answered = rest["aria-busy"] === true;
  return (
    <>
      <Button {...rest} {...on} ref={button} kind="remove" armed={armed || answered} sign={sign} widest={`${word}?`}>
        {armed ? `${word}?` : word}
      </Button>
      <Said words={armed ? askWords(word, of, lost) : ""} />
    </>
  );
}

/**
 * The same as a bin alone, at the end of a line in a list. Its question is
 * in words, "Remove?", which open over the line's end, so the line keeps
 * its height and the second tap finds the button under the same finger.
 *
 * `keepsRoom` holds the question's width free at rest, for a line with
 * something else to tap right before the bin, which the question would lie
 * over.
 */
export function AskTwiceIcon({ label, word = "Remove", of, onAct, disabled, keepsRoom = false }: { label: string; word?: string; of: string; onAct: () => void; disabled?: boolean; keepsRoom?: boolean }) {
  const { armed, button, on } = useSecondTap(onAct);
  const past = kinds.removeIcon.hang + ((EMPTY["trash-2"] ?? 0) / 24) * ICON_ALONE;
  return (
    <span data-hangs="" style={{ position: "relative", flex: "0 0 auto", minWidth: touch, height: touch, marginRight: -past }}>
      {keepsRoom && (
        <span aria-hidden="true" style={{ ...kinds.removeIcon.box, ...asked, visibility: "hidden", display: "block", marginRight: past }}>
          {`${word}?`}
        </span>
      )}
      <IconButton {...on} {...(armed ? { "data-opens-over": "" } : {})} ref={button} icon="trash-2" label={label} kind="remove" hangs={false} disabled={disabled} asks={armed ? `${word}?` : null} style={armed ? { ...asking, right: past } : keepsRoom ? { position: "absolute", top: 0, right: 0 } : {}}>
        {/* The words end on the column's edge, and the finger that found the bin may be past it. */}
        {armed && <span data-hangs="" style={{ position: "absolute", top: 0, bottom: 0, left: "100%", width: past }} />}
      </IconButton>
      <Said words={armed ? askWords(word, of) : ""} />
    </span>
  );
}

const asked: CSSProperties = { width: "auto", paddingInline: space(3), whiteSpace: "nowrap" };
/** Over the end of its line, on the ground's own color, since the tint alone would show the words below it. */
const asking: CSSProperties = { ...asked, position: "absolute", top: 0, zIndex: 1, backgroundColor: color.bg, backgroundImage: `linear-gradient(${color.dangerTint}, ${color.dangerTint})` };
