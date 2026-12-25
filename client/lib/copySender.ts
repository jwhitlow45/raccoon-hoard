import { checkDocument, type BodyJson } from "#shared/editor/check.ts";
import { mentionHandles, unlinkHandles } from "#shared/editor/handles.ts";
import { secretIds } from "#shared/editor/secrets.ts";
import type { Page, PropertiesInput } from "#shared/pages.ts";
import { OTHER_NAMES } from "#shared/pageTypes.ts";
import { ApiError } from "./api.ts";
import type { SaveRequest } from "./autosave.ts";
import { changedNames, holdsEdits, keptValue, mergeNames, NAMES_MAX, ownEdits, propertiesInput, waitsOnPerson, withSent, withTitle, type CopyDrafts, type CopyProps, type DeviceStore, type Edits, type Guard, type KeptField } from "./deviceStore.ts";
import type { EpochKeeper } from "./epoch.ts";
import { dmAnswer } from "./fence.ts";
import { unlinkedWords } from "./linkWords.ts";
import { refusedForMore } from "./moreSee.ts";
import { keptLabel, keptNames, keptTitle, stuckBy, titleRefusal, withKept } from "./pageCopy.ts";
import { PAGE_WORDS } from "./pageWords.ts";
import { provesNothing, saveFailure } from "./saveOutcome.ts";
import { withoutSecrets } from "./secretDeletes.ts";
import { draftsWithout, keysOf, later, TITLE, withoutKeys } from "./typedEdits.ts";

/*
 * Sending the copies kept on this device (docs/design/m3-pages.md, section
 * 5.6). When the app starts signed in, when the browser comes back online
 * and when a tab becomes visible, a tab sends each of the account's copies
 * whose page answers, oldest first: the pending save first, exactly as it
 * was sent, then the edits since, then the properties, as autosave does. It
 * sends a copy only while it holds that page's lock, taking it when no tab
 * holds it, so a page open for editing anywhere is its editor's to send.
 *
 * Every send checks just before it goes, after every wait, that the stored
 * epoch is the one the run started under, that the run still holds the
 * page's lock, and that the page's copy is still the run's, by its holder
 * token (M3D-ASTRA-02), and every copy write checks the epoch and the token
 * under `hoard.storage`. So nothing goes or is written back for a sign-in
 * that ended or a page another tab took, by **Discard and edit here** or by
 * asking with **Edit here**, which the run answers by letting the page go
 * once the request it has out is answered (M3D-OPUS-9).
 *
 * A copy that meets a conflict or a refusal stays, marked so the header
 * says "1 page not saved", and waits for its page's next opening, where
 * the person chooses: the sender skips it (D-261202-37). A page that is
 * gone takes its copy with it. A run that meets a temporary failure stops,
 * and says when to try again, as autosave would (M3D-ASTRA-08).
 */

export type SenderDeps = {
  store: DeviceStore;
  epochs: Pick<EpochKeeper, "mine" | "heard">;
  /** The account this tab shows signed in now, or null. */
  account: () => string | null;
  /**
   * Runs `run` while holding the page's lock, when no tab holds it, and
   * answers its result, or null when a tab holds the page. `held` turns
   * false once another tab took the lock or asked for the page.
   */
  withPageLock: <T>(account: string, page: string, run: (held: () => boolean) => Promise<T>) => Promise<T | null>;
  /** The page routes, each bound to the session this run began under. */
  net: {
    read: (campaign: string, page: string) => Promise<Page>;
    saveBody: (campaign: string, page: string, req: SaveRequest) => Promise<unknown>;
    setProperties: (campaign: string, page: string, props: PropertiesInput) => Promise<unknown>;
  };
  token: () => string;
  newId: () => string;
  /** This device's session ended elsewhere (`401 no_session`): the copies stay for the same person's next sign-in. */
  signedOut: () => void;
  /** A page answered `404` and its copy, holding unsaved edits, went, so the page screen says so when it shows the page. */
  gone?: (page: string) => void;
  /**
   * A DM page's copy went because the account is no DM of its campaign
   * any more (docs/design/m4-audiences.md, section 5.7, D-261206-42), so
   * the page screen says so when it shows the page.
   */
  formerDm?: (page: string) => void;
};


/** What one copy's send came to: go on to the next copy, or stop the run, as offline or once the sign-in ended. */
type Next = "next" | "stop";

/** How a run ended: whether it stopped on a temporary failure, to try again later, and after how long the server asked. */
export type RunResult = { temporary: boolean; retryAfter: number | null };

