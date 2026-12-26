import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import type { Browser, BrowserContext, CDPSession, Page, Route } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { newCampaign } from "./campaigns.ts";
import { DATABASE_URL, E2E_PORT, launchBrowser, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { letters, nodeOf, spelled, typed, WORDS, type Composed, type Handles, type Unit } from "./typedLine.ts";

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
  state: { schema: { nodeFromJSON(json: unknown): { content: unknown } }; doc: { child(i: number): { textContent: string; forEach(run: (node: InDoc) => void): void }; childCount: number; content: { size: number } }; tr: { replaceWith(from: number, to: number, content: unknown): { setMeta(key: string, value: unknown): unknown } } };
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

const docOf = (line: readonly Unit[]) => ({ type: "doc", content: [{ type: "paragraph", content: line.map((unit) => nodeOf(unit, (handle) => (handle === handles.mira ? MIRA : "Port Ash"))) }, { type: "paragraph", content: [{ type: "text", text: BELOW }] }] });
const name = (handle: string): Unit => ({ is: handle, name: true });

/**
 * Opens a page of notes in a browser session of its own, where nothing a
 * test before it wrote is kept and Chrome composes again after a word that
 * broke off. `save` answers its saves. Without it each waits for an answer
 * that never comes, so none changes a link's target while a test writes.
 */
async function open(id: string = notesId, save: (route: Route) => unknown = () => undefined): Promise<void> {
  await context?.close();
  context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await useSession(context, server, dm);
  page = await context.newPage();
  page.on("pageerror", (err) => faults.push(err.stack ?? err.message));
  await page.route("**/body", save);
  cdp = WEBKIT ? null : await context.newCDPSession(page);
  await page.goto(`${server.origin}/c/${campaignId}/pages/${id}`);
  await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
}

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

/** Makes `line` the first line of the text, with `BELOW` under it. */
async function setLine(line: readonly Unit[]): Promise<void> {
  await page.evaluate((json) => {
    const { editor } = (globalThis as unknown as Dom).document.querySelector(".hoard-editor")!;
    const { state, view } = editor;
    view.focus();
    view.dispatch(state.tr.replaceWith(0, state.doc.content.size, state.schema.nodeFromJSON(json).content).setMeta("addToHistory", false));
  }, docOf(line));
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

/** Checks that the first line comes to `expected`, in the document and on the page alike, with the line below as it was. */
async function comesTo(expected: readonly Unit[], what: string): Promise<void> {
  const wanted = { held: spelled(expected), drawn: spelled(drawnAs(expected)), marks: statusMarks(expected), below: `${BELOW}\n` };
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

const KANA = WORDS[0]!;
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
});
