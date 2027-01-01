import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import fc from "fast-check";
import type { Browser, BrowserContext, CDPSession, Page, Route } from "playwright-core";
import { runSettings } from "#core/testing/property.ts";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { newCampaign } from "./campaigns.ts";
import { DATABASE_URL, E2E_PORT, launchBrowser, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { deleted, letters, lines, nodeOf, spelled, step, steps, typed, WORDS, type Composed, type Handles, type Unit } from "./typedLine.ts";

/**
 * Typing, composing and deleting around links in the browser
 * (docs/design/m3-pages.md, section 5.7). The browser changes the page
 * itself, and ProseMirror reads the text back from there, so what a writer
 * keeps can only be told in a browser. A word an input method composes, as
 * Japanese needs and as a phone's keyboard does with every word, once cost
 * the writer the link it stood in and the words after it.
 *
 * It runs in Chrome beside the other suites, where the browser's own calls
 * compose a word, and once more in WebKit, in CI's webkit job, for what is
 * typed and deleted: nothing lets a test compose a word there.
 */

const WEBKIT = process.env.E2E_WEBKIT_PATH !== undefined;
const NO_COMPOSING = WEBKIT && "nothing composes a word in Playwright's WebKit";
const ADDRESS = "https://example.com/gate";
const MIRA = "Mira Vell";
/** The line under the one the tests write in, which nothing they do may change. */
const BELOW = "Ash keeps watch.";

let server: Server;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let cdp: CDPSession | null = null;
let dm: TestAccount;
let campaignId: string;
let miraId: string;
let portId: string;
let notesId: string;
const faults: string[] = [];
const handles: Handles = { one: randomUUID(), two: randomUUID(), mira: randomUUID(), port: randomUUID() };

type Editor = {
  state: { schema: { nodeFromJSON(json: unknown): { content: unknown } }; doc: { child(i: number): { textContent: string; forEach(run: (node: InDoc) => void): void }; forEach(run: (node: InDoc) => void): void; childCount: number; content: { size: number } }; tr: { replaceWith(from: number, to: number, content: unknown): { setMeta(key: string, value: unknown): unknown } } };
  view: { dispatch(tr: unknown): void; focus(): void; composing: boolean };
  commands: { setTextSelection(at: { from: number; to: number }): void };
};
type InDoc = { isText: boolean; text?: string; type: { name: string }; attrs: Record<string, unknown>; marks: Array<{ type: { name: string }; attrs: Record<string, unknown> }> };
type El = { nodeType: number; data?: string; tagName: string; childNodes: ArrayLike<El>; matches(s: string): boolean; getAttribute(name: string): string | null; querySelector(s: string): (El & { editor: Editor }) | null; querySelectorAll(s: string): ArrayLike<El> };
type Dom = { document: El };

async function api(method: string, path: string, body: unknown): Promise<Response> {
  const cookie = `hoard=${dm.cookie}`;
  const account = await fetch(`${server.origin}/api/account`, { headers: { cookie } });
  const { sessionId } = (await account.json()) as { sessionId: string };
  const res = await fetch(`${server.origin}/api/campaigns/${campaignId}${path}`, { method, headers: { "content-type": "application/json", origin: server.origin, cookie, [PAGE_SESSION_HEADER]: sessionId }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${await res.text()}`);
  return res;
}

async function newPage(type: string, title: string): Promise<string> {
  return ((await (await api("POST", "/pages", { type, title })).json()) as { page: PageAnswer }).page.id;
}

const paragraphOf = (line: readonly Unit[]) => ({ type: "paragraph", content: line.map((unit) => nodeOf(unit, (handle) => (handle === handles.mira ? MIRA : "Port Ash"))) });
/** A text of `line` with another under it, or none. */
const docOf = (line: readonly Unit[], under: readonly Unit[] | null = letters(BELOW)) => ({ type: "doc", content: [line, ...(under === null ? [] : [under])].map(paragraphOf) });
const name = (handle: string): Unit => ({ is: handle, name: true });

/** The saves the open page waits for, or null while that page closes. */
let unanswered: Route[] | null = [];
const neverAnswer = (route: Route): unknown => (unanswered === null ? route.abort() : unanswered.push(route));

/**
 * Opens a page of notes in a browser session of its own, where nothing a
 * test before it wrote is kept and Chrome composes again after a word that
 * broke off. `save` answers its saves. Without it each waits for an answer
 * that never comes, so none changes a link's target while a test writes.
 */
async function open(id: string = notesId, save: (route: Route) => unknown = neverAnswer, phone = false): Promise<void> {
  // WebKit sends a save that waits on to the server as its page closes, and the notes then named none of the other links.
  const waiting = unanswered ?? [];
  unanswered = null;
  await Promise.all(waiting.map((route) => route.abort().catch(() => undefined)));
  await context?.close();
  unanswered = [];
  context = await browser.newContext(phone ? PHONE_SCREEN : { viewport: { width: 1280, height: 800 } });
  await useSession(context, server, dm);
  page = await context.newPage();
  page.on("pageerror", (err) => faults.push(err.stack ?? err.message));
  await page.route("**/body", save);
  cdp = WEBKIT ? null : await context.newCDPSession(page);
  await page.goto(`${server.origin}/c/${campaignId}/pages/${id}`);
  await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
}

/** An Android phone, where ProseMirror goes by what the keyboard did to the page and not by its keys. */
const PHONE_SCREEN = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36" };

/** A new page of notes with every link and name in its first line, so each has a target, and `BELOW` under it. */
async function newNotes(title: string): Promise<string> {
  const id = await newPage("lore", title);
  const every = [...letters("a", { page: handles.one }), ...letters("b", { page: handles.two }), name(handles.mira), name(handles.port)];
  await api("POST", `/pages/${id}/body`, { baseRev: 0, saveId: randomUUID(), doc: docOf(every), newLinks: { [handles.one]: miraId, [handles.two]: portId, [handles.mira]: miraId, [handles.port]: portId } });
  return id;
}

before(async () => {
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL });
  await clearLoopbackLimits();
  dm = await signedUpAccount(server, { displayName: "Bree" });
  campaignId = (await newCampaign(server, dm, "Lanterns of Vel")).id;
  miraId = await newPage("person", MIRA);
  await api("POST", `/pages/${miraId}/properties`, { fields: { status: "dead" } });
  portId = await newPage("place", "Port Ash");
  notesId = await newNotes("Session notes");
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

beforeEach(async () => {
  faults.length = 0;
  await clearLoopbackLimits();
  await open();
});

/** Makes `line` the first line of the text, with `BELOW` under it, or another line, or none. */
const setLine = (line: readonly Unit[], under?: readonly Unit[] | null): Promise<void> => setText(docOf(line, under));

/** Puts a whole text in the editor. */
async function setText(text: object): Promise<void> {
  await page.evaluate((json) => {
    const { editor } = (globalThis as unknown as Dom).document.querySelector(".hoard-editor")!;
    const { state, view } = editor;
    view.focus();
    view.dispatch(state.tr.replaceWith(0, state.doc.content.size, state.schema.nodeFromJSON(json).content).setMeta("addToHistory", false));
  }, text);
}

/** Selects from one place of the line to another, a letter, a name and a line break counting as one each. */
async function select(from: number, to: number): Promise<void> {
  await page.evaluate(([start, end]) => (globalThis as unknown as Dom).document.querySelector(".hoard-editor")!.editor.commands.setTextSelection({ from: start + 1, to: end + 1 }), [from, to] as const);
}

/** The first line as the editor holds it and as it is drawn, how many Status marks it shows, the line after it as the editor holds it, and the text of every line but the first. */
async function read(): Promise<{ held: Unit[]; drawn: Unit[]; marks: number; next: Unit[]; below: string }> {
  return page.evaluate(() => {
    const root = (globalThis as unknown as Dom).document.querySelector(".hoard-editor")!;
    const { doc } = root.editor.state;
    const unitsOf = (line: { forEach(run: (node: InDoc) => void): void }) => {
      const units: Unit[] = [];
      line.forEach((node) => {
        const mark = (kind: string) => node.marks.find((m) => m.type.name === kind)?.attrs;
        const [link, web] = [mark("pageLink")?.link as string | undefined, mark("link")?.href as string | undefined];
        const marks = { ...(link === undefined ? {} : { page: link }), ...(web === undefined ? {} : { web }), ...(mark("bold") ? { bold: true as const } : {}) };
        if (node.isText) for (const is of node.text!) units.push({ is, ...marks });
        else if (node.type.name === "hardBreak") units.push({ is: "\n", ...marks });
        else units.push({ is: String(node.attrs.link), name: true, ...marks });
      });
      return units;
    };
    const drawn: Unit[] = [];
    const walk = (node: El, marks: Omit<Unit, "is" | "name">) => {
      if (node.nodeType === 3) for (const is of node.data!) drawn.push({ is, ...marks });
      if (node.nodeType !== 1 || node.matches(".hoard-link-mark, img, .ProseMirror-trailingBreak")) return;
      if (node.matches(".hoard-mention")) return void drawn.push({ is: node.getAttribute("data-hoard-page") ?? "?", name: true, ...marks });
      if (node.tagName === "BR") return void drawn.push({ is: "\n", ...marks });
      const own = {
        ...marks,
        ...(node.matches("a.hoard-page-link") ? { page: node.getAttribute("data-hoard-page")! } : {}),
        ...(node.tagName === "A" && !node.matches(".hoard-page-link") ? { web: node.getAttribute("href")! } : {}),
        ...(node.tagName === "STRONG" ? { bold: true as const } : {}),
      };
      for (const child of Array.from(node.childNodes)) walk(child, own);
    };
    const first = root.querySelector("p")!;
    walk(first, {});
    let below = "";
    for (let i = 1; i < doc.childCount; i++) below += `${doc.child(i).textContent}\n`;
    return { held: unitsOf(doc.child(0)), drawn, marks: first.querySelectorAll(".hoard-link-mark svg").length, next: doc.childCount > 1 ? unitsOf(doc.child(1)) : [], below };
  });
}

/** A line as the page draws it: each link and name by the page it leads to. */
const drawnAs = (line: readonly Unit[]): Unit[] => {
  const pages: Record<string, string> = { [handles.one]: miraId, [handles.two]: portId, [handles.mira]: miraId, [handles.port]: portId };
  return line.map((unit) => ({ ...unit, ...(unit.name ? { is: pages[unit.is] ?? "?" } : {}), ...(unit.page === undefined ? {} : { page: pages[unit.page] ?? "?" }) }));
};

/** How many links to Mira Vell's page stand in a line, each of which shows her Status once: a link goes on over a name or a line break with more of it after. */
function statusMarks(line: readonly Unit[]): number {
  const words = line.filter((unit) => unit.name !== true && unit.is !== "\n");
  return words.filter((unit, i) => unit.page === handles.one && words[i - 1]?.page !== handles.one).length;
}

/** Checks that the first line comes to `expected`, in the document and on the page alike, with the line below as it was, or as given, or none. */
async function comesTo(expected: readonly Unit[], what: string, under: string | null = BELOW): Promise<void> {
  const wanted = { held: spelled(expected), drawn: spelled(drawnAs(expected)), marks: statusMarks(expected), below: under === null ? "" : `${under}\n` };
  let seen = wanted;
  const same = async () => {
    const { held, drawn, marks, below } = await read();
    seen = { held: spelled(held), drawn: spelled(drawn), marks, below };
    return JSON.stringify(seen) === JSON.stringify(wanted);
  };
  // The editor reads a word's last letters a moment after the input method is done with it.
  for (let tries = 0; tries < 20 && !(await same()); tries++) await sleep(50);
  assert.deepEqual(seen, wanted, what);
  assert.deepEqual(faults, [], what);
}

/** Composes a word as an input method does, key by key, `between` each. */
async function compose({ shows, leaves }: Composed, between: () => Promise<void> = () => sleep(30)): Promise<void> {
  for (const text of shows) {
    await cdp!.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    await between();
  }
  await cdp!.send("Input.insertText", { text: leaves });
}

/** Keys the tests press, by their codes. */
const KEYS = { ArrowLeft: 37, ArrowRight: 39, Backspace: 8, Delete: 46 } as const;
type Key = keyof typeof KEYS;

/** Presses a key, or types a letter, and answers once the page has taken it. In Chrome, one who waits for none of several sends them as a writer's keys come while the page is busy. */
async function press(key: Key | (string & {})): Promise<void> {
  if (cdp === null) return page.keyboard.press(key);
  const known = KEYS[key as Key];
  const what = known === undefined ? { key, code: `Key${key}`, windowsVirtualKeyCode: key.charCodeAt(0) } : { key, code: key, windowsVirtualKeyCode: known };
  await Promise.all([cdp.send("Input.dispatchKeyEvent", known === undefined ? { type: "keyDown", ...what, text: key } : { type: "rawKeyDown", ...what }), cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...what })]);
}

/** Begins a word as an input method does with its first key, and answers once the page has it. */
const begin = (text: string) => cdp!.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });

const [KANA, PHONE] = [WORDS[0]!, WORDS[1]!];
/** "At the old <Port Ash> gate, at dusk", all of "the old <Port Ash> gate" one page link to a dead person's page. */
const gate = (): Unit[] => [...letters("At "), ...letters("the old ", { page: handles.one }), name(handles.port), ...letters(" gate", { page: handles.one }), ...letters(", at dusk")];
/** Places in and around that link, from where to where. */
const PLACES: ReadonlyArray<[string, number, number]> = [
  ["in the link's first words", 6, 6],
  ["in its last word", 16, 16],
  ["right before the link", 3, 3],
  ["right after it", 17, 17],
  ["in the words after it", 20, 20],
  ["over a word in the link", 7, 10],
  ["over its last word and on", 14, 19],
  ["over all of it", 3, 17],
];

/** A word typed key by key, as a keyboard does it. */
const type = (text: string): Promise<void> => page.keyboard.type(text);

describe("a word composed around links and names", { skip: NO_COMPOSING }, () => {
  test("every letter of it stays right after a dead person's name and after a link to their page, whose Status a screen reader hears in the same place", async () => {
    const dead: ReadonlyArray<[string, Unit[], number]> = [
      ["after a name at the line's end", [...letters("At "), name(handles.mira)], 4],
      ["after a name", [...letters("At "), name(handles.mira), ...letters(" keeps")], 4],
      ["after a link", [...letters("At "), ...letters("the gate", { page: handles.one }), ...letters(" keeps")], 11],
    ];
    for (const [where, line, at] of dead) {
      await setLine(line);
      await select(at, at);
      await compose(KANA);
      await comesTo(typed(line, at, at, KANA.leaves), where);
      const said = await page.locator(".hoard-editor p").first().ariaSnapshot();
      assert.match(said, line.some((unit) => unit.name) ? /link "Mira Vell , dead"/ : /link "the gate"[^]*img ", dead"/, said);
    }
  });

  test("every other word of the line stays, while the word is put together in or beside a page link and after", async () => {
    for (const [where, from, to] of PLACES) {
      await setLine(gate());
      await select(from, to);
      const plain = (line: readonly Unit[]) => line.map((unit) => unit.is).join("");
      const seen: string[] = [];
      await compose(KANA, async () => {
        await sleep(30);
        seen.push(plain((await read()).held));
      });
      await sleep(100);
      seen.push(plain((await read()).held));
      assert.deepEqual(seen, [...KANA.shows, KANA.leaves].map((text) => plain(typed(gate(), from, to, text))), where);
      assert.deepEqual(faults, [], where);
    }
  });

  test("a page link stays the same link with its Status mark, and the word joins it as a typed one does", async () => {
    for (const [where, from, to] of PLACES) {
      await setLine(gate());
      await select(from, to);
      await compose(KANA);
      const one = typed(gate(), from, to, KANA.leaves);
      await comesTo(one, where);
      // Another word right after it, as a sentence goes on.
      await compose(PHONE);
      await comesTo(typed(one, from + 2, from + 2, PHONE.leaves), `${where}, and another after it`);
    }
  });

  test("beside a name in a link it joins the link, in a page link and an outside one alike, and the link's words look like one all the while", async () => {
    const outside = gate().map(({ page: link, ...unit }) => (link === undefined ? unit : { ...unit, web: ADDRESS }));
    // No letter of this word stands in the line, so what is drawn without them is the line.
    const word = WORDS[3]!;
    for (const line of [gate(), outside]) {
      for (const [where, at] of [["before the name", 11], ["after it", 12]] as const) {
        await setLine(line);
        await select(at, at);
        const looks: string[] = [];
        await compose(word, async () => {
          await sleep(30);
          looks.push(spelled((await read()).drawn.filter((unit) => !word.shows.join("").includes(unit.is))));
        });
        await comesTo(typed(line, at, at, word.leaves), where);
        assert.deepEqual(looks, word.shows.map(() => spelled(drawnAs(line))), where);
      }
    }
  });

  test("over a selection that starts or ends at a name, or holds the end of a link, it takes the selection's place", async () => {
    const plain = gate().map(({ page: _link, ...unit }) => unit);
    const linked = (link: object) => [...letters("At "), ...letters("the old gate", link), ...letters(", at dusk")];
    const names = [["up to a name", 7, 11], ["the name alone", 11, 12], ["from a name on", 11, 14], ["over a name and on", 9, 19]] as const;
    const ends = [["the link's last word", 11, 15], ["all of the link", 3, 15], ["its last word and on", 11, 18]] as const;
    for (const [line, places] of [[gate(), [...names, ["the last word after a name", 13, 17]]], [plain, names], [linked({ page: handles.one }), ends], [linked({ web: ADDRESS }), ends]] as const) {
      for (const [where, from, to] of places) {
        // Chrome composes nothing more in a page where a word broke off, so each place has a page of its own.
        await open();
        await setLine(line);
        await select(from, to);
        await compose(KANA);
        await comesTo(typed(line, from, to, KANA.leaves), `${where} of ${spelled(line)}`);
      }
    }
  });

  test("over several lines or all of the text it takes their place, a name among them, and one Undo brings them back", async () => {
    const mira = name(handles.mira);
    const [link, her] = [{ page: handles.one }, letters("her", { page: handles.two })];
    /** What is selected, all of the text or from a place in the first line to one in the second, and what is left. */
    const rows: ReadonlyArray<[string, Unit[], Unit[] | null, [number, number] | null, Unit[]]> = [
      ["all of a line that ends with a name", [...letters("At "), mira], null, null, letters(KANA.leaves)],
      ["all of a link and a name", [...letters("the gate", link), mira], null, null, letters(KANA.leaves)],
      ["all of two lines, the last ending with a name", letters("Hello"), [...letters("At "), mira], null, letters(KANA.leaves)],
      ["from inside a link over a name in the next line", [...letters("At "), ...letters("gate", link)], [...letters("the "), mira, ...letters(" and "), ...her, ...letters(" yes")], [5, 7], [...letters("At "), ...letters("ga", link), ...letters(KANA.leaves), ...letters("nd "), ...her, ...letters(" yes")]],
      ["two lines of plain words", letters("At the gate"), letters("Ash keeps watch."), [3, 4], letters(`At ${KANA.leaves}keeps watch.`)],
    ];
    for (const [where, line, under, places, left] of rows) {
      await open();
      await setLine(line, under);
      const before = await read();
      if (places === null) await page.keyboard.press("ControlOrMeta+a");
      else await select(places[0], line.length + 2 + places[1]);
      await compose(KANA);
      await comesTo(left, where, null);
      await page.keyboard.press("ControlOrMeta+z");
      await waitFor(`${where}, undone`, async () => JSON.stringify(await read()) === JSON.stringify(before)).catch(() => undefined);
      assert.deepEqual(await read(), before, `${where}, undone`);
    }
  });

  test("one Undo brings back what it took the place of, however late its first letter came and also where it was given up", async () => {
    const hello = letters("Hello there");
    const undone = async (line: readonly Unit[], what: string) => {
      await page.keyboard.press("ControlOrMeta+z");
      await comesTo(line, what);
    };
    for (const [where, line, from, to] of [["over words up to a name", gate(), 7, 12], ["over a link's last word", gate(), 13, 17], ["over plain words", hello, 0, 5]] as const) {
      await open();
      await setLine(line);
      await select(from, to);
      // The page is busy as the word begins, so its first letter comes after the half second that starts another step to undo.
      await page.evaluate(() => {
        const busy = () => {
          for (const start = Date.now(); Date.now() - start < 600; );
        };
        ((globalThis as unknown as Dom).document.querySelector(".hoard-editor")! as unknown as { addEventListener(type: string, run: () => void, how: object): void }).addEventListener("compositionstart", busy, { once: true });
      });
      await compose(KANA);
      await comesTo(typed(line, from, to, KANA.leaves), `${where}, late`);
      await undone(line, `${where}, late and undone`);
      await open();
      await setLine(line);
      await select(from, to);
      await begin(KANA.shows[0]!);
      await sleep(30);
      await begin("");
      await comesTo(deleted(line, from, to, true), `${where}, given up`);
      await undone(line, `${where}, given up and undone`);
    }
  });

  test("where it is a text of its own in a link, as where bold begins or is set by hand, it is left whole", async () => {
    for (const link of [{ web: ADDRESS }, { page: handles.one }]) {
      const line = [...letters("At "), ...letters("the old ", link), ...letters("gate", { ...link, bold: true }), ...letters(", at dusk")];
      await setLine(line);
      await select(11, 11);
      await compose(KANA);
      await comesTo(typed(line, 11, 11, KANA.leaves), `where bold begins in ${spelled(line)}`);
      await setLine(line);
      await select(6, 6);
      await page.keyboard.press("ControlOrMeta+b");
      await compose(KANA);
      await comesTo([...line.slice(0, 6), ...letters(KANA.leaves, { ...link, bold: true }), ...line.slice(6)], `in bold set by hand in ${spelled(line)}`);
    }
  });
});

test("typing and deleting over words that touch a page link or a name leave the rest as it was, the link the same link", async () => {
  const touching: typeof PLACES = [...PLACES.filter(([, from, to]) => from < to), ["up to a name", 7, 11], ["the name alone", 11, 12], ["from a name on", 11, 14], ["up to the link", 0, 3], ["all of the line", 0, 26]];
  for (const [where, from, to] of touching) {
    await setLine(gate());
    await select(from, to);
    await type("XYZ");
    await comesTo(typed(gate(), from, to, "XYZ"), `typed ${where}`);
    for (const key of ["Backspace", "Delete"]) {
      await setLine(gate());
      await select(from, to);
      await page.keyboard.press(key);
      await comesTo(deleted(gate(), from, to, key === "Backspace"), `${key} ${where}`);
    }
  }
});

test("a letter typed over words up to a bold page link or into it, or a word composed there, leaves the rest of that link as it was", async () => {
  const rest = letters("old gate", { page: handles.one, bold: true });
  for (const [where, line, from, to] of [["from the line's start", [...letters("At the "), ...rest], 0, 11], ["from further on, with words after", [...letters("At the "), ...rest, ...letters(" at dusk")], 3, 9], ["from another link", [...letters("At "), ...letters("the ", { page: handles.two }), ...rest], 3, 11], ["up to the link", [...letters("the ", { page: handles.two }), ...rest, name(handles.mira)], 0, 4], ["over a line break before it", [...letters("At the"), { is: "\n" }, ...rest], 6, 7]] as const) {
    await open();
    await setLine(line);
    await select(from, to);
    await type("X");
    await comesTo(typed(line, from, to, "X"), `typed ${where}`);
    if (WEBKIT) continue;
    await setLine(line);
    await select(from, to);
    await compose(KANA);
    await comesTo(typed(line, from, to, KANA.leaves), `composed ${where}`);
  }
});

test("a key right after the cursor left what was selected acts where the cursor is, and nothing that was selected goes", { skip: WEBKIT && "Playwright's WebKit waits for each key" }, async () => {
  /** What is selected: from a place in the first line to one in it, or to one in the line under it. */
  const selections: ReadonlyArray<{ what: string; line: Unit[]; from: number; to: number; over?: true }> = [
    { what: "words up to a name", line: gate(), from: 7, to: 12 },
    { what: "a link's last word and on", line: gate(), from: 13, to: 19 },
    { what: "a whole line", line: letters("Hello there"), from: 0, to: 11 },
    { what: "words of two lines", line: gate(), from: 8, to: 4, over: true },
    { what: "a bold link's first letter", line: letters("cde", { page: handles.one, bold: true }), from: 0, to: 1 },
    { what: "a name right before another", line: [name(handles.port), name(handles.mira)], from: 0, to: 1 },
  ];
  const keys: ReadonlyArray<{ key: string; made: string; first: () => Promise<unknown> }> = [
    { key: "a letter", made: "X", first: () => press("X") },
    { key: "a word", made: KANA.leaves, first: () => begin(KANA.shows[0]!) },
    { key: "Backspace", made: "", first: () => press("Backspace") },
  ];
  let turn = 0;
  for (const { what, line, from, to, over } of selections) {
    for (const how of ["ArrowRight", "ArrowLeft", "a click"] as const) {
      for (const { key, made, first } of keys) {
        // At once, while the page is busy, and while ProseMirror holds a move of the selection back, as it does on Android after a
        // Backspace. A phone's keyboard sends no such key for the Backspace itself.
        for (const when of ["", ", the page busy", ...(key === "Backspace" || line.length === 2 ? [] : [", the move held back"])]) {
          await setLine(line);
          const under = (place: number) => line.length + 2 + place;
          await select(from, over ? under(to) : to);
          // Each click has a spot of its own, since two on one are a double click.
          const clicked = 1 + ((turn++ * 5) % BELOW.length);
          const spot = await page.evaluate((at) => {
            const { view } = (globalThis as unknown as Dom).document.querySelector(".hoard-editor")!.editor as unknown as { view: { coordsAtPos(at: number): { left: number; top: number; bottom: number } } };
            const { left, top, bottom } = view.coordsAtPos(at);
            return { x: left, y: (top + bottom) / 2 };
          }, under(clicked) + 1);
          const click = () => Promise.all((["mousePressed", "mouseReleased"] as const).map((type) => cdp!.send("Input.dispatchMouseEvent", { type, ...spot, button: "left", clickCount: 1 })));
          if (when.endsWith("back")) await page.evaluate(() => ((globalThis as unknown as Dom).document.querySelector(".hoard-editor")!.editor.view as unknown as { domObserver: { suppressSelectionUpdates(): void } }).domObserver.suppressSelectionUpdates());
          const working = when.endsWith("busy") ? page.evaluate(() => {
            for (const start = Date.now(); Date.now() - start < 150; );
          }) : null;
          if (working !== null) await sleep(30);
          await Promise.all([working, how === "a click" ? click() : press(how), first()]);
          if (key === "a word") await compose({ shows: KANA.shows.slice(1), leaves: made });
          const cursor: { under: number } | { first: number } = how === "a click" ? { under: clicked } : how === "ArrowRight" ? (over ? { under: to } : { first: to }) : { first: from };
          const said = `${key} after ${how}, ${what} selected${when}`;
          if ("under" in cursor) await comesTo(line, said, BELOW.slice(0, cursor.under - (made === "" ? 1 : 0)) + made + BELOW.slice(cursor.under));
          else await comesTo(made === "" ? deleted(line, cursor.first, cursor.first, true) : typed(line, cursor.first, cursor.first, made), said);
          // The 50 ms for which it holds a move back.
          if (when.endsWith("back")) await sleep(50);
        }
      }
    }
  }
});

/** One line between two dividers, with these words or with none. */
const betweenDividers = (words: string) => ({ type: "doc", content: [{ type: "horizontalRule" }, { type: "paragraph", content: words === "" ? [] : [{ type: "text", text: words }] }, { type: "horizontalRule" }] });

test("a letter or a word in a line between two dividers leaves both, where the editor still has all of the text as selected", async () => {
  type Made = Record<"StaticRange" | "InputEvent" | "KeyboardEvent" | "CompositionEvent", new (...given: unknown[]) => unknown> & { getSelection(): { setBaseAndExtent(from: object, start: number, to: object, end: number): void } };
  const left: Record<string, unknown> = {};
  const wanted: Record<string, unknown> = {};
  // At a cursor in an empty line, and over all the letters of one.
  for (const words of ["", "Hold"]) {
    for (const kind of ["keypress", "beforeinput", "compositionstart"] as const) {
      await setText(betweenDividers(words));
      await page.evaluate(() => ((globalThis as unknown as Dom).document.querySelector(".hoard-editor")!.editor.commands as unknown as { selectAll(): void }).selectAll());
      // The bar is drawn anew for it, which sets the browser's selection once more.
      await sleep(100);
      const over = `${kind} over "${words}"`;
      wanted[over] = { selected: words.length + 4, blocks: ["horizontalRule", "paragraph", "horizontalRule"] };
      // By hand and in one turn: only the line is selected while ProseMirror holds that move back, which it undoes a turn later.
      left[over] = await page.evaluate((type) => {
        const dom = globalThis as unknown as Dom & Made;
        const root = dom.document.querySelector(".hoard-editor")!;
        const { editor } = root;
        const { domObserver, state } = editor.view as unknown as { domObserver: { suppressSelectionUpdates(): void }; state: { selection: { from: number; to: number } } };
        const line = root.querySelector("p")!;
        const letters = line.childNodes[0]?.data;
        const [node, end] = letters === undefined ? [line, 0] : [line.childNodes[0]!, letters.length];
        const selected = state.selection.to - state.selection.from;
        domObserver.suppressSelectionUpdates();
        dom.getSelection().setBaseAndExtent(node, 0, node, end);
        const range = new dom.StaticRange({ startContainer: node, startOffset: 0, endContainer: node, endOffset: end });
        const heard = { bubbles: true, cancelable: true };
        const event = (
          type === "keypress"
            ? Object.defineProperty(new dom.KeyboardEvent(type, { key: "X", ...heard }) as object, "charCode", { value: 88 })
            : type === "beforeinput"
              ? new dom.InputEvent(type, { inputType: "insertText", data: "X", targetRanges: [range], ...heard })
              : new dom.CompositionEvent(type, { bubbles: true, data: "" })
        ) as { getTargetRanges?(): unknown[] };
        // WebKit 2388, CI's, leaves them out of an event a page makes.
        if (event.getTargetRanges?.().length === 0) event.getTargetRanges = () => [range];
        (line as unknown as Target).dispatchEvent(event);
        const blocks: string[] = [];
        editor.state.doc.forEach((block) => blocks.push(block.type.name));
        if (type === "compositionstart") (line as unknown as Target).dispatchEvent(new dom.CompositionEvent("compositionend", { bubbles: true, data: "" }));
        return { selected, blocks };
      }, kind);
      await sleep(100);
    }
  }
  assert.deepEqual(left, wanted);
});

test("a letter or a word after Select all takes the place of the whole page, the dividers at its ends too", async () => {
  for (const composes of NO_COMPOSING ? [false] : [false, true]) {
    for (const words of ["Hold", ""]) {
      await setText(betweenDividers(words));
      await page.keyboard.press("ControlOrMeta+a");
      if (composes) await compose(PHONE);
      else await page.keyboard.type("X");
      await comesTo(letters(composes ? PHONE.leaves : "X"), `${composes ? "a word" : "a letter"} over "${words}"`, null);
    }
  }
});

test("Backspace takes the last letter of a link the cursor came to by its arrow keys, a bold link with a Status mark too", async () => {
  for (const marks of [{ page: handles.one, bold: true as const }, { page: handles.one }, { web: ADDRESS, bold: true as const }]) {
    const line = [...letters("At the "), ...letters("gate", marks), ...letters(" at dusk")];
    for (const [from, to, arrow] of [[11, 12, "ArrowLeft"], [10, 11, "ArrowRight"]] as const) {
      await setLine(line);
      await select(from, to);
      await press(arrow);
      // Long after the arrow key, as a writer's next key mostly comes.
      await sleep(80);
      await press("Backspace");
      await comesTo(deleted(line, 11, 11, true), `${arrow} beside ${spelled(line)}`);
    }
  }
});

test("Backspace and Delete take a letter each time, right after a selection beside a link or a name went too", async () => {
  const link = letters("gate", { page: handles.one });
  for (const [where, line, from, to] of [["the words before a link", [...letters("At "), ...link], 0, 3], ["the first words of one", [...link, ...letters(" at dusk")], 0, 2], ["a link after words", [...letters("At "), ...link], 3, 7], ["the words between two links", [...link, ...letters(" or "), ...letters("her", { page: handles.two })], 4, 8], ["the words after a name", [name(handles.port), ...letters(" at dusk")], 1, 4]] as const) {
    for (const [first, then] of [["Delete", "Delete"], ["Backspace", "Backspace"], ["Delete", "Backspace"]] as const) {
      await setLine(line);
      await select(from, to);
      await page.keyboard.press(first);
      let left = deleted(line, from, to, true);
      await comesTo(left, `${where}, ${first}`);
      const back = then === "Backspace";
      if (back ? from === 0 : from === left.length) continue;
      await page.keyboard.press(then);
      left = deleted(left, from, from, back);
      await comesTo(left, `${where}, ${first} and ${then}`);
    }
  }
});

test("letters typed or composed where Backspace or Delete just took the text beside a bold link leave that link and all other words as they were", async () => {
  const bold = { bold: true } as const;
  const [mira, port, outside] = [letters("old", { page: handles.one, ...bold }), letters("inn", { page: handles.two, ...bold }), letters("web", { web: ADDRESS, ...bold })];
  const before: ReadonlyArray<Unit[]> = [[], letters("At "), [{ is: "\n" }], [name(handles.port)], letters("so ", bold), port, outside];
  const after: ReadonlyArray<Unit[]> = [mira, [...mira, ...letters("er", { page: handles.one })], [...mira, name(handles.mira), ...letters(" end")], outside, letters("end", bold), []];
  for (const head of before) {
    for (const tail of after) {
      const at = head.length;
      const line = [...head, ...letters("a"), ...tail];
      await setLine(line);
      await select(at + 1, at + 1);
      await press("Backspace");
      await comesTo([...head, ...tail], `Backspace in ${spelled(line)}`);
      await type("PQR");
      // Letters typed at once look as the text did that went, and between two runs of one link they join it.
      await comesTo([...head, ...letters("PQR", head === outside && tail === outside ? { web: ADDRESS } : {}), ...tail], `Backspace in ${spelled(line)}, then letters`);
      for (const word of WEBKIT ? [null] : [null, KANA, PHONE]) {
        await setLine(line);
        await select(at, at);
        await press("Delete");
        await comesTo([...head, ...tail], `Delete in ${spelled(line)}`);
        // With the cursor put there again they look as the text beside it does. The browser goes on with the other look by itself.
        await select(at, at);
        if (word === null) await type("PQR");
        else await compose(word, () => sleep(15));
        await comesTo(typed([...head, ...tail], at, at, word?.leaves ?? "PQR"), `Delete in ${spelled(line)}, the cursor put there again, then ${word === null ? "letters" : `the word ${word.leaves}`}`);
        if (word !== null) await sleep(30);
      }
    }
  }
});

/** What a browser does to the page for a word an input method composes, by hand, for WebKit, where nothing composes one. */
async function composeByHand({ shows, leaves }: Composed): Promise<void> {
  const event = (kind: string, data: string) =>
    page.evaluate(([type, said]) => {
      const dom = globalThis as unknown as Dom & { CompositionEvent: new (type: string, init: object) => unknown };
      (dom.document.querySelector(".hoard-editor")! as unknown as Target).dispatchEvent(new dom.CompositionEvent(type!, { bubbles: true, data: said }));
    }, [kind, data]);
  await event("compositionstart", "");
  for (const text of [...shows, leaves]) {
    await page.evaluate((word) => {
      const { document: doc, getSelection } = globalThis as unknown as { document: { createTextNode(text: string): object }; getSelection(): { getRangeAt(i: number): { deleteContents(): void; insertNode(node: object): void }; collapse(node: object, at: number): void } };
      const range = getSelection().getRangeAt(0);
      const letters = doc.createTextNode(word);
      range.deleteContents();
      range.insertNode(letters);
      getSelection().collapse(letters, word.length);
    }, text);
    await sleep(30);
  }
  await event("compositionend", leaves);
}

/** The text as the editor holds it, and as the page shows it with every element. */
const shows = () =>
  page.evaluate(() => {
    const root = (globalThis as unknown as Dom).document.querySelector(".hoard-editor")! as unknown as { editor: { getJSON(): unknown }; innerHTML: string; innerText: string };
    return { doc: JSON.stringify(root.editor.getJSON()), html: root.innerHTML, words: root.innerText.replace(/\n+/g, "\n") };
  });

/** What is selected, as the editor holds it and as the browser shows it. */
const selected = () =>
  page.evaluate(() => {
    const dom = globalThis as unknown as Dom & { getSelection(): { toString(): string } };
    const { from, to } = (dom.document.querySelector(".hoard-editor")!.editor.state as unknown as { selection: { from: number; to: number } }).selection;
    return { from, to, shown: dom.getSelection().toString() };
  });

/** Selects from a place in one text of the page to one in another, each given by the text and how many of its letters stand before the place. */
async function selectFrom(from: readonly [string, number], to: readonly [string, number]): Promise<void> {
  await page.evaluate((ends) => {
    const { view, state, commands } = (globalThis as unknown as Dom).document.querySelector(".hoard-editor")!.editor as unknown as Editor & { state: { doc: { descendants(run: (node: InDoc, at: number) => void): void } } };
    const places = ends.map(([words, letters]) => {
      let at = -1;
      state.doc.descendants((node, place) => void (node.text === words && (at = place + letters)));
      return at;
    });
    view.focus();
    commands.setTextSelection({ from: places[0]!, to: places[1]! });
  }, [from, to] as const);
  await sleep(30);
}

/** Has the browser itself delete or begin a new line, as its own menu does and a phone's keyboard, whose keys have no name. */
async function byBrowser(does: "deleteBackward" | "insertNewline", keyCode?: 229): Promise<void> {
  if (cdp === null) await page.evaluate((name) => (globalThis as unknown as { document: { execCommand(name: string): boolean } }).document.execCommand(name), does === "deleteBackward" ? "delete" : "insertParagraph");
  else await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", commands: [does], ...(keyCode === undefined ? {} : { key: "Unidentified", windowsVirtualKeyCode: keyCode }) });
}

/** Pastes text, or cuts what is selected, with a clipboard that holds `text` and isn't the machine's, and answers what it holds then. */
async function clipboard(what: "paste" | "cut", text: string): Promise<string> {
  return page.evaluate(([type, words]) => {
    const dom = globalThis as unknown as Dom & { DataTransfer: new () => { setData(type: string, text: string): void; getData(type: string): string }; ClipboardEvent: new (type: string, init: object) => unknown };
    const clipboardData = new dom.DataTransfer();
    clipboardData.setData("text/plain", words!);
    (dom.document.querySelector(".hoard-editor")! as unknown as Target).dispatchEvent(new dom.ClipboardEvent(type!, { bubbles: true, cancelable: true, clipboardData }));
    return clipboardData.getData("text/plain");
  }, [what, text]);
}

const ACROSS_EDGE = "Nothing changed. Text inside a secret and text outside it can't be deleted, replaced or joined in one step.";
const [DUSK, MILL, GATE, KEY] = ["At dusk the ferry leaves", "Under the mill", "Past the gate", "The key is brass"] as const;
/** Two secrets, by their number, which every text of one page holds, since only **Delete secret** takes one away. */
const SECRETS = [randomUUID(), randomUUID()] as const;
const secretOf = (nth: 0 | 1, ...blocks: object[]) => ({ type: "secret", attrs: { id: SECRETS[nth] }, content: blocks });
const lineOf = (words: string) => paragraphOf(letters(words));
const across = () => page.getByText(ACROSS_EDGE, { exact: true });

/** Puts a text in the editor anew, which takes the last line over the page away. */
async function afresh(content: readonly object[]): Promise<void> {
  await setText({ type: "doc", content: [...content, lineOf(BELOW)] });
  await setText({ type: "doc", content });
  await across().waitFor({ state: "detached" });
}

/** Both kinds of screen, a phone's with the keyboard of one. */
const SCREENS = WEBKIT ? [false] : [false, true];
const on = (phone: boolean) => (phone ? ", on a phone" : "");

test("nothing a person does takes text away over a secret's edge, and a line says why", async () => {
  const content = [lineOf(DUSK), secretOf(0, lineOf(MILL), lineOf(GATE)), secretOf(1, lineOf(KEY)), lineOf(BELOW)];
  const over = {
    "from a line into a secret": [[DUSK, 8], [MILL, 6]],
    "from a secret into the next": [[GATE, 5], [KEY, 4]],
    "from a secret of one line into the line after it": [[KEY, 4], [BELOW, 4]],
  } as const;
  const ways: Record<string, () => Promise<unknown>> = {
    Backspace: () => press("Backspace"),
    Delete: () => press("Delete"),
    "a letter": () => press("X"),
    Enter: () => page.keyboard.press("Enter"),
    "Shift+Enter": () => page.keyboard.press("Shift+Enter"),
    "the browser's own menu": () => byBrowser("deleteBackward"),
    "a phone's Backspace": () => byBrowser("deleteBackward", 229),
    "a phone's Enter": () => byBrowser("insertNewline", 229),
    "a paste": () => clipboard("paste", "Pasted"),
    "a cut": () => clipboard("cut", "held"),
    "words at once": () => page.keyboard.insertText("Dusk"),
    "a composed word": () => (WEBKIT ? composeByHand(KANA) : compose(KANA)),
  };
  for (const phone of SCREENS) {
    await open(notesId, neverAnswer, phone);
    for (const [way, take] of Object.entries(ways)) {
      // Each of them does take text away where no edge stands in between.
      await afresh(content);
      await selectFrom([DUSK, 3], [DUSK, 8]);
      await take();
      await waitFor(`${way} in one line${on(phone)}`, async () => !(await shows()).words.includes(DUSK), 3_000);
      assert.equal(await across().count(), 0, `${way} in one line${on(phone)}`);
      for (const [where, [from, to]] of Object.entries(over)) {
        const what = `${way}, ${where}${on(phone)}`;
        await afresh(content);
        await selectFrom(from, to);
        const before = { ...(await shows()), ...(await selected()) };
        const held = await take();
        if (way === "a cut") assert.equal(held, "held", `${what}: the clipboard keeps what it had`);
        await waitFor(`the line, ${what}`, async () => (await across().count()) === 1, 3_000);
        await sleep(60);
        assert.deepEqual({ ...(await shows()), ...(await selected()) }, before, what);
        assert.deepEqual(faults, [], what);
      }
    }
  }
});

test("Backspace at a secret's first place and Delete at its last do nothing and say why, and a list or a quote beside an edge still gives its line up", async () => {
  const line = lineOf(MILL);
  const list = { type: "bulletList", content: [{ type: "listItem", content: [line] }] };
  const first = (block: object) => [lineOf(DUSK), secretOf(0, block, lineOf(GATE)), lineOf(BELOW)];
  const after = (block: object) => [secretOf(0, lineOf(GATE)), block, lineOf(BELOW)];
  for (const phone of SCREENS) {
    await open(notesId, neverAnswer, phone);
    const keys = { Backspace: () => (phone ? byBrowser("deleteBackward", 229) : press("Backspace")), Delete: () => press("Delete") };
    for (const [way, block, at] of [["Backspace", line, [MILL, 0]], ["Delete", line, [GATE, GATE.length]], ["Delete", list, [GATE, GATE.length]]] as const) {
      await afresh(first(block));
      await selectFrom(at, at);
      const before = await shows();
      await keys[way]();
      await waitFor(`the line, ${way}${on(phone)}`, async () => (await across().count()) === 1, 3_000);
      await sleep(60);
      assert.deepEqual(await shows(), before, `${way}${on(phone)}`);
      assert.deepEqual(faults, [], `${way}${on(phone)}`);
    }
    const quote = { type: "blockquote", content: [line] };
    for (const [where, text, block] of [["a list that begins a secret", first, list], ["a quote that begins a secret", first, quote], ["a list right after a secret", after, list]] as const) {
      const what = `Backspace in ${where}${on(phone)}`;
      await afresh(text(line));
      const plain = (await shows()).doc;
      await afresh(text(block));
      await selectFrom([MILL, 0], [MILL, 0]);
      await keys.Backspace();
      await waitFor(what, async () => (await shows()).doc === plain, 3_000);
      assert.equal(await across().count(), 0, what);
      assert.deepEqual(faults, [], what);
    }
  }
});

test("an edit wholly inside a secret goes on, and a whole line of the page goes that is selected up to a secret's first place, by any key", async () => {
  const content = [lineOf(BELOW), lineOf(DUSK), secretOf(0, lineOf(MILL), lineOf(GATE)), lineOf(KEY)];
  const words = async () => (await shows()).words.split("\n").filter((line) => line !== "" && line !== "Only you");
  const keys: Record<string, () => Promise<unknown>> = { Backspace: () => press("Backspace"), Delete: () => press("Delete"), "the browser's own menu": () => byBrowser("deleteBackward"), "a phone's Backspace": () => byBrowser("deleteBackward", 229) };
  for (const phone of SCREENS) {
    await open(notesId, neverAnswer, phone);
    for (const [way, take] of Object.entries(keys)) {
      for (const [what, from, to, left] of [
        ["a secret's first line", [MILL, 0], [GATE, 0], [BELOW, DUSK, GATE, KEY]],
        ["the page's line before it", [DUSK, 0], [MILL, 0], [BELOW, MILL, GATE, KEY]],
      ] as const) {
        const when = `${way} over ${what}${on(phone)}`;
        await afresh(content);
        await selectFrom(from, to);
        await take();
        await waitFor(when, async () => JSON.stringify(await words()) === JSON.stringify(left), 3_000);
        assert.ok((await shows()).doc.includes(`"id":"${SECRETS[0]}"`), when);
        assert.equal(await across().count(), 0, when);
        assert.deepEqual(faults, [], when);
      }
    }
    // Enter comes out the same from a phone's keyboard as from any other.
    const entered: string[] = [];
    for (const enter of [() => page.keyboard.press("Enter"), () => byBrowser("insertNewline", 229)]) {
      await afresh(content);
      await selectFrom([DUSK, 0], [MILL, 0]);
      await enter();
      await waitFor(`Enter${on(phone)}`, async () => !(await words()).includes(DUSK), 3_000);
      assert.deepEqual(await words(), [BELOW, MILL, GATE, KEY], `Enter${on(phone)}`);
      entered.push((await shows()).doc);
    }
    assert.equal(entered[1], entered[0], `Enter${on(phone)}`);
  }
});

test("a word composed over a whole line of the page up to a secret's first place changes nothing, and the next word at a cursor goes in", { skip: NO_COMPOSING }, async () => {
  const content = [lineOf(BELOW), lineOf(DUSK), secretOf(0, lineOf(MILL), lineOf(GATE))];
  for (const phone of SCREENS) {
    await open(notesId, neverAnswer, phone);
    await afresh(content);
    await selectFrom([DUSK, 0], [MILL, 0]);
    const before = await shows();
    await compose(KANA);
    await waitFor(`the line${on(phone)}`, async () => (await across().count()) === 1, 3_000);
    await sleep(60);
    assert.deepEqual(await shows(), before, on(phone));
    await selectFrom([BELOW, 0], [BELOW, 0]);
    await compose(KANA);
    await waitFor(`the next word${on(phone)}`, async () => (await shows()).words.includes(KANA.leaves + BELOW), 3_000);
    assert.ok((await shows()).words.includes(DUSK), on(phone));
    assert.deepEqual(faults, [], on(phone));
  }
});

test("a letter typed right after a block at a secret's end went stays in the secret", async () => {
  // The cursor, or the block that is selected, stands behind the secret's first line.
  const at = DUSK.length + 2 + 1 + MILL.length + 2;
  for (const phone of SCREENS) {
    await open(notesId, neverAnswer, phone);
    for (const [what, block, key] of [["an empty line", { type: "paragraph" }, "Delete"], ["a divider", { type: "horizontalRule" }, "Backspace"]] as const) {
      await afresh([lineOf(DUSK), secretOf(0, lineOf(MILL), block), lineOf(KEY)]);
      await page.evaluate(([pos, line]) => {
        const { commands } = (globalThis as unknown as Dom).document.querySelector(".hoard-editor")!.editor as unknown as { commands: { setTextSelection(at: number): void; setNodeSelection(at: number): void; focus(): void } };
        if (line) commands.setTextSelection(pos + 1);
        else commands.setNodeSelection(pos);
      }, [at, block.type === "paragraph"] as const);
      await sleep(30);
      await press(key);
      await press("X");
      await waitFor(`${what}${on(phone)}`, async () => (await shows()).words.includes("X"), 3_000);
      const lines = (await shows()).words.split("\n").filter((line) => line !== "" && line !== "Only you");
      assert.deepEqual(lines, [DUSK, `${MILL}X`, KEY], `${what}${on(phone)}`);
      assert.deepEqual(faults, [], what);
    }
  }
});

test("a cut over a whole secret leaves the clipboard as it was, and says that the secret stays", async () => {
  await afresh([lineOf(DUSK), secretOf(0, lineOf(MILL)), lineOf(BELOW)]);
  await selectFrom([DUSK, 3], [BELOW, 4]);
  const before = await shows();
  assert.equal(await clipboard("cut", "held"), "held");
  await page.getByText("A secret stays until you choose Delete secret, the bin on its first line.", { exact: true }).waitFor();
  assert.deepEqual(await shows(), before);
});

test("where the cursor went elsewhere from a selection over a secret's edge, and ProseMirror has not read it or holds it back, a deletion and a letter are the browser's", async () => {
  for (const held of [false, true]) {
    for (const [inputType, data] of [["deleteContentBackward", null], ["insertText", "x"]] as const) {
      const when = `${inputType}${held ? ", held back" : ", not read yet"}`;
      await afresh([lineOf(DUSK), secretOf(0, lineOf(MILL)), lineOf(BELOW)]);
      await selectFrom([DUSK, 8], [MILL, 6]);
      const stopped = await page.evaluate(([type, letter, back, below]) => {
        const dom = globalThis as unknown as Dom & { InputEvent: new (type: string, init: object) => { defaultPrevented: boolean }; getSelection(): { collapse(node: unknown, at: number): void } };
        const root = dom.document.querySelector(".hoard-editor")!;
        if (back) (root.editor.view as unknown as { domObserver: { suppressSelectionUpdates(): void } }).domObserver.suppressSelectionUpdates();
        const line = Array.from(root.querySelectorAll("p")).find((p) => p.childNodes[0]?.data === below)!;
        dom.getSelection().collapse(line.childNodes[0], 4);
        const event = new dom.InputEvent("beforeinput", { inputType: type, data: letter, bubbles: true, cancelable: true });
        (root as unknown as Target).dispatchEvent(event);
        return event.defaultPrevented;
      }, [inputType, data, held, BELOW] as const);
      assert.equal(stopped, false, when);
      await sleep(60);
      assert.equal(await across().count(), 0, when);
      assert.deepEqual(faults, [], when);
    }
  }
});

test("over all of a text with a secret in it a composed word changes nothing, what somebody else writes meanwhile goes in, and so does the next letter at the cursor", async () => {
  const secret = { type: "secret", attrs: { id: randomUUID() }, content: [paragraphOf(letters("Under the mill"))] };
  const named = paragraphOf([...letters("At dusk "), name(handles.mira)]);
  const rows = { last: [named, secret], first: [secret, named], "in the middle": [named, secret, paragraphOf(letters(BELOW))] };
  for (const [where, content] of Object.entries(rows)) {
    for (const elsewhere of [false, true]) {
      const what = `a secret ${where}${elsewhere ? ", and somebody else writes" : ""}`;
      // The rule for secrets keeps this one in the text, so no other text can take its place there.
      await open(await newNotes(what));
      await setText({ type: "doc", content });
      // For 200 ms after its focus ProseMirror undoes a move to the text's start.
      await sleep(200);
      const before = await shows();
      await page.keyboard.press("ControlOrMeta+a");
      const writes = () => page.evaluate(() => {
        const { view, state } = (globalThis as unknown as Dom).document.querySelector(".hoard-editor")!.editor as unknown as { view: Editor["view"]; state: { doc: { descendants(run: (node: InDoc, at: number) => void): void }; tr: { insertText(text: string, at: number): { setMeta(key: string, value: unknown): unknown } } } };
        let at = 0;
        state.doc.descendants((node, place) => void (node.text?.startsWith("At dusk") && (at = place)));
        view.dispatch(state.tr.insertText("Late: ", at).setMeta("addToHistory", false));
      });
      if (WEBKIT) {
        if (elsewhere) continue;
        await composeByHand(KANA);
      } else {
        let nth = 0;
        await compose(KANA, async () => {
          await sleep(30);
          if (elsewhere && nth++ === 1) await writes();
          await sleep(30);
        });
      }
      await sleep(100);
      const after = await shows();
      if (elsewhere) assert.deepEqual([after.words, after.doc], [before.words, before.doc].map((held) => held.replace("At dusk", "Late: At dusk")), what);
      else assert.deepEqual(after, before, what);
      assert.equal(await page.getByText("A secret stays until you choose Delete secret, the bin on its first line.", { exact: true }).count(), 1, what);
      // Letters that come at once, as dictation puts them in, do no more, and neither does a typed one. One at a cursor goes in.
      await page.evaluate(() => (globalThis as unknown as { document: { execCommand(name: string, ui: boolean, text: string): boolean } }).document.execCommand("insertText", false, "Dusk"));
      await sleep(50);
      assert.deepEqual(await shows(), after, `${what}, and letters at once over it`);
      await page.keyboard.press("X");
      await sleep(50);
      assert.deepEqual(await shows(), after, `${what}, and a letter over it`);
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("Y");
      await waitFor(`${what}, the next letter`, async () => (await shows()).words !== after.words, 3_000).catch(() => undefined);
      assert.match((await shows()).words, new RegExp(`^Y\\n?${after.words.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), `${what}, and one at the cursor`);
      if (!elsewhere && !WEBKIT) {
        // The cursor goes elsewhere with no key and no click, as by the space bar of a phone's keyboard, and the next word goes there.
        const words = (await shows()).words;
        await page.keyboard.press("ControlOrMeta+a");
        await begin(KANA.shows[0]!);
        await sleep(30);
        await page.evaluate(() => {
          const dom = globalThis as unknown as Dom & { getSelection(): { collapse(node: unknown, at: number): void } };
          const line = Array.from(dom.document.querySelectorAll(".hoard-editor p")).find((p) => p.childNodes[0]?.data?.includes("At dusk"))!;
          dom.getSelection().collapse(line.childNodes[0], line.childNodes[0]!.data!.indexOf(" dusk"));
        });
        await sleep(60);
        await compose(PHONE);
        await waitFor(`${what}, the next word`, async () => (await shows()).words !== words, 3_000).catch(() => undefined);
        assert.equal((await shows()).words, words.replace("At dusk", `At${PHONE.leaves} dusk`), `${what}, and a word where the cursor went`);
      }
      assert.deepEqual(faults, [], what);
    }
  }
});

