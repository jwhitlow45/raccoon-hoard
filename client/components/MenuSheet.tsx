import { useEffect, useRef, type ReactNode } from "react";
import { color, font, radius, space, touch, weight } from "../lib/theme.ts";
import { Icon } from "./Icon.tsx";

/**
 * The index on a phone: a modal dialog over the page, from the left edge.
 * showModal gives it the browser's own focus trap, Escape and top layer,
 * and its backdrop is styled in globals.css, which an inline style cannot
 * reach. A tap on the backdrop closes it too.
 */
export function MenuSheet({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-label="Index"
      data-hoard-sheet=""
      onClose={onClose}
      onClick={(e) => {
        // The dialog's own box fills the screen's height, so a click on it rather than on its content is the backdrop.
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        margin: 0,
        padding: 0,
        borderWidth: "0 1px 0 0",
        borderStyle: "solid",
        borderColor: color.border,
        width: "min(320px, 88vw)",
        maxWidth: "none",
        height: "100dvh",
        maxHeight: "none",
        background: color.surface,
        color: color.text,
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: space(2), minHeight: "100%", boxSizing: "border-box", padding: `${space(3)}px ${space(2.5)}px calc(${space(4)}px + env(safe-area-inset-bottom, 0px))` }}>
        <button
          type="button"
          onClick={onClose}
          style={{
            cursor: "pointer",
            alignSelf: "flex-end",
            display: "inline-flex",
            alignItems: "center",
            gap: space(2),
            minHeight: touch,
            minWidth: touch,
            padding: `0 ${space(3)}px`,
            borderRadius: radius.md,
            border: `1px solid ${color.border}`,
            background: color.bg,
            color: color.text,
            fontSize: font.body14,
            fontWeight: weight.strong,
            whiteSpace: "nowrap",
          }}
        >
          <Icon name="close" size={16} />
          Close
        </button>
        {children}
      </div>
    </dialog>
  );
}
