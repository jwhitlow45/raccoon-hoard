import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { BODY_FRAGMENT, buildDocument } from "../pages/secrets.ts";
import { convertPart } from "./bounds.ts";
import { linesOf } from "./gone.ts";

/** The lines a copy's edit took (docs/design/m5-coediting.md, Appendix L step 5, D-261225-49), in a document no walk checked. */

const line = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

test("answers no line for words whose block stands past its parent's in the JSON, and never throws", () => {
  const room = buildDocument({ type: "doc", content: [{ type: "blockquote", content: [line("one"), line("two")] }, line("end")] } as BodyJson, 2 ** 28 + 1);
  const quote = room.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement;
  // An empty text before the quote's lines, which the walk keeps out of a room: the JSON counts one child fewer.
  quote.insert(0, [new Y.XmlText()]);
  const json = convertPart({ ydoc: room, fragment: room.getXmlFragment(BODY_FRAGMENT) }, null)!.json;
  const wordsOf = (block: Y.XmlElement) => {
    const item = (block.get(0) as Y.XmlText)._start!;
    return Object.assign(Y.createDeleteSet(), { clients: new Map([[item.id.client, [{ clock: item.id.clock, len: item.length }]]]) });
  };
  assert.deepEqual(linesOf(room, json, wordsOf(quote.get(2) as Y.XmlElement)), [], "the quote's last line");
  assert.deepEqual(linesOf(room, json, wordsOf(room.getXmlFragment(BODY_FRAGMENT).get(1) as Y.XmlElement)), [line("end")]);
  room.destroy();
});