test("a word composed after one that somebody else's change broke off takes the place of what is selected", { skip: NO_COMPOSING }, async () => {
  for (const [where, from, to] of [["words up to a name", 7, 11], ["a link's last word", 13, 17], ["nothing", 20, 20]] as const) {
    await open();
    await setLine(gate());
    await select(1, 1);
    await begin("k");
    await sleep(30);
    await setLine(gate());
    await sleep(30);
    await select(from, to);
    await compose(KANA);
    await comesTo(typed(gate(), from, to, KANA.leaves), where);
  }
});

test("Backspace takes one letter, and only that one, wherever the cursor stands and however it came there", async () => {
  const held = () => page.evaluate(() => (globalThis as unknown as Dom).document.querySelector(".hoard-editor")!.editor.state.doc.child(0).textContent);
  const after = async (what: string, wanted: string) => {
    await page.keyboard.press("Backspace");
    await waitFor(what, async () => (await held()) === wanted, 3_000).catch(() => undefined);
    assert.equal(await held(), wanted, what);
  };
  // Selected from its end to its start, which goes whole, and then a letter.
  await setLine(gate());
  await select(16, 16);
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press("Backspace");
  await comesTo(deleted(gate(), 13, 16, true), "a selection made backwards");
  await page.keyboard.press("Backspace");
  await comesTo(deleted(gate(), 12, 16, true), "and the letter before it");
  // Right after a name goes the name, and then the letter before it.
  await setLine(gate());
  await select(12, 12);
  await page.keyboard.press("Backspace");
  await comesTo(deleted(gate(), 12, 12, true), "right after a name");
  await page.keyboard.press("Backspace");
  await comesTo(deleted(gate(), 10, 12, true), "and the letter before that");
  // An emoji of several characters is one letter to a writer, at the end of a link too.
  for (const marks of [{}, { page: handles.one }]) {
    const line = [...letters("ab👩‍🚀🇳🇴é", marks), ...letters(".")];
    await setLine(line);
    const end = line.map((unit) => unit.is).join("").length;
    await select(end, end);
    await after("the point", "ab👩‍🚀🇳🇴é");
    await after("a letter with its accent", "ab👩‍🚀🇳🇴");
    await after("a flag", "ab👩‍🚀");
    await after("a person with a job", "ab");
    await after("a letter", "a");
  }
  // At the start of a line the page wrapped.
  const long = "Lanterns ".repeat(40);
  await setLine(letters(long, { page: handles.one }));
  const place = await page.evaluate(() => {
    const { view } = (globalThis as unknown as Dom).document.querySelector(".hoard-editor")!.editor as unknown as { view: { coordsAtPos(at: number): { top: number } } };
    const top = view.coordsAtPos(1).top;
    for (let at = 2; ; at++) if (view.coordsAtPos(at).top > top + 5) return at - 1;
  });
  for (const [key, back] of [["ArrowRight", "ArrowLeft"], ["ArrowLeft", "ArrowRight"]] as const) {
    await setLine(letters(long, { page: handles.one }));
    await select(place, place);
    await page.keyboard.press(key);
    await page.keyboard.press(back);
    await sleep(50);
    await after(`at the start of a wrapped line, by ${back}`, long.slice(0, place - 1) + long.slice(place));
  }
});

