import { randomUUID } from "node:crypto";
import pg from "pg";
import type { Campaign, Role } from "#shared/campaigns.ts";
import type { TestAccount } from "./accounts.ts";
import { DATABASE_URL, type Server } from "./harness.ts";

/**
 * Campaigns for the browser tests: one made through its route, as a DM
 * makes one, and memberships made as the owner, since joining arrives with
 * invites in a later commit.
 */

/** A campaign the account makes through `POST /api/campaigns`, with the session cookie it holds. */
export async function newCampaign(server: Server, account: Pick<TestAccount, "cookie">, name: string): Promise<Campaign> {
  const res = await fetch(`${server.origin}/api/campaigns`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${account.cookie}` },
    body: JSON.stringify({ name }),
  });
  if (res.status !== 201) throw new Error(`a new campaign answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { campaign: Campaign }).campaign;
}

/** Adds an account to a campaign with a role, as the owner, by the account's address. */
export async function addMember(campaignId: string, email: string, role: Role): Promise<void> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    await client.query("insert into campaign_members (campaign_id, account_id, role) select $1, id, $3 from users where email = $2", [campaignId, email, role]);
  } finally {
    await client.end();
  }
}

/** A campaign name of exactly 80 characters, the longest a name may be, that starts with `prefix` and is unique to the run. */
export function longCampaignName(prefix = "The"): string {
  const words = `${prefix} ${randomUUID().slice(0, 8)} Chronicles of the Lantern Bearers of Vel Under the Drowned Moon and Stars`;
  return words.slice(0, 80).trimEnd().padEnd(80, "x");
}
