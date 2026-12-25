import { useEffect, useState, type CSSProperties, type InputHTMLAttributes, type ReactNode, type Ref, type RefObject } from "react";
import { generatePassphrase } from "#shared/passphrase.ts";
import { WORDS } from "#shared/words.ts";
import { cardPadding, color, font, gap, leading, lineHeight, radius, space, touch, weight, wholeLine } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { Field, fieldStyle } from "./Field.tsx";
import { HeldRoom } from "./HeldRoom.tsx";
import { visuallyHidden } from "./Index.tsx";
import { Words } from "./Words.tsx";

/**
 * The pieces every account form shares (docs/design/m1-accounts.md,
 * section 7): a card that holds the form, fields whose error shows under
 * them, and a status line that screen readers announce. Every error shows
 * in the status line, and one that belongs to a field shows under that
 * field too, where the status line keeps it for screen readers only.
 */

/** Which field an error belongs to, or null for the whole form. */
export type FormError = { field: string | null; text: string; action?: ReactNode };

export function card(): CSSProperties {
  return {
    padding: cardPadding,
    borderRadius: radius.lg,
    background: color.surface,
    border: `1px solid ${color.border}`,
    display: "flex",
    flexDirection: "column",
    gap: gap.between,
    minWidth: 0,
  };
}

/** A card's heading, which stands closer to what it heads than the card's other parts stand to each other. */
export const cardHeading: CSSProperties = { margin: `0 0 ${gap.within - gap.between}px`, fontSize: font.heading, fontWeight: weight.bold, lineHeight: wholeLine(font.heading, leading.tight) };

/** The room of a card's row `i` of `count`, with a line between two rows and none of its own at the card's edges, which the card's padding already gives. */
export function cardRow(i: number, count: number): CSSProperties {
  return { padding: `${i === 0 ? 0 : gap.within}px 0 ${i === count - 1 ? 0 : gap.within}px`, borderTop: i === 0 ? 0 : `1px solid ${color.border}` };
}

/** A form's fields, its words and its button. */
export const formFields: CSSProperties = { display: "flex", flexDirection: "column", gap: gap.between, minWidth: 0 };

/** The buttons of one step, which wrap together. */
export const buttonRow: CSSProperties = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within };

export const pageHeading: CSSProperties = { margin: 0, fontSize: font.display, fontWeight: weight.bold, lineHeight: wholeLine(font.display, leading.tight) };

export const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body };

/** A link beside a form's words, as tall as a button so a thumb can hit it (docs/design/ux-pass.md, rule 10). */
export const linkTarget: CSSProperties = { display: "inline-flex", alignItems: "center", minHeight: touch, minWidth: touch, whiteSpace: "nowrap" };

/** What a line of its own of such links takes back, so its words stand as far from their neighbors, and from a card's edge, as any other line. */
export const linkTargetPull = (lineHeight - touch) / 2;

/** Such a link alone on its line. */
export const linkAlone: CSSProperties = { ...linkTarget, alignSelf: "flex-start", marginBlock: linkTargetPull };

/** Addresses, names and device labels break anywhere on a narrow screen rather than overflow it (section 7). */
export const breaksAnywhere: CSSProperties = { overflowWrap: "anywhere", minWidth: 0 };

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "id" | "style">;

/** A text field with its label above, and its error below, which the field names as its description. */
export function TextField({ id, label, error, after, inputRef, ...input }: InputProps & { id: string; label: string; error?: FormError | null; after?: ReactNode; inputRef?: Ref<HTMLInputElement> }) {
  const mine = error && error.field === id ? error : null;
  const errorId = `${id}-error`;
  return (
    <Field id={id} label={label}>
      <input
        id={id}
        ref={inputRef}
        aria-invalid={mine ? true : undefined}
        aria-describedby={mine ? errorId : undefined}
        {...input}
        // fieldStyle sets the border in longhands, so an error changes its color alone.
        style={{ ...fieldStyle, borderColor: mine ? color.dangerText : color.controlBorder }}
      />
      {after}
      {mine && (
        <div id={errorId} style={buttonRow}>
          <p style={{ margin: 0, color: color.dangerText, lineHeight: leading.body, minWidth: 0 }}>{mine.text}</p>
          {mine.action}
        </div>
      )}
    </Field>
  );
}

/** The fields an email address goes in: the phone's email keyboard, no capital first letter, no autocorrect. */
export const emailInput = { type: "email", inputMode: "email", autoCapitalize: "none", autoCorrect: "off", spellCheck: false } as const;

/** The suggestion that takes the most room. */
const LONGEST = [...WORDS]
  .sort((a, b) => b.length - a.length)
  .slice(0, 5)
  .join("-");

