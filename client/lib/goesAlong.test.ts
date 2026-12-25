import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page, PageAudience, TrueValuePart } from "#shared/pages.ts";
import type { AudienceInput } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { idsOf } from "./audienceIds.ts";
import { alongBody, alongKnown, alongOf, itemKey, type Own } from "./goesAlong.ts";
import { Sharing } from "./sharing.ts";

/**
 * What a share of a page says of the items that go out with it
 * (docs/design/m4-audiences.md, D-261225-17): what the picker showed of
 * them, but for what this screen did itself since, so the server can
 * refuse one that would show players what another DM changed meanwhile.
 */

type Holds = Pick<Page, "secrets" | "values">;
const bree = { id: "b", displayName: "Bree" };
const corin = { id: "c", displayName: "Corin" };
const party: PageAudience = { kind: "party", readers: [] };
const dms: PageAudience = { kind: "dms", readers: [] };
const secret = (id: string, kind: "dms" | "party" | "chosen", readers: Array<typeof bree> = []): Page["secrets"][number] => ({ id, audience: kind, readers }) as Page["secrets"][number];
const part = (name: string, valueAt: string, kind: "dms" | "party" | "chosen", readers: Array<typeof bree> = []): TrueValuePart => ({ part: name, audience: kind, readers, valueAt }) as TrueValuePart;
const holds = (secrets: Page["secrets"], ...parts: TrueValuePart[]): Holds => ({ secrets, values: { alias: null, parts } }) as unknown as Holds;

/** What this screen did: values written and names unaliased by their time, and whom each item was given to. */
function screen() {
  const [wrote, unaliased, gave] = [new Set<string>(), new Set<string>(), new Map<string, string>()];
  const own: Own = { wrote: (name, valueAt) => wrote.has(`${name} ${valueAt}`), unaliased: (valueAt) => unaliased.has(valueAt), gave: (item, audience) => gave.get(itemKey(item)) === JSON.stringify(audience) };
  return { own, wrote, unaliased, give: (key: string, audience: PageAudience) => void gave.set(key, JSON.stringify(idsOf(audience))) };
}

test("a share names every item more than the DMs are set to read, and the real name whoever reads it", () => {
  const page = holds([secret("s1", "party"), secret("s2", "dms"), secret("s3", "chosen", [corin, bree])], part("title", "1.000000", "dms"), part("status", "2.000000", "chosen", [bree]), part("class", "3.000000", "dms"));
  assert.deepEqual(alongBody(alongOf(page)), [
    { item: { kind: "secret", id: "s1" }, from: { kind: "party", readers: [] } },
    { item: { kind: "secret", id: "s3" }, from: { kind: "chosen", readers: ["b", "c"] } },
    { item: { kind: "title" }, from: { kind: "dms", readers: [] }, valueAt: "1.000000" },
    { item: { kind: "field", key: "status" }, from: { kind: "chosen", readers: ["b"] }, valueAt: "2.000000" },
  ]);
});

test("what another DM changed since the picker's drawing stays as it was drawn, and what this screen did is known", () => {
  const shown = alongOf(holds([secret("s1", "chosen", [bree])], part("title", "1.000000", "dms"), part("status", "2.000000", "party")));
  const now = holds([secret("s1", "party"), secret("s2", "party")], part("title", "1.000000", "dms"), part("status", "5.000000", "party"));
  const { own, wrote, give } = screen();
  const said = () => alongBody(alongKnown(shown, alongOf(now), own)).map((a) => [itemKey(a.item), a.from.kind, a.valueAt ?? null]);
  assert.deepEqual(said(), [["secret/s1", "chosen", null], ["title", "dms", "1.000000"], ["field/status", "party", "2.000000"]], "the new secret is not named, so the server refuses it");
  wrote.add("status 5.000000");
  give("secret/s1", party);
  give("secret/s2", party);
  assert.deepEqual(said(), [["secret/s1", "party", null], ["secret/s2", "party", null], ["title", "dms", "1.000000"], ["field/status", "party", "5.000000"]]);
});

