import { useEffect, useState, type CSSProperties, type InputHTMLAttributes, type ReactNode, type Ref, type RefObject } from "react";
import { generatePassphrase } from "#shared/passphrase.ts";
import { color, font, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { Field, fieldStyle } from "./Field.tsx";
import { visuallyHidden } from "./Index.tsx";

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
    padding: space(4.5),
    borderRadius: radius.lg,
    background: color.surface,
    border: `1px solid ${color.border}`,
    display: "flex",
    flexDirection: "column",
    gap: space(4),
    minWidth: 0,
  };
}

export const pageHeading: CSSProperties = { margin: 0, fontSize: font.display, fontWeight: weight.bold, lineHeight: leading.tight };

export const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body };

/** A link beside a form's words, as tall as a button so a thumb can hit it (docs/design/ux-pass.md, rule 10). */
export const linkTarget: CSSProperties = { display: "inline-flex", alignItems: "center", minHeight: touch, minWidth: touch, whiteSpace: "nowrap" };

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
        // The border color is always set: dropped once an error clears, it would reset to the text's color, not the field's outline.
        style={{ ...fieldStyle, borderColor: mine ? color.dangerText : color.controlBorder }}
      />
      {after}
      {mine && (
        <div id={errorId} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: space(2) }}>
          <p style={{ margin: 0, color: color.dangerText, lineHeight: leading.body, minWidth: 0 }}>{mine.text}</p>
          {mine.action}
        </div>
      )}
    </Field>
  );
}

/** The fields an email address goes in: the phone's email keyboard, no capital first letter, no autocorrect. */
export const emailInput = { type: "email", inputMode: "email", autoCapitalize: "none", autoCorrect: "off", spellCheck: false } as const;

/**
 * A new password, with **Use a suggested password**, which fills the field
 * with five words and also shows them under it as text that wraps, so the
 * whole suggestion can be read and kept (section 7). The words stay shown
 * while the field still holds them, and a screen reader announces them.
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
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: space(2) }}>
          <Button
            onClick={() => {
              const words = generatePassphrase();
              setSuggested(words);
              onChange(words);
            }}
          >
            Use a suggested password
          </Button>
          {/* A live region from the first render, so a screen reader reads the words out as they appear, while focus stays on the button. */}
          <p role="status" style={showing ? { ...muted, ...breaksAnywhere } : visuallyHidden}>
            {showing && (
              <>
                Your password: <span style={{ color: color.text, fontFamily: font.mono }}>{suggested}</span>
              </>
            )}
          </p>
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
