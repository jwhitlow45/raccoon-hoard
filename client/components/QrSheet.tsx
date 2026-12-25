import { useEffect, useRef } from "react";
import { formatInviteCode } from "#shared/inviteCode.ts";
import { INVITE_WORDS, scanWords } from "../lib/inviteWords.ts";
import { useBackShuts } from "../lib/navigation.ts";
import { screenWidth } from "../lib/scale.ts";
import { color, font, leading, radius, space, weight, wholeLine } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { Foot } from "./Foot.tsx";
import { breaksAnywhere } from "./Form.tsx";
import { visuallyHidden } from "./Index.tsx";
import { QrCode } from "./QrCode.tsx";
import { useSheetGuard } from "./rowsInPlace.ts";
import { showSheet } from "./showSheet.ts";

/** The QR code's side, in CSS pixels (docs/design/m2-campaigns.md, section 8). */
export const QR_SIZE = 240;

/**
 * **The QR sheet** (docs/design/m2-campaigns.md, section 8, Appendix F):
 * the invite link as a QR code, 240 px, dark on a white quiet zone, with
 * the code under it in groups of four and **Done**, for a player at the
 * table to scan from the DM's screen. A modal dialog, so it takes the
 * browser's own focus trap and Escape, and focus returns to **Show QR
 * code** when it closes. On Members a live invite's **Revoke**, which asks
 * nothing, may stand behind **Done** (`useSheetGuard()`).
 */
export function QrSheet({ open, link, code, campaignName, onClose }: { open: boolean; link: string; code: string | null; campaignName: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) showSheet(dialog);
    if (!open && dialog.open) dialog.close();
  }, [open]);
  const guard = useSheetGuard(open);
  useBackShuts(open, onClose);

  return (
    <dialog
      ref={ref}
      aria-labelledby="qr-sheet-title"
      data-hoard-sheet=""
      {...guard}
      onClose={onClose}
      onClick={(e) => {
        // A click on the dialog's own box rather than its content is the backdrop.
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        boxSizing: "border-box",
        width: `min(360px, calc(${screenWidth(100)} - 32px))`,
        maxWidth: "none",
        padding: 0,
        border: `1px solid ${color.border}`,
        borderRadius: radius.lg,
        background: color.surface,
        color: color.text,
      }}
    >
      {open && (
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: space(4), padding: space(5) }}>
          <h2 id="qr-sheet-title" style={{ margin: 0, fontSize: font.heading, fontWeight: weight.bold, lineHeight: wholeLine(font.heading, leading.tight), textAlign: "center", textWrap: "balance", ...breaksAnywhere, maxWidth: "100%" }}>
            {scanWords(campaignName)}
          </h2>
          <QrCode value={link} size={QR_SIZE} label={INVITE_WORDS.qrLabel} />
          {code !== null && (
            <p style={{ margin: 0, fontFamily: font.mono, fontSize: font.heading, fontWeight: weight.bold, letterSpacing: "0.06em", whiteSpace: "nowrap" }}>
              <span style={visuallyHidden}>{INVITE_WORDS.codeLabel}: </span>
              {formatInviteCode(code)}
            </p>
          )}
          <Foot
            over
            small
            leave={
              <Button kind="leave" onClick={onClose}>
                Done
              </Button>
            }
          />
        </div>
      )}
    </dialog>
  );
}
