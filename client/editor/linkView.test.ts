import assert from "node:assert/strict";
import { test } from "node:test";
import type { LinkMap } from "#shared/pages.ts";
import { LinkView, mentionText } from "./linkView.ts";

/*
 * What the editor knows of a page's links (docs/design/m3-pages.md,
 * section 5.7, OPUS-24): a body link resolves by the map's `body` entries
 * alone, a link made here shows its target until the map has it, and each
 * save names the targets of exactly the made links the body holds that the
 * map does not know.
 */

const A = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
const B = "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
const C = "c1d2e3f4-a5b6-4c7d-9e8f-0a1b2c3d4e5f";
const PAGE = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const body = (...handles: string[]) => ({ type: "doc", content: [{ type: "paragraph", content: handles.map((link) => ({ type: "pageMention", attrs: { link, text: "x" } })) }] });
const target = { pageId: PAGE, title: "Mira Vell", type: "person" as const, status: "dead", cover: null };

test("a body link resolves by the map's body entries alone, so a field's handle in the body reads as text", () => {
  const map: LinkMap = { [A]: { ...target, part: "body" }, [B]: { ...target, part: "location" } };
  const view = new LinkView(map, (id) => `/c/x/pages/${id}`);
  assert.equal(view.resolve(A)?.title, "Mira Vell");
  assert.equal(view.resolve(B), null);
  assert.equal(view.resolve(C), null);
  assert.equal(view.resolve("__proto__"), null);
});

test("a link made here shows at once, goes in newLinks while the body holds it and the map does not, and a refused one goes", () => {
  const view = new LinkView({}, (id) => id);
  let heard = 0;
  view.subscribe(() => heard++);
  view.made(A, PAGE.toUpperCase(), target);
  view.made(B, PAGE, null);
  assert.equal(view.resolve(A)?.title, "Mira Vell");
  assert.equal(view.resolve(B), null, "a pasted link shows as text until a save's map names it");
  assert.equal(view.pageOf(B), PAGE, "but a copy of it still names its page");
  assert.deepEqual(view.newLinks(body(A, B, C)), { [A]: PAGE, [B]: PAGE });
  assert.deepEqual(view.newLinks(body(B)), { [B]: PAGE }, "only what the body holds");
  view.setLinks({ [A]: { ...target, title: "Mira Vell the Elder", part: "body" } });
  assert.equal(view.resolve(A)?.title, "Mira Vell the Elder", "the map's current title");
  assert.deepEqual(view.newLinks(body(A, B)), { [B]: PAGE }, "the map knows A now");
  view.forget([B]);
  assert.deepEqual(view.newLinks(body(B)), {});
  assert.ok(heard >= 4);
});

test("a stored save retires the links it made, so a map that leaves a target out shows the link as text, and a link made since stays (M3E-ASTRA-01)", () => {
  const view = new LinkView({}, (id) => id);
  view.made(A, PAGE, target);
  const sent = view.newLinks(body(A));
  view.made(B, PAGE, target);
  // The save that made A is stored, and its target went to the trash before its map was read.
  view.acknowledged(sent, {});
  assert.equal(view.resolve(A), null, "the map, not the menu's answer, says what A shows");
  assert.equal(view.pageOf(A), null, "and a copy of it names no page");
  assert.equal(view.resolve(B)?.title, "Mira Vell", "B was made after that save began");
  assert.deepEqual(view.newLinks(body(A, B)), { [B]: PAGE });
  // A map that names the target shows it.
  view.acknowledged({ [B]: PAGE }, { [B]: { ...target, title: "Mira Vell the Elder", part: "body" } });
  assert.equal(view.resolve(B)?.title, "Mira Vell the Elder");
});

test("a mention's text is one line of at most 200 code points", () => {
  assert.equal(mentionText("  Mira\n\tVell  "), "Mira Vell");
  assert.equal([...(mentionText("😀".repeat(250)) ?? "")].length, 200);
  assert.equal(mentionText(" \u0007 "), null);
});
