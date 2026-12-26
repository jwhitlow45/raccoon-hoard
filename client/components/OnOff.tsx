import type { CSSProperties, InputHTMLAttributes, ReactNode } from "react";
import { parts } from "../lib/kinds.ts";
import { radius, touch } from "../lib/theme.ts";

/**
 * What turns one thing on or picks one of a few lines: a box, a switch and a
 * circle, each a sign in the look of `parts` with the browser's own control
 * over it. That control has no look of its own, since browsers draw it a few
 * pixels wide. It is as large as what a finger may hit, so it takes the tap
 * and the keys, and its focus ring goes around the whole target.
 */
type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "role" | "style" | "checked"> & { checked: boolean };

function Control(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} style={{ appearance: "none", WebkitAppearance: "none", position: "absolute", inset: 0, width: "100%", height: "100%", margin: 0, border: 0, borderRadius: radius.md, background: "transparent", cursor: "inherit" }} />;
}

/** How large a box and a circle are drawn, and how far inside their square. */
const MARK = 22;
export const MARK_INSET = (touch - MARK) / 2;

const mark: CSSProperties = { boxSizing: "border-box", width: MARK, height: MARK, borderWidth: 2, borderStyle: "solid", display: "grid", placeItems: "center" };

/** The square that takes the tap, with the smaller mark in its middle. */
function Square({ look, control, children }: { look: CSSProperties; control: ReactNode; children: ReactNode }) {
  return (
    <span style={{ position: "relative", flex: "0 0 auto", width: touch, height: touch, display: "grid", placeItems: "center" }}>
      <span aria-hidden="true" style={{ ...mark, ...look }}>
        {children}
      </span>
      {control}
    </span>
  );
}

/** A box with a check once it is ticked, for a form that waits for its button. */
export function TickBox(props: Props) {
  const { check, ...look } = parts.tick[props.checked ? "chosen" : "rest"];
  return (
    <Square look={{ ...look, borderRadius: radius.xs }} control={<Control {...props} type="checkbox" />}>
      {props.checked && (
        <svg width={14} height={14} viewBox="0 0 14 14" aria-hidden="true">
          <path d="M2.5 7.5l3 3 6-7" fill="none" stroke={check} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </Square>
  );
}

/** The circle of one of a few that each take a line of their own, with a dot in the one picked. */
export function Circle(props: Props & { name: string }) {
  const { dot, ...look } = parts.circle[props.checked ? "chosen" : "rest"];
  return (
    <Square look={{ ...look, borderRadius: "50%" }} control={<Control {...props} type="radio" />}>
      {props.checked && <span style={{ width: 10, height: 10, borderRadius: "50%", background: dot }} />}
    </Square>
  );
}

/** A switch at the end of its line, which takes a tap anywhere on that line, so the line is `position: relative`. */
export function Switch(props: Props) {
  const { knob, ...look } = parts.track[props.checked ? "chosen" : "rest"];
  return (
    <>
      <span aria-hidden="true" style={{ flex: "0 0 auto", display: "flex", alignItems: "center", justifyContent: props.checked ? "flex-end" : "flex-start", boxSizing: "border-box", width: 44, height: 26, padding: 3, borderWidth: 1, borderStyle: "solid", borderRadius: 13, ...look }}>
        {/* The clear edge is drawn in forced colors, which drop the ground. */}
        <span style={{ boxSizing: "border-box", width: 18, height: 18, borderRadius: "50%", border: "2px solid transparent", background: knob }} />
      </span>
      <Control {...props} type="checkbox" role="switch" />
    </>
  );
}
