import { useRef, useState, type ReactNode } from "react";
import type { MadeInvite } from "#shared/campaigns.ts";
import { INVITE_WORDS } from "../lib/inviteWords.ts";
import { useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { font, gap, space } from "../lib/theme.ts";
import { useNarrow } from "../lib/useNarrow.ts";
import { Button } from "./Button.tsx";
import { Field, fieldLook } from "./Field.tsx";
import { StatusLine } from "./Form.tsx";
import { QrSheet } from "./QrSheet.tsx";

const SHOW_QR = "Show QR code";

/**
 * A new invite's link, shown once (D-261201-10), with **Copy link**,
 * **Share** where the browser offers a share sheet, and **Show QR code**,
 * then `below`, such as its code. Day one and the invite panel both show
 * one, Day one with **Copy link** as its main button while its step is
 * the next one.
 * `code` is the invite's code for the QR sheet, null once it no longer
 * works.
 */
export function InviteLink({ made, code, label, campaignName, primaryCopy, below }: { made: MadeInvite; code: string | null; label: string; campaignName: string; primaryCopy: boolean; below?: ReactNode }) {
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const [qr, setQr] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  // Where focus goes when the link takes the place of the button that made it.
  const copyRef = useRef<HTMLButtonElement>(null);
  useOutcomeFocus(copyRef, true, made.invite.id);
  const id = `invite-link-${made.invite.id}`;
  // On a phone the three don't fit one line, and buttons that stand under each other are as wide as the widest.
  const widest = useNarrow() ? SHOW_QR : undefined;
  const canShare = typeof navigator.share === "function" && (navigator.canShare?.({ url: made.link }) ?? true);

  async function copy() {
    setCopied(null);
    try {
      await navigator.clipboard.writeText(made.link);
      setCopied("copied");
    } catch {
      // Without the clipboard, the link is selected for the person to copy.
      field.current?.focus();
      field.current?.select();
      setCopied("failed");
    }
  }

  async function share() {
    try {
      await navigator.share({ url: made.link });
    } catch {
      // Closed without sharing, or refused: nothing to say.
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.within, minWidth: 0 }}>
      <Field id={id} label={label}>
        <input id={id} ref={field} type="text" readOnly value={made.link} onFocus={(e) => e.currentTarget.select()} {...fieldLook({ style: { fontFamily: font.mono } })} />
      </Field>
      <div style={{ display: "flex", flexWrap: "wrap", gap: space(2), alignItems: "center" }}>
        <Button ref={copyRef} kind={primaryCopy ? "main" : "act"} widest={widest} onClick={() => void copy()}>
          Copy link
        </Button>
        {canShare && (
          <Button widest={widest} onClick={() => void share()}>
            Share
          </Button>
        )}
        <Button onClick={() => setQr(true)}>{SHOW_QR}</Button>
      </div>
      <StatusLine message={copied === "copied" ? INVITE_WORDS.copied : copied === "failed" ? INVITE_WORDS.copyFailed : null} drawn={copied !== null} tone={copied === "failed" ? "error" : "info"} />
      {below}
      <QrSheet open={qr} link={made.link} code={code} campaignName={campaignName} onClose={() => setQr(false)} />
    </div>
  );
}
