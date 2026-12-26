import assert from "node:assert/strict";
import { test } from "node:test";
import { BODY_MAX_BYTES } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { ApiError } from "../lib/api.ts";
import type { SaveRequest } from "../lib/autosave.ts";
import { SecretDeletes } from "../lib/secretDeletes.ts";
import { Server } from "../lib/secretDeletesTesting.ts";
import { mentionsOf, refusedHandles } from "./content.ts";
import { LinkView } from "./linkView.ts";
import { PageSession } from "./session.ts";

/*
 * What a page's session says as it closes (docs/design/m3-pages.md,
 * section 5.5): whether the editor's text was stored, which only a save
 * that carried that text can say (M3C-ASTRA-09), and the revision text
 * kept from it builds on, answers after the close counted (M3C-OPUS-12).
 * The browser's connection and visibility are stood in for, since the
 * session listens to both.
 */

const quiet = () => undefined;
Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
Object.assign(globalThis, { addEventListener: quiet, removeEventListener: quiet, document: { visibilityState: "visible", addEventListener: quiet, removeEventListener: quiet } });

const body = (text: string) => editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

/** A session whose saves wait until the test answers each, in the order sent. */
function session(rev: number) {
  const sent: Array<{ req: SaveRequest; after: SaveRequest | null; answer: (value: unknown) => void; fail: (err: unknown) => void }> = [];
  const made = new PageSession({
    rev,
    doc: body("A"),
    signedIn: () => true,
    signedOut: quiet,
    send: (req, _signal, after) => new Promise((answer, fail) => sent.push({ req, after, answer, fail })),
  });
  return { made, sent };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a link_refused naming a mention holds the save, sending nothing more until the writer removes it, while one naming page links alone turns them into text and saves again (D-261206-46)", async () => {
  const H = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const P = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const held = editorSchema.nodeFromJSON({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "pageMention", attrs: { link: H, text: "Mira" } }, { type: "text", text: " at " }, { type: "text", text: "the docks", marks: [{ type: "pageLink", attrs: { link: P } }] }] }],
  });
  assert.deepEqual([...mentionsOf(held, [H, P, "cccccccc-cccc-4ccc-8ccc-cccccccccccc"])], [H], "only a mention holds the save");
  assert.deepEqual(refusedHandles({ links: [H, 5, P] }), [H, P]);
  assert.deepEqual(refusedHandles({}), []);
  for (const mention of [true, false]) {
    const sent: Array<{ req: SaveRequest; fail: (err: unknown) => void; answer: (value: unknown) => void }> = [];
    const asked: string[][] = [];
    const made = new PageSession({
      rev: 1,
      doc: body("A"),
      signedIn: () => true,
      signedOut: quiet,
      send: (req) => new Promise((answer, fail) => sent.push({ req, answer, fail })),
      unlink: (handles) => {
        asked.push([...handles]);
        return mention ? null : body("the docks as text");
      },
    });
    made.edited(held);
    void made.finish();
    sent[0]!.fail(new ApiError(400, "link_refused", null, { links: mention ? [H] : [P] }));
    await settle();
    assert.deepEqual(asked, [mention ? [H] : [P]]);
    if (mention) {
      void made.finish();
      assert.equal(sent.length, 1, "nothing more goes while the mention stays");
      assert.deepEqual(made.view().halt, { kind: "refused", code: "link_refused", detail: { links: [H] } });
    } else {
      void made.finish();
      assert.equal(sent.length, 2, "the page link's text goes in the next save");
      assert.deepEqual(sent[1]!.req.doc, body("the docks as text").toJSON());
    }
  }
});

test("a refused page link turns into text once no word is being put together, and never after the editor gave the page up", async () => {
  const P = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  for (const ended of [false, true]) {
    const sent: Array<{ req: SaveRequest; fail: (err: unknown) => void }> = [];
    const waiting: Array<() => void> = [];
    let turned = 0;
    const made = new PageSession({
      rev: 1,
      doc: body("A"),
      signedIn: () => true,
      signedOut: quiet,
      send: (req) => new Promise((_answer, fail) => sent.push({ req, fail })),
      unlink: () => {
        turned++;
        return body("the docks as text");
      },
      onceComposed: (change) => waiting.push(change),
    });
    made.edited(body("B"));
    void made.finish();
    sent[0]!.fail(new ApiError(400, "link_refused", null, { links: [P] }));
    await settle();
    assert.equal(turned, 0, "the word goes on");
    assert.equal(waiting.length, 1);
    if (ended) made.end();
    waiting[0]!();
    assert.equal(turned, ended ? 0 : 1);
    if (ended) continue;
    void made.finish();
    assert.equal(sent.length, 2, "and the text goes in the next save");
    assert.deepEqual(sent[1]!.req.doc, body("the docks as text").toJSON());
  }
});

