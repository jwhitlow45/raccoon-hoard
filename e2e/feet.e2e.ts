import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, newCampaign } from "./campaigns.ts";
import { DATABASE_URL, E2E_PORT, launchChrome, openLine, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { doubleLetters } from "./layout.ts";
import { lookFromAnotherTab } from "./lookScreens.ts";

/**
 * Where a form, a step and a sheet end (docs/design/ux-pass.md, section 6):
 * in a narrow column the main step fills the line, or what the way out at
 * its left leaves, and with more room it stands at the left, as wide as its
 * words. What takes a whole thing away stands at the right end of its
 * section at every width, and as wide as its words.
 */

type Size = { width: number; height: number; phone: boolean };
const SMALL: Size = { width: 320, height: 640, phone: true };
const PHONE: Size = { width: 390, height: 844, phone: true };
const LAPTOP: Size = { width: 1440, height: 900, phone: false };

/** The longest a display name may be, in one word, which no button of a phone has the room for. */
const LONG = "Wolfeschlegelsteinhausenbergerdorffwelch";

let server: Server;
let browser: Browser;

before(async () => {
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL });
  browser = await launchChrome();
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

async function open(size: Size, at: string, account?: TestAccount): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, isMobile: size.phone, hasTouch: size.phone });
  if (account !== undefined) await useSession(context, server, account);
  const page = await context.newPage();
  await page.goto(server.origin + at);
  return { context, page };
}

/** The path of a new page of the DM's own campaign, with one player whose name is as long as names go, and who may see the page already. */
async function pageToShare(dm: TestAccount, { shared = false } = {}): Promise<{ campaign: string; at: string }> {
  const { id } = await newCampaign(server, dm, "Lanterns of Vel");
  await addMember(id, (await signedUpAccount(server, { displayName: LONG })).email, "player");
  const cookie = `hoard=${dm.cookie}`;
  const { sessionId } = (await (await fetch(`${server.origin}/api/account`, { headers: { cookie } })).json()) as { sessionId: string };
  const ask = async <T>(path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${server.origin}/api/campaigns/${id}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", origin: server.origin, cookie, [PAGE_SESSION_HEADER]: sessionId },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(res.ok, true);
    return (await res.json()) as T;
  };
  const { page } = await ask<{ page: PageAnswer }>("/pages", { type: "person", title: "Marrow" });
  if (shared) {
    const { members } = await ask<{ members: { accountId: string; displayName: string }[] }>("/members");
    await ask(`/pages/${page.id}/audience`, { audience: "chosen", readers: [members.find((m) => m.displayName === LONG)!.accountId] });
  }
  return { campaign: `/c/${id}`, at: `/c/${id}/pages/${page.id}` };
}

type Ends = { left: number; right: number; top: number };

async function ends(at: Locator): Promise<Ends> {
  await at.waitFor();
  const { x, y, width } = (await at.boundingBox())!;
  return { left: Math.round(x), right: Math.round(x + width), top: Math.round(y) };
}

const near = (a: number, b: number) => Math.abs(a - b) <= 1;
const button = (at: Page | Locator, name: string | RegExp) => at.getByRole("button", { name, exact: true });

/** The main step fills its field's line in a narrow column, and with more room starts with the field and is as wide as its words. */
async function endsUnder(field: Locator, main: Locator, narrow: boolean): Promise<void> {
  const [line, step] = [await ends(field), await ends(main)];
  assert.ok(near(step.left, line.left), `the main step starts with its field: ${JSON.stringify([line, step])}`);
  if (narrow) assert.ok(near(step.right, line.right), `and ends with it: ${JSON.stringify([line, step])}`);
  else assert.ok(step.right < line.right - 40, `and is as wide as its words: ${JSON.stringify([line, step])}`);
}

type Watched = { places: number[]; requestAnimationFrame(run: () => void): void; document: { querySelectorAll(s: string): ArrayLike<{ textContent: string | null; getBoundingClientRect(): { x: number; width: number } }> } };

/** Keeps where the sheet's Cancel stands in every frame drawn from now on, read once the frame is drawn. Runs in the page. */
function watchCancel(): void {
  const w = globalThis as unknown as Watched;
  w.places = [];
  const look = () => {
    const cancel = Array.from(w.document.querySelectorAll("dialog button")).find((b) => b.textContent === "Cancel");
    const box = cancel?.getBoundingClientRect();
    if (box !== undefined && box.width > 0) w.places.push(Math.round(box.x));
    w.requestAnimationFrame(() => setTimeout(look));
  };
  look();
}

