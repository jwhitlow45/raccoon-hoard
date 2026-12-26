import assert from "node:assert/strict";
import { describe, test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import type { BodyJson } from "#shared/editor/check.ts";
import { Autosave, loadsShownBody, RETRY_LATER_MS, RETRY_STEPS_MS, SAVE_EVERY_MS, SAVE_PAUSE_MS, type ClosingSave, type SaveOutcome, type SaveRequest } from "./autosave.ts";

/*
 * Autosave against a model server (docs/design/m3-pages.md, section 6's
 * client model test and section 12's Autosave model row). Random edits,
 * answers, losses, delays, temporary answers (5xx, 429 with Retry-After,
 * an answer that is not JSON), conflicts from another device, the
 * connection coming and going, the tab coming back into view, reloads,
 * **Edit here** handoffs, the reader leaving the page, and a sign-out and
 * a sign-in, as the same account or another, with a save in flight or
 * waiting. Invariants:
 *
 * - every save goes under the sign-in and the page screen that made the
 *   autosave, so none goes under another account's cookie, and none after
 *   the screen closed but those sent as it closes;
 * - every edit goes as the page closes: the save out carries the editor's
 *   body, or one more save follows it, built on its answer (D-261202-33);
 * - an answer that comes after either ended changes nothing;
 * - one save is in flight at most;
 * - a retry resends the pending save unchanged;
 * - each new save's base is the last revision acknowledged to this tab;
 * - Saved shows only when the stored body equals the editor's, unless
 *   another device saved since this tab last heard from the server, which
 *   no tab can know without asking, and never while a save is in flight.
 *
 * Device copies (commit 4): a copy's pending save goes first and
 * unchanged when an editor takes it up, below, and the copy's own
 * invariant, that it holds every unacknowledged edit within 300 ms, runs in
 * deviceCopies.prop.test.ts with autosave and the copy wired together.
 */

const BODIES = ["", "a", "ab", "abc", "Mira", "BIG"];

function asBody(text: string): BodyJson {
  return { type: "doc", content: [text === "" ? { type: "paragraph" } : { type: "paragraph", content: [{ type: "text", text }] }] };
}

/** The server's save rule, as server/pages/body.ts applies it. */
class ModelServer {
  rev = 0;
  body = "";
  lastSave: string | null = null;
  /** Applies a save and answers it, as the route does. */
  apply(req: SaveRequest): SaveOutcome {
    if (req.saveId === this.lastSave && this.rev === req.baseRev + 1) return { kind: "saved", bodyRev: this.rev };
    if (this.rev !== req.baseRev) return { kind: "conflict", bodyRev: this.rev, secrets: [] };
    this.rev += 1;
    this.body = textOf(req.doc);
    this.lastSave = req.saveId;
    return { kind: "saved", bodyRev: this.rev };
  }
}

function textOf(doc: BodyJson): string {
  const para = doc.content?.[0] as { content?: Array<{ text: string }> } | undefined;
  return para?.content?.[0]?.text ?? "";
}

/** The device's sign-in: which account its cookie is for, and the generation each sign-in and sign-out raises. */
class Device {
  account: "A" | "B" | null = "A";
  generation = 0;
}

let ids = 0;
function newAutosave(rev: number, body: string, live: () => boolean = () => true): Autosave<string> {
  return new Autosave<string>({
    rev,
    doc: body,
    same: (a, b) => a === b,
    prepare: (text) => (text === "BIG" ? { ok: false, problem: "too_big", bytes: 300_000 } : { ok: true, doc: asBody(text), newLinks: {} }),
    newId: () => `save-${++ids}`,
    live,
  });
}

type Fate = "ok" | "lost_before" | "lost_after" | "error_before" | "error_after" | "busy" | "not_json_after" | "storage" | "refused";

type Step =
  | { kind: "edit"; body: string }
  | { kind: "wait"; ms: number }
  | { kind: "answer"; fate: Fate; retryAfter: number | null }
  | { kind: "other_device"; body: string }
  | { kind: "connection"; online: boolean }
  | { kind: "visible" }
  | { kind: "keep_mine" }
  | { kind: "reload" }
  | { kind: "handoff" }
  | { kind: "leave" }
  | { kind: "sign_out"; answerNow: boolean }
  | { kind: "sign_in"; account: "A" | "B"; answerNow: boolean };

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom(...BODIES).map((body): Step => ({ kind: "edit", body })) },
  { weight: 6, arbitrary: fc.integer({ min: 0, max: 40_000 }).map((ms): Step => ({ kind: "wait", ms })) },
  {
    weight: 6,
    arbitrary: fc.tuple(fc.constantFrom<Fate>("ok", "ok", "ok", "lost_before", "lost_after", "error_before", "error_after", "busy", "not_json_after", "storage", "refused"), fc.option(fc.integer({ min: 0, max: 60 }), { nil: null })).map(([fate, retryAfter]): Step => ({ kind: "answer", fate, retryAfter })),
  },
  { weight: 1, arbitrary: fc.constantFrom(...BODIES.filter((b) => b !== "BIG")).map((body): Step => ({ kind: "other_device", body })) },
  { weight: 1, arbitrary: fc.boolean().map((online): Step => ({ kind: "connection", online })) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "visible" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "keep_mine" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "reload" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "handoff" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "leave" }) },
  { weight: 1, arbitrary: fc.boolean().map((answerNow): Step => ({ kind: "sign_out", answerNow })) },
  { weight: 1, arbitrary: fc.tuple(fc.constantFrom<"A" | "B">("A", "B"), fc.boolean()).map(([account, answerNow]): Step => ({ kind: "sign_in", account, answerNow })) },
);