test("each last send reads the page first, so a letter the editor hadn't read goes with it, and before a waiting change of the app's own", async () => {
  const P = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  for (const last of ["close", "finish", "handOff"] as const) {
    const sent: Array<{ req: SaveRequest; fail: (err: unknown) => void }> = [];
    const steps: string[] = [];
    const made: PageSession = new PageSession({
      rev: 1,
      doc: body("A"),
      signedIn: () => true,
      signedOut: quiet,
      send: (req) => new Promise((_answer, fail) => sent.push({ req, fail })),
      unlink: () => {
        steps.push("link");
        return body("Bx as text");
      },
      onceComposed: () => undefined,
      readPage: () => {
        steps.push("read");
        made.edited(body("Bx"));
      },
    });
    if (last === "close") {
      made.edited(body("B"));
      void made.finish();
      sent[0]!.fail(new ApiError(400, "link_refused", null, { links: [P] }));
      await settle();
      steps.length = 0;
      sent.length = 0;
    }
    void made[last]();
    await settle();
    assert.deepEqual(steps.slice(0, 2), last === "close" ? ["read", "link"] : last === "finish" ? ["read"] : ["read", "read"], last);
    assert.deepEqual(sent.at(-1)!.req.doc, body(last === "close" ? "Bx as text" : "Bx").toJSON(), last);
    made.end();
    const asked = steps.length;
    void made.close();
    assert.equal(steps.length, asked, "a session that ended reads nothing");
  }
});

test("a refused page link whose word still goes on as the page closes turns into text first, and the closing save goes without it", async () => {
  const P = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const sent: Array<{ req: SaveRequest; answer: (value: unknown) => void; fail: (err: unknown) => void }> = [];
  const waiting: Array<() => void> = [];
  let turned = 0;
  const made = new PageSession({
    rev: 1,
    doc: body("A"),
    signedIn: () => true,
    signedOut: quiet,
    send: (req) => new Promise((answer, fail) => sent.push({ req, answer, fail })),
    unlink: () => {
      turned++;
      return body("the docks as text");
    },
    onceComposed: (change) => waiting.push(change),
  });
  made.edited(body("B"));
  void made.finish();
  sent[0]!.fail(new ApiError(400, "link_refused", null, { links: [P] }));
  await settle();
  assert.deepEqual([turned, waiting.length], [0, 1], "the word goes on");
  const closing = made.close();
  assert.equal(turned, 1);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1]!.req.doc, body("the docks as text").toJSON());
  sent[1]!.answer({ bodyRev: 2, links: {} });
  assert.deepEqual(await closing, { kind: "saved", bodyRev: 2 });
  // The word's end comes all the same, and changes nothing more.
  waiting[0]!();
  assert.equal(turned, 1);
});

test("text kept from a closed editor builds on the highest revision its saves were stored as, one answered after the close included", async () => {
  const { made, sent } = session(1);
  made.edited(body("B"));
  void made.finish();
  assert.equal(sent.length, 1, "B goes at once");
  // Typed while B is out, so the close hands it over in one more save behind B.
  made.edited(body("C"));
  const closing = made.close();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.after, sent[0]!.req);
  sent[0]!.answer({ bodyRev: 2, links: {} });
  sent[1]!.fail(new Error("the network went"));
  assert.deepEqual(await closing, { kind: "temporary", why: "server", retryAfter: null }, "C was not stored");
  assert.equal(made.revision(), 1, "autosave ended before B was answered");
  assert.equal(made.storedRevision(), 2, "B, stored after the close, is what C builds on");
});