test("a word the browser corrects stays in its link, the link's last word too", async () => {
  type Correcting = { StaticRange: new (at: object) => unknown; InputEvent: new (type: string, init: object) => unknown };
  for (const [where, from, to] of [["the last word", 13, 17], ["the first word", 3, 6]] as const) {
    await setLine(gate());
    const [node, start] = from === 13 ? [" gate", 1] : ["the old ", 0];
    await page.evaluate(
      ([words, at, length]) => {
        const dom = globalThis as unknown as Dom & Correcting;
        const link = Array.from(dom.document.querySelectorAll(".hoard-editor a.hoard-page-link")).find((a) => a.childNodes[0]?.data === words)!;
        const range = new dom.StaticRange({ startContainer: link.childNodes[0], startOffset: at, endContainer: link.childNodes[0], endOffset: at + length });
        const event = new dom.InputEvent("beforeinput", { inputType: "insertReplacementText", data: "Gates", targetRanges: [range], bubbles: true, cancelable: true }) as { getTargetRanges(): unknown[] };
        // WebKit 2388, CI's, leaves them out of an event a page makes, while its own events have theirs.
        if (event.getTargetRanges().length === 0) event.getTargetRanges = () => [range];
        (link as unknown as Target).dispatchEvent(event);
      },
      [node, start, to - from] as const,
    );
    const corrected = gate();
    corrected.splice(from, to - from, ...letters("Gates", { page: handles.one }));
    await comesTo(corrected, where);
  }
});

