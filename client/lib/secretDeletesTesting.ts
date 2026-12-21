import { SECRETS_MAX, type BodyJson } from "#shared/editor/check.ts";
import { secretIds } from "#shared/editor/secrets.ts";
import type { Page } from "#shared/pages.ts";
import { prepareDocument } from "../editor/session.ts";
import { ApiError } from "./api.ts";
import { Autosave, type ClosingSave, type SaveOutcome, type SaveRequest } from "./autosave.ts";
import { CopySender } from "./copySender.ts";
import { copyKey, DeviceStore, parseRecord, type Edits, type Guard } from "./deviceStore.ts";
import { MemoryStorage, QueueLock, testMark } from "./deviceTesting.ts";
import { EpochKeeper } from "./epoch.ts";
import { holdsDeletionsAlone, PageCopy, takenAt } from "./pageCopy.ts";
import { provesNothing } from "./saveOutcome.ts";
import { SecretDeletes, type StoredRead } from "./secretDeletes.ts";

/*
 * A DM's page in one tab and the server that stores it, for the tests of
 * client/lib/secretDeletes.ts. The tab wires autosave, the deletions and
 * the page's copy on the device as client/editor/PageEditor.tsx and
 * client/editor/session.ts wire them: each save checked by
 * `prepareDocument()`, the deletions told of each save as it is handed to
 * the page's store and as it leaves it, and of each answer before the copy
 * and autosave, the stored secrets taken from the page's read, a copy
 * taken up as `openCopy()` takes it up, and text kept after a stop taken
 * up as the editor takes it up, by an editor that shares the tab's
 * deletions and sends first a save of unknown outcome they hold. The
 * server keeps the save route's rule for secrets and its order of
 * refusals, and the device keeps its copies as a browser's storage does.
 */

/** A document as the tests write it: its secrets at the top, in order, then a line of text. */
export type Doc = { secrets: string[]; text: string };

export function asBody(doc: Doc): BodyJson {
  const text = doc.text === "" ? { type: "paragraph" } : { type: "paragraph", content: [{ type: "text", text: doc.text }] };
  return { type: "doc", content: [...doc.secrets.map((id) => ({ type: "secret", attrs: { id }, content: [{ type: "paragraph" }] })), text] };
}

export function docOf(body: unknown): Doc {
  const last = (body as BodyJson).content?.at(-1) as { content?: Array<{ text?: string }> } | undefined;
  return { secrets: secretIds(body), text: last?.content?.[0]?.text ?? "" };
}

export const sameDoc = (a: Doc, b: Doc): boolean => JSON.stringify(a) === JSON.stringify(b);

/** A secret's ID, a version 4 UUID as the editor makes them. */
export const secretId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const CAMPAIGN = "33333333-3333-4333-8333-333333333333";
export const BREE = "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01";
export const PAGE = "55555555-5555-4555-8555-000000000001";
const SESSION = "44444444-4444-4444-8444-444444444444";

/**
 * The save route's rule for secrets (docs/design/m4-audiences.md, section
 * 5.9), in its order: a save already stored answers as it did, by its save
 * ID, before the archive or the trash is read, then a save from another
 * revision meets a conflict with the IDs of the secrets stored now, and
 * only then is the state the save leaves checked. A save keeps the secrets
 * its document holds and each stored one it leaves out that `deleted` does
 * not name, and ignores a name the page does not store.
 */
export class Server {
  rev = 0;
  lastSave: string | null = null;
  secrets: string[] = [];
  text = "";
  /** Saves refused for naming a secret their own document holds, which the editor never sends. */
  refusedForHeld = 0;

  read(): { rev: number; doc: Doc } {
    return { rev: this.rev, doc: { secrets: [...this.secrets], text: this.text } };
  }

  /** The stored secrets as a read made for a DM gives them. */
  stored(): StoredRead {
    return { rev: this.rev, ids: [...this.secrets] };
  }