/** A tab's run against the server: its autosave, its editor, its clock and what it has heard. */
class Tab {
  now = 0;
  editor: string;
  save: Autosave<string>;
  inFlight: SaveRequest | null = null;
  /** The last save sent, to check that a retry resends it unchanged. */
  lastSent: SaveRequest | null = null;
  /** The revision this tab heard last: the page's as read, each save's answer, and a conflict's newer one once kept. */
  heard: number;
  /** Whether another device saved since this tab last heard the server's revision. */
  otherSince = false;
  /** Whether the page screen closed: the reader left the page. */
  left = false;
  /** The sign-in the page opened under. */
  readonly since: number;
  /** The edits made while a save was out, handed over as the page closed, to go once that save is answered. */
  following: ClosingSave | null = null;

  readonly server: ModelServer;
  readonly device: Device;

  constructor(server: ModelServer, device: Device, now = 0) {
    this.server = server;
    this.device = device;
    this.now = now;
    this.since = device.generation;
    this.editor = server.body;
    this.heard = server.rev;
    // The page screen's end reaches autosave through close() alone, so the test holds close() to its word.
    this.save = newAutosave(server.rev, server.body, () => this.device.generation === this.since);
  }

  /** Whether the sign-in and the screen this tab's page opened under still stand. */
  live(): boolean {
    return !this.left && this.device.generation === this.since;
  }

  /** Sends a save, checking that it goes under the account and the sign-in the page opened under. */
  private sent(req: SaveRequest): void {
    assert.equal(this.device.generation, this.since, "a save goes under the sign-in that made it");
    assert.equal(this.device.account, "A", "no save goes under another account's cookie, or none");
    this.inFlight = req;
    this.lastSent = req;
  }

