import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { initialPage, nextToSend, reducePage, requestOf, TITLE, unsentProperties, type PageState } from "./pageState.ts";
import { PAGE_WORDS, pageRefusal } from "./pageWords.ts";

/*
 * A title written while the screen showed an alias is the real name, and
 * one written while it showed none the page's own title, so each write
 * says which the screen saw and the server refuses one whose screen saw
 * otherwise than the page holds now, `409 alias_changed` (B3-FABLE-17).
 * The screen reads the page again and keeps the DM's title, with words,
 * for them to send again, and a device copy carries what its screen saw.
 */

const PAGE = { id: "22222222-2222-4222-8222-222222222222", type: "person", title: "Mira Vell", audience: "dms", fields: {}, body: null, bodyRev: 0, links: {}, updatedAt: "", canEdit: true, trashed: false } as unknown as Page;

function read(alias: string | null): PageState {
  const page = { ...PAGE, values: { alias, fields: {}, parts: alias === null ? [] : [{ part: "title", audience: "dms", readers: [] }], linkedFrom: 0 } } as Page;
  const state = reducePage(initialPage({ role: "dm", archived: false }), { type: "sending", id: 1 });
  return reducePage(state, { type: "answer", id: 1, outcome: { page } });
}

function opened(alias: string | null): PageState {
  const state = reducePage(read(alias), { type: "type", key: TITLE, value: "Mira the Elder" });
  return reducePage(state, { type: "submit", key: TITLE });
}

test("a title write says whether the screen showed an alias, and a device copy of it keeps what it saw", () => {
  for (const alias of [null, "The Harbormaster"]) {
    const state = opened(alias);
    const op = nextToSend(state);
    assert.ok(op !== null);
    const request = requestOf(state, op);
    const saw = alias === null ? {} : { sawAlias: true };
    assert.deepEqual(request?.kind === "write" ? request.body : null, { title: "Mira the Elder", ...saw });
    assert.deepEqual(unsentProperties(state), { title: "Mira the Elder", ...saw });
  }
});

test("a device copy's title goes with what its own screen saw, never what this screen shows, so one that says nothing saw no alias", () => {
  for (const input of [{ title: "Mira the Elder" }, { title: "Mira the Elder", sawAlias: true }]) {
    let state = read("The Harbormaster");
    // As replayProperties() sends a copy's properties again.
    state = reducePage(state, { type: "sendProps", input, ask: 1 });
    const op = nextToSend(state);
    assert.ok(op?.kind === "props");
    const request = requestOf(state, op);
    assert.deepEqual(request?.kind === "write" ? request.body : null, input);
  }
});

test("a title refused as alias_changed keeps the DM's title with words, and the screen reads the page again", () => {
  let state = opened(null);
  const op = nextToSend(state)!;
  state = reducePage(state, { type: "sending", id: op.id });
  state = reducePage(state, { type: "answer", id: op.id, outcome: { error: new ApiError(409, "alias_changed", null) } });
  assert.equal(pageRefusal(new ApiError(409, "alias_changed", null), { change: true }), PAGE_WORDS.aliasChanged);
  assert.deepEqual([state.drafts[TITLE]?.state, state.drafts[TITLE]?.error], ["refused", PAGE_WORDS.aliasChanged]);
  assert.ok(state.queue.some((o) => o.kind === "read"), "the screen reads the page again");
  assert.ok(!state.queue.some((o) => o.kind === "set"), "and sends nothing again by itself");
});
