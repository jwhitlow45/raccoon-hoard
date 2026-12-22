import assert from "node:assert/strict";
import { test } from "node:test";
import { documentSentences, renameHandles, sharedWithKept, type LinkRow } from "./links.ts";

/**
 * Which source of a DM's document owns a handle (docs/design/m4-audiences.md,
 * section 5.9, M4C2-SEC-01): the public body's before any secret's, of two
 * secrets the wider's, and a kept secret's handle that a sent secret shares
 * renewed.
 */

const PARTY = "1:999:";
const BREE = "2:998:b";

const mention = (link: string) => ({ type: "paragraph", content: [{ type: "text", text: "See " }, { type: "pageMention", attrs: { link, text: "Saltmere" } }, { type: "text", text: "." }] });
const doc = (...content: unknown[]) => ({ type: "doc", content });
const H = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

test("a handle two secrets hold is the wider's, whatever their order in the document, and the public body's before either", () => {
  const sources = [
    { secret: "bree", doc: doc(mention(H)), rank: BREE },
    { secret: "party", doc: doc(mention(H)), rank: PARTY },
  ];
  assert.deepEqual(
    documentSentences(sources).map((l) => [l.handle, l.secret]),
    [[H, "party"]],
  );
  assert.deepEqual(
    documentSentences([...sources, { secret: null, doc: doc(mention(H)) }]).map((l) => [l.handle, l.secret]),
    [[H, null]],
  );
  // With no rank given, a secret is the DMs' alone, and of one rank the first in the document owns it.
  assert.deepEqual(
    documentSentences([
      { secret: "first", doc: doc(mention(H)) },
      { secret: "second", doc: doc(mention(H)) },
    ]).map((l) => l.secret),
    ["first"],
  );
});

test("a kept secret's handle a sent secret holds too is renewed, and one the public body holds, one with no body row, and one no sent secret holds stay", () => {
  const row = (id: string, part = "body"): LinkRow => ({ id, part, secret: null, value: null, detachedAt: null, sentenceBytes: 0, label: "Saltmere", labelBytes: 8, marksBytes: 0 });
  const OPEN = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const FIELD = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  let n = 0;
  const shared = sharedWithKept(
    [
      { secret: null, doc: doc(mention(OPEN)), kept: false },
      { secret: "sent", doc: doc(mention(H), mention(OPEN), mention(FIELD)), kept: false },
      { secret: "kept", doc: doc(mention(H), mention(OPEN), mention(FIELD), mention(OTHER), mention(H)), kept: true },
    ],
    [row(H), row(OPEN), row(FIELD, "location"), row(OTHER)],
    () => `fresh-${++n}`,
  );
  assert.deepEqual([...shared], [["kept", new Map([[H, "fresh-1"]])]]);
  const renamed = renameHandles(doc(mention(H), mention(OTHER), mention(H)), new Map([[H, "fresh-1"]])) as { content: Array<{ content: Array<{ attrs?: { link: string } }> }> };
  assert.deepEqual(
    renamed.content.map((p) => p.content[1]!.attrs!.link),
    ["fresh-1", OTHER, "fresh-1"],
    "every place the kept secret holds it takes the one new handle",
  );
});