describe("a letter that stands in the page and that the editor hasn't read yet", () => {
  /** What is pressed right after the letter, by its place and its words, or that the tab is asked to go, or nothing. */
  type Then = { within: string; says: string } | "asked to go" | null;
  const inMenu = (says: string): Then => ({ within: '[role="group"][aria-label="Page actions"] button', says });

  /** Opens a new page whose line is stored, and answers its ID. */
  async function openStored(): Promise<string> {
    const id = await newNotes("Closing");
    await open(id, (route) => route.continue());
    const stored = page.waitForResponse((res) => res.url().endsWith(`${id}/body`));
    await setLine(letters("Hello there"));
    await stored;
    await page.getByText("Saved", { exact: true }).first().waitFor();
    return id;
  }

  /** Puts a letter in as a browser does and goes on to `then` in the same turn, before the editor reads it. */
  async function putIn(then: Then): Promise<void> {
    await page.evaluate((next) => {
      type Pressed = { textContent: string; click(): void };
      const { document: doc, dispatchEvent } = globalThis as unknown as Dom & { dispatchEvent(event: unknown): void };
      const root = doc.querySelector(".hoard-editor")!;
      // ProseMirror reads nothing while a later look at the page is planned, which here never comes.
      (root.editor.view as unknown as { domObserver: { flushingSoon: number } }).domObserver.flushingSoon = 1e9;
      root.querySelector("p")!.childNodes[0]!.data += "X";
      if (next === "asked to go") dispatchEvent(new Event("beforeunload"));
      else if (next !== null) (Array.from(doc.querySelectorAll(next.within)) as unknown as Pressed[]).find((shown) => shown.textContent.trim() === next.says)!.click();
    }, then);
  }

  const ways: ReadonlyArray<{ how: string; then: Then }> = [
    { how: "as another page opens", then: { within: 'nav[aria-label="Breadcrumb"] a', says: "Lore" } },
    { how: "by Delete page", then: inMenu("Delete page") },
    { how: "by Duplicate", then: inMenu("Duplicate") },
    { how: "as the tab is asked to go", then: "asked to go" },
  ];
  for (const { how, then } of ways) {
    test(`is in the save that goes ${how}`, async () => {
      const id = await openStored();
      const menu = how === "by Delete page" || how === "by Duplicate";
      if (menu) {
        await page.getByRole("button", { name: "Page actions" }).click();
        await page.getByRole("group", { name: "Page actions" }).waitFor();
        // A press right after the menu opened counts for nothing.
        await sleep(600);
      }
      const saved = page.waitForResponse((res) => res.url().endsWith(`${id}/body`) && res.ok(), { timeout: 10_000 });
      await putIn(then);
      assert.match((await saved).request().postData() ?? "", /"Hello thereX"/);
      if (!menu) return;
      // In the copy that opens too, and in the page as it stands in the trash.
      if (how === "by Duplicate") await page.waitForURL((url) => !url.pathname.endsWith(id));
      await page.goto(how === "by Duplicate" ? page.url() : `${server.origin}/c/${campaignId}/pages/${id}`);
      await page.getByText("Hello thereX", { exact: true }).waitFor({ timeout: 10_000 });
    });
  }

  test("goes to the tab that takes the page with Edit here", async () => {
    const id = await openStored();
    const second = await context.newPage();
    await second.goto(`${server.origin}/c/${campaignId}/pages/${id}`);
    const take = second.getByRole("button", { name: "Edit here", exact: true });
    await take.waitFor();
    await putIn(null);
    await take.click();
    await page.getByText("Editing moved to another tab.").waitFor();
    await second.getByRole("button", { name: "Add text", exact: true }).waitFor();
    assert.equal(await second.locator(".hoard-editor p").first().textContent(), "Hello thereX");
  });
});

