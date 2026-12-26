import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright-core";
import { launchChrome } from "./harness.ts";
import { checkCrumbs, checkOverlaps, checkSideways } from "./layout.ts";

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

test("what is marked as opening over its line may lie past its place, and never past the window", async () => {
  const bin = (left: number, marked = true) => `<span style="position:relative;width:44px;height:44px;margin-left:auto"><button ${marked ? "data-opens-over" : ""} style="position:absolute;right:0;width:${left}px;border:0;white-space:nowrap">Remove?</button></span>`;
  assert.deepEqual(await problems(bin(88)), []);
  assert.equal((await problems(bin(88, false))).length, 1);
  assert.equal((await problems(bin(330))).length, 1, "330 px end at the column's 320, so 10 px are past the window");
  // A menu from the left edge of a face narrower than it, which holds more than its width without the mark, and beside words that do so themselves.
  const face = (marked: boolean, beside = "") => `<div style="position:relative;width:112px;height:44px"><div ${marked ? "data-opens-over" : ""} style="position:absolute;left:0;top:44px;width:280px">Change cover</div>${beside}</div>`;
  assert.deepEqual(await problems(face(true)), []);
  assert.ok((await problems(face(false))).length >= 1);
  assert.ok((await problems(face(true, '<p style="width:330px;margin:0">Too wide</p>'))).length >= 1);
});

test("words drawn nowhere never give a page or a sheet room to scroll to", async () => {
  const hidden = `<span style="position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap">Read aloud</span>`;
  const list = (place: string) => `<div style="${place}overflow-y:auto;height:200px;width:200px"><p style="height:1500px;margin:0">A long list</p>${hidden}</div>`;
  assert.match((await problems(list(""))).join("\n"), /^<body> scrolls 0 by 1101 px further than what it shows, for words drawn nowhere$/);
  assert.deepEqual(await problems(list("position:relative;")), []);
  assert.deepEqual(await problems(`<div><p style="height:1500px;margin:0">A long page</p>${hidden}</div>`), []);
});

test("words that hold a box of words are told, since what follows would lie over their second line", async () => {
  assert.deepEqual(await problems(`<span data-words="">Mira <b>Vell</b></span>`), []);
  assert.deepEqual(await problems(`<span data-words=""><span data-words="">Mira Vell</span></span>`), ['the words "Mira Vell" stand in other words']);
});

test("a control without a name is told, and a hidden one is not", async () => {
  const field = (attributes: string) => `<input style="width:40px;flex:0 0 auto" ${attributes}>`;
  assert.deepEqual(await problems(field('id="location"')), ['<input id="location"> has no name']);
  assert.deepEqual(await problems(`<button><svg width="12" height="12"></svg></button><a href="/c"> </a>`), ["<button> has no name", "<a> has no name"]);
  assert.deepEqual(await problems(`<label for="a">Name</label>${field('id="a"')}<b id="b">Type</b>${field('aria-labelledby="b"')}${field('aria-label="Date"')}`), []);
  assert.deepEqual(await problems('<div role="textbox" style="width:80px">Typed</div><button role="radio">85%</button>'), ["<div> has no name"]);
  assert.deepEqual(await problems(`<button>Save</button><a href="/c"><img alt="Home" width="12" height="12"></a>${field('type="hidden"')}<span aria-hidden="true">${field("")}</span>`), []);
});

test("a step of the path at its least is no room to give, however far a finger hits past its words, and none is cut beside free room", async () => {
  const path = async (step: number, room = "max-content") => {
    const context = await browser.newContext({ viewport: { width: 768, height: 400 } });
    try {
      const page = await context.newPage();
      const item = "display:flex;min-width:0;flex:0 0 auto";
      const text = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0";
      const link = `<a href="/c" style="${text};flex:0 1 auto;padding:12px 6px 12px 4px;margin:-12px -6px -12px -4px">Lanterns of Vel</a><span aria-hidden="true" style="flex:0 0 1em">/</span>`;
      await page.setContent(`<nav aria-label="Breadcrumb" style="width:${room}"><ol style="display:flex;padding:0;list-style:none"><li style="${item};width:calc(${step}ch + 1em)">${link}</li><li style="${text};width:60px">Saltmere of the Drowned Bells</li></ol></nav>`);
      return await checkCrumbs(page);
    } finally {
      await context.close();
    }
  };
  assert.deepEqual(await path(3), []);
  assert.deepEqual(await path(6), ["the page's own breadcrumb is cut while a crumb before it has room to give"]);
  assert.match((await path(3, "400px")).join(), /^the breadcrumb "Lanterns of Vel" is cut beside \d+ px of free room$/);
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

test("words without a box that reach over the control before them share its taps, and the parts of a choice and what lies over the page do not", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 400 } });
  const box = (words: string, style = "") => `<button style="height:44px;width:80px;padding:0;border:0;${style}">${words}</button>`;
  const found = async (inside: string) => {
    const page = await context.newPage();
    await page.setContent(`<body style="margin:0"><main style="display:flex;position:relative">${inside}</main></body>`);
    return checkOverlaps(page);
  };
  try {
    assert.deepEqual(await found(box("More") + box("Not now", "margin-left:-4px")), ['<button> "More" and <button> "Not now" overlap by 4 by 44 px']);
    assert.deepEqual(await found(box("More") + box("Not now", "margin-left:4px")), []);
    assert.deepEqual(await found(`<div role="radiogroup" style="display:flex">${box("Name")}${box("Last changed", "margin-left:-2px")}</div>`), []);
    assert.deepEqual(await found(box("New page") + `<div style="position:absolute;z-index:10;left:0;top:20px">${box("Sign out")}</div>`), []);
  } finally {
    await context.close();
  }
});
