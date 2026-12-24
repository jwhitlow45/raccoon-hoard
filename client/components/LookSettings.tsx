import { useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { LOOK_SCALES, type Look } from "#shared/accounts.ts";
import { WORDS } from "../lib/accountWords.ts";
import { EASY_READ_STACK } from "../lib/easyReadFont.ts";
import { canScale, useLook } from "../lib/look.ts";
import { chooseLook, saveLookAgain, useLookSaving } from "../lib/lookSave.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import type { ScreenSession } from "../lib/pageSession.ts";
import { color, font, gap, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { buttonRow, muted, StatusLine } from "./Form.tsx";

/**
 * The Account page's **Look** (docs/design/m6-players.md, section 5.12):
 * **Interface size**, one of four in one frame, and **Easy-read font**, a
 * switch with a line drawn in that font. Each draws on this device at once
 * and is saved after, with "Not saved to your account." and **Try again**
 * when that fails. Where the browser cannot scale a page, the sizes are off
 * and say why, and the account keeps the one it chose. Each choice is saved
 * under `session`, the one the page began under.
 */
export function LookSettings({ session }: { session: ScreenSession }) {
  const look = useLook();
  const saving = useLookSaving();
  const trying = saving === "saving";
  const status = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    // Claimed only here, where the button has gone: a try that fails keeps it, and one that ends after the page was left had none.
    if (saving === "saved") outcomeReplacesControl();
  }, [saving]);
  useOutcomeFocus(status, saving === "saved");
  const holding = useHeldInPlace(look);
  const pick = (next: Look, control: HTMLElement) => {
    holding(control);
    void chooseLook(next, session);
  };
  return (
    <>
      <SizeChoice look={look} pick={pick} />
      <FontSwitch look={look} pick={pick} />
      <div style={{ ...buttonRow, ...(saving === "idle" ? { display: "contents" } : {}) }}>
        <StatusLine message={saving === "idle" ? null : SAID[saving]} drawn tone={saving === "failed" ? "error" : "info"} statusRef={status} />
        {(saving === "failed" || trying) && (
          <Button
            aria-busy={trying || undefined}
            onClick={() => {
              if (!trying) void saveLookAgain(session);
            }}
          >
            Try again
          </Button>
        )}
      </div>
    </>
  );
}

/** What the card says of a save. "Saving…" between two failures makes the second one news, to the eye and to a screen reader. */
const SAID = { failed: WORDS.lookNotSaved, saving: WORDS.lookSaving, saved: WORDS.lookSaved } as const;

/**
 * Keeps the control a person just used where it was on the screen while the
 * page around it takes its new size, so the next tap lands on it too.
 * Answers what to call with the control before the look changes.
 */
function useHeldInPlace(look: Look): (control: HTMLElement) => void {
  const held = useRef<{ control: HTMLElement; top: number } | null>(null);
  useLayoutEffect(() => {
    if (held.current === null) return;
    const { control, top } = held.current;
    held.current = null;
    window.scrollBy(0, control.getBoundingClientRect().top - top);
  }, [look]);
  return (control) => {
    held.current = { control, top: control.getBoundingClientRect().top };
  };
}

type Pick = (next: Look, control: HTMLElement) => void;

function SizeChoice({ look, pick }: { look: Look; pick: Pick }) {
  const id = useId();
  const off = !canScale();
  const [byKey, setByKey] = useState(false);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.within, minWidth: 0 }}>
      <span id={`${id}-label`} style={{ fontSize: font.small, color: color.textMuted }}>
        Interface size
      </span>
      <div
        role="radiogroup"
        aria-labelledby={`${id}-label`}
        aria-describedby={off ? `${id}-off` : undefined}
        aria-disabled={off || undefined}
        // For the focus ring that WebKit leaves out after an arrow key (client/globals.css).
        data-by-key={byKey || undefined}
        onKeyDown={() => setByKey(true)}
        onPointerDown={() => setByKey(false)}
        style={{ ...frame, borderColor: off ? color.border : color.controlBorder }}
      >
        {LOOK_SCALES.map((scale) => {
          const picked = look.scale === scale;
          return (
            <label key={scale} style={{ ...cell, cursor: off ? "default" : "pointer", ...(off ? (picked ? cellPickedOff : cellOff) : picked ? cellPicked : {}) }}>
              {scale}%
              <input
                type="radio"
                name={id}
                value={scale}
                checked={picked}
                // Off rather than disabled, so a keyboard still reaches the group and hears why.
                aria-disabled={off || undefined}
                onChange={(e) => {
                  if (!off) pick({ ...look, scale }, e.currentTarget);
                }}
                style={{ ...cover, outlineOffset: INSIDE }}
              />
            </label>
          );
        })}
      </div>
      {off && (
        <p id={`${id}-off`} style={muted}>
          {WORDS.sizeOff}
        </p>
      )}
    </div>
  );
}