test("a letter the browser puts in whatever the page says goes in once", async () => {
  await setLine(letters("Hello there"));
  await select(0, 11);
  await page.evaluate(() => {
    const dom = globalThis as unknown as Dom & { StaticRange: new (at: object) => unknown; InputEvent: new (type: string, init: object) => unknown; document: { execCommand(name: string, ui: boolean, text: string): boolean } };
    const words = dom.document.querySelector(".hoard-editor p")!.childNodes[0]!;
    const range = new dom.StaticRange({ startContainer: words, startOffset: 0, endContainer: words, endOffset: 11 });
    (words as unknown as Target).dispatchEvent(new dom.InputEvent("beforeinput", { inputType: "insertText", data: "X", targetRanges: [range], bubbles: true, cancelable: false }));
    // The browser's own edit, which such an event only tells of.
    dom.document.execCommand("insertText", false, "X");
  });
  await comesTo(letters("X"), "typed once");
});

describe("what the app changes in the text while a word is put together", { skip: NO_COMPOSING }, () => {
  /** Waits until a save of the page is answered, which one is a second after the last key. */
  const answered = () => page.waitForResponse((res) => res.url().endsWith("/body"));

  test("a page's new title and Status wait for the word, and every word stays", async () => {
    const id = await newNotes("Titles");
    await open(id, (route) => route.continue());
    // The line keeps a name and a link to each page, so every save's answer names their targets.
    const line = [...gate(), ...letters(" with "), name(handles.mira), ...letters(" or "), ...letters("her", { page: handles.two })];
    const drawnName = () => page.locator(".hoard-editor p").first().locator(".hoard-mention", { hasText: "Mira" }).textContent();
    try {
      for (const [turn, at] of [6, 16, 12, 28].entries()) {
        const [was, now] = turn % 2 === 0 ? [MIRA, "Mira the Elder"] : ["Mira the Elder", MIRA];
        await setLine(line);
        await waitFor("the line saved", async () => (await page.getByRole("status", { name: "Autosave" }).textContent())?.trim().startsWith("Saved"));
        assert.equal(await drawnName(), was);
        await api("POST", `/pages/${miraId}/properties`, { title: now, fields: { status: turn % 2 === 0 ? "missing" : "dead" } });
        await select(at, at);
        const [first, second, ...rest] = KANA.shows;
        const renamed = answered();
        for (const text of [first!, second!]) await cdp!.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
        await renamed;
        await sleep(400);
        assert.equal(await drawnName(), was, `at ${at}, while the word goes on`);
        await compose({ shows: rest, leaves: KANA.leaves });
        await waitFor(`the name to read ${now}`, async () => (await drawnName()) === now);
        await comesTo(typed(line, at, at, KANA.leaves), `at ${at}`);
      }
    } finally {
      await api("POST", `/pages/${miraId}/properties`, { title: MIRA, fields: { status: "dead" } });
    }
  });

  test("an image that lands in the middle of a word composed in a page link goes in after the word, and the link and the word are whole", async () => {
    await setLine(gate());
    await select(6, 6);
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/images", async (route) => {
      await held;
      await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ image: { id: randomUUID(), width: 1, height: 1, phone: false, still: false } }) });
    });
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    await page.evaluate((bytes) => {
      const dom = globalThis as unknown as Moved & { File: new (parts: unknown[], name: string, init: object) => unknown; atob(text: string): string };
      const data = new dom.DataTransfer() as unknown as { items: { add(file: unknown): void } };
      data.items.add(new dom.File([Uint8Array.from(dom.atob(bytes), (c) => c.charCodeAt(0))], "gate.png", { type: "image/png" }));
      (dom.document.querySelector(".hoard-editor p")! as unknown as Target).dispatchEvent(new dom.ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, png);
    await page.locator(".hoard-image-adding").waitFor();
    const images = () => page.evaluate(() => {
      let count = 0;
      (globalThis as unknown as Dom).document.querySelector(".hoard-editor")!.editor.state.doc.forEach((node) => void (count += node.type.name === "image" ? 1 : 0));
      return count;
    });
    const [first, second, ...rest] = KANA.shows;
    const landed = page.waitForResponse((res) => res.url().endsWith("/images"));
    for (const text of [first!, second!]) await begin(text);
    answer();
    await landed;
    await sleep(400);
    assert.deepEqual([await images(), await page.locator(".hoard-image-adding").count()], [0, 1], "on its way while the word goes on");
    assert.equal(spelled((await read()).held), spelled(typed(gate(), 6, 6, second!)));
    await compose({ shows: rest, leaves: KANA.leaves });
    await waitFor("the image", async () => (await images()) === 1);
    await comesTo(typed(gate(), 6, 6, KANA.leaves), "and then it stands under the line", `\n${BELOW}`);
  });

  test("a page link the server refuses becomes plain text once the word in it is done, every word of it there", async () => {
    let refuse = false;
    await open(notesId, (route) => (refuse ? route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "link_refused", links: [handles.one] }) }) : undefined));
    refuse = true;
    await setLine(gate());
    await select(6, 6);
    const [first, second, ...rest] = KANA.shows;
    const refused = answered();
    for (const text of [first!, second!]) await cdp!.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    await refused;
    refuse = false;
    await sleep(400);
    assert.equal(spelled((await read()).held), spelled(typed(gate(), 6, 6, second!)), "the link stays while the word goes on");
    await compose({ shows: rest, leaves: KANA.leaves });
    const unlinked = typed(gate(), 6, 6, KANA.leaves).map(({ page: _link, ...unit }) => unit);
    await comesTo(unlinked, "and then its words are plain text");
  });
});