  /** The reader leaves the page: every edit not yet sent goes once, and nothing after. */
  leave(): void {
    if (this.left) return;
    const wasLive = this.live();
    const haltBefore = this.save.halted();
    const saves = this.save.close(this.now);
    if (!wasLive) assert.deepEqual(saves, [], "nothing goes at close after the sign-in ended");
    for (const { req, after } of saves) {
      if (after === null) {
        assert.equal(this.inFlight, null, "a closing save goes beside no other");
        if (this.lastSent && req.saveId === this.lastSent.saveId) assert.deepEqual(req, this.lastSent, "a retry resends the pending save unchanged");
        else assert.equal(req.baseRev, this.heard, "a new save starts from the last acknowledged revision");
        this.sent(req);
      } else {
        assert.deepEqual(after, this.inFlight, "the closing editor's last edits follow the save out");
        assert.equal(req.baseRev, after.baseRev, "a follow-up starts from the base of the save it follows");
        this.following = { req, after };
      }
    }
    // Every edit goes: the save out carries the editor's body, or the one that follows it does.
    if (wasLive && haltBefore === null && this.editor !== "BIG") {
      const carried = this.following?.req ?? this.inFlight;
      if (carried) assert.equal(textOf(carried.doc), this.editor, "an edit was left behind as the page closed");
      else assert.equal(this.save.unsaved(), false, "an edit was left behind as the page closed");
    }
    this.left = true;
  }

  /** Sends whatever is due now, checking the invariants of a send. */
  pump(): void {
    const req = this.save.take(this.now);
    if (!req) return;
    assert.ok(this.live(), "nothing is sent once the sign-in or the page screen ended");
    assert.equal(this.inFlight, null, "one save in flight at most");
    if (this.lastSent && req.saveId === this.lastSent.saveId) assert.deepEqual(req, this.lastSent, "a retry resends the pending save unchanged");
    else assert.equal(req.baseRev, this.heard, "a new save starts from the last acknowledged revision");
    this.sent(req);
  }

  answer(fate: Fate, retryAfter: number | null): void {
    const req = this.inFlight;
    if (!req) return;
    this.inFlight = null;
    let outcome: SaveOutcome;
    const applied = () => {
      const out = this.server.apply(req);
      if (out.kind === "saved" && this.otherSince && this.server.lastSave === req.saveId) this.otherSince = false;
      return out;
    };
    switch (fate) {
      case "ok":
        outcome = applied();
        break;
      case "lost_before":
        outcome = { kind: "temporary", why: "network", retryAfter: null };
        break;
      case "lost_after":
        applied();
        outcome = { kind: "temporary", why: "network", retryAfter: null };
        break;
      case "error_before":
        outcome = { kind: "temporary", why: "server", retryAfter: null };
        break;
      case "error_after":
      case "not_json_after":
        applied();
        outcome = { kind: "temporary", why: "server", retryAfter: null };
        break;
      case "busy":
        outcome = { kind: "temporary", why: "busy", retryAfter };
        break;
      case "storage":
        outcome = { kind: "temporary", why: "storage", retryAfter: null };
        break;
      case "refused":
        // The route answers a save already applied before anything that could refuse it.
        outcome = req.saveId === this.server.lastSave && this.server.rev === req.baseRev + 1 ? { kind: "saved", bodyRev: this.server.rev } : { kind: "refused", code: "page_space", detail: {} };
        break;
    }
    if (!this.live()) {
      // The save reached the server under the sign-in that sent it, but its answer comes too late to change anything here.
      const before = { revision: this.save.revision(), halt: this.save.halted() };
      this.save.answered(outcome, this.now);
      assert.deepEqual({ revision: this.save.revision(), halt: this.save.halted() }, before, "an answer after the end changes nothing");
      assert.equal(this.save.dueAt(), null, "nothing is due after the end");
      // The page's store sends the closing editor's last edits next, built on this answer, under the same sign-in only.
      if (this.following !== null && this.following.after === req) {
        const next = this.following.req;
        this.following = null;
        if (this.device.generation === this.since) this.sent(outcome.kind === "saved" ? { ...next, baseRev: outcome.bodyRev } : next);
      }
      return;
    }
    if (outcome.kind === "saved") this.heard = outcome.bodyRev;
    this.save.answered(outcome, this.now);
  }

