import type { ReactNode } from "react";
import type { SecretLabel } from "../lib/secretWords.ts";
import { color, font, leading, space, touch } from "../lib/theme.ts";
import { AudienceWord } from "./Audience.tsx";

/*
 * A secret's frame (docs/design/m4-audiences.md, sections 5.9 and 8,
 * Appendix C): a dashed amber border labeled **Only you** with a lock, a
 * dashed blue one labeled **Shared with Bree** or, for a chosen reader,
 * "Shared with you", with an eye, and a plain one labeled **The party
 * sees this**, each in words with its icon, never color alone. The
 * editor's view (client/editor/secretNode.tsx) and the body drawn without
 * the editor (client/components/bodyElements.ts, through PageBody.tsx)
 * both draw it, with the box of client/components/secretBox.ts, so a secret
 * reads the same either way. A secret the reader reads as the party does
 * has no frame at all, and reads as ordinary text (D-261206-21).
 */

/**
 * The frame's top row, which the editor never edits: the label, then what
 * the reader may do with the secret. It stands as tall as the editor's menu
 * button whether or not the button is there, so a DM's page drawn before
 * the editor arrives does not move when the editor adds it. The button
 * keeps its place beside a label too long for the row, which ends in an
 * ellipsis.
 */
export function SecretHead({ label, children }: { label: SecretLabel; children?: ReactNode }) {
  return (
    <div contentEditable={false} suppressContentEditableWarning style={{ display: "flex", alignItems: "center", gap: space(2), minWidth: 0, minHeight: touch, userSelect: "none" }}>
      <AudienceWord kind={label.look} cuts>
        {label.words}
      </AudienceWord>
      {children}
    </div>
  );
}

/** A line under the label that the editor never edits, as the words for a secret that reaches past its page. */
export function SecretLine({ children }: { children: ReactNode }) {
  return (
    <p contentEditable={false} suppressContentEditableWarning style={{ margin: `${space(1.5)}px 0 0`, color: color.textMuted, fontSize: font.small, lineHeight: leading.body, overflowWrap: "anywhere" }}>
      {children}
    </p>
  );
}
