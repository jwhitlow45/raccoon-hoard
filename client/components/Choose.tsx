import { useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { pickedByKey } from "../lib/chooseKeys.ts";
import { kindParts } from "../lib/kindLooks.ts";
import { drawn, KIND_COLORS, kinds, stateOf } from "../lib/kinds.ts";
import { radius } from "../lib/theme.ts";
import { Words } from "./Words.tsx";

export type Choice<T extends string> = { value: T; label: ReactNode };

/** Each choice lies over the frame's own edge, so the picked one's ring covers it rather than stand inside it. */
const OVER_EDGE = -1;

const frame: CSSProperties = { display: "inline-flex", flexWrap: "wrap", alignSelf: "flex-start", boxSizing: "border-box", maxWidth: "100%", borderWidth: 1, borderStyle: "solid", borderRadius: radius.md, ...kindParts(KIND_COLORS).frame };

/**
 * One of a few, all in view: one frame around them and a ring on the picked
 * one. A tap moves the pick at once, and no choice looks like a button of
 * its own. It is a radio group, so Tab stops at it once, on the picked one,
 * and the arrow keys move the pick. `label` names the group, or `labelledBy`
 * the words that stand over it.
 */
export function Choose<T extends string>({ value, choices, onPick, ...named }: { value: T; choices: ReadonlyArray<Choice<T>>; onPick: (value: T) => void } & ({ label: string; labelledBy?: undefined } | { labelledBy: string; label?: undefined })) {
  const group = useRef<HTMLDivElement>(null);
  const at = Math.max(0, choices.findIndex((choice) => choice.value === value));
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const next = pickedByKey(e.key, at, choices.length);
    const choice = next === null ? undefined : choices[next];
    if (next === null || choice === undefined) return;
    e.preventDefault();
    onPick(choice.value);
    group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus();
  };
  return (
    <div ref={group} role="radiogroup" aria-label={named.label} aria-labelledby={named.labelledBy} onKeyDown={onKeyDown} style={frame}>
      {choices.map((choice, i) => (
        <button
          key={choice.value}
          type="button"
          role="radio"
          aria-checked={choice.value === value}
          tabIndex={i === at ? 0 : -1}
          onClick={() => onPick(choice.value)}
          {...drawn(kinds.choose, stateOf({ chosen: choice.value === value }), { margin: OVER_EDGE })}
        >
          <Words>{choice.label}</Words>
        </button>
      ))}
    </div>
  );
}
