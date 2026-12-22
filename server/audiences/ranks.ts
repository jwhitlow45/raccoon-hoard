import type { Queryable } from "../auth/tx.ts";

/*
 * Which secret of a page owns a handle two of them hold
 * (docs/design/m4-audiences.md, section 5.12, M4C2-SEC-01): the first
 * source that holds it, the public body's first, then each secret by its
 * audience, widest first: the party's, then chosen Players' with more
 * readers first and one list's together, then the DMs' alone, so no
 * reader's link is taken by a secret they cannot read. Two lists that do
 * not nest, Bree's and Corin's, cannot both stand first: the one with
 * more readers does, else the lower list. No sentence is charged by rank:
 * each is cut by its own length alone (server/pages/sentences.ts).
 *
 * A rank is a string that sorts as the order does, so a caller compares
 * ranks and never reads an audience: only server/audiences/ and the
 * projection read one (server/pages/projectSource.test.ts).
 */

/** The rank of an item only the DMs read, as every new secret and every copied item starts. */
export const DMS_RANK = "3:999:";

/** Each item's rank on its page: a secret's by its ID, a true value's by its ID and by its part. Only the secrets' are read. */
export type ChargeRanks = { secrets: ReadonlyMap<string, string>; values: ReadonlyMap<string, string>; parts: ReadonlyMap<string, string> };

/** No item, for a page with an owner, which holds none. */
export const NO_RANKS: ChargeRanks = { secrets: new Map(), values: new Map(), parts: new Map() };

/** The ranks of every item of the pages named, by page, as the writer reads them under the policies. A page with no item has none. */
export async function chargeRanks(q: Queryable, campaignId: string, pageIds: readonly string[]): Promise<Map<string, ChargeRanks>> {
  const out = new Map<string, { secrets: Map<string, string>; values: Map<string, string>; parts: Map<string, string> }>();
  if (pageIds.length === 0) return out;
  // The class first, then 999 less the readers, so more readers sort first, then the list itself, so one list's items stand together.
  const { rows } = await q.query<{ page_id: string; kind: "s" | "v"; id: string; part: string | null; rank: string }>(
    `select x.page_id, x.kind, x.id, x.part,
            (case x.audience when 'party' then '1' when 'chosen' then '2' else '3' end) || ':'
              || lpad((999 - cardinality(x.readers))::text, 3, '0') || ':'
              || array_to_string(array(select r::text from unnest(x.readers) as r order by 1), ',') as rank
       from (select s.page_id, 's' as kind, s.id, null::text as part, s.audience, s.readers from page_secrets s where s.campaign_id = $1 and s.page_id = any($2::uuid[])
             union all
             select v.page_id, 'v', v.id, v.part, v.audience, v.readers from page_true_values v where v.campaign_id = $1 and v.page_id = any($2::uuid[])) x`,
    [campaignId, pageIds],
  );
  for (const r of rows) {
    const ranks = out.get(r.page_id) ?? { secrets: new Map(), values: new Map(), parts: new Map() };
    out.set(r.page_id, ranks);
    if (r.kind === "s") ranks.secrets.set(r.id, r.rank);
    else {
      ranks.values.set(r.id, r.rank);
      if (r.part !== null) ranks.parts.set(r.part, r.rank);
    }
  }
  return out;
}

/** The ranks of one page's items. */
export async function pageRanks(q: Queryable, campaignId: string, pageId: string): Promise<ChargeRanks> {
  return (await chargeRanks(q, campaignId, [pageId])).get(pageId) ?? NO_RANKS;
}
