import { useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { pickedByKey } from "../lib/chooseKeys.ts";
import { kindParts } from "../lib/kindLooks.ts";
import { drawn, KIND_COLORS, kinds, stateOf } from "../lib/kinds.ts";
import { radius } from "../lib/theme.ts";
import { Words } from "./Words.tsx";

export type Choice<T extends string> = { value: T; label: ReactNode };

/** Each choice lies over the frame's own edge, so the picked one's ring covers it rather than stand inside it. */
const OVER_EDGE = -1;

/** Where four short choices have at least this many times their letters' size, they stand in one row, and two by two where they don't, as on a small phone at a larger interface size or with larger letters. */
const ONE_ROW = 14;

/** An even frame's choice: under a quarter or under a half of a row, which leaves room for rounding, and each grows into what is left. */
const EVEN: CSSProperties = { flex: `1 1 clamp(24%, (${ONE_ROW}em - 100%) * 999, 45%)`, minWidth: 0, paddingInline: 0 };

const frame: CSSProperties = { display: "inline-flex", flexWrap: "wrap", alignSelf: "flex-start", boxSizing: "border-box", maxWidth: "100%", borderWidth: 1, borderStyle: "solid", borderRadius: radius.md, ...kindParts(KIND_COLORS).frame };

/**
 * One of a few, all in view: one frame around them and a ring on the picked
 * one. A tap moves the pick at once, and no choice looks like a button of
 * its own. It is a radio group, so Tab stops at it once, on the picked one,
 * and the arrow keys move the pick. `label` names the group, or `labelledBy`
 * the words that stand over it. `onPick` also hears which control was used,
 * and nothing of a press on the choice that already stands, so one that is
 * saved at once is never sent again by it.
 *
 * `even` is for four short choices, each as wide as the others in a frame
 * at most that many pixels wide. `off` takes no pick and shows the one that
 * stands. The keyboard still reaches it, so the words at `describedBy` can
 * say why.
 */
export function Choose<T extends string>({
  value,
  choices,
  onPick,
  even,
  off = false,
  describedBy,
  ...named
}: { value: T; choices: ReadonlyArray<Choice<T>>; onPick: (value: T, control: HTMLElement) => void; even?: number; off?: boolean; describedBy?: string | undefined } & ({ label: string; labelledBy?: undefined } | { labelledBy: string; label?: undefined })) {
  const group = useRef<HTMLDivElement>(null);
  const at = Math.max(0, choices.findIndex((choice) => choice.value === value));
  const pick = (next: T, control: HTMLElement) => {
    if (next !== value) onPick(next, control);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (off || e.altKey || e.ctrlKey || e.metaKey) return;
    const next = pickedByKey(e.key, at, choices.length);
    const choice = next === null ? undefined : choices[next];
    const control = next === null ? undefined : group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[next];
    if (choice === undefined || control === undefined) return;
    e.preventDefault();
    pick(choice.value, control);
    control.focus();
  };
  return (
    <div ref={group} role="radiogroup" aria-label={named.label} aria-labelledby={named.labelledBy} aria-describedby={describedBy} aria-disabled={off || undefined} onKeyDown={onKeyDown} style={even === undefined ? frame : { ...frame, width: `min(100%, ${even}px)` }}>
      {choices.map((choice, i) => (
        <button
          key={choice.value}
          type="button"
          role="radio"
          aria-checked={choice.value === value}
          aria-disabled={off || undefined}
          tabIndex={i === at ? 0 : -1}
          onClick={(e) => {
            if (!off) pick(choice.value, e.currentTarget);
          }}
          {...drawn(kinds.choose, stateOf({ off, chosen: choice.value === value }), { margin: OVER_EDGE, ...(even === undefined ? {} : EVEN) })}
        >
          <Words>{choice.label}</Words>
        </button>
      ))}
    </div>
  );
}
