import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import type { SaveRequest } from "./autosave.ts";
import { dmReadOf, PageStore } from "./pageStore.ts";
import { saveFailure } from "./saveOutcome.ts";
import { SecretDeletes } from "./secretDeletes.ts";

/*
 * What the page's store tells the editor's deletions
 * (docs/design/m4-audiences.md, section 5.9, client/lib/secretDeletes.ts):
 * the stored secrets only from a read made for a DM with no preview
 * (M4C2-SEC-07), and no save behind one whose refusal leaves open whether
 * it was stored (B2-FABLE-13).
 */

const PAGE = "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b";
const [X, Y] = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
const secret = (id: string) => ({ id, at: 0, body: { type: "doc" as const, content: [{ type: "paragraph" }] }, updatedAt: "" });
const page = (over: Partial<Page>): Page => ({ id: PAGE, type: "place", title: "Saltmere", audience: { kind: "dms", readers: [] }, fields: {}, body: { type: "doc", content: [{ type: "paragraph" }] }, bodyRev: 3, links: {}, updatedAt: "", canEdit: true, trashed: false, trash: null, images: [], cover: null, secrets: [secret(X), secret(Y)], ...over });

test("only a read made for a DM with no preview, at a revision, tells the stored secrets, so a previewed read leaves the set as it was (M4C2-SEC-07)", () => {
  assert.deepEqual(dmReadOf(page({}), false), { rev: 3, ids: [X, Y] });
  // As a Player previewed reads it, the DMs' secret left out: a DM's tab sends the header, and nothing is told.
  assert.equal(dmReadOf(page({ audience: { kind: "dms" }, secrets: [secret(Y)] }), true), null);
  assert.equal(dmReadOf(page({}), true), null, "the header went, whatever the answer holds");
  assert.equal(dmReadOf(page({ audience: { kind: "party" } }), false), null, "an answer not made for a DM");
  assert.equal(dmReadOf(page({ bodyRev: null }), false), null, "no revision, as a page this account does not write");
  const deletes = new SecretDeletes();
  deletes.start({ rev: 3, ids: [X, Y] }, { type: "doc", content: [] });
  deletes.add(X);
  const previewed = dmReadOf(page({ bodyRev: 4, secrets: [secret(Y)] }), true);
  if (previewed !== null) deletes.read(previewed);
  assert.deepEqual(deletes.stored(), { rev: 3, ids: [X, Y] });
  assert.deepEqual(deletes.deleted({ type: "doc", content: [] }), [X]);
});

function store(saveBody: (req: SaveRequest) => Promise<unknown>): PageStore {
  return new PageStore(
    { role: "dm", archived: false },
    {
      transport: { read: () => Promise.resolve(page({})), write: () => Promise.reject(new Error("not asked")), retype: () => Promise.reject(new Error("not asked")), saveBody },
      generation: () => 0,
      schedule: () => () => undefined,
      signedOut: () => undefined,
      retry: () => undefined,
    },
  );
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("the store keeps the newest DM read it heard and tells each to the editor, never an older one", () => {
  const made = store(() => Promise.reject(new Error("not asked")));
  const heard: number[] = [];
  const stop = made.onDmRead((read) => heard.push(read.rev));
  made.heardDmRead({ rev: 4, ids: [X] });
  made.heardDmRead({ rev: 2, ids: [Y] });
  assert.deepEqual(made.dmRead(), { rev: 4, ids: [X] });
  stop();
  made.heardDmRead({ rev: 5, ids: [] });
  assert.deepEqual(heard, [4]);
});

const save = (saveId: string, baseRev: number): SaveRequest => ({ baseRev, saveId, doc: { type: "doc", content: [{ type: "paragraph" }] }, newLinks: {} });

test("a closing page's save behind one refused before the route's revision check is held unsent, and one behind a refusal past it goes from that save's revision (B2-FABLE-13)", async () => {
  for (const [code, status, goes] of [
    ["session_changed", 409, false],
    ["previewing", 400, false],
    ["page_space", 409, true],
    ["secret_limit", 409, true],
    ["link_refused", 400, true],
  ] as const) {
    const sent: string[] = [];
    const made = store((req) => {
      sent.push(req.saveId);
      return req.saveId === "a" ? Promise.reject(new ApiError(status, code, null, code === "link_refused" ? { links: [] } : {})) : Promise.resolve({ bodyRev: 2 });
    });
    await tick();
    const out = save("a", 1);
    const first = made.saveBody(out);
    const behind = made.saveBody(save("b", 1), undefined, out);
    await first.catch(() => undefined);
    const answer = await behind.then(
      () => "stored",
      (err: unknown) => (err instanceof ApiError ? err.code : "no answer"),
    );
    assert.deepEqual(sent, goes ? ["a", "b"] : ["a"], code);
    assert.equal(answer, goes ? "stored" : "network", `${code}: the editor hears no answer for it, and its edits stay in the copy`);
  }
});

test("an editor mounted twice on one store hears each send once, so a save refused by the trash on its only try leaves nothing possible (M4C2-ASTRA-11)", async () => {
  const sent: string[] = [];
  const made = store((req) => {
    sent.push(req.saveId);
    return Promise.reject(new ApiError(409, "page_in_trash", null, {}));
  });
  await tick();
  const deletes = new SecretDeletes();
  deletes.start({ rev: 1, ids: [X] }, { type: "doc", content: [] });
  // The editor mounts, an archive change unmounts it, and it mounts again on the same store and the same deletions.
  deletes.follow(made);
  deletes.follow(made);
  const req = { ...save("a", 1), doc: { type: "doc" as const, content: [{ type: "secret", attrs: { id: Y }, content: [{ type: "paragraph" }] }] } };
  deletes.sent(req);
  const outcome = await made.saveBody(req).then(
    () => null,
    (err: unknown) => saveFailure(err),
  );
  assert.deepEqual(sent, ["a"], "one try went");
  assert.ok(outcome !== null);
  deletes.answered("a", outcome);
  assert.equal(deletes.possible("a"), false, "answered on its only try, it was never stored");
  assert.equal(deletes.waiting(), null, "so the next editor sends nothing again");
  deletes.add(Y);
  assert.deepEqual(deletes.kept(), [], "and Y, which only it carried, is nothing to name");
});
