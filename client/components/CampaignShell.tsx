import { useState, type ReactNode } from "react";
import type { Account } from "#shared/accounts.ts";
import type { Section } from "../lib/sections.ts";
import { color, layout, space } from "../lib/theme.ts";
import { useNarrow } from "../lib/useNarrow.ts";
import { AccountMenu } from "./AccountMenu.tsx";
import { Header } from "./Header.tsx";
import { Index } from "./Index.tsx";
import { MenuSheet } from "./MenuSheet.tsx";

/** Until campaigns exist (milestone 2), the shell shows one new campaign. */
export const CAMPAIGN = "New campaign";

/**
 * The signed-in app's shell: the index at the side, the header with the
 * breadcrumb and the account's menu, and the main column. Below 640 px
 * the index moves into a menu the header opens, so the main column keeps
 * the whole width (docs/design/ux-pass.md, rule 11).
 */
export function CampaignShell({ account, section, pathname, children }: { account: Account; section: Section; pathname: string; children: (narrow: boolean) => ReactNode }) {
  const narrow = useNarrow();
  const [menuOpen, setMenuOpen] = useState(false);
  const [openedAt, setOpenedAt] = useState(pathname);
  // The sheet unmounts when the screen widens, and it would open by itself
  // on the next narrowing if it were still marked open. A link followed
  // from it changes the path without loading the page, so that closes it too.
  if (menuOpen && (!narrow || openedAt !== pathname)) setMenuOpen(false);
  if (openedAt !== pathname) setOpenedAt(pathname);
  const index = <Index campaign={CAMPAIGN} current={section} rowHeight={narrow ? 44 : 36} />;

  return (
    <div style={{ display: "flex", minHeight: "100dvh", background: color.bg, color: color.text }}>
      {!narrow && (
        // The column runs the page's full height with its ground, and the index inside it stays in view as the page scrolls.
        <nav aria-label="Campaign" style={{ flex: `0 0 ${layout.sidebarWidth}px`, background: color.surface, borderRight: `1px solid ${color.border}` }}>
          <div style={{ position: "sticky", top: 0, height: "100dvh", overflowY: "auto", boxSizing: "border-box", display: "flex", flexDirection: "column", padding: `${space(3.5)}px ${space(2.5)}px` }}>{index}</div>
        </nav>
      )}
      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
        <Header campaign={CAMPAIGN} section={section} narrow={narrow} onMenu={() => setMenuOpen(true)} account={<AccountMenu account={account} />} />
        <main style={{ flex: 1, minWidth: 0 }}>{children(narrow)}</main>
      </div>
      {narrow && (
        <MenuSheet open={menuOpen} onClose={() => setMenuOpen(false)}>
          <nav aria-label="Campaign" style={{ flex: 1, display: "flex", flexDirection: "column" }}>
            {index}
          </nav>
        </MenuSheet>
      )}
    </div>
  );
}