function FontSwitch({ look, pick }: { look: Look; pick: Pick }) {
  const id = useId();
  const on = look.easyFont;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.line, minWidth: 0 }}>
      <label htmlFor={id} style={{ position: "relative", display: "flex", alignItems: "center", gap: gap.within, minHeight: touch, cursor: "pointer", fontWeight: weight.strong }}>
        <span style={{ flex: "1 1 0", minWidth: 0, lineHeight: leading.tight }}>Easy-read font</span>
        {/* A sighted person's second sign beside the color, which a screen reader hears from the switch itself. */}
        <span aria-hidden="true" style={{ flex: "0 0 auto", color: color.textMuted }}>
          {on ? "On" : ""}
        </span>
        <span aria-hidden="true" style={{ ...track, borderColor: on ? color.crest : color.controlBorder, background: on ? color.crest : color.bg, justifyContent: on ? "flex-end" : "flex-start" }}>
          {/* The clear edge is drawn in forced colors, which drop the ground. */}
          <span style={{ boxSizing: "border-box", width: 18, height: 18, borderRadius: "50%", border: "2px solid transparent", background: on ? color.ink : color.textMuted }} />
        </span>
        <input id={id} type="checkbox" role="switch" checked={on} aria-describedby={`${id}-sample`} onChange={(e) => pick({ ...look, easyFont: e.target.checked }, e.currentTarget)} style={cover} />
      </label>
      <p id={`${id}-sample`} style={{ ...muted, fontFamily: EASY_READ_STACK }}>
        {WORDS.easyFontSample}
      </p>
    </div>
  );
}

/** Above this many pixels the four sizes stand in one row, and under it two by two, as on a 320 px phone at 130%. */
const ONE_ROW = 200;

/** The focus ring stands inside the frame, clear of the pick's ring on the edge, since both are crest yellow and the focus is always on the pick. */
const INSIDE = -4;

/** One frame around all four. The picked one's ring lies on its edge and a pixel past it, so no target overlaps the next. */
const frame: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignSelf: "flex-start",
  boxSizing: "border-box",
  width: "min(100%, 288px)",
  borderWidth: 1,
  borderStyle: "solid",
  borderRadius: radius.md,
  background: color.bg,
};

/** A size, in letters as heavy picked as not, so nothing moves with the pick. */
const cell: CSSProperties = {
  position: "relative",
  // Under a quarter and under a half, which leaves room for rounding, and each grows into what is left.
  flex: `1 1 clamp(24%, (${ONE_ROW}px - 100%) * 999, 45%)`,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  boxSizing: "border-box",
  minHeight: touch,
  minWidth: 0,
  borderRadius: radius.md - 1,
  color: color.textMuted,
  fontSize: font.body14,
  fontWeight: weight.strong,
  whiteSpace: "nowrap",
};

/** The pick's, an outline rather than a shadow, which forced colors, as Windows has them in high contrast, would drop. */
const ring = (of: string): CSSProperties => ({ outline: `2px solid ${of}`, outlineOffset: -1 });
const cellPicked: CSSProperties = { ...ring(color.crest), background: color.crestTint, color: color.crest };
const cellOff: CSSProperties = { color: color.textDisabled };
const cellPickedOff: CSSProperties = { ...ring(color.textDisabled), color: color.textDisabled };

const track: CSSProperties = { flex: "0 0 auto", display: "flex", alignItems: "center", boxSizing: "border-box", width: 44, height: 26, padding: 3, borderWidth: 1, borderStyle: "solid", borderRadius: 13 };

/** The browser's own control, with no look of its own, over all of what stands for it, so its focus ring goes around the whole target. */
const cover: CSSProperties = { appearance: "none", WebkitAppearance: "none", position: "absolute", inset: 0, width: "100%", height: "100%", margin: 0, border: 0, borderRadius: radius.md, background: "transparent", cursor: "inherit" };
