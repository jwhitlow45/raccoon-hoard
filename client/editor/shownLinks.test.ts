import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import type { LinkMap } from "#shared/pages.ts";
import { onceComposed, WORD_MS, wordEnded } from "./composing.ts";
import { LinkView } from "./linkView.ts";
import { ShownLinks } from "./shownLinks.ts";

/*
 * The links in the text are drawn again in a turn of their own, never from
 * inside whatever changed them, and never while an input method puts a
 * word together: ProseMirror read the page while it was redrawn, and lost
 * the words after a link.
 */

const A = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
const B = "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
const PAGE = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const map = (title: string): LinkMap => ({ [A]: { pageId: PAGE, title, type: "person", status: null, cover: null, part: "body" } });
const turn = () => new Promise<void>((done) => setImmediate(done));

beforeEach(() => mock.timers.reset());

/** An editor's view as these read it, with what an input method and the page do to it. */
const editor = () => ({ composing: false, isDestroyed: false, dom: new EventTarget() });

test("a change of the app's own comes at once, or once the word being put together is done, and never in an editor that is gone or to one who gave it up", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const pm = editor();
  let made = 0;
  onceComposed(pm, () => made++);
  assert.equal(made, 1, "at once");
  pm.composing = true;
  onceComposed(pm, () => made++);
  mock.timers.tick(WORD_MS * 5);
  assert.equal(made, 1, "not while the word goes on");
  pm.composing = false;
  mock.timers.tick(WORD_MS);
  assert.equal(made, 2, "once it is done");
  mock.timers.tick(WORD_MS * 5);
  assert.equal(made, 2, "and one time");
  pm.composing = true;
  onceComposed(pm, () => made++)();
  onceComposed(pm, () => made++);
  pm.composing = false;
  pm.isDestroyed = true;
  mock.timers.tick(WORD_MS);
  assert.equal(made, 2);
});

test("a change waiting while words are put together one after another is made after the first of them, once ProseMirror has put it away", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const pm = editor();
  const made: number[] = [];
  let now = 0;
  const pass = (ms: number) => {
    for (let i = 0; i < ms; i++) {
      now++;
      mock.timers.tick(1);
    }
  };
  pm.composing = true;
  onceComposed(pm, () => made.push(now));
  // Each word takes 200 ms with 100 ms to the next, so a look every 300 ms would find a word each time.
  for (let word = 0; word < 5; word++) {
    pm.composing = true;
    pass(200);
    pm.composing = false;
    pm.dom.dispatchEvent(new Event("compositionend"));
    pass(100);
  }
  assert.deepEqual(made, [220]);
  // A word right after another leaves no time to put the first away, so the change goes on waiting.
  made.length = 0;
  pm.composing = true;
  onceComposed(pm, () => made.push(now));
  pm.composing = false;
  pm.dom.dispatchEvent(new Event("compositionend"));
  pass(5);
  pm.composing = true;
  pass(200);
  assert.deepEqual(made, []);
  pm.composing = false;
  pm.dom.dispatchEvent(new Event("compositionend"));
  pass(20);
  assert.equal(made.length, 1);
});

test("a change asked for right as a word ends waits until ProseMirror has put the word away, or the next one after it", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const pm = editor();
  let made = 0;
  const end = () => {
    wordEnded(pm);
    pm.composing = false;
  };
  pm.composing = true;
  end();
  onceComposed(pm, () => made++);
  assert.equal(made, 0, "ProseMirror still reads the word's last letters");
  await turn();
  mock.timers.tick(19);
  onceComposed(pm, () => made++);
  assert.equal(made, 0);
  mock.timers.tick(20);
  assert.equal(made, 2);
  onceComposed(pm, () => made++);
  assert.equal(made, 3, "at once again");
  // The next word begins before the first is put away, so the change waits for that one too.
  pm.composing = true;
  end();
  onceComposed(pm, () => made++);
  await turn();
  pm.composing = true;
  mock.timers.tick(WORD_MS);
  assert.equal(made, 3);
  end();
  pm.dom.dispatchEvent(new Event("compositionend"));
  await turn();
  mock.timers.tick(20);
  assert.equal(made, 4);
});

test("the links are drawn again in a turn of their own, once for all of a turn's changes, and never inside the change", async () => {
  const view = new LinkView(map("Mira Vell"), (id) => id);
  const shown = new ShownLinks(view);
  let drawn = 0;
  shown.subscribe(() => drawn++);
  const stop = shown.follow(editor());
  await turn();
  assert.equal(drawn, 0, "nothing changed yet");
  assert.equal(shown.resolve(A)?.title, "Mira Vell");
  view.made(B, PAGE, null);
  view.setLinks(map("Mira the Elder"));
  assert.equal(drawn, 0, "whoever changed a link may be reading the page or applying a step");
  assert.equal(shown.resolve(A)?.title, "Mira Vell", "and until then a link shows what it showed");
  await turn();
  assert.equal(drawn, 1);
  assert.equal(shown.resolve(A)?.title, "Mira the Elder");
  view.setLinks(map("Mira"));
  stop();
  await turn();
  assert.equal(drawn, 1, "an editor that is gone draws nothing");
});

test("while a word is put together no link is drawn again and each shows what it showed, a new one its target, until the word is done", async () => {
  const view = new LinkView(map("Mira Vell"), (id) => id);
  const shown = new ShownLinks(view);
  const pm = editor();
  let drawn = 0;
  shown.subscribe(() => drawn++);
  shown.follow(pm);
  shown.resolve(A);
  mock.timers.enable({ apis: ["setTimeout"] });
  pm.composing = true;
  view.setLinks(map("Mira the Elder"));
  view.made(B, PAGE, { pageId: PAGE, title: "Bree", type: "place", status: null });
  await turn();
  mock.timers.tick(WORD_MS * 3);
  assert.equal(drawn, 0);
  assert.equal(shown.resolve(A)?.title, "Mira Vell");
  assert.equal(shown.resolve(B)?.title, "Bree");
  pm.composing = false;
  mock.timers.tick(WORD_MS);
  assert.equal(drawn, 1);
  assert.equal(shown.resolve(A)?.title, "Mira the Elder");
});

test("a link that changed before its editor showed, or while its plugins were set up anew, is drawn again", async () => {
  const view = new LinkView(map("Mira Vell"), (id) => id);
  const shown = new ShownLinks(view);
  let drawn = 0;
  shown.subscribe(() => drawn++);
  shown.resolve(A);
  view.setLinks(map("Mira the Elder"));
  shown.follow(editor())();
  shown.follow(editor());
  await turn();
  assert.equal(drawn, 1);
  assert.equal(shown.resolve(A)?.title, "Mira the Elder");
});
