import * as Y from "yjs";
import { type ClientMessage, type LiveDocState, type LiveFacts, type LiveMode, type LiveSecretDoc, openMessage } from "#shared/live/messages.ts";
import type { Page } from "#shared/pages.ts";
import { RETRY_LATER_MS, RETRY_STEPS_MS } from "../lib/autosave.ts";

/**
 * The pages a tab holds open over its live socket, each with the documents
 * the server sent (docs/design/m5-coediting.md, sections 5.3 and 6,
 * Appendix A): the body and each secret its viewer reads, as `Y.Doc`s
 * under the history each came with, each secret's anchor into the body
 * while the body has a state, and the page's mode and facts.
 *
 * The documents outlive the socket. After every `welcome` each page the
 * tab still wants opens again with `have`, each document's history and
 * state vector, the body first and then the secrets in the page's order,
 * as many as fit one frame (`openMessage()`), so the server sends only
 * what a document of the same history lacks and the whole state of one it
 * built again or the frame left out. A `closed`
 * with `busy` opens the page again after the wait it names, and any other
 * `closed` ends it. A difference whose base the tab does not hold, which
 * only a mistake of the server's sends, drops what the tab holds of the
 * page and opens it again with no `have`, once. Nothing here edits: the
 * editor's binding comes with section 13's item 5.
 *
 * A document that comes with no state, which no writer's open has built
 * since its JSON last changed, the tab shows from the page read over HTTP
 * after the message that sent it, an `opened` or an `update` that adds a
 * secret, never from a read before: `GET` names no history, so an earlier
 * text may be from before a save or a hide the subscription already
 * follows, an old name included, and nothing would tell the tab (section
 * 5.3, ROOMS-OPUS-18). A read answers only for the subscription that asked,
 * and only if no message about the page came while it was on its way. Any
 * message that changes the page while a document still has no state has
 * the page read again, whether a read is on its way or one has answered,
 * so a text from before a hide that landed meanwhile never shows. A secret
 * an `update` removes or adds leaves the text in the same step, so a secret
 * with no state never shows from a text read before the message that sent
 * it, and new `facts` give the text its links and images, so a page hidden
 * since is no link in it. A document
 * held with a state shows from it: a `reset` wins over any text, read or
 * on its way, and once every document has a state the text goes. A read
 * that fails, or has not answered in 30 seconds, leaves the page as it was
 * and is asked again after the waits a save's retry takes, and a read of
 * no more use, for a page closed or opened again or whose every document
 * has a state, is aborted (TABS-ASTRA-01, TABS-ASTRA-02, TAB-OPUS-1,
 * TAB-OPUS-2).
 */

/** How long a read of the page waits for its answer before it counts as failed, as a save of the page's text waits. */
export const READ_MS = 30_000;

/** A document as the tab holds it: its history and the document built from what the server sent. */
export type HeldDoc = { history: string; doc: Y.Doc };

/** A secret the viewer reads: its document, or none before a writer's open built it, and its anchor beside the body's state. */
export type HeldSecret = { held: HeldDoc | null; anchor: string | null };

export type HeldPage = {
  mode: LiveMode;
  body: HeldDoc | null;
  secrets: Map<string, HeldSecret>;
  /** The secrets' IDs in the viewer's order. */
  order: string[];
  facts: LiveFacts;
  /**
   * The documents of the page as read over HTTP, for each document held
   * here with no state. It holds a document only from a read begun after
   * the message that sent that document with no state (TAB-OPUS-7), and is
   * null before such a read answers and once every document has a state.
   */
  text: PageText | null;
};

/**
 * What the tab keeps of a page read over HTTP: its body, its secrets, its
 * links and its images, and nothing else. An alias set or a field changed
 * after the read sends the tab nothing, so a title or a field kept from
 * it could still name what a hide has taken (TAB-OPUS-6).
 */
export type PageText = Pick<Page, "body" | "secrets" | "links" | "images">;

/** A read over HTTP on its way: the page it is for, whether a message about the page came meanwhile, and its end. */
type Reading = { held: HeldPage; again: boolean; abort: AbortController; late: ReturnType<typeof setTimeout> };

/** A page the tab wants open: its last open's number, and once answered what it holds. */
type Wanted = {
  o: number;
  page: HeldPage | null;
  retry: ReturnType<typeof setTimeout> | null;
  reading: Reading | null;
  /** The wait before reading again after a read that failed, and how many failed in a row. */
  readRetry: ReturnType<typeof setTimeout> | null;
  readFailures: number;
  /** Whether this page's last open went with no `have` after a difference it could not apply. */
  afresh: boolean;
};

