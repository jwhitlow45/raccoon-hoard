import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright-core";
import { launchChrome } from "./harness.ts";
import { checkSideways } from "./layout.ts";

/**
 * The layout checks on pages made for them, since a check that passes
 * everything looks the same as a tidy screen. It needs a browser, and
 * neither a server nor a database.
 */

let browser: Browser;

before(async () => {
  browser = await launchChrome();
});

after(async () => {
  await browser?.close();
});

/** What `checkSideways()` finds in a column 300 px wide that starts 20 px inside a window of 390 px. */
async function problems(inside: string): Promise<string[]> {
  const context = await browser.newContext({ viewport: { width: 390, height: 400 } });
  try {
    const page = await context.newPage();
    await page.setContent(`<body style="margin:0"><main style="margin-left:20px;width:300px;display:flex">${inside}</main></body>`);
    return await checkSideways(page);
  } finally {
    await context.close();
  }
}

const button = (words: string, style: string, marked = true) => `<button ${marked ? "data-hangs" : ""} style="padding:0 12px;border:0;white-space:nowrap;flex:0 0 auto;${style}">${words}</button>`;

test("words without a box may hang past their column at either end, as far as the room around them", async () => {
  assert.deepEqual(await problems(button("Add a name", "margin-left:-15px")), []);
  assert.deepEqual(await problems(button("Cancel", "margin-left:auto;margin-right:-12px")), []);
});

test("a control with no such mark may not, nor one that hangs further, nor what overflows beside one that hangs", async () => {
  assert.equal((await problems(button("Add a name", "margin-left:-15px", false))).length, 1);
  assert.ok((await problems(button("Cancel", "margin-left:auto;margin-right:-12px", false))).length >= 1);
  assert.equal((await problems(button("Add a name", "margin-left:-19px"))).length, 1);
  assert.ok((await problems(`${button("Cancel", "margin-right:-12px")}<p style="width:310px;flex:0 0 auto;margin:0">Too wide</p>`)).length >= 1);
});

test("the window never scrolls sideways, whoever hangs", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 400 } });
  try {
    const page = await context.newPage();
    await page.setContent(`<body style="margin:0"><main style="display:flex">${button("Close", "margin-left:auto;margin-right:-12px")}</main></body>`);
    assert.ok((await checkSideways(page)).some((problem) => problem.startsWith("the page scrolls sideways")));
  } finally {
    await context.close();
  }
});
