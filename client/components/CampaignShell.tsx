import { useState, type ReactNode } from "react";
import type { Account } from "#shared/accounts.ts";
import type { PageCounts } from "#shared/pages.ts";
import type { Section } from "../lib/sections.ts";
import { color, layout, space } from "../lib/theme.ts";
import { useNarrow } from "../lib/useNarrow.ts";
import { AccountMenu } from "./AccountMenu.tsx";
import { Header } from "./Header.tsx";
import { Index, type IndexCampaign } from "./Index.tsx";
import { MenuSheet } from "./MenuSheet.tsx";
import { UnsavedPages } from "./UnsavedPages.tsx";

/**
 * The signed-in app's shell: in a campaign, the index at the side, then
 * the header with the breadcrumb and the account's menu, and the main
 * column. Below 640 px the index moves into a menu the header opens, so
 * the main column keeps the whole width (docs/design/ux-pass.md, rule 11).
 * Outside a campaign, on Your campaigns, New campaign and Account, there
 * is no index, and the breadcrumb is `crumbs`.
 */
export function CampaignShell({
  account,
  campaign,
  section,
  crumbs,
  page,
  counts = null,
  trash = false,
  pathname,
  children,
}: {
  account: Account;
  /** The campaign shown, or null outside a campaign. */
  campaign: IndexCampaign | null;
  /** The campaign's section shown. */
  section?: Section;
  /** The breadcrumb outside a campaign. In one, it is the campaign's name and the section's. */
  crumbs?: readonly string[];
  /** A page's title, or New page's own words, after the section in the breadcrumb (docs/design/m3-pages.md, section 5.9). */
  page?: string;
  /** The index's counts of the pages the reader can read, null until the campaign loads. */
  counts?: PageCounts | null;
  /** Whether the index shows **Trash**, as it does for a DM or Player (docs/design/m3-pages.md, section 5.9). */
  trash?: boolean;
  pathname: string;
  children: (narrow: boolean) => ReactNode;
}) {
  const narrow = useNarrow();
  const [menuOpen, setMenuOpen] = useState(false);
  const [openedAt, setOpenedAt] = useState(pathname);
  // The sheet unmounts when the screen widens, and it would open by itself
  // on the next narrowing if it were still marked open. A link followed
  // from it changes the path without loading the page, so that closes it too.
  if (menuOpen && (!narrow || openedAt !== pathname)) setMenuOpen(false);
  if (openedAt !== pathname) setOpenedAt(pathname);
  const index = campaign && section ? <Index campaign={campaign} current={section} rowHeight={narrow ? 44 : 36} counts={counts} trash={trash} /> : null;
  const inCampaign = campaign && section ? [campaign.name, ...(section.label === "Home" && page !== undefined ? [] : [section.label])] : null;
  const trail = inCampaign ? [...inCampaign, ...(page === undefined ? [] : [page])] : (crumbs ?? []);

  return (
    <div style={{ display: "flex", minHeight: "100dvh", background: color.bg, color: color.text }}>
      {!narrow && index && (
        // The column runs the page's full height with its ground, and the index inside it stays in view as the page scrolls.
        <nav aria-label="Campaign" style={{ flex: `0 0 ${layout.sidebarWidth}px`, minWidth: 0, background: color.surface, borderRight: `1px solid ${color.border}` }}>
          <div style={{ position: "sticky", top: 0, height: "100dvh", overflowY: "auto", boxSizing: "border-box", display: "flex", flexDirection: "column", padding: `${space(3.5)}px ${space(2.5)}px` }}>{index}</div>
        </nav>
      )}
      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
        <Header crumbs={trail} narrow={narrow} onMenu={index ? () => setMenuOpen(true) : null} account={<AccountMenu account={account} />} />
        <UnsavedPages account={account.id} narrow={narrow} />
        <main style={{ flex: 1, minWidth: 0 }}>{children(narrow)}</main>
      </div>
      {narrow && index && (
        <MenuSheet open={menuOpen} onClose={() => setMenuOpen(false)}>
          <nav aria-label="Campaign" style={{ flex: 1, display: "flex", flexDirection: "column" }}>
            {index}
          </nav>
        </MenuSheet>
      )}
    </div>
  );
}
