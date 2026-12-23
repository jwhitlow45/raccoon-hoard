import type { CSSProperties, ReactNode } from "react";

/**
 * Words that a tap or a choice changes, in the room the longest of them
 * needs, so nothing around them moves and a second quick tap finds what the
 * first one did. `also` is what else can stand here. It is drawn unseen on
 * the same spot, since a fixed number of lines is wrong at 320 px and with
 * larger letters.
 */
export function Held({ also, style, children }: { also: readonly ReactNode[]; style?: CSSProperties; children: ReactNode }) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", minWidth: 0, ...style }}>
      {also.map((words, i) => (
        <div key={i} aria-hidden="true" style={{ ...spot, visibility: "hidden" }}>
          {words}
        </div>
      ))}
      <div style={spot}>{children}</div>
    </div>
  );
}

const spot: CSSProperties = { gridArea: "1 / 1", minWidth: 0 };
