import assert from "node:assert/strict";
import { test } from "node:test";
import type { Queryable } from "../auth/tx.ts";
import { documentSentences, refusedTargets, renameHandles, sharedWithKept, type LinkPlan, type LinkRow } from "./links.ts";

/**
 * Which source of a DM's document owns a handle (docs/design/m4-audiences.md,
 * section 5.9, M4C2-SEC-01, and the As built of milestone 4c's commit 4's
 * review fixes): the public body's before any secret's, else the one secret
 * that holds it, whatever its audience, and a kept secret's handle that
 * another secret shares renewed.
 */

const mention = (link: string) => ({ type: "paragraph", content: [{ type: "text", text: "See " }, { type: "pageMention", attrs: { link, text: "Saltmere" } }, { type: "text", text: "." }] });
const doc = (...content: unknown[]) => ({ type: "doc", content });
const H = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

test("a handle a secret holds is that secret's, the public body's before it wherever the secret stands, and of two stored secrets the first's", () => {
  assert.deepEqual(
    documentSentences([
      { secret: "bree", doc: doc(mention(H)) },
      { secret: "party", doc: doc(mention(OTHER)) },
    ]).map((l) => [l.handle, l.secret]),
    [
      [H, "bree"],
      [OTHER, "party"],
    ],
  );
  assert.deepEqual(
    documentSentences([
      { secret: "bree", doc: doc(mention(H)) },
      { secret: null, doc: doc(mention(H)) },
    ]).map((l) => [l.handle, l.secret]),
    [[H, null]],
  );
  // Two kept secrets a save before the rule against it stored under one handle: the first in the document owns it,
  // since no audience decides.
  assert.deepEqual(
    documentSentences([
      { secret: "first", doc: doc(mention(H)) },
      { secret: "second", doc: doc(mention(H)) },
    ]).map((l) => l.secret),
    ["first"],
  );
});

test("a kept secret's handle another secret holds is renewed, one the public body holds too and a dead one included, while a sent secret and the first kept holder keep theirs (M4C4-ASTRA-10)", () => {
  const OPEN = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const DEAD = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const OLD = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const ALONE = "abababab-abab-4bab-8bab-abababababab";
  const link = (handle: string) => ({ type: "paragraph", content: [{ type: "text", text: "here", marks: [{ type: "pageLink", attrs: { link: handle } }] }] });
  let n = 0;
  const shared = sharedWithKept(
    [
      { secret: null, doc: doc(mention(OPEN)), kept: false },
      { secret: "first", doc: doc(mention(OLD), mention(ALONE)), kept: true },
      { secret: "sent", doc: doc(mention(H), mention(OPEN), link(DEAD)), kept: false },
      { secret: "kept", doc: doc(mention(H), mention(OPEN), link(DEAD), mention(OTHER), mention(H), mention(OLD)), kept: true },
    ],
    () => `fresh-${++n}`,
  );
  assert.deepEqual(
    [...shared],
    [
      [
        "kept",
        new Map([
          [H, "fresh-1"],
          [OPEN, "fresh-2"],
          [DEAD, "fresh-3"],
          [OLD, "fresh-4"],
        ]),
      ],
    ],
    "the public body's handle, a dead page link's and a handle a kept secret before it holds, each once, and never a handle it alone holds",
  );
  const renamed = renameHandles(doc(mention(H), mention(OTHER), mention(H)), new Map([[H, "fresh-1"]])) as { content: Array<{ content: Array<{ attrs?: { link: string } }> }> };
  assert.deepEqual(
    renamed.content.map((p) => p.content[1]!.attrs!.link),
    ["fresh-1", OTHER, "fresh-1"],
    "every place the kept secret holds it takes the one new handle",
  );
});

test("a save's refused targets are the new links' whose page the writer cannot read, never a kept secret's renewed handle, whose row copies its old row's target (B4-FABLE-21)", async () => {
  const HIDDEN = "11111111-1111-4111-8111-111111111111";
  const READ = "22222222-2222-4222-8222-222222222222";
  const [NEW, RENEWED, LIVE, DEAD] = ["33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444", "55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666"];
  const row = (handle: string, target: string | null) => ({ handle, sentence: { sentence: "", at: 0, len: 0 }, marks: [], secret: null, label: null, target });
  const asked: string[][] = [];
  // The pages the writer reads, as the policies would answer the query: READ alone.
  const tx = {
    query: async (_text: string, values: unknown[]) => {
      const targets = values[1] as string[];
      asked.push(targets);
      return { rows: targets.filter((t) => t === READ).map((id) => ({ id })), rowCount: 1 };
    },
  } as unknown as Queryable;
  const plan = (...insert: LinkPlan["insert"]): LinkPlan => ({ keep: [], reattach: [], insert, detach: [], bytes: 0, removed: [], move: [] });
  const renewed = new Map<string, string | null>([
    [RENEWED, HIDDEN],
    [DEAD, null],
  ]);
  assert.deepEqual(await refusedTargets(tx, "campaign", plan(row(NEW, HIDDEN), row(RENEWED, HIDDEN), row(LIVE, READ), row(DEAD, null)), renewed), [NEW], "a new link to a page the writer cannot read, and only that");
  assert.deepEqual(asked, [[HIDDEN, READ]]);
  assert.deepEqual(await refusedTargets(tx, "campaign", plan(row(RENEWED, HIDDEN), row(DEAD, null)), renewed), [], "renewed handles alone read nothing");
  assert.equal(asked.length, 1);
  assert.deepEqual(await refusedTargets(tx, "campaign", plan(row(NEW, HIDDEN), row(RENEWED, HIDDEN))), [NEW, RENEWED], "with no renewal named, every insert is a new link");
});