test("a link the browser itself splits or copies stays the same link, as when it makes half of it bold or breaks the line in it", async () => {
  /** What a phone's own menu, dictation or an extension has the browser do, with no key the editor could take. */
  const native = (command: string, value = "") => page.evaluate(([name, text]) => (globalThis as unknown as { document: { execCommand(name: string, ui: boolean, text: string): boolean } }).document.execCommand(name!, false, text!), [command, value]);
  for (const [where, from, to] of [["a word in it", 7, 10], ["its last word and on", 13, 20], ["words before it and its first", 1, 6], ["a name in it and both sides", 8, 15]] as const) {
    await setLine(gate());
    await select(from, to);
    await native("bold");
    // A name holds no mark (D-261225-27).
    await comesTo(gate().map((unit, i) => (i >= from && i < to && unit.name !== true ? { ...unit, bold: true as const } : unit)), `${where}, bold`);
  }
  for (const [command, typedIn] of [["insertParagraph", ""], ["insertText", "Z"]] as const) {
    for (const at of [8, 15]) {
      await setLine(gate());
      await select(at, at);
      await native(command, typedIn === "" ? "" : `${typedIn}\n${typedIn}`);
      const more = letters(typedIn, { page: handles.one });
      const wanted = [spelled([...gate().slice(0, at), ...more]), spelled([...more, ...gate().slice(at)])];
      await waitFor(`${command} at ${at}`, async () => (await read()).next.length > 0 && (await read()).below.includes("dusk"), 3_000).catch(() => undefined);
      const { held, next, below } = await read();
      assert.deepEqual([spelled(held), spelled(next)], wanted, `${command} at ${at}`);
      assert.ok(below.endsWith(`${BELOW}\n`));
    }
  }
  assert.deepEqual(faults, []);
});

