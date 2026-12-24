import { useId, useLayoutEffect, useRef, type CSSProperties } from "react";
import { LOOK_SCALES, type Look } from "#shared/accounts.ts";
import { WORDS } from "../lib/accountWords.ts";
import { EASY_READ_STACK } from "../lib/easyReadFont.ts";
import { canScale, useLook } from "../lib/look.ts";
import { chooseLook, saveLookAgain, useLookSaving } from "../lib/lookSave.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import type { ScreenSession } from "../lib/pageSession.ts";
import { color, font, gap, leading, radius, touch } from "../lib/theme.ts";
import { DOING } from "../lib/working.ts";
import { Button } from "./Button.tsx";
import { Choose } from "./Choose.tsx";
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
  const saving = useLookSaving(session);
  const trying = saving === "saving";
  const status = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    // Claimed only here, where the button has gone: a try that fails keeps it, and one pressed on an earlier visit never says so here.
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
        <div style={{ display: saving === "idle" ? "contents" : "grid", minWidth: 0 }}>
          <StatusLine message={saving === "failed" || saving === "saved" ? SAID[saving] : null} drawn tone={saving === "failed" ? "error" : "info"} statusRef={status} />
          {trying && <p data-room={SAID.failed} aria-hidden="true" style={{ margin: 0, lineHeight: leading.body, visibility: "hidden" }} />}
        </div>
        {(saving === "failed" || trying) && (
          <Button aria-busy={trying || undefined} doing={DOING.save} onClick={() => void saveLookAgain(session)}>
            Try again
          </Button>
        )}
      </div>
    </>
  );
}

/** What the card says of a save. While another try is on its way the line is empty and keeps its room, so a second failure is news, to the eye and to a screen reader, and the button stays where it is. */
const SAID = { failed: WORDS.lookNotSaved, saved: WORDS.lookSaved } as const;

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

/** In the order a radio group reads them, the smallest first. */
const SIZES = LOOK_SCALES.map((scale) => ({ value: String(scale), label: `${scale}%` }));

function SizeChoice({ look, pick }: { look: Look; pick: Pick }) {
  const id = useId();
  const off = !canScale();
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.within, minWidth: 0 }}>
      <span id={`${id}-label`} style={{ fontSize: font.small, color: color.textMuted }}>
        Interface size
      </span>
      <Choose
        labelledBy={`${id}-label`}
        describedBy={off ? `${id}-off` : undefined}
        off={off}
        even={288}
        value={String(look.scale)}
        choices={SIZES}
        onPick={(value, control) => {
          const scale = LOOK_SCALES.find((s) => String(s) === value);
          if (scale !== undefined) pick({ ...look, scale }, control);
        }}
      />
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
      <label htmlFor={id} style={{ position: "relative", display: "flex", alignItems: "center", gap: gap.within, minHeight: touch, cursor: "pointer" }}>
        <span style={{ flex: "1 1 0", minWidth: 0, lineHeight: leading.body }}>Easy-read font</span>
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

const track: CSSProperties = { flex: "0 0 auto", display: "flex", alignItems: "center", boxSizing: "border-box", width: 44, height: 26, padding: 3, borderWidth: 1, borderStyle: "solid", borderRadius: 13 };

/** The browser's own control, with no look of its own, over all of what stands for it, so its focus ring goes around the whole target. */
const cover: CSSProperties = { appearance: "none", WebkitAppearance: "none", position: "absolute", inset: 0, width: "100%", height: "100%", margin: 0, border: 0, borderRadius: radius.md, background: "transparent", cursor: "inherit" };