export type PageDocumentsOptions = {
  /** Sends a message when the socket is open, and answers whether it went. */
  send: (msg: ClientMessage) => boolean;
  /** Reads the page over HTTP as `GET .../pages/:pageId` answers it, null when the read failed, ending it when `signal` aborts. */
  read: (page: string, signal: AbortSignal) => Promise<Page | null>;
  /** Called after each message that changed a page, and after each read over HTTP that answered for it. */
  onChange?: (page: string) => void;
};

export class PageDocuments {
  readonly #send: PageDocumentsOptions["send"];
  readonly #read: PageDocumentsOptions["read"];
  readonly #onChange: (page: string) => void;
  readonly #wanted = new Map<string, Wanted>();
  /** Documents kept from pages whose subscription ended, by page, so the next open sends them as `have`. */
  readonly #kept = new Map<string, HeldPage>();
  #o = 0;

  constructor(opts: PageDocumentsOptions) {
    this.#send = opts.send;
    this.#read = opts.read;
    this.#onChange = opts.onChange ?? (() => undefined);
  }

  /** What the tab holds of a page, once an `opened` answered. */
  page(id: string): HeldPage | null {
    return this.#wanted.get(id)?.page ?? null;
  }

  /** Opens a page, at once when the socket is open, and otherwise at the next `welcome`. */
  open(page: string): void {
    if (!this.#wanted.has(page)) this.#wanted.set(page, { o: -1, page: null, retry: null, reading: null, readRetry: null, readFailures: 0, afresh: false });
    this.#ask(page);
  }

  close(page: string): void {
    const wanted = this.#wanted.get(page);
    if (!wanted) return;
    if (wanted.retry !== null) clearTimeout(wanted.retry);
    this.#stopReading(wanted);
    this.#wanted.delete(page);
    if (wanted.page) destroy(wanted.page);
    const kept = this.#kept.get(page);
    if (kept) destroy(kept);
    this.#kept.delete(page);
    this.#send({ t: "close", page });
  }

  /**
   * Ends every page with nothing sent, for whoever ends the connection for good: its reads, their retries and every
   * wait after `busy` end with it, and the documents go (TAB-OPUS-5).
   */
  dispose(): void {
    for (const wanted of this.#wanted.values()) {
      if (wanted.retry !== null) clearTimeout(wanted.retry);
      this.#stopReading(wanted);
      if (wanted.page) destroy(wanted.page);
    }
    this.#wanted.clear();
    for (const kept of this.#kept.values()) destroy(kept);
    this.#kept.clear();
  }

  /** The socket's `welcome`: every page the tab wants opens again, with the documents it holds. */
  connected(): void {
    for (const page of this.#wanted.keys()) this.#ask(page);
  }

  /** A page message from the server: `opened`, `update`, `mode`, `reset` or `closed`. Any other is not the store's. */
  receive(msg: Record<string, unknown>): void {
    const page = typeof msg.page === "string" ? msg.page : null;
    if (page === null) return;
    const wanted = this.#wanted.get(page);
    if (!wanted) return;
    switch (msg.t) {
      case "opened": {
        if (msg.o !== wanted.o) return;
        const before = wanted.page ?? this.#kept.get(page) ?? null;
        this.#kept.delete(page);
        const body = msg.body as LiveDocState;
        const secrets = msg.secrets as LiveSecretDoc[];
        const bodyDoc = take(before?.body ?? null, body);
        const secretDocs = secrets.map((s) => take(before?.secrets.get(s.id)?.held ?? null, s));
        if (bodyDoc === undefined || secretDocs.includes(undefined)) {
          const ours = new Set(before ? docsOf(before) : []);
          for (const d of [bodyDoc, ...secretDocs]) if (d && !ours.has(d)) d.doc.destroy();
          if (before) destroy(before);
          wanted.page = null;
          this.#openAfresh(page, wanted);
          break;
        }
        wanted.afresh = false;
        const next: HeldPage = {
          mode: msg.mode as LiveMode,
          body: bodyDoc,
          secrets: new Map(secrets.map((s, i) => [s.id, { held: secretDocs[i]!, anchor: s.anchor ?? null }])),
          order: secrets.map((s) => s.id),
          facts: msg.facts as LiveFacts,
          text: null,
        };
        // Documents the new subscription no longer lists, as a secret hidden while the socket was away, go.
        if (before) {
          if (before.body && before.body !== next.body) before.body.doc.destroy();
          for (const [id, s] of before.secrets) if (s.held && next.secrets.get(id)?.held !== s.held) s.held.doc.destroy();
        }
        this.#endRead(wanted);
        wanted.page = next;
        if (lacksState(next)) this.#startReading(page, wanted, next);
        break;
      }
      case "update": {
        const held = wanted.page;
        if (!held) return;
        const change = msg.secrets as { add?: LiveSecretDoc[]; remove?: string[]; order: string[]; anchors?: Record<string, string> };
        if ((change.add ?? []).some((s) => s.diff)) {
          // A secret the page adds is one the tab never named in `have`, so it has no base for a difference.
          destroy(held);
          wanted.page = null;
          this.#openAfresh(page, wanted);
          break;
        }
        for (const id of change.remove ?? []) {
          held.secrets.get(id)?.held?.doc.destroy();
          held.secrets.delete(id);
        }
        for (const s of change.add ?? []) held.secrets.set(s.id, { held: take(null, s) ?? null, anchor: s.anchor ?? null });
        for (const [id, anchor] of Object.entries(change.anchors ?? {})) {
          const s = held.secrets.get(id);
          if (s) s.anchor = anchor;
        }
        held.order = change.order;
        if (msg.facts !== undefined) this.#takeFacts(held, msg.facts as LiveFacts);
        // A secret its viewer may no longer read, or one that comes again and may have changed meanwhile, leaves the
        // text before anything hears of the change, so it shows only from a read after this message.
        const gone = new Set([...(change.remove ?? []), ...(change.add ?? []).map((s) => s.id)]);
        if (held.text && gone.size > 0) held.text = { ...held.text, secrets: held.text.secrets.filter((s) => !gone.has(s.id)) };
        this.#changed(page, wanted, held);
        break;
      }
      case "mode": {
        if (!wanted.page) return;
        wanted.page.mode = msg.mode as LiveMode;
        if (msg.facts !== undefined) this.#takeFacts(wanted.page, msg.facts as LiveFacts);
        this.#changed(page, wanted, wanted.page);
        break;
      }
      case "reset": {
        const held = wanted.page;
        if (!held) return;
        const doc = fromState(msg.state as string);
        const next: HeldDoc = { history: msg.history as string, doc };
        if (msg.doc === "body") {
          held.body?.doc.destroy();
          held.body = next;
        } else {
          const s = held.secrets.get(msg.doc as string);
          if (!s) {
            doc.destroy();
            return;
          }
          s.held?.doc.destroy();
          s.held = next;
        }
        this.#changed(page, wanted, held);
        break;
      }
      case "closed": {
        if (msg.o !== wanted.o) return;
        this.#stopReading(wanted);
        // The documents stay for the next open's `have`, and a page closed for good gives them up.
        if (wanted.page) this.#kept.set(page, wanted.page);
        wanted.page = null;
        if (msg.why === "busy" && typeof msg.retry === "number") {
          wanted.retry = setTimeout(() => {
            wanted.retry = null;
            if (this.#wanted.get(page) === wanted) this.#ask(page);
          }, msg.retry * 1000);
        } else {
          this.#wanted.delete(page);
          const kept = this.#kept.get(page);
          if (kept) destroy(kept);
          this.#kept.delete(page);
        }
        break;
      }
      default:
        return;
    }
    this.#onChange(page);
  }

  /** Reads the page over HTTP for what `held` holds now, or, with a read for it on its way, has that read read again. */
  #readText(page: string, wanted: Wanted, held: HeldPage): void {
    if (wanted.reading?.held === held) wanted.reading.again = true;
    else this.#startReading(page, wanted, held);
  }

  #startReading(page: string, wanted: Wanted, held: HeldPage): void {
    this.#endRead(wanted);
    if (wanted.readRetry !== null) clearTimeout(wanted.readRetry);
    wanted.readRetry = null;
    const abort = new AbortController();
    let late!: ReturnType<typeof setTimeout>;
    // The store ends a read itself, so one whose `read` ignores the signal counts as failed all the same.
    const timedOut = new Promise<null>((resolve) => {
      late = setTimeout(() => {
        abort.abort();
        resolve(null);
      }, READ_MS);
    });
    const reading: Reading = { held, again: false, abort, late };
    wanted.reading = reading;
    void Promise.race([this.#read(page, abort.signal).catch(() => null), timedOut])
      .then((text) => {
        clearTimeout(late);
        // An answer for a page closed since, or for what a later `opened` replaced, is dropped.
        if (wanted.reading !== reading || this.#wanted.get(page) !== wanted || wanted.page !== held) return;
        wanted.reading = null;
        if (reading.again) {
          if (lacksState(held)) this.#startReading(page, wanted, held);
          return;
        }
        if (text === null) {
          const wait = RETRY_STEPS_MS[wanted.readFailures] ?? RETRY_LATER_MS;
          wanted.readFailures++;
          wanted.readRetry = setTimeout(() => {
            wanted.readRetry = null;
            if (this.#wanted.get(page) === wanted && wanted.page === held && wanted.reading === null) this.#startReading(page, wanted, held);
          }, wait);
          return;
        }
        wanted.readFailures = 0;
        held.text = { body: text.body, secrets: text.secrets, links: text.links, images: text.images };
        this.#onChange(page);
      });
  }

  /**
   * After a message that changed the page: while a document still has no state, the page is read again, at once or,
   * with a read on its way that may return a text from before the message, once it answers, and the text it holds
   * stands meanwhile. A page whose every document now has a state needs no text, no read and no retry
   * (ROOMS-OPUS-18, TABS-ASTRA-01).
   */
  #changed(page: string, wanted: Wanted, held: HeldPage): void {
    if (lacksState(held)) {
      this.#readText(page, wanted, held);
      return;
    }
    held.text = null;
    this.#stopReading(wanted);
  }

  /** A message's `facts`, which the text read over HTTP takes its links and images from too (TAB-OPUS-2). */
  #takeFacts(held: HeldPage, facts: LiveFacts): void {
    held.facts = facts;
    if (held.text) held.text = { ...held.text, links: facts.links, images: facts.images };
  }

  /** Aborts the read on its way, which can no longer answer for anything. */
  #endRead(wanted: Wanted): void {
    const reading = wanted.reading;
    if (!reading) return;
    clearTimeout(reading.late);
    reading.abort.abort();
    wanted.reading = null;
  }

  /**
   * After a difference the tab could not apply, whose documents are gone: opens the page again with no `have`, so
   * the server sends every document whole. A second such answer ends the page, since opening again would only ask
   * the same server the same thing.
   */
  #openAfresh(page: string, wanted: Wanted): void {
    this.#stopReading(wanted);
    if (wanted.afresh) {
      this.close(page);
      return;
    }
    wanted.afresh = true;
    this.#ask(page);
  }

  #stopReading(wanted: Wanted): void {
    if (wanted.readRetry !== null) clearTimeout(wanted.readRetry);
    wanted.readRetry = null;
    this.#endRead(wanted);
    wanted.readFailures = 0;
  }

  #ask(page: string): void {
    const wanted = this.#wanted.get(page)!;
    // A wait after `busy` that a welcome or an open overtook would open the page again once it is held, for nothing.
    if (wanted.retry !== null) clearTimeout(wanted.retry);
    wanted.retry = null;
    const held = wanted.page ?? this.#kept.get(page) ?? null;
    const o = this.#o++;
    if (!this.#send(openMessage({ page, o }, held ? haveOf(held) : []))) return;
    wanted.o = o;
    // An answer to the open before this one changes nothing, and what the page held stays the base of this one's. Its
    // read, retry and count of failures end with it, so the new open's first failure waits the first step (TAB-OPUS-4).
    if (wanted.page) this.#kept.set(page, wanted.page);
    wanted.page = null;
    this.#stopReading(wanted);
  }
}

/** Whether a document the page holds came with no state, which only the page read over HTTP shows. */
function lacksState(page: HeldPage): boolean {
  return page.body === null || [...page.secrets.values()].some((s) => s.held === null);
}

/** Each document the page holds, `body` and then each secret in the page's order, with its history and state vector. */
function haveOf(page: HeldPage): Array<[string, { history: string; sv: string }]> {
  const held = (doc: HeldDoc) => ({ history: doc.history, sv: toBase64(Y.encodeStateVector(doc.doc)) });
  const have: Array<[string, { history: string; sv: string }]> = page.body ? [["body", held(page.body)]] : [];
  for (const id of page.order) {
    const s = page.secrets.get(id)?.held;
    if (s) have.push([id, held(s)]);
  }
  return have;
}

/**
 * A document as an `opened` or an `update` sends it: none with no state,
 * as a write that changed its JSON leaves it under a new history, what the
 * tab held with `diff` applied for the same history, and otherwise a
 * document built from the whole state. A difference for a document the
 * tab does not hold under that history gives undefined: the server sends
 * one only for the history the tab named, so it is the server's mistake.
 */
function take(before: HeldDoc | null, sent: LiveDocState): HeldDoc | null | undefined {
  if (sent.history === null || sent.state === null) return null;
  if (sent.diff) {
    if (!before || before.history !== sent.history) return undefined;
    Y.applyUpdate(before.doc, fromBase64(sent.state));
    return before;
  }
  return { history: sent.history, doc: fromState(sent.state) };
}

function fromState(state: string): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, fromBase64(state));
  return doc;
}

function docsOf(page: HeldPage): HeldDoc[] {
  return [page.body, ...[...page.secrets.values()].map((s) => s.held)].filter((d): d is HeldDoc => d !== null);
}

function destroy(page: HeldPage): void {
  for (const d of docsOf(page)) d.doc.destroy();
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