test("a paste in the middle of a word, which the browser puts in itself, keeps the words of a name", { skip: NO_COMPOSING }, async () => {
  /** A key with what the Mac's own menu does for it, which Chrome does not do by itself here. */
  const edit = (command: "copy" | "paste", key: "c" | "v") => cdp!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0), modifiers: 4, commands: [command] });
  const words = async () => (await read()).held.map((unit) => unit.is).join("");
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.origin });
  await setLine(gate());
  await select(3, 17);
  await edit("copy", "c");
  await sleep(100);
  await setLine(letters("here, there"));
  await select(5, 5);
  await begin("k");
  await sleep(40);
  await edit("paste", "v");
  await waitFor("the paste", async () => (await words()).includes("gate"));
  assert.match(await words(), /^here,k?\s?the old Port Ash gate\s?there$/);
  assert.deepEqual(faults, []);
});

/** The sign the editor's own element for a link carries, which finds the link only in the text itself. */
async function signOf(selector: string): Promise<string> {
  const sign = await page.locator(selector).first().getAttribute("data-drawn");
  assert.ok(sign, selector);
  return sign;
}

type Moved = Dom & {
  DataTransfer: new () => { setData(type: string, data: string): void; getData(type: string): string };
  ClipboardEvent: new (type: string, init: object) => unknown;
  DragEvent: new (type: string, init: object) => unknown;
  getSelection(): { selectAllChildren(el: unknown): void };
};
type Target = { dispatchEvent(event: unknown): boolean };