const YOURS = "Your password: ";
const suggestion: CSSProperties = { color: color.text, fontFamily: font.mono };

/**
 * A new password, with **Use a suggested password**, which fills the field
 * with five words and also shows them under it as text that wraps, so the
 * whole suggestion can be read and kept (section 7). The words stay shown
 * while the field still holds them, and a screen reader announces them.
 * Their room is there from the start, so the form's main step never moves.
 */
export function NewPasswordField({ id, label, value, onChange, error, inputRef }: { id: string; label: string; value: string; onChange: (value: string) => void; error?: FormError | null; inputRef?: Ref<HTMLInputElement> }) {
  const [suggested, setSuggested] = useState<string | null>(null);
  const showing = suggested !== null && suggested === value;
  return (
    <TextField
      id={id}
      label={label}
      type="password"
      autoComplete="new-password"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      error={error}
      inputRef={inputRef}
      after={
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: gap.within, marginTop: gap.within - gap.line }}>
          <Button
            data-wraps=""
            kind="fillIn"
            onClick={() => {
              const words = generatePassphrase();
              setSuggested(words);
              onChange(words);
            }}
          >
            Use a suggested password
          </Button>
          <HeldRoom
            room={[
              <>
                <span data-room={YOURS} />
                <span data-room={LONGEST} style={suggestion} />
              </>,
            ]}
            style={{ ...muted, ...breaksAnywhere }}
          >
            {!showing && "Five words that are easy to read and type."}
            {/* A live region from the first render, so a screen reader reads the words out as they appear, while focus stays on the button. */}
            <span role="status">
              {showing && (
                <>
                  {YOURS}
                  <span style={suggestion}>{suggested}</span>
                </>
              )}
            </span>
          </HeldRoom>
        </div>
      }
    />
  );
}

/**
 * What screen readers announce: every error and every outcome. An error
 * that also shows under its field is read here, and drawn there only. It
 * can take focus, for an error that belongs to no field. An outcome can
 * name an address, such as an email change's, so it breaks anywhere.
 */
export function StatusLine({ message, drawn, tone = "error", statusRef }: { message: string | null; drawn: boolean; tone?: "error" | "info"; statusRef?: Ref<HTMLParagraphElement> }) {
  return (
    <p ref={statusRef} role="status" tabIndex={-1} style={{ margin: 0, lineHeight: leading.body, outline: "none", color: tone === "error" ? color.dangerText : color.text, ...breaksAnywhere, ...(drawn && message ? {} : visuallyHidden) }}>
      {message}
    </p>
  );
}

/**
 * A checkbox whose whole 44 px square takes the tap, drawn as a smaller
 * box inside it, since the browser's own box is a few pixels wide. The
 * input itself is the square, with no look of its own, so the focus ring
 * goes around the whole target.
 */
export function Checkbox({ id, checked, onChange, children }: { id: string; checked: boolean; onChange: (checked: boolean) => void; children: ReactNode }) {
  return (
    <label htmlFor={id} style={{ display: "flex", alignItems: "flex-start", gap: space(2), cursor: "pointer" }}>
      <span style={{ position: "relative", flex: "0 0 auto", width: touch, height: touch, display: "grid", placeItems: "center" }}>
        <span aria-hidden="true" style={{ boxSizing: "border-box", width: 22, height: 22, borderRadius: radius.xs, border: `2px solid ${checked ? color.crest : color.controlBorder}`, background: checked ? color.crest : color.bg, display: "grid", placeItems: "center" }}>
          {checked && (
            <svg width={14} height={14} viewBox="0 0 14 14" aria-hidden="true">
              <path d="M2.5 7.5l3 3 6-7" fill="none" stroke={color.ink} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          )}
        </span>
        <input
          id={id}
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          style={{ appearance: "none", WebkitAppearance: "none", position: "absolute", inset: 0, width: touch, height: touch, margin: 0, border: 0, borderRadius: radius.md, background: "transparent", cursor: "pointer", fontSize: font.input }}
        />
      </span>
      <span style={{ minWidth: 0, paddingTop: (touch - 21) / 2, display: "grid", lineHeight: leading.body, ...breaksAnywhere }}>
        <Words>{children}</Words>
      </span>
    </label>
  );
}

/**
 * Moves focus to the first error once it shows (section 7): its field, or
 * the status line for an error of the whole form, so a keyboard or a
 * screen reader lands where the fix is.
 */
export function useFocusOnError(error: FormError | null, fields: Readonly<Record<string, RefObject<HTMLElement | null>>>, status: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (!error) return;
    const target = error.field === null ? status.current : (fields[error.field]?.current ?? status.current);
    target?.focus();
    // Only a new error moves focus, never a re-render that keeps the same one.
  }, [error]);
}
