import type { BodyJson } from "#shared/editor/check.ts";
import { matchKey } from "#shared/pages.ts";
import { fieldOf, OTHER_NAMES, PAGE_TYPE_KEYS } from "#shared/pageTypes.ts";
import { ApiError } from "./api.ts";
import type { SaveOutcome, SaveRequest } from "./autosave.ts";
import { EDITOR_WORDS } from "./editorWords.ts";
import { PAGE_WORDS, pageRefusal } from "./pageWords.ts";
import { provesNothing } from "./saveOutcome.ts";
import { withoutSecrets } from "./secretDeletes.ts";
import { editsIn, partOf, takenFrom, upTo, withoutTyped, type Edits as TypedEdits, type Typed } from "./typedEdits.ts";
import { holdsEdits, KEPT_TEXT_MAX, MAX_KEPT, MAX_LINES, type CopyDrafts, type CopyProps, type DeviceStore, type Edits, type Guard, type KeptField, type KeptNameEdit, type Stuck, type WriteResult } from "./deviceStore.ts";

/*
 * One open page's copy on the device, kept by the tab that holds the page's
 * lock (docs/design/m3-pages.md, section 5.6): the pending body save
 * exactly as sent, the body since, the properties not yet acknowledged,
 * text typed into them and not yet submitted, field values kept apart and
 * lines for the next opening. It is written
 * 300 ms after a change, at once when a save goes or is answered, and
 * deleted once nothing is left unacknowledged. Every write goes through
 * DeviceStore, which checks the epoch and the holder token under
 * `hoard.storage`: a write that finds either moved ends the copy for good,
 * and the editor with it, writing nothing.
 *
 * Generic over the editor's document, so the model tests drive it with
 * strings (autosave.prop.test.ts, deviceCopies.prop.test.ts).
 */

/** A change is in the copy within this long. */
export const COPY_WRITE_MS = 300;

/** Where the page's copy stands, for the status words: nothing to keep, kept, or not kept by the device. */
export type CopyState = "none" | "kept" | "unkept";

export type PageCopyDeps<D> = {
  store: DeviceStore;
  guard: Guard;
  campaign: string;
  /** The page's title as the screen shows it now. */
  title: () => string;
  same: (a: D, b: D) => boolean;
  /** A document as the copy keeps it. */
  json: (doc: D) => BodyJson;
  /** The targets of the links the editor made that a body holds, which a save of the body since carries in `newLinks` (section 5.7). */
  newLinks?: (doc: BodyJson) => Record<string, string>;
  /**
   * The secrets **Delete secret** deleted that the page may still store,
   * kept beside the body since and the pending save, at most 200
   * (docs/design/m4-audiences.md, section 5.9, client/lib/secretDeletes.ts).
   */
  deleted?: () => string[];
  /**
   * Whether the page's deletions still count a save as of unknown outcome,
   * which they decide from its answer before the copy hears it
   * (client/lib/secretDeletes.ts): a refusal that proves nothing keeps the
   * pending save only then, so the copy never sends again a save they let
   * go, every try of which was refused (B2-FABLE-19). Unset, as for the
   * background sender, it keeps it.
   */
  possible?: (saveId: string) => boolean;
  /** Whether the page is a DM page, one with no owner, whose copy an account that stops being a DM loses (section 5.7, D-261206-42). */
  dm?: boolean;
  schedule: (run: () => void, ms: number) => () => void;
  now: () => number;
  /**
   * The epoch moved (`ended`), another tab holds the page (`taken`), or the
   * page's record is gone, as a `404` deletes it (`gone`): the editor stops
   * at once and writes nothing more.
   */
  stopped: (why: "ended" | "taken" | "gone") => void;
  /** The copy's state changed. */
  changed: () => void;
  /** Hears the edits of each write the device took, stamp included, which the page's record holds from then on, until another tab writes it. */
  landed?: (edits: Edits | null) => void;
};

