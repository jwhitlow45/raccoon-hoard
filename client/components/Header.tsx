import type { ReactNode } from "react";
import type { Section } from "../lib/sections.ts";
import { color, font, radius, space, touch, weight } from "../lib/theme.ts";
import { Icon } from "./Icon.tsx";

/**
 * The header over the main column: where you are, as a breadcrumb that ends
 * in an ellipsis when it does not fit, on a phone the Menu button that
 * opens the index, and at the end the account's menu.
 */
export function Header({ campaign, section, narrow, onMenu, account }: { campaign: string; section: Section; narrow: boolean; onMenu: () => void; account: ReactNode }) {
  return (
    <header
      style={{
        display: "flex",
        alignItems: "center",
        gap: space(3),
        minHeight: 56,
        padding: `${space(2)}px ${narrow ? space(3) : space(6)}px`,
        borderBottom: `1px solid ${color.border}`,
        background: color.surface,
      }}
    >
      {narrow && (
        <button
          type="button"
          onClick={onMenu}
          aria-haspopup="dialog"
          style={{
            cursor: "pointer",
            flex: "0 0 auto",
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
          <Icon name="menu" size={18} />
          Menu
        </button>
      )}
      <nav aria-label="Breadcrumb" style={{ flex: 1, minWidth: 0 }}>
        <ol style={{ listStyle: "none", margin: 0, padding: 0, color: color.textMuted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          <li style={{ display: "inline", whiteSpace: "nowrap" }}>{campaign}</li>
          <li style={{ display: "inline", whiteSpace: "nowrap" }}>
            <span aria-hidden="true"> / </span>
            <span aria-current="page" style={{ color: color.text, fontWeight: weight.strong }}>
              {section.label}
            </span>
          </li>
        </ol>
      </nav>
      {account}
    </header>
  );
}