  check(): void {
    if (!this.live()) {
      assert.equal(this.save.dueAt(), null, "nothing is due after the end");
      assert.equal(this.save.sending(), false, "an ended autosave waits on nothing");
      return;
    }
    const status = this.save.status();
    if (status === "saved") {
      assert.equal(this.inFlight, null, "never Saved with a save in flight");
      if (!this.otherSince) assert.equal(this.server.body, this.editor, "Saved only when the stored body equals the editor's");
    }
    if (this.inFlight) assert.equal(this.save.sending(), true);
  }
}

describe("autosave", () => {
  test("against random edits, answers, losses, delays, conflicts, reloads and handoffs, every invariant holds", () => {
    holds(
      fc.property(fc.array(step, { minLength: 30, maxLength: 150 }), (steps) => {
        const server = new ModelServer();
        const device = new Device();
        let tab = new Tab(server, device);
        /** The tab whose page closed or whose sign-in ended, with a save still in flight. */
        let ended = null as Tab | null;
        /** The page opened again under the sign-in now, when it is the page's own account's. */
        const reopen = () => {
          if (tab.inFlight && !tab.live()) ended = tab;
          tab = new Tab(server, device, tab.now);
        };
        for (const s of steps) {
          switch (s.kind) {
            case "edit":
              tab.editor = s.body;
              tab.save.edited(s.body, tab.now);
              break;
            case "wait":
              tab.now += s.ms;
              break;
            case "answer":
              // An answer for a page that is gone comes as often as one for the page open now.
              if (ended && s.fate !== "ok") {
                const rev = server.rev;
                ended.answer(s.fate, s.retryAfter);
                if (!ended.inFlight) ended = null;
                // The closed page's save landed after the page opened again, as another device's would.
                if (server.rev !== rev) tab.otherSince = true;
              } else tab.answer(s.fate, s.retryAfter);
              break;
            case "other_device":
              server.rev += 1;
              server.body = s.body;
              server.lastSave = `other-${server.rev}`;
              tab.otherSince = true;
              break;
            case "connection":
              tab.save.connection(s.online, tab.now);
              break;
            case "visible":
              tab.save.visible(tab.now);
              break;
            case "keep_mine": {
              const halt = tab.save.halted();
              if (halt?.kind === "conflict") {
                tab.heard = halt.bodyRev;
                tab.save.keepMine(tab.now);
              }
              break;
            }
            case "reload":
              // A lost answer followed by a reload: the page is read again and its body is the server's.
              if (tab.inFlight) tab.answer("lost_after", null);
              if (device.account === "A") reopen();
              break;
            case "handoff": {
              // **Edit here** during a save: the holder finishes its saves, then the new tab starts from the server.
              tab.save.flush(tab.now);
              for (let i = 0; i < 4 && !tab.save.settled() && !tab.save.halted(); i++) {
                tab.pump();
                tab.answer("ok", null);
                tab.now += SAVE_PAUSE_MS;
              }
              if (tab.save.settled()) {
                if (!tab.otherSince && tab.live()) assert.equal(server.body, tab.editor, "a handoff that settled left the holder's body stored");
                if (device.account === "A") reopen();
              }
              break;
            }
            case "leave":
              tab.leave();
              if (device.account === "A") reopen();
              break;
            case "sign_out":
              device.account = null;
              device.generation += 1;
              // The answer to a save sent before may come before anything else happens in the tab.
              if (s.answerNow) tab.answer("ok", null);
              break;
            case "sign_in":
              // A sign-in as the page's own account opens it again. Another account cannot write it, so its page stays as it was, ended.
              device.account = s.account;
              device.generation += 1;
              if (s.answerNow) tab.answer("ok", null);
              if (s.account === "A") {
                tab.leave();
                reopen();
              }
              break;
          }
          tab.pump();
          tab.check();
          ended?.pump();
        }
      }),
      600,
    );
  });

  test("a save is due a second after typing stops, and every 5 seconds while it goes on", () => {
    const save = newAutosave(0, "");
    save.edited("a", 0);
    assert.equal(save.dueAt(), SAVE_PAUSE_MS);
    for (let t = 500; t <= 4_500; t += 500) save.edited(t % 1_000 === 0 ? "a" : "ab", t);
    assert.equal(save.dueAt(), SAVE_EVERY_MS);
    assert.equal(save.take(SAVE_EVERY_MS - 1), null);
    assert.ok(save.take(SAVE_EVERY_MS));
    assert.equal(save.status(), "saving");
  });

  test("temporary answers retry after 2, 4, 8, then every 30 seconds, or after Retry-After, and at once back online or in view", () => {
    const save = newAutosave(0, "");
    save.edited("a", 0);
    let now = SAVE_PAUSE_MS;
    const first = save.take(now);
    assert.ok(first);
    for (const wait of [...RETRY_STEPS_MS, RETRY_LATER_MS, RETRY_LATER_MS]) {
      save.answered({ kind: "temporary", why: "server", retryAfter: null }, now);
      assert.equal(save.dueAt(), now + wait);
      assert.deepEqual(save.waiting(), { why: "server", at: now + wait });
      now += wait;
      assert.deepEqual(save.take(now), first);
    }
    // The longer of the step and Retry-After, so a busy server's 7 seconds keep the 30 (WAITING-OPUS-4).
    save.answered({ kind: "temporary", why: "busy", retryAfter: 7 }, now);
    assert.equal(save.dueAt(), now + RETRY_LATER_MS);
    save.connection(false, now);
    assert.equal(save.status(), "offline");
    save.connection(true, now + 10);
    assert.equal(save.dueAt(), now + 10, "back online, at once");
    assert.deepEqual(save.take(now + 10), first);
    save.answered({ kind: "temporary", why: "network", retryAfter: null }, now + 20);
    save.visible(now + 30);
    assert.equal(save.dueAt(), now + 30, "back in view, at once");
  });

  test("a Retry-After longer than the step is waited out, and a shorter one waits the step (WAITING-OPUS-4)", () => {
    const save = newAutosave(0, "");
    save.edited("a", 0);
    const first = save.take(SAVE_PAUSE_MS);
    assert.ok(first);
    save.answered({ kind: "temporary", why: "busy", retryAfter: 7 }, 10_000);
    assert.equal(save.dueAt(), 17_000, "7 seconds over the first step's 2");
    assert.deepEqual(save.take(17_000), first);
    save.answered({ kind: "temporary", why: "busy", retryAfter: 2 }, 20_000);
    assert.equal(save.dueAt(), 20_000 + RETRY_STEPS_MS[1]!, "the second step's 4 over a busy server's 2");
    assert.deepEqual(save.take(24_000), first);
    save.answered({ kind: "temporary", why: "busy", retryAfter: 0 }, 30_000);
    assert.equal(save.dueAt(), 30_000 + RETRY_STEPS_MS[2]!);
  });

  test("a conflict stops autosave until Keep my version saves from the newer revision, and a refusal until an edit fixes it", () => {
    const save = newAutosave(3, "");
    save.edited("mine", 0);
    const sent = save.take(SAVE_PAUSE_MS);
    assert.equal(sent?.baseRev, 3);
    save.answered({ kind: "conflict", bodyRev: 5, secrets: [] }, 2_000);
    assert.equal(save.status(), "not_saved");
    assert.equal(save.dueAt(), null);
    save.edited("mine2", 2_100);
    assert.equal(save.dueAt(), null, "a conflict waits for the person's choice");
    save.keepMine(3_000);
    const kept = save.take(3_000);
    assert.deepEqual([kept?.baseRev, kept?.saveId === sent?.saveId], [5, false]);
    save.answered({ kind: "saved", bodyRev: 6 }, 3_100);
    assert.equal(save.status(), "saved");
    save.edited("much more", 4_000);
    const next = save.take(5_000);
    save.answered({ kind: "refused", code: "page_space", detail: {} }, 5_100);
    assert.equal(save.status(), "not_saved");
    save.edited("less", 6_000);
    const again = save.take(7_000);
    assert.equal(again?.baseRev, 6);
    assert.notEqual(again?.saveId, next?.saveId);
    save.answered({ kind: "refused", code: "campaign_archived", detail: {} }, 7_100);
    save.edited("more", 8_000);
    assert.equal(save.dueAt(), null, "an archive waits for the campaign to reopen");
  });

  test("a body past its size is never sent, and saving goes on once an edit makes it fit", () => {
    const save = newAutosave(0, "");
    save.edited("BIG", 0);
    assert.equal(save.take(SAVE_PAUSE_MS), null);
    assert.deepEqual(save.halted(), { kind: "too_big", bytes: 300_000 });
    save.edited("ok", 2_000);
    assert.equal(save.halted(), null);
    assert.ok(save.take(2_000 + SAVE_PAUSE_MS));
  });

  test("another reason, a failure after a save that went through and each stop are news, and a try under way, its seconds and the same failure again are none", () => {
    const save = newAutosave(0, "");
    let now = 0;
    /** Sends what is due next and answers it, telling how much news came of the sending and of the answer. */
    const goes = (outcome: SaveOutcome | null): number => {
      const before = save.news();
      now = save.dueAt()!;
      save.take(now);
      if (outcome !== null) save.answered(outcome, now);
      return save.news() - before;
    };
    const fails = (why: "network" | "server" | "busy" | "storage"): number => goes({ kind: "temporary", why, retryAfter: null });
    const types = (text: string): number => {
      const before = save.news();
      save.edited(text, now);
      return save.news() - before;
    };
    assert.equal(types("a"), 0);
    assert.equal(fails("server"), 1, "the first failure");
    assert.equal(fails("server"), 0, "the same again");
    assert.equal(fails("busy"), 0, "a busy server, which reads the same");
    assert.equal(fails("storage"), 1, "a server short of space");
    assert.equal(fails("network"), 1, "no answer");
    assert.equal(fails("server"), 1, "the first reason after others");
    save.connection(false, now);
    assert.equal(fails("network"), 0, "a try while offline, which the status says already");
    save.connection(true, now);

    const before = save.news();
    now = save.dueAt()!;
    save.take(now);
    assert.equal(save.news(), before, "a try under way");
    save.edited("ab", now);
    save.answered({ kind: "saved", bodyRev: 1 }, now);
    assert.deepEqual([save.status(), save.news()], ["saving", before], "stored, while newer text waits");
    assert.equal(fails("server"), 1, "the same failure after a save that went through");

    const refused: SaveOutcome = { kind: "refused", code: "invalid_body", detail: {} };
    assert.equal(goes(refused), 1, "a refusal");
    assert.equal(types("abc"), 0, "an edit that clears it");
    assert.equal(goes(refused), 1, "the same refusal of the new text");
    assert.equal(types("BIG"), 0);
    assert.equal(goes(null), 1, "a page too large to send");
    types("abc");
    types("BIG");
    assert.equal(goes(null), 1, "and too large once more after an edit");
    types("abc");
    assert.equal(goes({ kind: "conflict", bodyRev: 9, secrets: [] }), 1, "a conflict");
    save.keepMine(now);
    assert.equal(goes({ kind: "conflict", bodyRev: 10, secrets: [] }), 1, "and another after Keep my version");
  });

  test("Edit here during a save: the holder's flush sends what is left once the save in flight is answered, then the page is settled", () => {
    const server = new ModelServer();
    const save = newAutosave(0, "");
    save.edited("a", 0);
    const first = save.take(SAVE_PAUSE_MS);
    assert.ok(first);
    save.edited("ab", 1_100);
    save.flush(1_200);
    assert.equal(save.take(1_200), null, "one save at a time");
    save.answered(server.apply(first), 1_300);
    const rest = save.take(1_300);
    assert.equal(rest?.baseRev, 1);
    save.answered(server.apply(rest!), 1_400);
    assert.equal(save.settled(), true);
    assert.equal(server.body, "ab");
  });

  test("a page closed while a save is out hands over the typing since in one more save behind it, and one closed while a save waits to retry sends it again with the typing behind it (D-261202-33)", () => {
    const out = newAutosave(0, "");
    out.edited("a", 0);
    const first = out.take(SAVE_PAUSE_MS);
    assert.ok(first);
    out.edited("ab", 1_100);
    const closing = out.close(1_200);
    assert.equal(closing.length, 1);
    assert.equal(closing[0]!.after, first, "it follows the save out");
    assert.deepEqual([closing[0]!.req.baseRev, textOf(closing[0]!.req.doc)], [0, "ab"]);
    assert.notEqual(closing[0]!.req.saveId, first.saveId);
    assert.deepEqual(out.close(1_300), [], "nothing goes twice");
    // Nothing typed since the save out: nothing more goes.
    const quiet = newAutosave(0, "");
    quiet.edited("a", 0);
    assert.ok(quiet.take(SAVE_PAUSE_MS));
    assert.deepEqual(quiet.close(1_200), []);
    // A save waiting to retry goes again unchanged, and the typing since follows it.
    const retry = newAutosave(0, "");
    retry.edited("a", 0);
    const failed = retry.take(SAVE_PAUSE_MS);
    assert.ok(failed);
    retry.answered({ kind: "temporary", why: "network", retryAfter: null }, 1_100);
    retry.edited("abc", 1_200);
    const both = retry.close(1_300);
    assert.deepEqual(
      both.map((s) => [s.req.saveId === failed.saveId, s.after?.saveId ?? null, textOf(s.req.doc)]),
      [
        [true, null, "a"],
        [false, failed.saveId, "abc"],
      ],
    );
    // A stopped autosave sends nothing as the page closes, the typing behind a conflict included.
    const stopped = newAutosave(0, "");
    stopped.edited("a", 0);
    assert.ok(stopped.take(SAVE_PAUSE_MS));
    stopped.answered({ kind: "conflict", bodyRev: 2, secrets: [] }, 1_100);
    stopped.edited("ab", 1_200);
    assert.deepEqual(stopped.close(1_300), []);
  });

  test("a body the server's check refused, a request past the route's bound, or a link the server refused goes again once an edit makes a new body, and a refusal no edit can fix keeps autosave stopped (M3C-OPUS-5)", () => {
    for (const code of ["invalid_body", "bad_request", "page_too_big", "page_space", "secret_limit", "link_refused"]) {
      const save = newAutosave(0, "");
      save.edited("a", 0);
      assert.ok(save.take(SAVE_PAUSE_MS));
      save.answered({ kind: "refused", code, detail: {} }, 1_100);
      assert.equal(save.dueAt(), null, code);
      save.edited("ab", 1_200);
      assert.equal(save.halted(), null, `${code}: an edit clears it`);
      assert.equal(save.take(1_200 + SAVE_PAUSE_MS)?.baseRev, 0, code);
    }
    const stuck = newAutosave(0, "");
    stuck.edited("a", 0);
    assert.ok(stuck.take(SAVE_PAUSE_MS));
    stuck.answered({ kind: "refused", code: "cross_origin", detail: {} }, 1_100);
    stuck.edited("ab", 1_200);
    assert.deepEqual(stuck.halted(), { kind: "refused", code: "cross_origin", detail: {} });
  });

  test("a save carries the new links its body was prepared with, and a retry sends them again unchanged (section 5.7)", () => {
    const links = { "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f": "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d" };
    const save = new Autosave<string>({ rev: 0, doc: "", same: (a, b) => a === b, prepare: (text) => ({ ok: true, doc: asBody(text), newLinks: text.includes("@") ? links : {} }), newId: (() => {
      let n = 0;
      return () => `save-${++n}`;
    })(), live: () => true });
    save.edited("ask @Mira", 0);
    const first = save.take(SAVE_PAUSE_MS);
    assert.deepEqual(first?.newLinks, links);
    save.answered({ kind: "temporary", why: "network", retryAfter: null }, 1_100);
    save.edited("ask @Mira and more", 1_200);
    const again = save.take(1_100 + RETRY_STEPS_MS[0]!);
    assert.equal(again, first, "the pending save goes again exactly as sent");
    const closing = save.close(4_000);
    assert.deepEqual(closing.at(-1)?.req.newLinks, links, "a closing page's last save carries them too");
  });

  test("a save answered with nothing left to save clears the time of the first edit, so a keystroke later waits its own pause (M3C-OPUS-6)", () => {
    const save = newAutosave(0, "");
    save.edited("a", 0);
    save.edited("", 500);
    // Typed and undone while nothing was out: nothing is due.
    assert.equal(save.dueAt(), null);
    save.edited("a", 1_000);
    const sent = save.take(1_000 + SAVE_PAUSE_MS);
    assert.ok(sent);
    // Undone while the save is out, so the answer leaves the editor's body unsaved, then typed back.
    save.edited("", 2_100);
    save.edited("a", 2_200);
    save.answered({ kind: "saved", bodyRev: 1 }, 2_300);
    assert.equal(save.dueAt(), null, "the editor holds what was stored");
    // Minutes later, a keystroke waits a pause from itself, not from the edits before the save.
    save.edited("ab", 300_000);
    assert.equal(save.dueAt(), 300_000 + SAVE_PAUSE_MS);
  });

  test("an editor loads a body its page screen read only when it is newer and nothing waits to save", () => {
    // Another tab saved revision 5 while this one, settled at 4, was away.
    assert.equal(loadsShownBody(5, 4, false), true);
    // The same revision, as this tab's own save answered it.
    assert.equal(loadsShownBody(4, 4, false), false);
    // A read sent before this tab's save of revision 4, answered after it.
    assert.equal(loadsShownBody(3, 4, false), false);
    // Unsaved edits meet the newer body as a conflict.
    assert.equal(loadsShownBody(5, 4, true), false);
  });
});

