import { useState, type ReactNode } from "react";
import type { Account } from "#shared/accounts.ts";
import type { PageCounts } from "#shared/pages.ts";
import { screenHeight } from "../lib/scale.ts";
import { sectionPath, type Section } from "../lib/sections.ts";
import { color, layout, space, touch } from "../lib/theme.ts";
import { useNarrow } from "../lib/useNarrow.ts";
import { AccountMenu } from "./AccountMenu.tsx";
import { Header, type Crumb } from "./Header.tsx";
import { Index, type IndexCampaign } from "./Index.tsx";
import { MenuSheet } from "./MenuSheet.tsx";
import { BesideIndex } from "./PageColumn.tsx";
import { UnsavedPages } from "./UnsavedPages.tsx";

/**
 * The signed-in app's shell: in a campaign, the index at the side, then
 * the header with the breadcrumb and the account's menu, and the main
 * column. Below 640 px the index moves into a menu the header opens, so
 * the main column keeps the whole width (docs/design/ux-pass.md, rule 11).
 * Outside a campaign, on Your campaigns, New campaign and Account, there
 * is no index, and the breadcrumb is `crumbs`.
 *
 * Nothing in it jumps while the campaign or a page loads. A campaign still
 * loading keeps the index's column, empty, so the page does not move over
 * when the index arrives. A page whose type is not known yet keeps the
 * section shown before it, in the index and the breadcrumb, until it is,
 * rather than marking Home, and its title joins the breadcrumb once known.
 * A page gone or failed marks and names no section.
 *
 * While the tab previews the campaign, `preview` is the banner, fixed
 * under the header in place of the unsaved pages' line, and the index
 * keeps to the page types (docs/design/m4-audiences.md, sections 5.4 and
 * 8).
 */
export function CampaignShell({
  account,
  campaign,
  loading = false,
  section,
  crumbs,
  back = false,
  page,
  counts = null,
  trash = false,
  whoKnows = false,
  fills = null,
  preview = null,
  pathname,
  children,
}: {
  account: Account;
  /** The campaign shown, or null outside a campaign. */
  campaign: IndexCampaign | null;
  /** A campaign whose index is still loading, which keeps the index's column on a wide screen. */
  loading?: boolean;
  /** The campaign's section shown, null for a page whose type is not known yet, or "none" for a page gone or failed. */
  section?: Section | null | "none";
  /** The breadcrumb outside a campaign. In one, it is the campaign's name and the section's, or on a phone the section's alone. */
  crumbs?: readonly Crumb[];
  /** The way back to the page before in the breadcrumb's place, for a page outside a campaign that people open and leave again. */
  back?: boolean;
  /** A page's title, or New page's own words, after the section in the breadcrumb (docs/design/m3-pages.md, section 5.9), or null for a page that has yet to load. */
  page?: string | null;
  /** The index's counts of the pages the reader can read, null until the campaign loads. */
  counts?: PageCounts | null;
  /** Whether the index shows **Trash**, as it does for a DM or Player (docs/design/m3-pages.md, section 5.9). */
  trash?: boolean;
  /** Whether the index shows **Who knows what**, as it does for a DM alone (docs/design/m4-audiences.md, section 5.5). */
  whoKnows?: boolean;
  /** The index's last line, on what fills its empty sections, for a reader who can add pages here, as a DM or Player of an open campaign can (docs/design/m3-pages.md, section 5.2). */
  fills?: string | null;
  /** The preview's banner while the tab previews the campaign, else null (docs/design/m4-audiences.md, section 5.4). */
  preview?: ReactNode;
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
  // The section last shown in this campaign, which a page still loading keeps.
  const [shown, setShown] = useState<{ campaign: string; section: Section } | null>(null);
  if (campaign && section && section !== "none" && (shown?.campaign !== campaign.id || shown.section !== section)) setShown({ campaign: campaign.id, section });
  // A page gone or failed leaves no section to keep, so a page opened after it marks nothing until it says its type.
  if (section === "none" && shown !== null) setShown(null);
  const current = section === "none" ? null : (section ?? (campaign && shown?.campaign === campaign.id ? shown.section : null));
  const inside = campaign !== null && section !== undefined;
  const index = campaign && inside ? <Index campaign={campaign} current={current} rowHeight={narrow ? touch : "var(--hoard-side-row)"} counts={counts} trash={trash} whoKnows={whoKnows} fills={fills} own={preview === null} /> : null;
  const title = page ?? undefined;
  const within: Crumb[] = !campaign || current === null || (current.label === "Home" && title !== undefined) ? [] : [{ words: current.label, href: sectionPath(campaign.id, current) }];
  if (title !== undefined) within.push({ words: title });
  // The campaign's name goes to its Home, so on Home itself it goes nowhere.
  const atHome = current?.label === "Home" && title === undefined;
  // A phone has no room for the campaign's name, whose home is in Menu (Header.tsx).
  const inCampaign = campaign && inside ? (narrow && within.length > 0 ? within : [{ words: campaign.name, ...(atHome ? {} : { href: `/c/${campaign.id}` }) }, ...within]) : null;
  // A phone's trail starts at a page's section, which would stand there as the place itself and turn into a step as the
  // page loads. It shows none until then.
  const trail = narrow && page === null ? [] : (inCampaign ?? crumbs ?? []);

  return (
    <div style={{ display: "flex", minHeight: screenHeight(100), background: color.bg, color: color.text }}>
      {!narrow && (index || loading) && (
        // The column runs the page's full height with its ground, and the index inside it stays in view as the page scrolls.
        // A scroll that reaches the index's end stops there rather than moving the page.
        <nav aria-label="Campaign" aria-busy={index ? undefined : true} style={{ flex: `0 0 ${layout.sidebarWidth}px`, minWidth: 0, background: color.surface, borderRight: `1px solid ${color.border}` }}>
          <div style={{ position: "sticky", top: 0, height: screenHeight(100), overflowY: "auto", overscrollBehavior: "contain", boxSizing: "border-box", display: "flex", flexDirection: "column", padding: `${space(3.5)}px ${space(2.5)}px` }}>{index}</div>
        </nav>
      )}
      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
        <Header crumbs={trail} back={back} narrow={narrow} onMenu={index ? () => setMenuOpen(true) : null} account={<AccountMenu account={account} />} />
        {preview ?? <UnsavedPages account={account.id} narrow={narrow} />}
        <main style={{ flex: 1, minWidth: 0 }}>
          <BesideIndex value={index !== null || loading}>{children(narrow)}</BesideIndex>
        </main>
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