export class CopySender {
  readonly #deps: SenderDeps;
  #running: Promise<RunResult> | null = null;
  #again = false;
  /** Set when this run stopped on a temporary failure: the `Retry-After` its answer gave, or null. */
  #temporary: { retryAfter: number | null } | null = null;

  constructor(deps: SenderDeps) {
    this.#deps = deps;
  }

  /**
   * Sends the account's copies, once at a time: a call while a run goes
   * asks for one more after it. Settles once no run is left, saying whether
   * the last one stopped on a temporary failure.
   */
  run(): Promise<RunResult> {
    if (this.#running !== null) {
      this.#again = true;
      return this.#running;
    }
    const running = (async (): Promise<RunResult> => {
      do {
        this.#again = false;
        this.#temporary = null;
        await this.#runOnce();
      } while (this.#again);
      const temporary = this.#temporary as { retryAfter: number | null } | null;
      return { temporary: temporary !== null, retryAfter: temporary?.retryAfter ?? null };
    })().finally(() => {
      if (this.#running === running) this.#running = null;
    });
    this.#running = running;
    return running;
  }

  async #runOnce(): Promise<void> {
    const account = this.#deps.account();
    const epoch = this.#deps.epochs.mine();
    if (account === null || epoch === null) return;
    for (const { page, edits } of this.#deps.store.copies(account)) {
      if (this.#deps.epochs.mine() !== epoch || this.#deps.account() !== account) return;
      // A conflict or a refusal waits for the page's next opening, where the person chooses (D-261202-37).
      if (waitsOnPerson(edits)) continue;
      const next = await this.#deps.withPageLock(account, page, (held) => this.#sendOne({ account, page, epoch, token: this.#deps.token() }, held));
      if (next === "stop") return;
    }
  }

  /**
   * The run's fence for one copy, checked just before each request and
   * each write, and again under `hoard.storage` for a claim: null while it
   * stands, `stop` once the sign-in it began under, or its epoch and mark,
   * is no longer this tab's and the stored one, and `next` once another tab
   * took the page or asked for it, or its record is no longer this run's
   * (M3D-ASTRA-02).
   */
  #fence(guard: Guard, held: () => boolean, record = true): Next | null {
    if (this.#deps.account() !== guard.account || this.#deps.epochs.mine() !== guard.epoch || this.#deps.store.epochRaw() !== guard.epoch) return "stop";
    if (!held() || (record && this.#deps.store.record(guard.account, guard.page)?.holder !== guard.token)) return "next";
    return null;
  }

  /** The run stops on a temporary failure, and tries again on autosave's steps, or after the server's `Retry-After`. */
  #stopFor(err: unknown): Next {
    const outcome = saveFailure(err);
    this.#temporary = { retryAfter: outcome.kind === "temporary" ? outcome.retryAfter : null };
    return "stop";
  }

  /**
   * A page gone takes its copy, and the page screen hears of it, whichever
   * of the two meets the `404` first. The account can no longer read the
   * page, so the copy goes whatever tab holds it now, under the run's epoch
   * and mark (M3D-SEC-09): a tab that took the page meanwhile finds its
   * record gone at its next write.
   */
  async #forget(guard: Guard): Promise<void> {
    if (this.#deps.account() !== guard.account) return;
    if (await this.#deps.store.forget(guard.account, guard.epoch, { page: guard.page })) this.#deps.gone?.(guard.page);
  }

  /**
   * A DM page's copy, whatever it holds, once the account is no DM there:
   * text another DM moved into a secret after the copy was made carries no
   * mark of it, so the copy cannot be sent or kept read only
   * (D-261206-42). The page screen hears of it.
   */
  async #forgetFormerDm(guard: Guard): Promise<void> {
    if (this.#deps.account() !== guard.account) return;
    if (await this.#deps.store.forget(guard.account, guard.epoch, { page: guard.page })) this.#deps.formerDm?.(guard.page);
  }

  /**
   * Writes the copy, answering whether the run still holds it. A write the
   * device refuses stops the copy as it was, so nothing goes that it does
   * not record first. Its properties stay as stored, which a page screen
   * may have taken keys from meanwhile (`strip()`), or, where `edits` is a
   * function, are made from those under the same lock (M3D-R4-OPUS-2,
   * M3D-ASTRA-25).
   */
  async #write(guard: Guard, edits: Edits | null | ((stored: CopyProps | null, titles: Titles) => Edits)): Promise<boolean> {
    const result = await this.#deps.store.write(guard, (stored) => {
      const props = stored?.props ?? null;
      // The titles of the stored properties' pages fields move with them (B5-OPUS-16).
      const titles = stored?.titles;
      if (typeof edits === "function") return edits(props, titles);
      return edits === null ? null : withTitles({ ...edits, props }, titles);
    });
    if (result === "ended") this.#deps.epochs.heard();
    return result === "ok";
  }

  /** The copy's properties as stored now, read under `hoard.storage`, or where the run goes once it no longer holds the copy (M3D-SEC-16). */
  async #storedProps(guard: Guard): Promise<{ props: CopyProps | null } | { next: Next }> {
    const read = await this.#deps.store.read(guard);
    if (read.kind === "ok") return { props: read.edits?.props ?? null };
    if (read.kind === "ended") {
      this.#deps.epochs.heard();
      return { next: "stop" };
    }
    return { next: "next" };
  }

  async #sendOne(guard: Guard, held: () => boolean): Promise<Next> {
    const { store, net } = this.#deps;
    // Under the run's fence, asked again under `hoard.storage`: a page another tab took or asked for meanwhile is left to it.
    const claimed = await store.claim(guard, () => this.#fence(guard, held, false) === null);
    if (claimed.kind === "ended") {
      this.#deps.epochs.heard();
      return "stop";
    }
    if (claimed.kind !== "ok") return "next";
    let edits = claimed.edits;
    // A copy that holds only deletions still goes on to the page's read, which its save is made from.
    if (edits === null || waitsOnPerson(edits) || (edits.pending === null && edits.body === null && edits.props === null && (edits.deleted ?? []).length === 0)) {
      await store.release(guard);
      return "next";
    }
    let page: Page;
    try {
      const fenced = this.#fence(guard, held);
      if (fenced !== null) return fenced;
      page = await net.read(edits.campaign, guard.page);
    } catch (err) {
      return this.#unread(guard, err);
    }
    // The sender's reads never preview, so an answer not made for a DM says the account is no DM here any more.
    if (edits.dm === true && !dmAnswer(page)) {
      await this.#forgetFormerDm(guard);
      return "next";
    }
    if (!page.canEdit) {
      // A role that no longer writes, an archived campaign or the trash: the copy waits, and its page says why.
      await this.#write(guard, { ...edits, stuck: page.trashed ? "trashed" : "read_only" });
      return "next";
    }
    // The secrets the page stores as read, which a DM reads all of with no preview: a deletion the copy kept is named
    // only for one of them, so a save's `deleted` stays within the page's 100 (client/lib/secretDeletes.ts). Each save
    // stored moves them, and the document the page then stores is that save's, as the read's is before any.
    const stored = new Set((page.secrets ?? []).map((s) => s.id));
    let storedDoc: StoredDoc | null = page.bodyRev === null ? null : { rev: page.bodyRev, doc: page.body as BodyJson };
    if (edits.pending !== null) {
      const pending = edits.pending;
      const sent = await this.#sendBody(guard, held, edits, pending, stored);
      if (sent.next !== null) return sent.next;
      edits = sent.edits;
      // Stored with no body since, the page's document is the pending save's, at the revision it was stored as. A link
      // refused instead leaves a body since, which goes next.
      if (edits.pending === null && edits.body === null) storedDoc = { rev: edits.ackRev, doc: pending.doc };
    }
    // A body built here only to delete is the server's document, not the DM's text, and its save is marked so.
    const owed = edits.body === null;
    edits = owedOnly(edits, stored, storedDoc);
    const deletesOnly = owed && edits.body !== null;
    // A save that meets `link_refused` for page links alone comes back as the body since, those links plain text, and goes
    // once more. Each try turns at least one link into text, so the bound only stops a server that refuses without end.
    for (let tries = 0; edits.body !== null; tries++) {
      const checked = checkDocument(edits.body);
      if (!checked.ok || tries >= LINK_TRIES) {
        await this.#write(guard, { ...edits, stuck: "refused" });
        return "next";
      }
      // The body goes as a save of its own, recorded as the pending save before it goes, with the secrets it deletes,
      // which the pending save keeps from then on.
      const req: SaveRequest = { baseRev: edits.ackRev, saveId: this.#deps.newId(), doc: checked.doc, newLinks: edits.newLinks };
      const inBody = new Set(secretIds(checked.doc));
      const deleted = (edits.deleted ?? []).filter((id) => stored.has(id) && !inBody.has(id)).sort();
      if (deleted.length > 0) req.deleted = deleted;
      edits = withoutDeleted({ ...withoutMark(edits), pending: req, body: null, newLinks: {}, ...(deletesOnly ? { deletesOnly: req.saveId } : {}) });
      if (!(await this.#write(guard, edits))) return "next";
      const sent = await this.#sendBody(guard, held, edits, req, stored);
      if (sent.next !== null) return sent.next;
      edits = sent.edits;
    }
    const sent = await this.#sendProps(guard, held, edits, page);
    if (sent.next !== null) return sent.next;
    edits = sent.edits;
    if (!holdsEdits(edits)) {
      await store.discard(guard);
      return "next";
    }
    // Kept field values and lines wait for the page's next opening.
    await this.#write(guard, edits);
    await store.release(guard);
    return "next";
  }

  /** The page's read failed: a page gone takes its copy, a sign-in that ended stops the run, and anything else leaves the copy for later. */
  async #unread(guard: Guard, err: unknown): Promise<Next> {
    // An answer that could not be read, as one that is not JSON or cut off, fails for now, as it does for autosave (M3D-ASTRA-08).
    if (!(err instanceof ApiError)) return this.#stopFor(err);
    if (err.code === "not_found") {
      await this.#forget(guard);
      return "next";
    }
    if (err.code === "no_session") {
      this.#deps.signedOut();
      return "stop";
    }
    if (err.code === "session_changed") return "stop";
    return saveFailure(err).kind === "temporary" ? this.#stopFor(err) : "next";
  }

  /**
   * Sends one body save and answers the copy as it then stands, or where
   * the run goes when it must not go on with this copy. A save stored
   * moves `stored`, the page's secrets, by the server's rule.
   */
  async #sendBody(guard: Guard, held: () => boolean, edits: Edits, req: SaveRequest, stored: Set<string>): Promise<{ next: Next; edits: Edits } | { next: null; edits: Edits }> {
    const fenced = this.#fence(guard, held);
    if (fenced !== null) return { next: fenced, edits };
    let outcome;
    try {
      const answer = (await this.#deps.net.saveBody(edits.campaign, guard.page, req)) as { bodyRev?: unknown };
      outcome = typeof answer?.bodyRev === "number" ? { kind: "saved" as const, bodyRev: answer.bodyRev } : saveFailure(new Error("an answer without a revision"));
    } catch (err) {
      if (err instanceof ApiError && err.code === "session_changed") return { next: "stop", edits };
      outcome = saveFailure(err);
    }
    // A save built only to delete, from the sender's read, holds the server's document then, never the DM's text: a
    // conflict or a refusal that would leave it for the page leaves the deletions alone, which the next run builds
    // again from its own read, one read a run (M4C2-SEC-09). A body since an editor wrote meanwhile is the DM's own.
    const deletesOnly = edits.deletesOnly === req.saveId && edits.body === null;
    switch (outcome.kind) {
      case "saved": {
        for (const id of req.deleted ?? []) stored.delete(id);
        for (const id of secretIds(req.doc)) stored.add(id);
        const next: Edits = { ...withoutMark(edits), pending: null, ackRev: outcome.bodyRev, stuck: null };
        return (await this.#write(guard, next)) ? { next: null, edits: next } : { next: "next", edits: next };
      }
      case "temporary":
        this.#temporary = { retryAfter: outcome.retryAfter };
        return { next: "stop", edits };
      case "signed_out":
        this.#deps.signedOut();
        return { next: "stop", edits };
      case "conflict": {
        // The copy stays, its edits as the body since, until the person opens the page and chooses.
        await this.#write(guard, deletesOnly ? deletionsAlone(edits, req) : backToBody(edits, req, "conflict"));
        return { next: "next", edits };
      }
      case "refused": {
        if (outcome.code === "not_found") {
          await this.#forget(guard);
          return { next: "next", edits };
        }
        // A DM page that answers read only has no DM writing it here any more: no other O writes a page with no owner.
        if (outcome.code === "read_only" && edits.dm === true) {
          await this.#forgetFormerDm(guard);
          return { next: "next", edits };
        }
        const refused = outcome.code === "link_refused" ? outcome.detail.links : undefined;
        const handles = new Set(Array.isArray(refused) ? refused.filter((h): h is string => typeof h === "string") : []);
        // A refused mention is never turned into text by a device: the copy waits, marked, until the DM opens the page
        // and removes the link (docs/design/m4-audiences.md, sections 5.7 and 5.11, D-261206-46). A refused page link,
        // whose text was typed, becomes text, and the body goes again.
        if (Array.isArray(refused) && mentionHandles(edits.body ?? req.doc, handles).size === 0 && mentionHandles(req.doc, handles).size === 0) {
          const next = unlinked(edits, req, handles);
          return (await this.#write(guard, next)) ? { next: null, edits: next } : { next: "next", edits: next };
        }
        // A refusal that proves nothing of an earlier try leaves the save's outcome unknown: it stays the pending save,
        // which goes again first, unchanged, before any later one (docs/design/m4-audiences.md, section 5.9).
        // One built only to delete waits for no person: the next run sends it again.
        if (provesNothing(outcome)) {
          await this.#write(guard, { ...edits, pending: req, stuck: deletesOnly ? null : stuckBy(outcome.code) });
          return { next: "next", edits };
        }
        // The refused save's new links stay with its body when no body since replaced it, as the conflict path keeps them.
        await this.#write(guard, deletesOnly ? deletionsAlone(edits, req) : backToBody(edits, req, stuckBy(outcome.code)));
        return { next: "next", edits };
      }
    }
  }

  /**
   * Sends the copy's properties as they are stored just before each
   * request, read under `hoard.storage`, so a page screen's `strip()`
   * queued before the read is never read around (M3D-R4-OPUS-2,
   * M3D-SEC-16). A field value the page's type no longer has is kept apart
   * and taken out of the properties stored then, which keep whatever a page
   * screen took from them meanwhile, and the rest goes again from those,
   * never from what went before (M3-ASTRA-10, M3D-ASTRA-25). Once they are
   * stored, the copy loses what went, and what it gained meanwhile, as a
   * name a page screen added, goes next (M3D-R5-OPUS-3).
   *
   * Other names go with the list they were built on. When another device
   * changed the stored list since (`409 names_changed`), the copy's edits
   * since that base go once onto the list the answer gives, which becomes
   * the copy's base, and the properties go again. A second such refusal
   * leaves the copy marked for the page's next opening, as any refusal
   * does, rather than merging without end (M4-NAMES-BASE). Each list is
   * recorded in the copy as sent before it goes, so a stored list this
   * device sent, whose answer a lost connection or a reload took, is known
   * as its own and goes on as the base with no merge. A merge that would
   * put names past the bound keeps those apart, with "Up to 10 names.",
   * and leaves the copy for the page to resolve, so no name goes without
   * a word.
   */
  async #sendProps(guard: Guard, held: () => boolean, edits: Edits, page: Page): Promise<{ next: Next; edits: Edits } | { next: null; edits: Edits }> {
    let current = edits;
    let merged = false;
    for (let tries = 0; tries <= 20; tries++) {
      const stored = await this.#storedProps(guard);
      if ("next" in stored) return { next: stored.next, edits: current };
      current = { ...current, props: stored.props };
      if (stored.props === null) return { next: null, edits: current };
      let input = withNamesBase(stored.props, page);
      const written = { edits: current };
      // The copy without its title, kept apart for the person with `why`, unless that is null.
      const untitled =
        (why: string | null) =>
        (props: CopyProps | null, titles: Titles): Edits => {
          const bounded = why !== null && props?.title !== undefined ? withKept(current.kept, current.lines, [keptTitle(props.title, why)]) : { kept: current.kept, lines: current.lines };
          return (written.edits = withTitles({ ...current, props: props === null ? null : withoutKeys(props, [TITLE]), ...bounded }, titles));
        };
      // A copy written before copies kept what their title was typed over cannot be checked by the server, so its title
      // goes nowhere: it is the page's already, or waits for the person (D-261223-47).
      if (input.title !== undefined && input.base?.title === undefined) {
        if (!(await this.#write(guard, untitled(input.title === page.title ? null : PAGE_WORDS.titleChanged)))) return { next: "next", edits: written.edits };
        current = written.edits;
        continue;
      }
      if (input.otherNames !== undefined) {
        // What goes is taken under the same lock as the write that records the names sent, from the properties stored
        // then: a page screen that wrote a newer title or field while this write waited took it out of the copy, and
        // the older value must not go (round 2, ASTRA-03). Nothing waits between this write and the request.
        let taken: CopyProps | null = null;
        const recorded = (props: CopyProps | null, titles: Titles): Edits => {
          taken = props === null ? null : withNamesBase(props, page);
          return (written.edits = withTitles({ ...current, props: taken === null || taken.otherNames === undefined ? taken : sentNames(taken, taken.otherNames) }, titles));
        };
        if (!(await this.#write(guard, recorded))) return { next: "next", edits: written.edits };
        current = written.edits;
        if (taken === null) return { next: null, edits: current };
        input = taken;
      }
      const list = input.otherNames;
      const fenced = this.#fence(guard, held);
      if (fenced !== null) return { next: fenced, edits: current };
      try {
        await this.#deps.net.setProperties(current.campaign, guard.page, propertiesInput(input));
      } catch (err) {
        if (!(err instanceof ApiError)) return { next: this.#stopFor(err), edits: current };
        if (err.code === "not_found") {
          await this.#forget(guard);
          return { next: "next", edits: current };
        }
        if (err.code === "read_only" && current.dm === true) {
          await this.#forgetFormerDm(guard);
          return { next: "next", edits: current };
        }
        if (err.code === "no_session") {
          this.#deps.signedOut();
          return { next: "stop", edits: current };
        }
        if (err.code === "session_changed") return { next: "stop", edits: current };
        if (saveFailure(err).kind === "temporary") return { next: this.#stopFor(err), edits: current };
        // A title more people see by now than its screen showed is a draft again, which its page asks about, and the rest
        // of the copy goes on (D-261225-15).
        if (input.title !== undefined && refusedForMore(err) !== null) {
          const asked = (props: CopyProps | null, titles: Titles): Edits => (written.edits = withTitles({ ...current, props: props === null ? null : withoutKeys(props, [TITLE]), drafts: withAskedTitle(current.drafts ?? null, props) }, titles));
          if (!(await this.#write(guard, asked))) return { next: "next", edits: written.edits };
          current = written.edits;
          continue;
        }
        // Only the title waits for the person: the rest of the copy goes on (D-261223-47).
        const why = input.title === undefined ? null : titleRefusal(err);
        if (why !== null) {
          if (!(await this.#write(guard, untitled(why)))) return { next: "next", edits: written.edits };
          current = written.edits;
          continue;
        }
        const now = err.code === "names_changed" ? changedNames(err.detail) : null;
        // The stored list is one this device sent before, which no other writer changed since: it is the base.
        if (now !== null && list !== undefined && (input.otherNamesSent ?? []).some((l) => sameValue(l, now))) {
          const own = (props: CopyProps | null, titles: Titles): Edits => (written.edits = withTitles({ ...current, props: props === null ? null : namesOn(props, now) }, titles));
          if (!(await this.#write(guard, own))) return { next: "next", edits: written.edits };
          current = written.edits;
          continue;
        }
        if (now !== null && !merged && list !== undefined) {
          merged = true;
          let over: string[] = [];
          const onto = (props: CopyProps | null, titles: Titles): Edits => {
            const result = props === null ? { props: null, over: [] } : namesOnto(props, input.otherNamesBase ?? [], now);
            over = result.over;
            const bounded = withKept(current.kept, current.lines, keptNames(over.map((add) => ({ add })), PAGE_WORDS.upToTen));
            return (written.edits = withTitles({ ...current, props: result.props, ...bounded, ...(over.length === 0 ? {} : { stuck: "refused" as const }) }, titles));
          };
          if (!(await this.#write(guard, onto))) return { next: "next", edits: written.edits };
          current = written.edits;
          if (over.length > 0) return { next: "next", edits: current };
          continue;
        }
        const field = err.code === "invalid_body" ? err.detail.field : undefined;
        const key = typeof field === "string" && field.startsWith("fields.") ? field.slice("fields.".length) : null;
        if (key === null || input.fields?.[key] === undefined) {
          await this.#write(guard, { ...current, stuck: stuckBy(err.code ?? "refused") });
          return { next: "next", edits: current };
        }
        // A value a page screen wrote over meanwhile is gone from the stored properties already, and is not kept. A pages
        // field's list is kept as the titles its entries showed, which leave with it (B5-OPUS-16).
        const refused = (props: CopyProps | null, titles: Titles): Edits => {
          const value = props?.fields?.[key];
          const text = value === undefined || value === null ? null : keptValue(value, titles?.[key]);
          const bounded = text === null ? { kept: current.kept, lines: current.lines } : withKept(current.kept, current.lines, [{ key, label: keptLabel(key), value: text }]);
          const { [key]: _gone, ...left } = titles ?? {};
          return (written.edits = { ...current, props: props === null ? null : withoutKeys(props, [key]), ...bounded, titles: left });
        };
        if (!(await this.#write(guard, refused))) return { next: "next", edits: written.edits };
        current = written.edits;
        continue;
      }
      const sentAway = (props: CopyProps | null, titles: Titles): Edits => (written.edits = withTitles({ ...current, props: props === null ? null : unsent(props, input) }, titles));
      if (!(await this.#write(guard, sentAway))) return { next: "next", edits: written.edits };
      current = written.edits;
      if (current.props === null) return { next: null, edits: current };
    }
    return { next: "next", edits: current };
  }
}

/** The titles a copy keeps for its pages fields, by key. */
type Titles = Edits["titles"];

/** `edits` with the stored `titles`, or none. */
function withTitles(edits: Edits, titles: Titles): Edits {
  const { titles: _old, ...rest } = edits;
  return titles === undefined ? rest : { ...rest, titles };
}

/** A copy's drafts with the title `props` holds among them, to ask about, unless the person typed on since. */
function withAskedTitle(drafts: CopyDrafts | null, props: CopyProps | null): CopyDrafts | null {
  const { title, sawAlias, saw, base, typed } = props ?? {};
  if (title === undefined || (drafts?.fields?.[TITLE] !== undefined && later(drafts.typed?.[TITLE], typed?.[TITLE]))) return drafts;
  const { [TITLE]: edit } = typed ?? {};
  const rest = drafts === null ? null : draftsWithout(drafts, [TITLE]);
  return { ...rest, fields: { ...rest?.fields, [TITLE]: title }, ...(edit === undefined ? {} : { typed: { ...rest?.typed, [TITLE]: edit } }), ...(sawAlias === undefined ? {} : { sawAlias }), ...(saw === undefined ? {} : { saw }), ...(base === undefined ? {} : { base }), asks: true };
}

/**
 * `props` with the base its Other names were built on. A copy written
 * before copies kept one takes the list its page answers now, so it
 * writes over that list as a copy did before (M4-NAMES-BASE).
 */
function withNamesBase(props: CopyProps, page: Page): CopyProps {
  if (props.otherNames === undefined || props.otherNamesBase !== undefined) return props;
  const names = page.fields[OTHER_NAMES];
  return { ...props, otherNamesBase: Array.isArray(names) ? names.filter((n): n is string => typeof n === "string") : [] };
}

/** `props` with `list` recorded as sent, while it is still the copy's list, since its write may be stored with no answer. */
function sentNames(props: CopyProps, list: readonly string[]): CopyProps {
  if (props.otherNames === undefined || !sameValue(props.otherNames, list)) return props;
  return { ...props, otherNamesSent: withSent(props.otherNamesSent ?? [], list) };
}

/**
 * The copy's Other names going on `now`, a stored list known now, as their
 * base: none left to send when they are that list, and no list sent before
 * kept, since the server's answer said which it holds.
 */
function namesOn(props: CopyProps, now: readonly string[]): CopyProps | null {
  if (props.otherNames === undefined) return props;
  const { otherNames, otherNamesBase: _base, otherNamesSent: _sent, ...rest } = props;
  const left: CopyProps = sameValue(otherNames, now) ? rest : { ...rest, otherNames, otherNamesBase: [...now] };
  return Object.keys(left).length === 0 ? null : left;
}

/**
 * The copy's Other names after `409 names_changed`: its edits since the
 * base go once onto the stored list `now`, by `matchKey()`, on `now` as the
 * new base, and none are left to send when that changes nothing
 * (M4-NAMES-BASE). Edits are taken from the base the copy keeps, or the
 * one the refused write sent. Names past the bound are cut and answered in
 * `over`, for the caller to keep apart.
 */
export function namesOnto(props: CopyProps, sentBase: readonly string[], now: readonly string[]): { props: CopyProps | null; over: string[] } {
  if (props.otherNames === undefined) return { props, over: [] };
  const merged = mergeNames(now, ownEdits(props.otherNamesBase ?? sentBase, props.otherNamesSent ?? [], props.otherNames));
  return { props: namesOn({ ...props, otherNames: merged.slice(0, NAMES_MAX) }, now), over: merged.slice(NAMES_MAX) };
}

/** What `props` holds that `sent` did not carry, the title and each field by its edit, or null once nothing is left. */
export function unsent(props: CopyProps, sent: CopyProps): CopyProps | null {
  const gone = keysOf(props).filter((key) => keysOf(sent).includes(key) && props.typed?.[key]?.id === sent.typed?.[key]?.id);
  const left: CopyProps = withoutKeys(props, [...gone, OTHER_NAMES]) ?? {};
  // A title goes over the one sent, too.
  if (left.base?.title !== undefined && sent.title !== undefined) left.base = { title: withTitle(left.base.title, sent.title) };
  // A list goes with the base it was built on, and the lists sent before it that may be stored.
  if (props.otherNames !== undefined && !sameValue(props.otherNames, sent.otherNames)) {
    left.otherNames = props.otherNames;
    if (props.otherNamesBase !== undefined) left.otherNamesBase = props.otherNamesBase;
    if (props.otherNamesSent !== undefined) left.otherNamesSent = props.otherNamesSent;
  }
  return Object.keys(left).length === 0 ? null : left;
}

/**
 * Whether two values as stored are the same, by value: a list read anew
 * from storage is never the one sent, a pages field's as Other names'
 * (M3D-OWNER-5, B5-OPUS-16).
 */
function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The document the page stores at a revision: the sender's read's, or that of a save of this run once stored. */
type StoredDoc = { rev: number; doc: BodyJson };

/**
 * A copy with no body to send and no save pending that still owes
 * deletions (docs/design/m4-audiences.md, section 5.9): they go in a save
 * that only deletes, of the document the page stores, as the sender's own
 * read or the save it just stored left it, from that revision, with the
 * named secrets taken out, so it never holds an ID it names. A copy that
 * owes none the page stores keeps none.
 */
function owedOnly(edits: Edits, stored: ReadonlySet<string>, storedDoc: StoredDoc | null): Edits {
  if (edits.body !== null || edits.pending !== null) return edits;
  const owed = new Set((edits.deleted ?? []).filter((id) => stored.has(id)));
  if (owed.size === 0) return withoutDeleted(edits);
  if (storedDoc === null) return edits;
  return { ...edits, ackRev: storedDoc.rev, body: withoutSecrets(storedDoc.doc, owed), newLinks: {} };
}

/** Edits without the mark of a pending save built only to delete, as one that is no longer pending. */
function withoutMark(edits: Edits): Edits {
  const { deletesOnly: _marked, ...rest } = edits;
  return rest;
}

/**
 * The copy after a save the sender built only to delete met a conflict or
 * a refusal (M4C2-SEC-09): its deletions alone, with no body since, no
 * pending save and no mark, so nothing of the server's older document
 * becomes the DM's text, and the next run reads the page again and builds
 * the save from that read.
 */
function deletionsAlone(edits: Edits, req: SaveRequest): Edits {
  const next: Edits = { ...withoutMark(withoutDeleted(edits)), pending: null, body: null, newLinks: {}, stuck: null };
  const deleted = keptDeleted(edits, req);
  if (deleted.length > 0) next.deleted = deleted;
  return next;
}

/** Edits without the secrets a body deletes, once that body went as the pending save, which carries them. */
function withoutDeleted(edits: Edits): Edits {
  const { deleted: _sent, ...rest } = edits;
  return rest;
}

/**
 * The deletions a copy keeps once its pending save went back to its body:
 * those it kept beside it, which hold the save's own when the tab wrote
 * them, and the save's, as the sender's own save took them out of the copy.
 */
function keptDeleted(edits: Edits, req: SaveRequest): string[] {
  return [...new Set([...(edits.deleted ?? []), ...(req.deleted ?? [])])].sort();
}

/**
 * The copy after a save of it met a conflict or a refusal that leaves it
 * for its page (`stuck`): its edits as the body since, the refused save's
 * new links staying with its body when no body since replaced it, or the
 * body since's own, and the deletions both kept.
 */
function backToBody(edits: Edits, req: SaveRequest, stuck: Edits["stuck"]): Edits {
  const next: Edits = { ...withoutMark(withoutDeleted(edits)), pending: null, body: edits.body ?? (req.doc as BodyJson), newLinks: edits.body === null ? req.newLinks : edits.newLinks, stuck };
  const deleted = keptDeleted(edits, req);
  if (deleted.length > 0) next.deleted = deleted;
  return next;
}

/** How many times a background send turns refused links into text and sends again before it leaves the copy for its page. */
const LINK_TRIES = 5;

/**
 * The copy after a save of it met `400 link_refused` (section 5.6): the
 * links it named become plain text in the newest body the copy holds,
 * which goes next as the body since, from the same revision, since a
 * refused save stored nothing. The page says so at its next opening.
 */
export function unlinked(edits: Edits, req: SaveRequest, handles: ReadonlySet<string>): Edits {
  const since = unlinkHandles(edits.body ?? req.doc, handles);
  const sent = edits.body === null ? since : unlinkHandles(req.doc, handles);
  const words = [...new Set([...sent.words, ...since.words])];
  const lines = [...edits.lines, ...words.map(unlinkedWords).filter((line) => !edits.lines.includes(line))].slice(-MAX_LINES);
  const links = Object.fromEntries(Object.entries(edits.body === null ? req.newLinks : edits.newLinks).filter(([handle]) => !handles.has(handle)));
  const next: Edits = { ...withoutMark(withoutDeleted(edits)), pending: null, body: since.doc as BodyJson, newLinks: links, lines, stuck: null };
  const deleted = keptDeleted(edits, req);
  if (deleted.length > 0) next.deleted = deleted;
  return next;
}

/** The most lines a copy keeps for its page's next opening, as the device's record bounds them. */
const MAX_LINES = 20;
