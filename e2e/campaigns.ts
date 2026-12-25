import { randomUUID } from "node:crypto";
import pg from "pg";
import type { Locator, Page } from "playwright-core";
import type { Campaign, MadeInvite, NewInviteInput, Role } from "#shared/campaigns.ts";
import { pageHeaders, type TestAccount } from "./accounts.ts";
import { DATABASE_URL, type Server } from "./harness.ts";

/**
 * Campaigns for the browser tests: one made through its route, as a DM
 * makes one, an invite made through its route, and memberships made as
 * the owner, for a test of another screen that needs members.
 */

/** A campaign the account makes through `POST /api/campaigns`, with the session cookie it holds. */
export async function newCampaign(server: Server, account: Pick<TestAccount, "cookie">, name: string): Promise<Campaign> {
  const res = await fetch(`${server.origin}/api/campaigns`, {
    method: "POST",
    headers: await pageHeaders(server, account),
    body: JSON.stringify({ name }),
  });
  if (res.status !== 201) throw new Error(`a new campaign answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { campaign: Campaign }).campaign;
}

/** An invite the account makes through `POST /api/campaigns/:id/invites`, with its link and code. */
export async function newInvite(server: Server, account: Pick<TestAccount, "cookie">, campaignId: string, body: NewInviteInput = { role: "player", uses: 6, days: 7 }): Promise<MadeInvite> {
  const res = await fetch(`${server.origin}/api/campaigns/${campaignId}/invites`, {
    method: "POST",
    headers: await pageHeaders(server, account),
    body: JSON.stringify(body),
  });
  if (res.status !== 201) throw new Error(`a new invite answered ${res.status}: ${await res.text()}`);
  return (await res.json()) as MadeInvite;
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

/** One campaign's link in **Delete account**'s only-DM words, as drawn. */
export type OnlyDmLink = { name: string; mark: string; href: string | null; lines: number; flows: boolean; boxUnderlined: boolean };

/**
 * Each campaign's link in **Delete account**'s only-DM words: its name,
 * the comma or full stop drawn after it, the lines the name takes, whether
 * the name and its mark run on as one piece of text (OPUS9-R2-1), and
 * whether the link's box is underlined as a whole. The name is the link's
 * underlined text and the mark the rest, read from the innermost spans in
 * order. Each span must carry on where the one before it ends, on that
 * line, or, for the name's own spans, at the start of the next line. The
 * mark must carry on, since a mark at the start of a line, or beside a
 * wrapped name's first line, is what this catches.
 */
export function onlyDmLinks(words: Locator): Promise<OnlyDmLink[]> {
  return words.evaluate((p) => {
    type Rect = { left: number; right: number; top: number };
    type El = { textContent: string | null; getAttribute(name: string): string | null; querySelector(s: string): El | null; querySelectorAll(s: string): ArrayLike<El>; getClientRects(): ArrayLike<Rect> };
    const win = globalThis as unknown as { getComputedStyle(el: El): { textDecorationLine: string } };
    const underlined = (el: El) => win.getComputedStyle(el).textDecorationLine.includes("underline");
    return Array.from((p as unknown as El).querySelectorAll("a")).map((a) => {
      const spans = Array.from(a.querySelectorAll("span")).filter((span) => span.querySelector("span") === null);
      const name = spans.filter(underlined);
      const marks = spans.filter((span) => !name.includes(span));
      const rects = spans.map((span) => Array.from(span.getClientRects()));
      const lineStart = Math.min(...rects.flat().map((rect) => rect.left));
      const flows =
        marks.every((mark) => mark.getClientRects().length === 1) &&
        rects.every((own, i) => {
          const before = rects[i - 1]?.at(-1);
          const first = own[0];
          if (before === undefined || first === undefined) return first !== undefined;
          const onSameLine = Math.abs(first.top - before.top) < 1 && Math.abs(first.left - before.right) < 1;
          const onNextLine = first.top > before.top + 1 && Math.abs(first.left - lineStart) < 1;
          return onSameLine || (onNextLine && name.includes(spans[i] as El));
        });
      return {
        name: name.map((span) => span.textContent ?? "").join(""),
        mark: marks.map((span) => span.textContent ?? "").join(""),
        href: a.getAttribute("href"),
        lines: new Set(name.flatMap((span) => Array.from(span.getClientRects(), (rect) => Math.round(rect.top)))).size,
        flows,
        boxUnderlined: underlined(a),
      };
    });
  });
}

/** The word in a member's row of Members that says their role, which for a DM opens the list of roles. */
export const roleButton = (list: Locator, name: string): Locator => list.getByRole("button", { name: `Role of ${name}: ` });

/** Picks a line of that list: a role, or "Remove from campaign". Nothing changes yet, since each opens a step under the row. */
export async function pickInRow(list: Locator, name: string, line: string, press: (button: Locator) => Promise<void> = (button) => button.click()): Promise<void> {
  const roles = list.getByRole("group", { name: `Role of ${name}`, exact: true });
  await press(roleButton(list, name));
  await press(roles.getByRole("button", { name: new RegExp(`^${line}`) }));
  await roles.waitFor({ state: "detached" });
}

/** Members' invite panel, opened by **Invite people** where it isn't open already, as it is for a DM alone or with an invite this tab made. */
export async function invitePanel(page: Page, press: (button: Locator) => Promise<void> = (button) => button.click()): Promise<Locator> {
  const button = page.getByRole("button", { name: "Invite people", exact: true });
  if ((await button.getAttribute("aria-expanded")) === "false") await press(button);
  const panel = page.getByRole("region", { name: "Invite people", exact: true });
  await panel.waitFor();
  return panel;
}

/**
 * A page's details, for somebody who writes it: beside its text on a wide
 * window, and on a narrower one under the line above the text, which this
 * opens where it is still shut.
 */
export async function detailsOf(page: Page, press: (line: Locator) => Promise<void> = (line) => line.click()): Promise<Locator> {
  const line = page.getByRole("region", { name: "Details", exact: true }).getByRole("button", { name: /^Details/ });
  const panel = page.getByRole("complementary", { name: "Properties" });
  if ((page.viewportSize()?.width ?? 1280) < 1024) {
    await line.waitFor();
    if ((await line.getAttribute("aria-expanded")) === "false") await press(line);
  }
  await panel.waitFor();
  return panel;
}

/** The card under the title that holds a page's alias and who sees its real name, opened by the box that says which name players see. */
export async function aliasOf(page: Page, press: (box: Locator) => Promise<void> = (box) => box.click()): Promise<Locator> {
  const box = page.getByRole("button", { name: /^For players: / });
  await box.waitFor();
  if ((await box.getAttribute("aria-expanded")) === "false") await press(box);
  const card = page.getByRole("group", { name: "Alias", exact: true });
  await card.waitFor();
  return card;
}

/** An invite's bin, whose name says which invite, whether it stands as a bin or asks. */
export const REVOKE = /^Revoke .+ invite, works until /;

/** The bin that was tapped, whose words ask in its place. */
export const askedOf = (within: Page | Locator): Locator => within.getByRole("button", { name: REVOKE }).filter({ hasText: /^Revoke\?$/ });