/** Where the body stood as the editor opened: the server's revision and body, or a copy's edits taken up again. */
export type CopyStart<D> = {
  ackRev: number;
  /** The body the server stores at `ackRev` as this tab knows it, or null when it is not on this device. */
  ackDoc: D | null;
  pending: SaveRequest | null;
  pendingDoc: D | null;
  /** The editor's document now, when it differs from what is stored or pending. */
  latest: D | null;
  /** What the copy already held: its start, kept values and lines. */
  edits: Edits | null;
  /**
   * What a copy before this one on the same hold carried over, when the
   * editor loaded another body (M3D-ASTRA-03): the properties not yet
   * acknowledged, the drafts and the field values kept apart. Its body,
   * pending save and mark stay behind.
   */
  carried?: Carried;
};

/** What one copy hands the next on the same hold of the page. */
export type Carried = { props: CopyProps | null; drafts: CopyDrafts | null; kept: KeptField[]; titles?: Record<string, string> | null; written?: TypedEdits };

export class PageCopy<D> {
  readonly #deps: PageCopyDeps<D>;
  #ackRev: number;
  #ackDoc: D | null;
  #pending: SaveRequest | null;
  #pendingDoc: D | null;
  #latest: D | null;
  /** The document each save this tab made carries, by save ID. */
  readonly #docs = new Map<string, D>();
  #props: CopyProps | null = null;
  /** The titles of the pages fields in `#props`, by key, as text (B5-OPUS-16). */
  #titles: Record<string, string> | null = null;
  #drafts: CopyDrafts | null = null;
  /** The edits of the title and the fields this hold left in the page's record, and who hears of those another tab took out of it. */
  #written: TypedEdits;
  #takenOut: ((edits: Typed) => void) | null = null;
  #kept: KeptField[];
  #lines: string[];
  #stuck: Stuck | null;
  /** The save ID of a pending save the background sender built only to delete, while it is the pending one (M4C2-SEC-09). */
  #deletesOnly: string | null;
  #at: number | null;
  #cancel: (() => void) | null = null;
  #last: WriteResult | null = null;
  /** The closing's answer: its last write's when the device did not take that write, or else the release's. */
  #closed: WriteResult | null = null;
  #ended = false;

  constructor(deps: PageCopyDeps<D>, start: CopyStart<D>) {
    this.#deps = deps;
    this.#ackRev = start.ackRev;
    this.#ackDoc = start.ackDoc;
    this.#pending = start.pending;
    this.#pendingDoc = start.pendingDoc;
    if (start.pending !== null && start.pendingDoc !== null) this.#docs.set(start.pending.saveId, start.pendingDoc);
    this.#latest = start.latest;
    this.#props = start.carried?.props ?? start.edits?.props ?? null;
    this.#titles = start.carried?.titles ?? start.edits?.titles ?? null;
    this.#drafts = start.carried?.drafts ?? start.edits?.drafts ?? null;
    this.#written = start.carried?.written ?? editsIn(start.edits);
    this.#kept = start.carried?.kept ?? start.edits?.kept ?? [];
    this.#lines = start.edits?.lines ?? [];
    this.#stuck = start.edits?.stuck ?? null;
    this.#deletesOnly = start.pending !== null && start.edits?.deletesOnly === start.pending.saveId ? start.pending.saveId : null;
    this.#at = start.edits?.at ?? null;
  }