test("a close says the editor's text was stored only when the save answered carried it, never for an older save's answer", async () => {
  const { made, sent } = session(1);
  made.edited(body("B"));
  void made.finish();
  sent[0]!.answer({ bodyRev: 2, links: {} });
  await settle();
  assert.equal(made.settled(), true);
  // Past the size bound autosave stops, and the close sends nothing: the last save answered is B's.
  made.edited(body("x".repeat(BODY_MAX_BYTES)));
  assert.equal(made.view().halt?.kind, "too_big");
  const closing = made.close();
  assert.equal(sent.length, 1, "nothing more is sent");
  assert.equal(await closing, null, "B's answer says nothing of the text past the bound");
  // The save out carries the editor's text: its answer is the close's.
  const second = session(1);
  second.made.edited(body("B"));
  void second.made.finish();
  const stored = second.made.close();
  second.sent[0]!.answer({ bodyRev: 2, links: {} });
  assert.deepEqual(await stored, { kind: "saved", bodyRev: 2 });
});

const secretId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const withSecrets = (text: string, ids: readonly string[]) => editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }, ...ids.map((id) => ({ type: "secret", attrs: { id }, content: [{ type: "paragraph" }] }))] });

test("a close says the editor's text was stored when the save that carried it renewed a handle two of its secrets held, though the editor's document still holds it twice (M4C4-ASTRA-09, B4-FABLE-19)", async () => {
  const H = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const P = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const linked = (text: string) => ({ type: "paragraph", content: [{ type: "text", text, marks: [{ type: "pageLink", attrs: { link: H } }] }] });
  // A document no step met, as one a save before the rule stored: two secrets hold one handle.
  const shared = (tail: string) => editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "secret", attrs: { id: secretId(1) }, content: [linked("North")] }, { type: "secret", attrs: { id: secretId(2) }, content: [linked("South"), { type: "paragraph", content: [{ type: "text", text: tail }] }] }] });
  const view = new LinkView({ [H]: { pageId: P, title: "Saltmere", type: "place", status: null, cover: null, part: "body" } }, (id) => id);
  const sent: Array<{ req: SaveRequest; answer: (value: unknown) => void }> = [];
  const made = new PageSession({ rev: 1, doc: shared("a"), signedIn: () => true, signedOut: quiet, send: (req) => new Promise((answer) => sent.push({ req, answer })), newLinks: (d) => view.newLinks(d), links: view });
  made.edited(shared("b"));
  void made.finish();
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.values(sent[0]!.req.newLinks), [P], "the renewed handle's target goes with it");
  const closing = made.close();
  sent[0]!.answer({ bodyRev: 2, links: {} });
  assert.deepEqual(await closing, { kind: "saved", bodyRev: 2 }, "the save carried the editor's text, its handle renewed");
});

/** A session wired to the page's deletions as client/editor/PageEditor.tsx wires it (client/lib/secretDeletes.ts). */
function withDeletes(rev: number, doc: ProseMirrorNode, deletes: SecretDeletes, owes: () => boolean = () => deletes.owes(), resume?: { pending: SaveRequest; pendingDoc: ProseMirrorNode }) {
  const sent: Array<{ req: SaveRequest; after: SaveRequest | null; answer: (value: unknown) => void; fail: (err: unknown) => void }> = [];
  const made = new PageSession({
    rev,
    doc,
    signedIn: () => true,
    signedOut: quiet,
    // The page's store sends a save at once, and the last edits a close hands it behind the save out once that is answered.
    send: (req, _signal, after) =>
      new Promise((answer, fail) => {
        if (after === null) deletes.going(req);
        sent.push({ req, after, answer, fail });
      }),
    deleted: (json) => deletes.deleted(json),
    sent: (req) => deletes.sent(req),
    answered: (req, outcome) => deletes.answered(req.saveId, outcome),
    owes,
    ...(resume === undefined ? {} : { resume }),
  });
  return { made, sent };
}

test("the deletions hear each save the session sends and its answer, so a secret a stored save carried is named once the DM deletes it", async () => {
  const X = secretId(1);
  const deletes = new SecretDeletes();
  const read = withSecrets("A", []);
  deletes.start({ rev: 1, ids: [] }, read.toJSON());
  const { made, sent } = withDeletes(1, read, deletes);
  made.edited(withSecrets("A", [X]));
  void made.finish();
  assert.equal(sent.length, 1);
  sent[0]!.answer({ bodyRev: 2, links: {} });
  await settle();
  assert.deepEqual(deletes.stored(), { rev: 2, ids: [X] }, "the secret the stored save carried is stored");
  deletes.add(X);
  made.edited(withSecrets("A", []));
  void made.finish();
  assert.deepEqual(sent[1]?.req.deleted, [X]);
});