  #applied(req: SaveRequest): boolean {
    return req.saveId === this.lastSave && this.rev === req.baseRev + 1;
  }

  #conflict(): SaveOutcome {
    return { kind: "conflict", bodyRev: this.rev, secrets: [...this.secrets].sort() };
  }

  apply(req: SaveRequest): SaveOutcome {
    if (this.#applied(req)) return { kind: "saved", bodyRev: this.rev };
    if (this.rev !== req.baseRev) return this.#conflict();
    const held = secretIds(req.doc);
    const deleted = new Set(req.deleted ?? []);
    if (held.some((id) => deleted.has(id))) {
      this.refusedForHeld++;
      return { kind: "refused", code: "invalid_body", detail: { field: "doc" } };
    }
    this.secrets = [...held, ...this.secrets.filter((id) => !held.includes(id) && !deleted.has(id))];
    this.text = docOf(req.doc).text;
    this.rev += 1;
    this.lastSave = req.saveId;
    return { kind: "saved", bodyRev: this.rev };
  }

  /** A save refused for its page's space, which the route reads past its revision check, or answered as `apply()` would before that. */
  refuse(req: SaveRequest): SaveOutcome {
    if (this.#applied(req)) return { kind: "saved", bodyRev: this.rev };
    if (this.rev !== req.baseRev) return this.#conflict();
    return { kind: "refused", code: "page_space", detail: { max: 1, cap: "campaign" } };
  }

  /** A save refused before the revision check, as in a page in the trash: after the applied check, which a stored save still meets. */
  trashed(req: SaveRequest): SaveOutcome {
    if (this.#applied(req)) return { kind: "saved", bodyRev: this.rev };
    return { kind: "refused", code: "page_in_trash", detail: {} };
  }

  /** The page as a DM's read gives it, its secrets spliced in, for the background sender. */
  page(): Page {
    const secrets = this.secrets.map((id) => ({ id, at: 0, body: { type: "doc" as const, content: [{ type: "paragraph" }] }, updatedAt: "" }));
    return { id: PAGE, type: "place", title: "Saltmere", audience: { kind: "dms", readers: [] }, fields: {}, body: asBody({ secrets: [...this.secrets], text: this.text }), bodyRev: this.rev, links: {}, updatedAt: "", canEdit: true, trashed: false, trash: null, images: [], cover: null, secrets } as unknown as Page;
  }

  /** The save route as the background sender meets it: an answer, or the error the route sends. */
  route(req: SaveRequest): { bodyRev: number } {
    const outcome = this.apply(req);
    if (outcome.kind === "saved") return { bodyRev: outcome.bodyRev };
    if (outcome.kind === "conflict") throw new ApiError(409, "page_changed", null, { bodyRev: outcome.bodyRev, secrets: [...outcome.secrets] });
    throw new ApiError(400, "invalid_body", null, { field: "doc" });
  }
}

/** Text an editor kept after a stop, as client/lib/keptText.ts keeps it: its document and the revision it builds on. The tab's deletions stay with the tab. */
export type KeptText = { doc: Doc; baseRev: number };

/** One device signed in as Bree, whose tabs each take the page's copy with a token of their own. */
export class Device {
  readonly storage = new MemoryStorage();
  readonly store = new DeviceStore({ storage: () => this.storage, lock: new QueueLock().lock, mark: testMark });
  readonly epochs = new EpochKeeper({ store: this.store, post: () => undefined });
  #tokens = 0;

  async adopt(): Promise<void> {
    if ((await this.epochs.adopt(this.epochs.ticket(), BREE, SESSION)) !== "adopted") throw new Error("the device adopts no epoch");
  }

  /** The page's copy as the device stores it now, read back as a tab reads it. */
  record(): Edits | null {
    return parseRecord(this.storage.items.get(copyKey(BREE, PAGE)) ?? null)?.edits ?? null;
  }

  /** Whether the device's record of the page reads back, or there is none. */
  readsBack(): boolean {
    const raw = this.storage.items.get(copyKey(BREE, PAGE));
    return raw === undefined || parseRecord(raw) !== null;
  }

  /** A new tab's hold of the page: its guard, and the copy it takes up. */
  async take(): Promise<{ guard: Guard; edits: Edits | null }> {
    const guard: Guard = { account: BREE, page: PAGE, epoch: this.epochs.mine() ?? "", token: `tab-${++this.#tokens}` };
    const claimed = await this.store.claim(guard);
    if (claimed.kind !== "ok") throw new Error(`the tab could not take the page: ${claimed.kind}`);
    return { guard, edits: claimed.edits };
  }

  /** The background sender, with no tab holding the page, against `server`. */
  async send(server: Server, ids: () => string, check: (req: SaveRequest) => void = () => undefined): Promise<void> {
    let sent = 0;
    const sender = new CopySender({
      store: this.store,
      epochs: this.epochs,
      account: () => BREE,
      withPageLock: async (_account, _page, run) => run(() => true),
      net: {
        read: async () => server.page(),
        saveBody: async (_c, _p, req) => {
          sent++;
          check(req);
          return server.route(req);
        },
        setProperties: async () => ({}),
      },
      token: () => `sender-${++this.#tokens}`,
      newId: ids,
      signedOut: () => undefined,
    });
    await sender.run();
    if (sent > 5) throw new Error("the background sender sent past what a copy holds");
  }
}

export type TabStart = {
  /** The page as the tab read it. */
  read: { rev: number; doc: Doc };
  /** The page's copy on the device the tab takes up, or null. */
  copy: Edits | null;
  /** Text an editor of the page kept after a stop in this browser tab, which this one takes up, or null. */
  kept?: KeptText | null;
  ids: () => string;
  store: DeviceStore;
  guard: Guard;
  /** The tab's deletions (`tabDeletes()` in keptText.ts): the last editor's in the same browser tab, or a fresh one. */
  deletes?: SecretDeletes;
};

/** One tab that edits the page and keeps its copy. */
export class Tab {
  doc: Doc;
  readonly deletes: SecretDeletes;
  readonly auto: Autosave<Doc>;
  readonly copy: PageCopy<Doc>;
  /** The highest revision any of this tab's saves was stored as, as text kept from it builds on (M3C-OPUS-12). */
  storedRev: number;

  constructor({ read, copy: held, kept = null, ids, store, guard, deletes = new SecretDeletes() }: TabStart) {
    this.deletes = deletes;
    // A save the background sender built only to delete, from a read older than this one, goes no more, and a copy of
    // deletions alone opens on the read less those secrets: takenAt(), with the read's body and revision, as PageEditor's
    // takeUp calls it.
    const opened = held === null ? null : takenAt(held, { body: asBody(read.doc), rev: read.rev });
    const taken = opened?.edits ?? null;
    const pending = taken?.pending ?? null;
    const pendingDoc = pending === null ? null : docOf(pending.doc);
    const bodySince = taken !== null && taken.body !== null && !(pending === null && sameDoc(read.doc, docOf(taken.body)));
    const alone = holdsDeletionsAlone(taken);
    const resuming = taken !== null && (pending !== null || bodySince || alone) ? taken : null;
    // The editor opens on the copy's body, or its pending save's, as copyBody() gives it, on the page as read less the
    // secrets a copy of deletions alone deleted, or on text kept after a stop.
    this.doc = kept !== null && resuming === null ? kept.doc : opened?.body ? docOf(opened.body) : taken?.body ? docOf(taken.body) : (pendingDoc ?? read.doc);
    // The stored secrets come from the page's read alone, never from the copy's draft or the kept text (M4C2-SEC-07).
    const earlier = resuming !== null ? { deleted: [...(pending?.deleted ?? []), ...(resuming.deleted ?? [])], pending } : null;
    this.deletes.start({ rev: read.rev, ids: read.doc.secrets }, asBody(this.doc), earlier);
    const fromKept = kept !== null && resuming === null;
    // A save an editor before this one in the tab left with its outcome not known goes first, unchanged.
    const waiting = resuming === null ? this.deletes.waiting() : null;
    // Text kept after a stop saves from the revision it builds on, over the page's newest body (PageEditor's `behind`).
    const rev = alone ? read.rev : (resuming?.ackRev ?? (fromKept ? kept.baseRev : read.rev));
    this.storedRev = rev;
    this.copy = new PageCopy<Doc>(
      {
        store,
        guard,
        campaign: CAMPAIGN,
        title: () => "Saltmere",
        same: sameDoc,
        json: asBody,
        deleted: () => this.deletes.kept(),
        possible: (saveId) => this.deletes.possible(saveId),
        dm: true,
        schedule: () => () => undefined,
        now: () => 0,
        stopped: () => undefined,
        changed: () => undefined,
      },
      {
        ackRev: rev,
        ackDoc: resuming === null ? read.doc : null,
        pending,
        pendingDoc,
        latest: resuming !== null && (bodySince || alone) ? this.doc : fromKept ? this.doc : null,
        edits: taken === null ? null : { ...taken, body: null, pending: null },
      },
    );
    const resume = resuming !== null ? (pending !== null && pendingDoc !== null ? { pending, pendingDoc } : { pending: null, unsaved: true as const }) : waiting !== null ? { pending: waiting, pendingDoc: docOf(waiting.doc) } : null;
    this.auto = new Autosave<Doc>({
      rev,
      doc: fromKept && resume === null ? read.doc : this.doc,
      same: sameDoc,
      prepare: (doc) => prepareDocument(asBody(doc), { deleted: (json) => this.deletes.deleted(json) }),
      newId: ids,
      live: () => true,
      owes: () => this.deletes.owes(),
      ...(resume === null ? {} : { resume }),
    });
    if (fromKept && resume === null) this.auto.edited(this.doc, 0);
    // The copy records the save sent again with its own document, as PageEditor tells it.
    if (resuming === null && waiting !== null) this.copy.carries(waiting.saveId, docOf(waiting.doc));
  }

  edit(doc: Doc, now: number): void {
    this.doc = doc;
    this.copy.edited(doc);
    this.auto.edited(doc, now);
  }

  /** **Keep my version** after a conflict, as PageSession's: the copy no longer waits on the person, and the body saves from the newer revision. */
  keepMine(now: number): void {
    this.copy.keptMine();
    this.auto.keepMine(now);
  }

  /** **Add a secret**, or nothing when the page holds 100. */
  add(id: string, now: number): boolean {
    if (this.doc.secrets.length >= SECRETS_MAX) return false;
    this.edit({ ...this.doc, secrets: [...this.doc.secrets, id] }, now);
    return true;
  }

  /** **Delete secret**, which records the deletion before its step reaches autosave. */
  remove(id: string, now: number): void {
    this.deletes.add(id);
    this.edit({ ...this.doc, secrets: this.doc.secrets.filter((x) => x !== id) }, now);
  }

  /** Autosave's save due now, sent as PageSession sends it. */
  take(now: number): SaveRequest | null {
    const req = this.auto.take(now);
    if (req === null) return null;
    const doc = this.auto.pendingDocument();
    if (doc !== null) this.copy.carries(req.saveId, doc);
    this.go(req);
    return req;
  }

  /** A save goes: the deletions hear of it, and the page's store records it in the copy as the pending save first, then sends it. */
  go(req: SaveRequest): void {
    this.deletes.sent(req);
    void this.copy.sending(req);
    this.deletes.going(req);
  }

  /** A save's answer, heard by the deletions, then the copy, then autosave, as PageSession hears it. */
  answer(req: SaveRequest, outcome: SaveOutcome, now: number): void {
    this.heard(req, outcome);
    this.auto.answered(outcome, now);
  }

  /** A save's answer as a closed page's session still hears it: the deletions and the copy alone. */
  heard(req: SaveRequest, outcome: SaveOutcome): void {
    if (outcome.kind === "saved") this.storedRev = Math.max(this.storedRev, outcome.bodyRev);
    this.deletes.answered(req.saveId, outcome);
    this.copy.answered(req.saveId, outcome);
  }

  /** The page closes: the saves it hands its store, each heard by the deletions now and recorded in the copy as it goes. */
  close(now: number): ClosingSave[] {
    const saves = this.auto.close(now);
    for (const { req } of saves) {
      if (!this.copy.knows(req.saveId)) this.copy.carries(req.saveId, this.auto.document());
      this.deletes.sent(req);
    }
    return saves;
  }

  /** The page's store sends a save the page handed it as it closed, from the base it goes from: the copy records it as the pending save first. */
  sends(req: SaveRequest): void {
    void this.copy.sending(req);
    this.deletes.going(req);
  }

  /** The text this tab keeps as it closes, when its close did not say saved, as PageEditor's cleanup keeps it. */
  kept(): KeptText {
    return { doc: this.doc, baseRev: this.storedRev };
  }
}

/** How the server meets a save: stored, stored with its answer lost, lost before it arrived, refused past the revision check, or refused before it. */
export type Answer = "stored" | "lostAfter" | "lostBefore" | "refused" | "trashed";

const LOST: SaveOutcome = { kind: "temporary", why: "network", retryAfter: null };

/** The server's answer to `req` as `how` says, and the outcome the tab hears. */
export function answer(server: Server, req: SaveRequest, how: Answer): SaveOutcome {
  if (how === "refused") return server.refuse(req);
  if (how === "trashed") return server.trashed(req);
  if (how === "lostBefore") return LOST;
  const outcome = server.apply(req);
  return how === "lostAfter" ? LOST : outcome;
}

/**
 * The page closes with `out` on the wire, as PageSession, the page's store
 * and PageEditor close it (D-261202-33): the store answers the save out
 * first, as `outHow` says, then sends each save the page handed it, each
 * answered as `lastHow` says. One that meets no answer with a save handed
 * over behind it goes again first, unchanged, answered as `againHow` says,
 * and its call hears that try's answer alone. The save behind it goes once
 * its outcome is known, built on its revision when it was stored, and stays
 * unsent behind one whose outcome stays unknown: no answer, or a refusal
 * that proves nothing (client/lib/pageStore.ts). The copy and the
 * deletions hear every answer. `check` sees each save as it goes,
 * `follows` set for one behind the save out. Answers whether the session's
 * close says saved: only when the last save answered carried the editor's
 * document and no deletion is owed.
 */
export function closePage(tab: Tab, server: Server, out: SaveRequest | null, outHow: Answer, lastHow: Answer, now: number, check: (req: SaveRequest, follows: boolean) => void = () => undefined, againHow: Answer = lastHow): boolean {
  const settledBefore = tab.auto.settled();
  const handed = tab.close(now);
  const queue = [...(out === null ? [] : [{ req: out, after: null, went: true }]), ...handed.map((c) => ({ ...c, went: false }))];
  const answers = new Map<string, SaveOutcome>();
  let last: { req: SaveRequest; outcome: SaveOutcome } | null = null;
  for (const item of queue) {
    let req = item.req;
    const before = item.after === null ? undefined : answers.get(item.after.saveId);
    if (before !== undefined && (before.kind === "temporary" || provesNothing(before))) {
      tab.heard(req, LOST);
      answers.set(req.saveId, LOST);
      last = { req, outcome: LOST };
      continue;
    }
    if (before?.kind === "saved") req = { ...req, baseRev: before.bodyRev };
    if (!item.went) {
      check(req, item.after !== null);
      tab.sends(req);
    }
    let outcome = answer(server, req, item.went ? outHow : lastHow);
    if (outcome.kind === "temporary" && queue.some((q) => q.after?.saveId === req.saveId)) {
      tab.sends(req);
      outcome = answer(server, req, againHow);
    }
    tab.heard(req, outcome);
    answers.set(req.saveId, outcome);
    last = { req, outcome };
  }
  if (settledBefore) return !tab.deletes.owes();
  return last !== null && last.outcome.kind === "saved" && sameDoc(docOf(last.req.doc), tab.doc) && !tab.deletes.owes();
}