  /**
   * The edits as the copy keeps them now, or null when nothing is
   * unacknowledged. Deletions a save still owes with no save pending keep
   * the editor's document as the body, even when it is the one stored, so
   * a reload or the background sender has a document to name them with,
   * and stay alone when the copy has none.
   */
  edits(): Edits | null {
    const latest = this.#latest;
    const base = this.#pending !== null ? this.#pendingDoc : this.#ackDoc;
    const deleted = this.#deps.deleted?.() ?? [];
    const since = latest !== null && (base === null || !this.#deps.same(latest, base));
    const owed = this.#pending === null && deleted.length > 0 ? (latest ?? this.#ackDoc) : null;
    const body = since ? this.#deps.json(latest) : owed !== null ? this.#deps.json(owed) : null;
    const edits: Edits = {
      campaign: this.#deps.campaign,
      title: this.#deps.title(),
      at: this.#at ?? this.#deps.now(),
      ackRev: this.#ackRev,
      pending: this.#pending,
      body,
      newLinks: body === null ? {} : (this.#deps.newLinks?.(body) ?? {}),
      props: this.#props,
      ...(this.#titles === null ? {} : { titles: this.#titles }),
      drafts: this.#drafts,
      kept: this.#kept,
      lines: this.#lines,
      stuck: this.#stuck,
    };
    // With no document to send them with, as after a save built only to delete met a conflict, they stay alone.
    if (deleted.length > 0) edits.deleted = deleted;
    if (this.#pending !== null && this.#pending.saveId === this.#deletesOnly) edits.deletesOnly = this.#deletesOnly;
    if (this.#deps.dm === true) edits.dm = true;
    if (!holdsEdits(edits)) return null;
    return edits;
  }

  /**
   * Where the copy stands: nothing unacknowledged, kept, or not kept. Only a
   * write that landed keeps. One the device refused, or that found the copy
   * taken by another tab, its record gone or its sign-in ended, keeps
   * nothing this tab has since. Once the copy closed, its last write must
   * have landed and the release must not have found the copy taken or its
   * sign-in ended (H-M5A1-11). Before its first write it counts as kept:
   * the record holds what it was taken up with, and a change is written
   * within 300 ms, so the status words never flash a warning. The status
   * words, the words over text a stop kept, and whether **Reload** asks for
   * that text and the tab's deletions all read this one answer. What the
   * record holds instead is another question (`older()`).
   */
  state(): CopyState {
    if (this.edits() === null) return "none";
    const last = this.#closed ?? this.#last;
    return last === null || last === "ok" ? "kept" : "unkept";
  }

  /**
   * Whether the page's record on the device holds an older text of this
   * tab's: its last write, the closing's included, was one the device had
   * no room for or refused, so the record holds what this tab wrote before.
   * A record another tab took, or whose sign-in ended, may hold that tab's
   * newer text, which the next take-up here must open (M5A1-FABLE-33).
   * Another tab may also write the record after this answer, so the editor
   * leaves out the record's body only while it is still the one this tab
   * last knew (`landed`, M5A1-ASTRA-20).
   */
  older(): boolean {
    const last = this.#closed ?? this.#last;
    return last === "full" || last === "refused";
  }

  /** Whether the copy stopped for good: its sign-in ended, another tab took the page, or this tab let it go. */
  ended(): boolean {
    return this.#ended;
  }

  /** The writer this copy writes as: the hold of the page it was made on. */
  guard(): Guard {
    return this.#deps.guard;
  }

  /** What the next copy on this hold carries over (M3D-ASTRA-03). */
  carry(): Carried {
    return { props: this.#props, drafts: this.#drafts, kept: this.#kept, titles: this.#titles, written: this.#written };
  }

  /**
   * **Use the newer page**: the person deleted the edits this copy kept, so
   * its body since, its pending save and its mark go, and the copy is
   * written at once. Its properties and kept values stay.
   */
  async forgetBody(): Promise<WriteResult> {
    this.#latest = null;
    this.#pending = null;
    this.#pendingDoc = null;
    this.#docs.clear();
    this.#stuck = null;
    return this.flush();
  }

  /**
   * Whether this copy is still its hold's, checked by a write under
   * `hoard.storage` as a body save's is, so a copy's properties sent
   * again never go once its sign-in ended or another tab took the page
   * (M3D-SEC-03).
   */
  async current(): Promise<boolean> {
    if (this.#ended) return false;
    const result = await this.flush();
    // Ended while its write waited for `hoard.storage`, as by a sign-out in this tab: that write may have landed first
    // and said ok, but the copy is no longer the hold's (M3D-ASTRA-13).
    return !this.#ended && result !== "ended" && result !== "taken" && result !== "gone";
  }

  /** The editor's document changed: it is in the copy within 300 ms. */
  edited(doc: D): void {
    if (this.#ended) return;
    this.#latest = doc;
    this.#begin();
    this.#soon();
  }

  /** The document a save this tab made carries. */
  carries(saveId: string, doc: D): void {
    this.#docs.set(saveId, doc);
  }

  /** Whether this copy knows the document a save carries. */
  knows(saveId: string): boolean {
    return this.#docs.has(saveId);
  }

  /** The title, Other names and fields not yet acknowledged, from the page's store. */
  props(props: CopyProps | null): void {
    if (this.#ended || JSON.stringify(props) === JSON.stringify(this.#props)) return;
    this.#props = props;
    if (props !== null) this.#begin();
    this.#soon();
  }

  /** The titles the pages fields in the properties show, by key, written with them (B5-OPUS-16). */
  titles(titles: Record<string, string> | null): void {
    if (this.#ended || JSON.stringify(titles) === JSON.stringify(this.#titles)) return;
    this.#titles = titles;
    this.#soon();
  }

  /** The text typed and not yet submitted, from the page's store: in the copy within 300 ms, as the body is (M3D-ASTRA-06). */
  drafts(drafts: CopyDrafts | null): void {
    if (this.#ended || JSON.stringify(drafts) === JSON.stringify(this.#drafts)) return;
    this.#drafts = drafts;
    if (drafts !== null) this.#begin();
    this.#soon();
  }

  /**
   * A body save goes: the copy records it as the pending save, exactly as
   * sent, before it goes, so a reload resends it rather than saving its
   * edits again from an older base. False when the copy found its sign-in
   * or its page moved on, and then nothing goes.
   */
  async sending(req: SaveRequest): Promise<boolean> {
    if (this.#ended) return false;
    this.#pending = req;
    this.#pendingDoc = this.#docs.get(req.saveId) ?? null;
    this.#begin();
    const result = await this.flush();
    return !this.#ended && result !== "ended" && result !== "taken" && result !== "gone";
  }

  /**
   * A body save's answer. Saved, the copy forgets the save and what it
   * carried. A conflict or a refusal keeps its edits as the body since,
   * marked so the page says why. A temporary failure or a sign-in that
   * ended elsewhere keeps the save to go again unchanged, and so does a
   * refusal that proves nothing of an earlier try whose answer was lost,
   * marked: its outcome is not known, so the page's next opening or the
   * background sender sends it again first (docs/design/m4-audiences.md,
   * section 5.9).
   */
  answered(saveId: string, outcome: SaveOutcome): void {
    if (this.#ended || this.#pending?.saveId !== saveId) return;
    const carried = this.#pendingDoc;
    switch (outcome.kind) {
      case "saved":
        this.#ackRev = outcome.bodyRev;
        this.#ackDoc = carried;
        this.#pending = null;
        this.#pendingDoc = null;
        this.#docs.delete(saveId);
        this.#stuck = null;
        break;
      case "temporary":
      case "signed_out":
        return;
      case "refused":
        if (provesNothing(outcome) && this.#deps.possible?.(saveId) !== false) this.#stuck = this.#onlyDeletes(saveId) ? null : stuckBy(outcome.code);
        else this.#backToBody(carried, stuckBy(outcome.code));
        break;
      case "conflict":
        this.#backToBody(carried, "conflict");
        break;
    }
    void this.flush();
  }

  /**
   * The pending save will not be stored: its edits stay as the body since,
   * marked so the page says why. One the background sender built only to
   * delete, with no edit since, leaves the deletions alone, never the
   * server's older document as the DM's text (M4C2-SEC-09).
   */
  #backToBody(carried: D | null, stuck: Stuck | null): void {
    const alone = this.#onlyDeletes(this.#pending?.saveId ?? "");
    if (!alone) this.#latest ??= carried;
    else this.#latest = null;
    this.#pending = null;
    this.#pendingDoc = null;
    this.#stuck = alone ? null : stuck;
  }

  /** Whether `saveId` is a pending save the background sender built only to delete, and the editor has changed nothing since. */
  #onlyDeletes(saveId: string): boolean {
    if (saveId !== this.#deletesOnly) return false;
    return this.#latest === null || (this.#pendingDoc !== null && this.#deps.same(this.#latest, this.#pendingDoc));
  }

  /** **Keep my version** after a conflict: the page no longer waits on the person. */
  keptMine(): void {
    if (this.#stuck === "conflict") this.#stuck = null;
  }

  /** Field values the page's type no longer has, kept apart from the rest until the person copies or discards them (M3-ASTRA-10). */
  keep(fields: readonly KeptField[]): void {
    if (this.#ended || fields.length === 0) return;
    const bounded = withKept(this.#kept, this.#lines, fields);
    this.#kept = bounded.kept;
    this.#lines = bounded.lines;
    this.#begin();
    void this.flush();
  }

  /** **Discard** for a field value kept apart. */
  dropKept(key: string): void {
    this.#kept = this.#kept.filter((k) => k.key !== key);
    void this.flush();
  }

  /** The lines the copy keeps for the page's next opening, such as one added as it shows. */
  lines(): readonly string[] {
    return this.#lines;
  }

  /** The lines the copy kept for this opening have shown. */
  linesShown(): void {
    if (this.#lines.length === 0) return;
    this.#lines = [];
    void this.flush();
  }

  /**
   * Tells `heard` the edits another tab of this device took out of the
   * page's record since this copy wrote them there: its own edits that were
   * stored, and the older ones a later edit of its went over. They are in
   * this copy no more, and neither they nor any from before them may go
   * from here (TYP-OPUS-7).
   */
  onTakenOut(heard: (edits: Typed) => void): void {
    this.#takenOut = heard;
  }

  /** The edits of the title and the fields this hold left in the page's record, for the store's next hold to find what was taken out meanwhile. */
  written(): TypedEdits {
    return this.#written;
  }

  /** Writes the copy now, as a handoff or a page that closes needs, answering what the device said. */
  async flush(): Promise<WriteResult> {
    this.#cancel?.();
    this.#cancel = null;
    if (this.#ended) return "ended";
    let taken: Typed = {};
    let edits: Edits | null = null;
    const result = await this.#deps.store.write(this.#deps.guard, (stored) => {
      taken = takenFrom(this.#written, stored);
      ({ props: this.#props, drafts: this.#drafts } = withoutTyped({ props: this.#props, drafts: this.#drafts }, upTo(taken)));
      edits = stamped(this.edits(), stored);
      return edits;
    });
    if (result === "ok") {
      this.#written = editsIn(edits);
      this.#deps.landed?.(edits);
    }
    if (this.#ended) return result;
    if (Object.keys(taken).length > 0) this.#takenOut?.(taken);
    this.#last = result;
    if (this.edits() === null) this.#at = null;
    if (result === "ended" || result === "taken" || result === "gone") {
      this.end();
      this.#deps.stopped(result);
    }
    this.#deps.changed();
    return result;
  }

  /**
   * The tab may go at any moment: a change still inside its 300 ms is
   * written now, under the same checks, and with none waiting nothing is
   * written (PLAY-1).
   */
  leaving(): void {
    if (this.#cancel !== null) void this.flush();
  }

  /**
   * The page closes with this tab's last writes answered: the copy is
   * written a last time, then the page is let go. It answers the last
   * write's answer when the device did not take that write, or else the
   * release's. A release after a write the device refused still answers
   * `ok`, since it finds the older edits in the record and leaves them. A
   * copy that had ended is not released and answers its closing write's
   * answer, `ended` when nothing was written, so what was typed after its
   * last write never counts as kept (M5A1-ASTRA-19).
   */
  async close(): Promise<WriteResult> {
    const written = await this.flush();
    if (this.#ended) {
      // Never over a close that completed: a second one writes nothing and knows less.
      this.#closed ??= written;
      return written;
    }
    this.end();
    const released = await this.#deps.store.release(this.#deps.guard);
    this.#closed = written === "ok" ? released : written;
    return this.#closed;
  }

  /** **Discard my changes**: the copy goes, and with it the edits this tab kept. */
  async discard(): Promise<WriteResult> {
    this.end();
    return this.#deps.store.discard(this.#deps.guard);
  }

  /** Stops for good: no write follows, whatever answers later. */
  end(): void {
    this.#ended = true;
    this.#cancel?.();
    this.#cancel = null;
  }

  #begin(): void {
    this.#at ??= this.#deps.now();
  }

  #soon(): void {
    if (this.#cancel !== null || this.#ended) return;
    this.#cancel = this.#deps.schedule(() => {
      this.#cancel = null;
      void this.flush();
    }, COPY_WRITE_MS);
  }
}

/**
 * `edits` with their stamp (M5A1-ASTRA-22): the one the record holds while
 * the body stays as it was, as a title's write or a closing with nothing
 * typed leaves it, else a new one. A record with no stamp yet gets one, so
 * the tab that wrote it can tell it from then on.
 */
function stamped(edits: Edits | null, stored: Edits | null): Edits | null {
  if (edits === null) return null;
  const body = (of: Edits) => JSON.stringify(of.body ?? of.pending?.doc ?? null);
  const kept = stored?.stamp !== undefined && body(stored) === body(edits) ? stored.stamp : undefined;
  return { ...edits, stamp: kept ?? crypto.randomUUID() };
}

/**
 * A copy taken up as the page reads at `readRev` now (section 5.6): a
 * pending save the background sender built only to delete, from a read
 * older than that, is settled by it, since it can only be stored as the
 * revision after its base, which this read either holds or passed. It goes
 * no more, and its deletions stay with the copy's, for the editor to name
 * against the page as read, never opening on the server's older document
 * as the DM's text (M4C2-SEC-09).
 */
export function settledByRead(edits: Edits, readRev: number | null): Edits {
  const pending = edits.pending;
  if (pending === null || edits.deletesOnly !== pending.saveId || readRev === null || readRev <= pending.baseRev) return edits;
  const { deletesOnly: _settled, deleted: _kept, ...rest } = edits;
  const deleted = [...new Set([...(pending.deleted ?? []), ...(edits.deleted ?? [])])].sort();
  return { ...rest, pending: null, ...(deleted.length > 0 ? { deleted } : {}) };
}

/** Whether a copy taken up holds deletions alone: no body since and no pending save, as the background sender leaves one after a conflict. */
export function holdsDeletionsAlone(edits: Edits | null): edits is Edits & { deleted: string[] } {
  return edits !== null && edits.pending === null && edits.body === null && (edits.deleted?.length ?? 0) > 0;
}

/** The page as one read gave it to an editor: its body, and the revision that body is at. */
export type PageRead = { body: unknown; rev: number };

/**
 * A copy an editor takes up with the page's lock, against `read`, the
 * newest read the editor has, whose body and revision come from one answer
 * and go together (M4C2-ASTRA-09): a pending save the background sender
 * built only to delete goes no more once that read is past its base
 * (`settledByRead()`), and a copy left with deletions alone opens on that
 * read's body with the secrets it deleted taken out, as the sender builds
 * its save. `body` is null when the editor opens on the copy's own body.
 */
export function takenAt(edits: Edits, read: PageRead): { edits: Edits; body: BodyJson | null } {
  const settled = settledByRead(edits, read.rev);
  return { edits: settled, body: holdsDeletionsAlone(settled) ? withoutSecrets(read.body as BodyJson, new Set(settled.deleted)) : null };
}

/** The mark a refusal leaves on a copy, so the page and the header say why it waits. */
export function stuckBy(code: string): Stuck | null {
  switch (code) {
    case "read_only":
      return "read_only";
    case "campaign_archived":
      return "archived";
    case "page_in_trash":
      return "trashed";
    default:
      return "refused";
  }
}

/** A kept field value's label, from the first type that has the key, since the type the value was typed for is gone. */
export function keptLabel(draftKey: string): string {
  const key = partOf(draftKey);
  for (const type of PAGE_TYPE_KEYS) {
    const label = fieldOf(type, key)?.label;
    if (label !== undefined) return label;
  }
  const words = key.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A copy's title as a value kept apart with `why`, by default that the page was given another (D-261223-47). */
export function keptTitle(title: string, why: string = PAGE_WORDS.titleChanged): KeptField {
  return { key: "title", label: keptLabel("title"), value: title, why };
}

/**
 * The words of a refusal that is about a copy's title alone, the page
 * given another title or its alias set or removed since, or null for any
 * other. The title is then kept apart and the rest of the copy goes on.
 */
export function titleRefusal(err: unknown): string | null {
  return err instanceof ApiError && (err.code === "title_changed" || err.code === "alias_changed") ? pageRefusal(err, { change: true }) : null;
}

/**
 * Other names that could not be saved, as values kept apart with `why`:
 * each name to add as a value, and each name to remove as a clear that
 * names it (M3D-R4-OPUS-4). Each is keyed by its name's key, so keeping a
 * name apart again replaces it rather than a different name's, and a
 * second refusal never drops the first's (M4-NAMES-BASE).
 */
export function keptNames(edits: readonly KeptNameEdit[], why: string): KeptField[] {
  const label = keptLabel(OTHER_NAMES);
  return edits.map((edit): KeptField => {
    if ("add" in edit) return { key: `${OTHER_NAMES}+${nameKey(edit.add)}`, label, value: edit.add, why };
    // A respelling keeps the spelling the person meant as its value, with the one stored, under the name's add key.
    if ("respell" in edit) return { key: `${OTHER_NAMES}+${nameKey(edit.to)}`, label, value: edit.to, respelled: edit.respell, why };
    return { key: `${OTHER_NAMES}-${nameKey(edit.remove)}`, label, value: null, removed: edit.remove, why };
  });
}

/**
 * A kept name's key past its prefix: its whole `matchKey()`, so two names
 * are one kept value only when they are one name by key (round 2,
 * ASTRA-04, OPUS-6). A name with no letters or digits, or whose key would
 * pass the record's bound, as decomposition can lengthen a key, is keyed
 * as written after `=`, which no key holds, so the two forms never meet.
 */
function nameKey(name: string): string {
  const key = matchKey(name);
  return key !== "" && key.length <= KEPT_TEXT_MAX ? key : `=${name}`;
}

/**
 * `fields` kept apart beside `kept`, each replacing one of its key, within
 * the record's bound, which no page reaches (a unit test pins it), so a
 * copy never fails its own shape and goes whole. Past it the oldest go,
 * and `lines` gains the line that says so, never silently (M3D-ASTRA-19).
 * Every place that keeps values apart in a copy goes through it.
 */
export function withKept(kept: readonly KeptField[], lines: readonly string[], fields: readonly KeptField[]): { kept: KeptField[]; lines: string[] } {
  const keys = new Set(fields.map((f) => f.key));
  const all = [...kept.filter((k) => !keys.has(k.key)), ...fields];
  const dropped = all.length > MAX_KEPT && !lines.includes(EDITOR_WORDS.keptDropped);
  return { kept: all.slice(-MAX_KEPT), lines: dropped ? [...lines, EDITOR_WORDS.keptDropped].slice(-MAX_LINES) : [...lines] };
}