test("Keep my version names every deletion the conflict's IDs hold in one save, and closed before its answer, the session says saved once it is stored, nothing owed (M4C2-ASTRA-04)", async () => {
  // 51 stored secrets deleted, 50 sent in their place and deleted while that save was out, its answer lost after the
  // server stored it, then another device's save: the conflict names the 50 the server stores.
  const replacements = Array.from({ length: 50 }, (_, i) => secretId(100 + i));
  const deletes = new SecretDeletes();
  deletes.start({ rev: 1, ids: Array.from({ length: 51 }, (_, i) => secretId(i)) }, withSecrets("A", []).toJSON(), { deleted: Array.from({ length: 51 }, (_, i) => secretId(i)), pending: null });
  const earlier = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const out: SaveRequest = { baseRev: 1, saveId: earlier, doc: withSecrets("A", replacements).toJSON() as SaveRequest["doc"], newLinks: {}, deleted: Array.from({ length: 51 }, (_, i) => secretId(i)) };
  deletes.sent(out);
  deletes.going(out);
  for (const id of replacements) deletes.add(id);
  deletes.answered(earlier, { kind: "temporary", why: "network", retryAfter: null });
  deletes.answered(earlier, { kind: "conflict", bodyRev: 3, secrets: replacements });
  const { made, sent } = withDeletes(3, withSecrets("A", []), deletes);
  made.edited(withSecrets("B", []));
  void made.finish();
  assert.deepEqual(sent[0]?.req.deleted, replacements, "every deletion the page stores, in one save");
  const closing = made.close();
  assert.equal(sent.length, 1, "no save goes behind it: its document is the editor's");
  sent[0]!.answer({ bodyRev: 4, links: {} });
  assert.deepEqual(await closing, { kind: "saved", bodyRev: 4 });
  assert.equal(deletes.owes(), false);
  assert.deepEqual(deletes.kept(), []);
});

test("a closing page's last save behind the save out names the deletions both of its outcomes leave, all 101 of Astra's case, and the deletions hear both answers after the close (M4C2-ASTRA-04, B2-FABLE-14)", async () => {
  const stored = Array.from({ length: 51 }, (_, i) => secretId(i));
  const replacements = Array.from({ length: 50 }, (_, i) => secretId(100 + i));
  for (const first of ["refused", "stored"] as const) {
    const deletes = new SecretDeletes();
    const read = withSecrets("A", stored);
    deletes.start({ rev: 1, ids: stored }, read.toJSON());
    const { made, sent } = withDeletes(1, read, deletes);
    for (const id of stored) deletes.add(id);
    made.edited(withSecrets("A", replacements));
    void made.finish();
    assert.deepEqual(sent[0]?.req.deleted, stored);
    for (const id of replacements) deletes.add(id);
    made.edited(withSecrets("A", []));
    const closing = made.close();
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1]?.req.deleted, [...stored, ...replacements].sort(), `${first}: named whichever way the save out goes`);
    if (first === "refused") sent[0]!.fail(new ApiError(409, "page_space", null, { max: 1, cap: "campaign" }));
    else sent[0]!.answer({ bodyRev: 2, links: {} });
    await settle();
    sent[1]!.answer({ bodyRev: first === "refused" ? 2 : 3, links: {} });
    assert.deepEqual(await closing, { kind: "saved", bodyRev: first === "refused" ? 2 : 3 }, first);
    assert.deepEqual(deletes.stored().ids, [], first);
    assert.deepEqual(deletes.kept(), [], `${first}: nothing is left for the copy to keep`);
  }
});

test("a deletion owed while the body is the one stored is unsaved work: the session saves it, never says saved before, and a close whose last save was stored with one still owed says not saved (B2-FABLE-16)", async () => {
  const X = secretId(1);
  const deletes = new SecretDeletes();
  const doc = withSecrets("A", []);
  // Text kept after a stop, its body the page's less X, which the page still stores.
  deletes.start({ rev: 1, ids: [X] }, doc.toJSON(), { deleted: [X], pending: null });
  const { made, sent } = withDeletes(1, doc, deletes);
  assert.equal(made.settled(), false);
  const finished = made.finish();
  assert.deepEqual(sent[0]?.req.deleted, [X], "a save that only deletes");
  assert.deepEqual(sent[0]?.req.doc, doc.toJSON());
  sent[0]!.answer({ bodyRev: 2, links: {} });
  assert.equal(await finished, true);
  assert.equal(made.settled(), true);
  // The close's answer: a stored save that leaves a deletion owed says not saved.
  let owed = false;
  const other = withDeletes(1, doc, new SecretDeletes(), () => owed);
  other.made.edited(withSecrets("B", []));
  const closing = other.made.close();
  owed = true;
  other.sent[0]!.answer({ bodyRev: 2, links: {} });
  assert.equal(await closing, null);
});

