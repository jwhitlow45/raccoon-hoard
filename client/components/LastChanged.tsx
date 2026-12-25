import type { Campaign } from "#shared/campaigns.ts";
import { CAMPAIGN_WORDS } from "../lib/campaignWords.ts";
import { PAGE_WORDS, pageReadWords } from "../lib/pageWords.ts";
import { newPagePath } from "../lib/router.ts";
import { color, font, gap, leading, touch, weight } from "../lib/theme.ts";
import { usePageRows } from "../lib/usePageRows.ts";
import { Button, ButtonLink } from "./Button.tsx";
import { PageRows, typesRowHeight } from "./PageRows.tsx";
import { usePressGuard } from "./rowsInPlace.ts";
import { TryAgain } from "./TryAgain.tsx";

/** As many pages as a DM's Home shows. */
const SHOWN = 8;

/**
 * The pages of every type changed last, on a DM's Home once its first
 * steps are done (docs/design/ux-pass.md, section 1, D-261225-23), as a
 * type's list shows them by last change, with **New page** for a campaign
 * that isn't archived. `pages` is how many the DM reads, whose rows have
 * their room from the start, so what stands under them stays.
 */
export function LastChanged({ campaign, pages, dmCount, narrow, retry }: { campaign: Pick<Campaign, "id" | "archived">; pages: number; dmCount: number; narrow: boolean; retry: () => void }) {
  const { listed, load, refresh } = usePageRows({ campaignId: campaign.id, sort: "changed", limit: SHOWN, retry });
  const guard = usePressGuard(listed.status === "ready" ? listed.rows.map((row) => row.id) : []);
  const rows = Math.min(pages, SHOWN);
  return (
    <section aria-labelledby="last-changed" style={{ display: "flex", flexDirection: "column", gap: gap.between }}>
      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: gap.within, minHeight: touch }}>
        <h2 id="last-changed" style={{ margin: 0, fontSize: font.heading, fontWeight: weight.bold, minWidth: 0 }}>
          {CAMPAIGN_WORDS.lastChanged}
        </h2>
        {!campaign.archived && (
          <ButtonLink href={newPagePath(campaign.id)} kind="main">
            {PAGE_WORDS.newPage}
          </ButtonLink>
        )}
      </div>
      {listed.status === "ready" ? (
        listed.rows.length === 0 ? (
          <p style={muted}>{CAMPAIGN_WORDS.noPages}</p>
        ) : (
          <PageRows campaignId={campaign.id} dmCount={dmCount} rows={listed.rows} types narrow={narrow} guard={guard} />
        )
      ) : listed.status === "loading" ? (
        <p role="status" style={{ ...muted, minHeight: rows * typesRowHeight(narrow) + (rows - 1) * gap.within }}>
          {PAGE_WORDS.loadingList}
        </p>
      ) : (
        <>
          <p role="status" style={muted}>
            {listed.status === "stopped" ? PAGE_WORDS.sessionChanged : pageReadWords(listed.error)}
          </p>
          {listed.status === "stopped" ? (
            <Button onClick={() => location.reload()} style={{ alignSelf: "flex-start" }}>
              Reload
            </Button>
          ) : (
            <TryAgain error={listed.error} again={(byItself) => (byItself ? void refresh() : load())} />
          )}
        </>
      )}
    </section>
  );
}

const muted = { margin: 0, color: color.textMuted, lineHeight: leading.body };