test("what is gone or hidden since goes to nobody and is no news, but for a real name whose alias another DM took away", () => {
  const shown = alongOf(holds([secret("s1", "party"), secret("s2", "party")], part("title", "1.000000", "dms"), part("status", "2.000000", "party")));
  const { own, unaliased } = screen();
  const said = (page: Holds) => alongBody(alongKnown(shown, alongOf(page), own)).map((a) => itemKey(a.item));
  assert.deepEqual(said(holds([secret("s2", "dms")], part("title", "1.000000", "dms"))), ["title"]);
  assert.deepEqual(said(holds([])), ["title"], "the page's title is the real name now, so the server is asked about it");
  unaliased.add("1.000000");
  assert.deepEqual(said(holds([])), []);
});

/** A page's sharing over a screen whose page changes, and the body of each change. */
function share(first: Holds, refuse = false) {
  const sent: AudienceInput[] = [];
  let [page, audience, before] = [first, dms, (): void => undefined];
  const did = screen();
  const sharing = new Sharing({
    transport: {
      change: async (body) => {
        sent.push(body);
        if (refuse) throw new ApiError(409, "audience_changed", null, { error: "audience_changed" });
        return { kind: body.audience, readers: [] };
      },
      history: () => Promise.resolve({ changes: [], trimmed: false }),
      members: () => Promise.resolve([]),
    },
    audience: () => audience,
    title: () => "Ledger",
    holds: () => page,
    own: did.own,
    changed: (next) => void (audience = next),
    moved: () => undefined,
    stands: () => true,
    signedOut: () => undefined,
    settle: { stored: () => Promise.resolve(before()).then(() => true), words: "unsaved" },
  });
  return { sharing, sent, did, reads: (next: Holds) => void (page = next), whileSaving: (then: () => void) => void (before = then), named: () => sent.at(-1)?.along?.map((a) => `${itemKey(a.item)} ${a.from.kind} ${a.valueAt ?? ""}`.trim()) };
}

test("a share of the page says what its screen showed, with the DM's own write it waited for, and a hide says nothing of it", async () => {
  const h = share(holds([], part("status", "1.000000", "party")));
  h.whileSaving(() => {
    h.did.wrote.add("status 2.000000");
    h.reads(holds([], part("status", "2.000000", "party")));
  });
  assert.equal(await h.sharing.share({ kind: "party", readers: [] }), true);
  assert.deepEqual(h.named(), ["field/status party 2.000000"]);
  h.whileSaving(() => undefined);
  assert.equal(await h.sharing.share({ kind: "dms", readers: [] }), true);
  assert.equal(h.sent.at(-1)?.along, undefined, "hiding always goes through");
  // Another DM's value came between the picker's drawing and the press.
  h.whileSaving(() => h.reads(holds([], part("status", "3.000000", "party"))));
  assert.equal(await h.sharing.share({ kind: "party", readers: [] }), true);
  assert.deepEqual(h.named(), ["field/status party 2.000000"], "the one the DM saw, which the server compares");
});

test("Undo of a page's hide brings back what went out before it, with what this screen set since, and goes once another DM changed that", async () => {
  const h = share(holds([secret("s1", "party")]));
  await h.sharing.share({ kind: "party", readers: [] });
  await h.sharing.share({ kind: "dms", readers: [] });
  h.did.give("secret/s2", party);
  h.reads(holds([secret("s1", "party"), secret("s2", "party")]));
  h.sharing.shows();
  assert.equal(h.sharing.snapshot().notice?.words, "Hidden from the party.");
  h.reads(holds([secret("s2", "party")]));
  h.sharing.shows();
  assert.notEqual(h.sharing.snapshot().notice, null, "a secret this DM or another deleted goes to nobody");
  await h.sharing.undo();
  assert.deepEqual(h.named(), ["secret/s2 party"]);
  await h.sharing.share({ kind: "dms", readers: [] });
  h.reads(holds([secret("s2", "party"), secret("s3", "party")]));
  h.sharing.shows();
  assert.equal(h.sharing.snapshot().notice, null, "another DM shared a secret, which Undo would show");
});

test("the picker's guard takes no press for a value this screen wrote, and does for another DM's (MEMBERS-FIRST-OPUS-15)", () => {
  const h = share(holds([]));
  const shows = (page: Holds) => ({ valueAt: null, along: alongOf(page) });
  const [was, now] = [shows(holds([], part("status", "1.000000", "party"))), shows(holds([], part("status", "2.000000", "party")))];
  assert.equal(h.sharing.news(was, now), true);
  h.did.wrote.add("status 2.000000");
  assert.equal(h.sharing.news(was, now), false);
});