/** The save route's answer to `req` from the server's model, as the page's store hands it to the session. */
function route(server: Server, req: SaveRequest): { answer: unknown } | { error: unknown } {
  const outcome = server.apply(req);
  if (outcome.kind === "saved") return { answer: { bodyRev: outcome.bodyRev, links: {} } };
  if (outcome.kind === "conflict") return { error: new ApiError(409, "page_changed", null, { bodyRev: outcome.bodyRev, secrets: [...outcome.secrets] }) };
  return { error: new ApiError(400, "invalid_body", null, {}) };
}

function reply(to: { answer: (value: unknown) => void; fail: (err: unknown) => void }, result: { answer: unknown } | { error: unknown }): void {
  if ("answer" in result) to.answer(result.answer);
  else to.fail(result.error);
}

test("a save whose answer was lost as its editor closed goes first and unchanged from the page's next editor in the tab, and a read at its base leaves it possible, so a new secret it carried and the DM then deleted is deleted whichever request lands first (M4C2-ASTRA-06)", async () => {
  const S = secretId(7);
  for (const order of ["the old request first", "the resend first", "the old request after the next save", "the old request never"] as const) {
    const server = new Server();
    const deletes = new SecretDeletes();
    deletes.start(server.stored(), withSecrets("A", []).toJSON());
    // On a device with no copy, the DM adds S, and the save that carries it meets a network failure while the server
    // can still store it. The page closes, its one resend meets no answer either, and the tab keeps the text.
    const first = withDeletes(0, withSecrets("A", []), deletes);
    first.made.edited(withSecrets("A", [S]));
    void first.made.finish();
    const old = first.sent[0]!.req;
    first.sent[0]!.fail(new Error("the network went"));
    await settle();
    const closing = first.made.close();
    assert.equal(first.sent[1]?.req.saveId, old.saveId, `${order}: the close sends it again`);
    first.sent[1]!.fail(new Error("the network went"));
    assert.equal((await closing)?.kind, "temporary", `${order}: the close does not say saved`);
    // The page opens again from a read made before the save lands, at its base, which settles nothing.
    deletes.read(server.stored());
    assert.equal(deletes.waiting()?.saveId, old.saveId, `${order}: a read at its base leaves it possible`);
    const kept = withSecrets("A", [S]);
    deletes.start(server.stored(), kept.toJSON());
    const waiting = deletes.waiting();
    assert.ok(waiting !== null, `${order}: the next editor sends it first`);
    const next = withDeletes(0, kept, deletes, undefined, { pending: waiting, pendingDoc: editorSchema.nodeFromJSON(waiting.doc) });
    // The DM deletes S before another save starts. The deletion is kept and owed, so the editor does not say saved.
    deletes.add(S);
    next.made.edited(withSecrets("A", []));
    assert.deepEqual(deletes.kept(), [S], order);
    assert.equal(next.made.settled(), false, `${order}: the body matches the read, but a deletion is owed`);
    // Every save goes at once from here, as it would after its pause.
    const finished = next.made.finish();
    const resend = next.sent[0]!;
    assert.equal(resend.req.saveId, old.saveId, `${order}: the save of unknown outcome goes first, unchanged`);
    assert.deepEqual(resend.req, old);
    if (order === "the old request first") server.apply(old);
    reply(resend, route(server, resend.req));
    if (order === "the resend first") assert.equal(server.apply(old).kind, "saved", "the old request is answered by its save ID");
    await settle();
    const last = next.sent[1]!;
    assert.deepEqual(last.req.deleted, [S], `${order}: the next save names S`);
    reply(last, route(server, last.req));
    await settle();
    if (order === "the old request after the next save") assert.equal(server.apply(old).kind, "conflict", "the old request meets the compare-and-set");
    assert.equal(server.secrets.includes(S), false, `${order}: S is deleted`);
    assert.equal(await finished, true, order);
    assert.deepEqual([deletes.kept(), deletes.waiting()], [[], null], order);
  }
});
