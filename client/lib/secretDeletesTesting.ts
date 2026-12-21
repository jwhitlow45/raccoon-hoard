import { SECRETS_MAX, type BodyJson } from "#shared/editor/check.ts";
import { secretIds } from "#shared/editor/secrets.ts";
import { prepareDocument } from "../editor/session.ts";
import { Autosave, type ClosingSave, type SaveOutcome, type SaveRequest } from "./autosave.ts";
import type { DeviceStore, Edits, Guard } from "./deviceStore.ts";
import { PageCopy } from "./pageCopy.ts";
import { SecretDeletes } from "./secretDeletes.ts";

/*
 * A DM's page in one tab and the server that stores it, for the tests of
 * client/lib/secretDeletes.ts. The tab wires autosave, the deletions and
 * the page's copy on the device as client/editor/PageEditor.tsx and
 * client/editor/session.ts wire them: each save checked by
 * `prepareDocument()`, the deletions told of each save as it goes and of
 * each answer before the copy and autosave, and a copy taken up as
 * `openCopy()` takes it up, from the page's fresh read. The server keeps
 * the save route's rule for secrets.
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

/**
 * The save route's rule for secrets (docs/design/m4-audiences.md, section
 * 5.9): a save from the stored revision keeps the secrets its document
 * holds and each stored one it leaves out that `deleted` does not name, and
 * a save already stored answers as it did, by its save ID.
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

  apply(req: SaveRequest): SaveOutcome {
    if (req.saveId === this.lastSave && this.rev === req.baseRev + 1) return { kind: "saved", bodyRev: this.rev };
    if (this.rev !== req.baseRev) return { kind: "conflict", bodyRev: this.rev };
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

  /** A save the server refuses for its page's space, which an edit may fix, or answers as `apply()` would before that check. */
  refuse(req: SaveRequest): SaveOutcome {
    if (req.saveId === this.lastSave && this.rev === req.baseRev + 1) return { kind: "saved", bodyRev: this.rev };
    if (this.rev !== req.baseRev) return { kind: "conflict", bodyRev: this.rev };
    return { kind: "refused", code: "page_space", detail: { max: 1, cap: "campaign" } };
  }
}

export type TabStart = {
  /** The page as the tab read it. */
  read: { rev: number; doc: Doc };
  /** The page's copy on the device the tab takes up, or null. */
  copy: Edits | null;
  ids: () => string;
  store: DeviceStore;
  guard: Guard;
};

/** One tab that edits the page and keeps its copy. */
export class Tab {
  doc: Doc;
  readonly deletes = new SecretDeletes();
  readonly auto: Autosave<Doc>;
  readonly copy: PageCopy<Doc>;

  constructor({ read, copy: kept, ids, store, guard }: TabStart) {
    const pending = kept?.pending ?? null;
    const pendingDoc = pending === null ? null : docOf(pending.doc);
    const bodySince = kept !== null && kept.body !== null && !(pending === null && sameDoc(read.doc, docOf(kept.body)));
    const resuming = kept !== null && (pending !== null || bodySince) ? kept : null;
    // The editor opens on the copy's body, or its pending save's, as copyBody() gives it.
    this.doc = kept?.body ? docOf(kept.body) : (pendingDoc ?? read.doc);
    this.deletes.start(asBody(read.doc), asBody(this.doc), resuming === null ? null : { deleted: [...(pending?.deleted ?? []), ...(resuming.deleted ?? [])], pending });
    this.copy = new PageCopy<Doc>(
      {
        store,
        guard,
        campaign: CAMPAIGN,
        title: () => "Saltmere",
        same: sameDoc,
        json: asBody,
        deleted: () => this.deletes.kept(),
        dm: true,
        schedule: () => () => undefined,
        now: () => 0,
        stopped: () => undefined,
        changed: () => undefined,
      },
      {
        ackRev: resuming?.ackRev ?? read.rev,
        ackDoc: resuming === null ? read.doc : null,
        pending,
        pendingDoc,
        latest: resuming !== null && bodySince ? this.doc : null,
        edits: kept === null ? null : { ...kept, body: null, pending: null },
      },
    );
    this.auto = new Autosave<Doc>({
      rev: resuming?.ackRev ?? read.rev,
      doc: this.doc,
      same: sameDoc,
      prepare: (doc) => prepareDocument(asBody(doc), { deleted: (json) => this.deletes.deleted(json) }),
      newId: ids,
      live: () => true,
      owes: () => this.deletes.owes(),
      ...(resuming === null ? {} : { resume: pending !== null && pendingDoc !== null ? { pending, pendingDoc } : { pending: null, unsaved: true as const } }),
    });
  }

  edit(doc: Doc, now: number): void {
    this.doc = doc;
    this.copy.edited(doc);
    this.auto.edited(doc, now);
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

  /** A save goes: the deletions hear of it, and the page's store records it in the copy as the pending save first. */
  go(req: SaveRequest): void {
    this.deletes.sent(req);
    void this.copy.sending(req);
  }

  /** A save's answer, heard by the deletions, then the copy, then autosave, as PageSession hears it. */
  answer(req: SaveRequest, outcome: SaveOutcome, now: number): void {
    this.deletes.answered(req.saveId, outcome);
    this.copy.answered(req.saveId, outcome);
    this.auto.answered(outcome, now);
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

  /** The page's store sends a save the page handed it as it closed: the copy records it as the pending save first. */
  sends(req: SaveRequest): void {
    void this.copy.sending(req);
  }

  /** The copy's record as the device would store it now. */
  record(): string {
    return JSON.stringify({ v: 1, holder: "t", edits: this.copy.edits() });
  }
}