/** The same for how wide the sheet's main step is, which is read as the frame begins, since what a measure changes is drawn a frame later. Runs in the page. */
function watchMain(): void {
  const w = globalThis as unknown as Watched;
  w.places = [];
  const look = () => {
    const width = w.document.querySelectorAll('dialog[open] [data-kind="main"]')[0]?.getBoundingClientRect().width ?? 0;
    if (width > 0) w.places.push(Math.round(width));
    w.requestAnimationFrame(look);
  };
  look();
}

// Each test signs up the people of a campaign of its own.
beforeEach(clearLoopbackLimits);

describe("where a form ends", () => {
  test("on a tablet the sharing sheet's main step stands at the right end, as wide as its words, and Cancel keeps the left end whatever is chosen", async () => {
    const dm = await signedUpAccount(server, { displayName: "Wren" });
    const { at } = await pageToShare(dm, { shared: true });
    const { context, page } = await open({ width: 768, height: 1024, phone: true }, at, dm);
    try {
      await button(page, /^Who sees this page/).click();
      const sheet = page.getByRole("dialog");
      const main = sheet.locator('[data-kind="main"]');
      await sheet.getByRole("checkbox").first().waitFor();
      const line = await ends(sheet.locator("fieldset ~ div").last());
      const cancel = await ends(button(sheet, "Cancel"));
      const wide = new Set<number>();
      // From one player to the party, which shares, and to the DMs alone, which hides.
      for (const choice of [1, 0]) {
        await sheet.getByRole("radio").nth(choice).click();
        await waitFor("a choice to share", async () => (await main.getAttribute("aria-disabled")) === null || null);
        const step = await ends(main);
        assert.deepEqual(await ends(button(sheet, "Cancel")), cancel);
        assert.ok(near(step.top, cancel.top) && near(step.right, line.right - 20) && step.left > cancel.right + 40, `${await main.innerText()}: ${JSON.stringify([line, cancel, step])}`);
        wide.add(step.right - step.left);
        // The eye shares and the lock hides, as the choice itself says it.
        assert.equal(await main.locator("svg").first().innerHTML(), await sheet.locator("label", { has: page.getByRole("radio") }).nth(choice).locator("svg").first().innerHTML(), await main.innerText());
      }
      assert.equal(wide.size, 2, "each as wide as its own words");
    } finally {
      await context.close();
    }
  });

  // Under a tablet's layout and over a narrow column: as wide as a phone held sideways or a small split view, and a pixel to
  // each side of where the sheet's own column stops being narrow.
  for (const { what, narrowTo, opens } of [
    {
      what: "the sharing sheet's",
      narrowTo: 522,
      opens: async (page: Page) => {
        await button(page, /^Who sees this page/).click();
        await page.getByRole("dialog").getByRole("checkbox").first().waitFor();
      },
    },
    {
      what: "a cover's",
      narrowTo: 512,
      opens: async (page: Page) => {
        await button(page, "Page actions").click();
        await page.getByRole("button", { name: "Add a cover…", exact: true }).click();
        await button(page.getByRole("dialog"), "Choose a picture").waitFor();
      },
    },
  ]) {
    test(`${what} main step keeps the width it has in the sheet's first frame, from ${narrowTo - 30} to 639 px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Wren" });
      const { at } = await pageToShare(dm);
      for (const width of [narrowTo - 30, narrowTo, narrowTo + 1, 600, 639]) {
        const { context, page } = await open({ width, height: 900, phone: true }, at, dm);
        try {
          await button(page, "Page actions").waitFor();
          await page.evaluate(watchMain);
          await opens(page);
          await sleep(300);
          const widths = [...new Set(await page.evaluate(() => (globalThis as unknown as Watched).places))];
          assert.equal(widths.length, 1, `at ${width} px: ${widths}`);
          const line = await page.locator("dialog [data-main-fills]").count();
          assert.equal(line, width <= narrowTo ? 1 : 0, `at ${width} px`);
        } finally {
          await context.close();
        }
      }
    });
  }

  // Phones wide enough for both buttons of a conflict on one line, on which the main step would reach to the red one.
  for (const width of [412, 430]) {
    test(`a red button stands under a main step that fills its line, at the right end, at ${width} px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Wren" });
      const { at } = await pageToShare(dm);
      const { context, page } = await open({ width, height: 900, phone: true }, at, dm);
      try {
        await button(page, "Add text").waitFor();
        const cookie = `hoard=${dm.cookie}`;
        const { sessionId } = (await (await fetch(`${server.origin}/api/account`, { headers: { cookie } })).json()) as { sessionId: string };
        const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Written somewhere else." }] }] };
        const res = await fetch(`${server.origin}${at.replace("/c/", "/api/campaigns/")}/body`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: server.origin, cookie, [PAGE_SESSION_HEADER]: sessionId },
          body: JSON.stringify({ baseRev: 0, saveId: randomUUID(), doc, newLinks: {} }),
        });
        assert.equal(res.ok, true);
        await button(page, "Add text").tap();
        await page.keyboard.type("Written here.");
        const newer = button(page, "Use the newer page");
        await newer.waitFor({ timeout: 20_000 });
        const [keep, red] = [await ends(button(page, "Keep my version")), await ends(newer)];
        assert.ok(near(keep.right, red.right) && red.left > keep.left + 40, `both end at the right, the red one as wide as its words: ${JSON.stringify([keep, red])}`);
        assert.ok(red.top >= keep.top + 44 + 4, `on a line of its own: ${JSON.stringify([keep, red])}`);
      } finally {
        await context.close();
      }
    });
  }

  test("a long red step breaks its words inside its place at 320 px and letters twice as large", async () => {
    const dm = await signedUpAccount(server, { displayName: "Wren" });
    const { id } = await newCampaign(server, dm, "Lanterns of Vel");
    const { context, page } = await open(SMALL, `/c/${id}/settings`, dm);
    try {
      const opener = button(page, "Delete campaign");
      await opener.click();
      const step = page.getByRole("group").filter({ has: button(page, "Delete for everyone") });
      const red = button(step, "Delete for everyone");
      const once = (await red.boundingBox())!.height;
      await page.evaluate(doubleLetters);
      const place = await ends(step);
      for (const [name, at] of [["Delete for everyone", red], ["Cancel", button(step, "Cancel")], ["Delete campaign", opener]] as const) {
        const box = await ends(at);
        assert.ok(name === "Delete campaign" || (box.left >= place.left - 12 && box.right <= place.right), `${name} stands inside its step: ${JSON.stringify([place, box])}`);
        assert.ok(box.left >= 0 && box.right <= SMALL.width, `${name} stands inside the window: ${JSON.stringify(box)}`);
        const over = await at.evaluate((el) => (el as unknown as { scrollWidth: number; clientWidth: number }).scrollWidth - (el as unknown as { clientWidth: number }).clientWidth);
        assert.ok(over <= 0, `${name}'s words stand inside it, not ${over} px past it`);
      }
      assert.ok((await red.boundingBox())!.height > once * 1.5, "in two lines");
    } finally {
      await context.close();
    }
  });

  test("the suggested password's button breaks its words under its field at 320 px and letters twice as large", async () => {
    const { context, page } = await open(SMALL, "/account", await signedUpAccount(server, { displayName: "Wren" }));
    try {
      await openLine(page.getByRole("region", { name: "Password", exact: true }));
      const suggest = button(page, "Use a suggested password");
      const once = (await suggest.boundingBox())!.height;
      await page.evaluate(doubleLetters);
      const [field, box] = [await ends(page.getByLabel("New password")), await ends(suggest)];
      assert.ok(near(box.left, field.left) && box.right <= field.right + 1, `it stands inside its card: ${JSON.stringify([field, box])}`);
      const over = await suggest.evaluate((el) => (el as unknown as { scrollWidth: number; clientWidth: number }).scrollWidth - (el as unknown as { clientWidth: number }).clientWidth);
      assert.ok(over <= 0, `its words stand inside it, not ${over} px past it`);
      assert.ok((await suggest.boundingBox())!.height > once * 1.5, "in two lines");
    } finally {
      await context.close();
    }
  });

  test("the sharing sheet's main step says whole on two lines whom it shares with or hides from, and nothing moves as it does, at 320 px and 130%", async () => {
    const dm = await signedUpAccount(server, { displayName: "Wren" });
    const { at } = await pageToShare(dm, { shared: true });
    const { context, page } = await open(SMALL, at, dm);
    try {
      await button(page, /^Who sees this page/).waitFor();
      await lookFromAnotherTab(page, { scale: 130, easyFont: true });
      await button(page, /^Who sees this page/).click();
      const sheet = page.getByRole("dialog");
      const main = sheet.locator('[data-kind="main"]');
      await sheet.getByRole("checkbox").first().waitFor();
      const read = async () => [await ends(button(sheet, "Cancel")), await ends(main)];
      const first = await read();
      for (const [choice, says] of [["The party", "Share with the party"], ["Only you", `Hide from ${LONG}`]] as const) {
        await sheet.getByRole("radio", { name: choice }).click();
        await waitFor(says, async () => (await main.innerText()) === says || null);
        assert.deepEqual(await read(), first, `nothing moves with "${says}"`);
        const cut = await main.locator("[data-words]").evaluate((el) => {
          const words = el as unknown as { scrollWidth: number; clientWidth: number; scrollHeight: number; clientHeight: number };
          return words.scrollWidth > words.clientWidth + 1 || words.scrollHeight > words.clientHeight + 4;
        });
        assert.equal(cut, says.includes(LONG), `${says}, whole unless a name is too long for two lines`);
      }
      for (const to of [0, 9999]) {
        await sheet.evaluate((el, top) => void ((el as unknown as { scrollTop: number }).scrollTop = top), to);
        // At the list's end the browser leaves a quarter of a pixel, which can round either way.
        const now = await read();
        assert.ok(now.every((box, i) => near(box.top, first[i]!.top) && box.left === first[i]!.left && box.right === first[i]!.right), `nor with the list scrolled to ${to}: ${JSON.stringify([first, now])}`);
      }
    } finally {
      await context.close();
    }
  });

  for (const size of [SMALL, PHONE, LAPTOP]) {
    test(`Sign in, New campaign and Settings at ${size.width} px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Wren" });
      const { id } = await newCampaign(server, dm, "Lanterns of Vel");
      // Its only DM cannot leave.
      await addMember(id, (await signedUpAccount(server, { displayName: "Corin" })).email, "dm");
      const out = await open(size, "/signin");
      try {
        // A card for one short form is a narrow column at every width.
        await endsUnder(out.page.getByLabel("Email"), button(out.page, "Sign in"), true);
      } finally {
        await out.context.close();
      }
      const { context, page } = await open(size, "/campaigns/new", dm);
      try {
        const [named, make, back] = [await ends(page.locator("#campaignName")), await ends(button(page, "Create campaign")), await ends(button(page, "Cancel"))];
        const placed = size.phone ? near(make.right, named.right) && back.right <= make.left && back.left < named.left + 12 : near(make.left, named.left) && make.right < back.left;
        assert.ok(placed && near(make.top, back.top), `Cancel, then the main step to the line's end, or on a wide form the main step first: ${JSON.stringify([named, make, back])}`);
        await page.goto(`${server.origin}/c/${id}/settings`);
        const field = page.getByRole("textbox", { name: "Name", exact: true });
        await endsUnder(field, button(page, "Save"), size.phone);
        const line = await ends(field);
        for (const name of ["Leave campaign", "Delete campaign"]) {
          const box = await ends(button(page, name));
          assert.ok(near(box.right, line.right) && box.left > line.left + 40, `${name} stands at the right end, as wide as its words: ${JSON.stringify([line, box])}`);
        }
        await button(page, "Delete campaign").click();
        const confirm = await ends(page.getByLabel("Type the campaign's name to confirm"));
        const [cancel, red] = [await ends(button(page, "Cancel")), await ends(button(page, "Delete for everyone"))];
        // On a laptop the form is wide, so its step comes first, and at 320 px the two don't fit one line, so Cancel stands under it.
        const before = size === LAPTOP ? red.right < cancel.left : size === PHONE ? cancel.right < red.left : red.top < cancel.top;
        assert.ok(before && (size === SMALL || near(cancel.top, red.top)), `the order: ${JSON.stringify([cancel, red])}`);
        if (size.phone) assert.ok(near(red.right, confirm.right) && red.left > confirm.left && cancel.left > confirm.left, `Cancel, then the red step at the right, never wider than its words: ${JSON.stringify([confirm, cancel, red])}`);
      } finally {
        await context.close();
      }
    });

    test(`the sharing sheet's Cancel and its main step keep one line and their places whatever is chosen, at ${size.width} px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Wren" });
      const { at } = await pageToShare(dm);
      const { context, page } = await open(size, at, dm);
      try {
        await page.evaluate(watchCancel);
        await button(page, /^Who sees this page/).click();
        const sheet = page.getByRole("dialog");
        const main = sheet.locator('[data-kind="main"]');
        await sheet.getByRole("checkbox").first().waitFor();
        const read = async () => [await ends(button(sheet, "Cancel")), await ends(main)] as const;
        const first = await read();
        const [cancel, step] = first;
        const heading = await ends(sheet.getByRole("heading"));
        assert.ok(near(cancel.top, step.top), `one line: ${JSON.stringify(first)}`);
        const seen = await page.evaluate(() => (globalThis as unknown as Watched).places);
        assert.equal(new Set(seen).size, 1, `Cancel stands where it does from the sheet's first frame: ${seen}`);
        assert.ok(near(cancel.left + 12, heading.left), `Cancel's letters stand on the sheet's left edge: ${JSON.stringify([heading, cancel])}`);
        const line = await ends(sheet.locator("fieldset ~ div").last());
        // A laptop's is as wide as its words, and never near enough to be pressed on the way back to Cancel.
        const apart = (left: number) => (size.phone ? left - cancel.right <= 8 : left - cancel.right >= 100);
        assert.ok(near(step.right, line.right - 20) && apart(step.left), `the main step fills the rest of a phone's line: ${JSON.stringify([line, first])}`);
        for (const choose of [() => sheet.getByRole("radio").nth(1).click(), () => sheet.getByRole("checkbox").first().click()]) {
          await choose();
          await waitFor("a choice to share", async () => (await main.getAttribute("aria-disabled")) === null || null);
          const [stays, now] = await read();
          const said = await main.innerText();
          assert.deepEqual([stays, now.right, now.top, size.phone ? now.left : null], [cancel, step.right, step.top, size.phone ? step.left : null], `nothing moves with "${said}"`);
          assert.ok(apart(now.left), `${said}: ${JSON.stringify([cancel, now])}`);
          // Only a name can be too long for the room that leaves.
          if (!said.includes(LONG)) assert.equal(await main.locator("[data-words]").evaluate((el) => (el as unknown as { scrollWidth: number }).scrollWidth > (el as unknown as { clientWidth: number }).clientWidth), false, `${said} shows whole`);
        }
      } finally {
        await context.close();
      }
    });

    test(`Share again's main step cuts a long name with "…" rather than leave its line, at ${size.width} px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Wren" });
      const { campaign, at } = await pageToShare(dm);
      const { context, page } = await open(size, at, dm);
      const share = async (choice: string, act: string) => {
        await button(page, /^Who sees this page/).click();
        const sheet = page.getByRole("dialog");
        await sheet.getByRole("radio").nth(choice === "party" ? 1 : 0).click();
        await button(sheet, act).click();
        await sheet.waitFor({ state: "detached" });
      };
      try {
        await share("party", "Share with the party");
        await share("dms", "Hide from the party");
        await page.goto(`${server.origin}${campaign}/who-knows-what`);
        await button(page, new RegExp(LONG)).click();
        await button(page.getByRole("region", { name: LONG }), /^Share again/).click();
        const sheet = page.getByRole("dialog");
        const main = button(sheet, `Share with ${LONG}`);
        // Its choices and its history, since it opens without them where they take more than 300 ms.
        await sheet.getByRole("checkbox").first().waitFor();
        await sheet.getByText(/^Now: .*\. Hidden /).waitFor();
        const [cancel, step] = [await ends(button(sheet, "Cancel")), await ends(main)];
        assert.ok(near(cancel.top, step.top) && (size.phone ? step.left - cancel.right <= 8 : step.left - cancel.right >= 100), `one line: ${JSON.stringify([cancel, step])}`);
        const cut = await main.locator("[data-words]").evaluate((el) => {
          const words = el as unknown as { scrollWidth: number; clientWidth: number };
          return words.scrollWidth > words.clientWidth;
        });
        assert.equal(cut, true, "the name goes on past what shows");
        const spare = await main.evaluate((el) => {
          type Box = { left: number; right: number };
          const [box, words] = [el, (el as unknown as { querySelector(s: string): object }).querySelector("[data-words]")].map((e) => (e as unknown as { getBoundingClientRect(): Box }).getBoundingClientRect()) as [Box, Box];
          return [Math.round(words.left - box.left), Math.round(box.right - words.right)];
        });
        assert.ok(spare.every((px) => px >= 12), `and the room at the button's edges stays: ${spare}`);
      } finally {
        await context.close();
      }
    });
  }
});
