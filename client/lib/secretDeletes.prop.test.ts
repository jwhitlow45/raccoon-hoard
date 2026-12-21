import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import type { BodyJson } from "#shared/editor/check.ts";
import { secretIds } from "#shared/editor/secrets.ts";
import { Autosave, SAVE_EVERY_MS, type SaveOutcome, type SaveRequest } from "./autosave.ts";
import { SecretDeletes } from "./secretDeletes.ts";

/*
 * **Delete secret** across saves (docs/design/m4-audiences.md, section 5.9,
 * D-261206-20, section 12's Secrets and Device copies rows): a DM deletes,
 * adds and writes secrets while saves are stored, refused as conflicts by
 * another device's save, lost before or after the server stored them, or
 * failed for now, and while the tab reloads from the device's copy, which
 * keeps its pending save and the deletions beside its body. The server is
 * the save rule's model: a stored secret the document leaves out stays
 * unless `deleted` names it. Invariants:
 *
 * - no save names a secret its own document holds, which the server
 *   refuses.
 * - the server loses no secret but one the DM deleted.
 * - once every save is answered and stored, the server holds exactly the
 *   editor's secrets: every deletion reached it, through any number of
 *   conflicts, lost answers and reloads.
 */

type Doc = { secrets: string[]; text: string };

function asBody(doc: Doc): BodyJson {
  return { type: "doc", content: [...doc.secrets.map((id) => ({ type: "secret", attrs: { id }, content: [{ type: "paragraph" }] })), doc.text === "" ? { type: "paragraph" } : { type: "paragraph", content: [{ type: "text", text: doc.text }] }] };
}

function textOf(body: BodyJson): string {
  const last = body.content?.at(-1) as { content?: Array<{ text: string }> } | undefined;
  return last?.content?.[0]?.text ?? "";
}

/** The save route's rule for secrets: what the document holds, and what it leaves out that `deleted` does not name. */
class Server {
  rev = 0;
  lastSave: string | null = null;
  secrets = new Set<string>();
  refusedForHeld = 0;
  apply(req: SaveRequest): SaveOutcome {
    if (req.saveId === this.lastSave && this.rev === req.baseRev + 1) return { kind: "saved", bodyRev: this.rev };
    if (this.rev !== req.baseRev) return { kind: "conflict", bodyRev: this.rev };
    const held = new Set(secretIds(req.doc));
    const deleted = new Set(req.deleted ?? []);
    if ([...held].some((id) => deleted.has(id))) {
      this.refusedForHeld++;
      return { kind: "refused", code: "invalid_body", detail: { field: "doc" } };
    }
    this.secrets = new Set([...held, ...[...this.secrets].filter((id) => !held.has(id) && !deleted.has(id))]);
    this.rev += 1;
    this.lastSave = req.saveId;
    return { kind: "saved", bodyRev: this.rev };
  }
}

type Step =
  | { kind: "delete"; pick: number }
  | { kind: "add" }
  | { kind: "type"; text: string }
  | { kind: "send" }
  | { kind: "answer"; how: "stored" | "lostAfter" | "lostBefore" | "later" }
  | { kind: "otherDevice" }
  | { kind: "keepMine" }
  | { kind: "reload"; stored: boolean };

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("delete" as const), pick: fc.nat(9) }) },
  { weight: 2, arbitrary: fc.constant({ kind: "add" as const }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("type" as const), text: fc.constantFrom("", "a", "ab", "Mira") }) },
  { weight: 4, arbitrary: fc.constant({ kind: "send" as const }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("answer" as const), how: fc.constantFrom("stored" as const, "lostAfter" as const, "lostBefore" as const, "later" as const) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "otherDevice" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "keepMine" as const }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("reload" as const), stored: fc.boolean() }) },
);

/** One editor of the page: its document, its deletions and its autosave, wired as client/editor/PageEditor.tsx wires them. */
class Tab {
  doc: Doc;
  deletes = new SecretDeletes();
  auto: Autosave<Doc>;
  constructor(start: { rev: number; doc: Doc; resume?: { pending: SaveRequest; pendingDoc: Doc } | { pending: null; unsaved: true }; deleted?: string[] }, ids: () => string) {
    this.doc = start.doc;
    // The body it opens on, a copy's pending save and the deletions the copy kept are what the server may hold.
    for (const id of start.deleted ?? []) this.deletes.carried(id);
    this.deletes.mayHold(asBody(start.doc));
    if (start.resume?.pending) this.deletes.mayHold(start.resume.pending.doc);
    this.auto = new Autosave<Doc>({
      rev: start.rev,
      doc: start.doc,
      same: (a, b) => JSON.stringify(a) === JSON.stringify(b),
      prepare: (doc) => {
        const json = asBody(doc);
        return { ok: true, doc: json, newLinks: {}, deleted: this.deletes.sending(json) };
      },
      newId: ids,
      live: () => true,
      ...(start.resume === undefined ? {} : { resume: start.resume }),
    });
  }
  edit(doc: Doc, now: number): void {
    this.doc = doc;
    this.auto.edited(doc, now);
  }
}