test("pasted or dropped HTML names no link of the page's, whatever its elements say, its own sign for one included", async () => {
  for (const how of ["paste", "drop"] as const) {
    await setLine(gate());
    await select(26, 26);
    const sign = await signOf('.hoard-editor [data-type="pageLink"]');
    await page.evaluate(
      ([kind, link, target, own]) => {
        const dom = globalThis as unknown as Moved;
        const editor = dom.document.querySelector(".hoard-editor")!;
        const data = new dom.DataTransfer();
        data.setData("text/html", `<p>by <span data-type="pageLink" data-hoard-link="${link}" data-link="${link}" link="${link}" data-drawn="${own}">XY</span> and <span data-type="pageLink" data-hoard-page="${target}" link="${link}" data-drawn="${own}">Z</span></p>`);
        data.setData("text/plain", "none");
        const { left, top, bottom } = (editor.editor.view as unknown as { coordsAtPos(at: number): { left: number; top: number; bottom: number } }).coordsAtPos(27);
        const event = kind === "paste" ? new dom.ClipboardEvent(kind, { clipboardData: data, bubbles: true, cancelable: true }) : new dom.DragEvent(kind, { dataTransfer: data, clientX: left, clientY: (top + bottom) / 2, bubbles: true, cancelable: true });
        (editor as unknown as Target).dispatchEvent(event);
      },
      [how, handles.one, portId, sign] as const,
    );
    const { held } = await read();
    assert.deepEqual(held.slice(0, 26), gate(), how);
    assert.equal(held.slice(26).map((unit) => unit.is).join(""), "by XY and Z", how);
    const pasted = held.slice(26).map((unit) => unit.page);
    assert.ok(pasted.slice(0, -1).every((link) => link === undefined), `${how}: an element with no page to lead to is its words`);
    assert.ok(pasted.at(-1) !== undefined && !Object.values(handles).includes(pasted.at(-1)!), `${how}: and one that names a page is a new link to it`);
  }
});

test("the editor's signs stay in it: no copy, drag or save holds one, a Select all from outside the text included", async () => {
  const sent = page.waitForRequest((req) => req.method() === "POST" && req.url().endsWith("/body"));
  await setLine([...gate(), name(handles.mira)]);
  const signs = [await signOf('.hoard-editor [data-type="pageLink"]'), await signOf('.hoard-editor [data-type="pageMention"]')];
  const none = (held: string, what: string) => {
    assert.ok(held.includes("the old "), `${what} holds the text: ${held}`);
    for (const said of ["data-drawn", ...signs]) assert.ok(!held.includes(said), `${what} holds ${said}: ${held}`);
  };
  for (const from of ["the text", "outside it"] as const) {
    for (const how of ["copy", "dragstart"] as const) {
      await select(1, 27);
      const held = await page.evaluate(
        ([kind, outside]) => {
          const dom = globalThis as unknown as Moved;
          const body = dom.document.querySelector("body")!;
          if (outside) dom.getSelection().selectAllChildren(body);
          const data = new dom.DataTransfer();
          const init = { clipboardData: data, dataTransfer: data, bubbles: true, cancelable: true };
          const target = outside ? body : dom.document.querySelector(".hoard-editor p")!;
          (target as unknown as Target).dispatchEvent(kind === "copy" ? new dom.ClipboardEvent(kind, init) : new dom.DragEvent(kind, init));
          return data.getData("text/html");
        },
        [how, from === "outside it"] as const,
      );
      none(held, `a ${how} from ${from}`);
    }
  }
  none((await sent).postData() ?? "", "a save");
});

/*
 * One case is known to turn it red in Chrome, with FC_SEED=7 FC_RUNS=1000:
 * a word that grows letter by letter, composed over the first letters of
 * an outside link right after a name, has its first letter twice.
 */
test("any run of typing, composing, replacing and deleting leaves what the same steps give a plain line, and nothing outside the selection changes", async () => {
  const { seed, runs } = runSettings(process.env);
  let ready = false;
  const property = fc.asyncProperty(lines(handles, ADDRESS), steps(WEBKIT ? ["type", "backspace", "delete"] : ["type", "compose", "compose and type", "backspace", "delete"]), async (line, run) => {
    // A word that broke off can leave Chrome composing nothing more in that page.
    if (!ready) {
      await open();
      await setLine(line);
      // For 200 ms after its focus ProseMirror undoes a move to the text's start, which a browser can make by itself then.
      await sleep(200);
    }
    ready = false;
    faults.length = 0;
    await setLine(line);
    let expected = line;
    for (const [nth, each] of run.entries()) {
      const { selected, away, from, to, word, text, back, after: left } = step(expected, each, nth);
      await select(selected.from, selected.to);
      const first = word !== null ? () => begin(word.shows[0]!) : text !== "" ? () => press(text[0]!) : () => press(back ? "Backspace" : "Delete");
      // The first key comes right behind the one that takes the cursor away, before the page has told of the move.
      await Promise.all([...(away === null ? [] : [press(away === "left" ? "ArrowLeft" : "ArrowRight")]), ...(word === null && text === "" && expected.length === 0 ? [] : [first()])]);
      if (word !== null) {
        await sleep(15);
        await compose({ shows: word.shows.slice(1), leaves: word.leaves }, () => sleep(15));
      }
      if (text !== "") await type(word === null ? text.slice(1) : text);
      await comesTo(left, `${each.does} ${away === null ? "" : `right after the cursor went ${away} `}${from === to ? `at ${from}` : `over ${from} to ${to}`} of ${spelled(expected)}`);
      expected = left;
      // Nobody moves the cursor in the 20 ms ProseMirror takes to put a word away, while the next letter does come that soon.
      if (word !== null) await sleep(30);
    }
    ready = true;
  });
  await fc.assert(property, { seed, numRuns: runs ?? 150 });
});