describe("autosave from a copy on the device (commit 4)", () => {
  // The copy's own invariant, that it holds every unacknowledged edit within 300 ms, runs in deviceCopies.prop.test.ts, where
  // autosave and the page's copy run together over a shared storage, as client/editor/session.ts wires them.

  test("a copy's pending save goes first and unchanged, then its edits since, from that save's revision", () => {
    const pending: SaveRequest = { baseRev: 2, saveId: "kept-save", doc: asBody("Mira"), newLinks: {} };
    const save = new Autosave<string>({
      rev: 2,
      doc: "Mira Vell",
      same: (a, b) => a === b,
      prepare: (text) => ({ ok: true, doc: asBody(text), newLinks: {} }),
      newId: () => `save-${++ids}`,
      live: () => true,
      resume: { pending, pendingDoc: "Mira" },
    });
    assert.equal(save.status(), "saving");
    assert.equal(save.dueAt(), 0, "at once");
    assert.deepEqual(save.take(0), pending);
    save.answered({ kind: "saved", bodyRev: 3 }, 10);
    const next = save.take(10);
    assert.equal(next?.baseRev, 3);
    assert.equal(textOf(next?.doc ?? asBody("")), "Mira Vell");
  });

  test("a copy's body alone saves at once from the revision the copy last heard, and nothing counts as stored until it is", () => {
    const save = new Autosave<string>({
      rev: 4,
      doc: "Saltmere",
      same: (a, b) => a === b,
      prepare: (text) => ({ ok: true, doc: asBody(text), newLinks: {} }),
      newId: () => `save-${++ids}`,
      live: () => true,
      resume: { pending: null, unsaved: true },
    });
    assert.equal(save.unsaved(), true);
    const req = save.take(0);
    assert.equal(req?.baseRev, 4);
    save.answered({ kind: "conflict", bodyRev: 6, secrets: [] }, 5);
    assert.deepEqual(save.halted(), { kind: "conflict", bodyRev: 6 });
  });
});