test("every deletion reaches the server through conflicts, lost answers and reloads, and no secret goes that the DM did not delete", () => {
  holds(
    fc.property(fc.array(step, { minLength: 1, maxLength: 60 }), (steps) => {
      let n = 0;
      const ids = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
      const server = new Server();
      const start: Doc = { secrets: [ids(), ids(), ids()], text: "" };
      server.secrets = new Set(start.secrets);
      let tab = new Tab({ rev: 0, doc: start }, ids);
      /** Every secret the DM deleted, ever. */
      const deletedEver = new Set<string>();
      let inFlight: SaveRequest | null = null;
      let now = 0;
      const check = (req: SaveRequest) => {
        const held = new Set(secretIds(req.doc));
        for (const id of req.deleted ?? []) assert.ok(!held.has(id), "a save names a secret its own document holds");
      };
      /** Every secret the server ever held. */
      const everStored = new Set(server.secrets);
      const lost = () => {
        for (const id of server.secrets) everStored.add(id);
        for (const id of everStored) if (!server.secrets.has(id)) assert.ok(deletedEver.has(id), "the server lost a secret the DM did not delete");
      };
      const answer = (outcome: SaveOutcome, req: SaveRequest) => {
        if (outcome.kind === "saved") tab.deletes.acknowledged(req.deleted);
        tab.auto.answered(outcome, now);
      };
      for (const s of steps) {
        now += 1;
        switch (s.kind) {
          case "delete": {
            if (tab.doc.secrets.length === 0) break;
            const id = tab.doc.secrets[s.pick % tab.doc.secrets.length]!;
            tab.deletes.add(id);
            deletedEver.add(id);
            tab.edit({ ...tab.doc, secrets: tab.doc.secrets.filter((x) => x !== id) }, now);
            break;
          }
          case "add":
            tab.edit({ ...tab.doc, secrets: [...tab.doc.secrets, ids()] }, now);
            break;
          case "type":
            tab.edit({ ...tab.doc, text: s.text }, now);
            break;
          case "send": {
            if (inFlight !== null) break;
            now += SAVE_EVERY_MS;
            const req = tab.auto.take(now);
            if (req !== null) {
              check(req);
              inFlight = req;
            }
            break;
          }
          case "answer": {
            if (inFlight === null) break;
            const req = inFlight;
            inFlight = null;
            if (s.how === "stored") answer(server.apply(req), req);
            else if (s.how === "lostAfter") {
              server.apply(req);
              answer({ kind: "temporary", why: "network", retryAfter: null }, req);
            } else if (s.how === "lostBefore") answer({ kind: "temporary", why: "network", retryAfter: null }, req);
            else answer({ kind: "temporary", why: "server", retryAfter: 0 }, req);
            break;
          }
          case "otherDevice":
            // Another DM's save of the page's text, which keeps every secret.
            server.rev += 1;
            server.lastSave = null;
            break;
          case "keepMine":
            tab.auto.keepMine(now);
            break;
          case "reload": {
            // The tab closes with its save unanswered, and the next opening takes up the device's copy: its pending save
            // goes first and unchanged, and its body since keeps the deletions beside it (client/lib/pageCopy.ts).
            const pending = tab.auto.pendingSave();
            const pendingDoc = tab.auto.pendingDocument();
            const json = asBody(tab.doc);
            const deleted = [...(pending?.deleted ?? []), ...tab.deletes.deleted(json)];
            const resume = pending !== null && pendingDoc !== null ? { pending, pendingDoc } : ({ pending: null, unsaved: true } as const);
            if (inFlight !== null) {
              // Its answer is lost with the tab, whether or not the server stored it.
              if (s.stored) server.apply(inFlight);
              inFlight = null;
            }
            tab = new Tab({ rev: tab.auto.revision(), doc: tab.doc, resume, deleted }, ids);
            if (resume.pending === null) tab.edit(tab.doc, now);
            break;
          }
        }
        lost();
      }
      // Settle: every save goes and is stored, a conflict kept as mine, until nothing is left to send.
      for (let i = 0; i < 20; i++) {
        if (inFlight !== null) {
          const req: SaveRequest = inFlight;
          inFlight = null;
          answer(server.apply(req), req);
        }
        if (tab.auto.halted()?.kind === "conflict") tab.auto.keepMine(now);
        now += SAVE_EVERY_MS * 10;
        const req = tab.auto.take(now);
        if (req === null) {
          if (tab.auto.settled()) break;
          continue;
        }
        check(req);
        inFlight = req;
      }
      lost();
      assert.equal(server.refusedForHeld, 0);
      assert.ok(tab.auto.settled(), "every save settled");
      assert.deepEqual([...server.secrets].sort(), [...tab.doc.secrets].sort(), "the server holds exactly the editor's secrets");
    }),
    400,
  );
});

test("a save names only deletions its document no longer holds, until one that named them is stored", () => {
  const deletes = new SecretDeletes();
  const held = asBody({ secrets: ["s1"], text: "" });
  deletes.mayHold(asBody({ secrets: ["s1", "s2"], text: "" }));
  deletes.add("s1");
  deletes.add("s2");
  assert.deepEqual(deletes.deleted(held), ["s2"], "a secret Use the newer page showed again is no longer named");
  deletes.acknowledged(["s2"]);
  assert.deepEqual(deletes.deleted(asBody({ secrets: [], text: "" })), ["s1"]);
  deletes.acknowledged(undefined);
  assert.deepEqual(deletes.pending(), ["s1"]);
  assert.equal(textOf(held), "");
});

test("a secret no save carried is deleted with nothing to name, one a save carried is named whether or not its answer came, and one a copy names stays named", () => {
  const deletes = new SecretDeletes();
  deletes.mayHold(asBody({ secrets: ["loaded"], text: "" }));
  deletes.add("never-sent");
  assert.deepEqual(deletes.pending(), [], "a secret added and deleted before any save went is nothing to the server");
  assert.deepEqual(deletes.sending(asBody({ secrets: ["loaded", "sent"], text: "" })), []);
  deletes.add("sent");
  deletes.add("loaded");
  assert.deepEqual(deletes.deleted(asBody({ secrets: [], text: "" })), ["loaded", "sent"], "a save went with it, whose answer may have been lost after the server stored it");
  deletes.carried("copied");
  assert.deepEqual(deletes.pending(), ["copied", "loaded", "sent"]);
});
