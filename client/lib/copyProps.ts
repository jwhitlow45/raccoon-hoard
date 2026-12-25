import { ApiError } from "./api.ts";
import { editsChanging, KEPT_TEXT_MAX, keptValue, withTitle, type CopyDrafts, type CopyProps, type KeptField } from "./deviceStore.ts";
import { PAGE_REFUSED } from "./linkWords.ts";
import { keptLabel, keptNames, keptTitle, titleRefusal } from "./pageCopy.ts";
import { refusedUnseen } from "./moreSee.ts";
import { pageWideFields } from "#shared/pages.ts";
import { OTHER_NAMES } from "#shared/pageTypes.ts";
import { asText, namesEdits, namesOnTheirWay, onItsWay, otherNamesOf, pageSays, parseDraft, storedLabel, TakenOut, unsentDrafts, unsentProperties, wordsShow, type PageState } from "./pageState.ts";
import type { PageStore } from "./pageStore.ts";
import { pageRefusal } from "./pageWords.ts";
import { saveFailure } from "./saveOutcome.ts";
import { draftsWithout, editsRead, keyOfPart, keysOf, later, latestOf, mergeProps, newEdit, onlyOf, refusedKey, saidOf, seenIn, textIn, TITLE, upTo, withoutKeys, withoutOlder, withoutTyped, type Edits, type Typed } from "./typedEdits.ts";

/*
 * A page's properties in its copy on the device (docs/design/m3-pages.md,
 * section 5.6): the copy follows the page store's writes not yet
 * acknowledged and the text typed and not yet submitted, and a copy taken
 * up again sends its own properties back through the store as one write,
 * then its drafts as the person would submit them. Apart from the
 * editor's code, so the store's model test runs them
 * (pageStoreCopies.prop.test.ts).
 */

/** The part of a page copy the properties need. `ended` says the copy takes nothing more, as after a takeover or a later body. */
export type PropsCopy = { props: (props: CopyProps | null) => void; drafts: (drafts: CopyDrafts | null) => void; keep: (fields: readonly KeptField[]) => void; ended: () => boolean; titles?: (titles: Record<string, string> | null) => void; onWritten?: (heard: (written: Edits, taken: Typed) => void) => void };

/** What a copy taken up again held of the properties: the values submitted, and the drafts. */
export type CopyReplay = { props: CopyProps | null; drafts: CopyDrafts | null; titles?: Record<string, string> | null };

/**
 * A copy's properties sent again that the route has not stored yet. One
 * hold of the page shares it across the copies an editor makes as it loads
 * another body, so a refusal's input stays in each until a `200`, and a
 * `200` that comes after the body changed still takes it out. A later
 * edit of a property takes that property out (`supersede()`,
 * M3D-ASTRA-10). The copy's Other names are not here: they joined the
 * one list the page's store intends (`adoptNames`), and `names` says this
 * write sends that list with it (M3D-ASTRA-15).
 * Field values kept apart go to the copy the hold has now, or wait here
 * for the next one, so a late refusal of a field is never written to a
 * copy that ended (M3D-ASTRA-11).
 */
export class Replay {
  #input: CopyProps | null;
  /** Whether this write sends the store's intended Other names with it, until it is stored or kept apart. */
  names: boolean;
  readonly #listeners = new Set<() => void>();
  #copy: PropsCopy | null = null;
  #kept: KeptField[] = [];

  constructor(input: CopyProps | null, names = false) {
    this.#input = input;
    this.names = names;
  }

  input(): CopyProps | null {
    return this.#input;
  }

  set(input: CopyProps | null): void {
    this.#input = input;
    for (const listener of [...this.#listeners]) listener();
  }

  /** The route stored what this held, which the copy hears before the store takes the answer, and so before a closed one ends. */
  stored(): void {
    this.names = false;
    this.set(null);
  }

  /** The person wrote the edits `by`: the older values sent again never go over them. */
  supersede(by: Typed): void {
    if (this.#input !== null) this.set(withoutOlder({ props: this.#input }, by).props);
  }

  /** Another tab of this device took `edits` out of the page's copy, stored or gone over by a later one: neither they nor any before them go from here. */
  takenOut(edits: Typed): void {
    if (this.#input === null) return;
    const { props } = withoutTyped({ props: this.#input }, upTo(edits));
    if (props !== this.#input) this.set(props);
  }

  listen(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** `copy` is the hold's copy now: field values kept apart meanwhile go to it. */
  attach(copy: PropsCopy): void {
    this.#copy = copy;
    this.#deliver();
  }

  detach(copy: PropsCopy): void {
    if (this.#copy === copy) this.#copy = null;
  }

  /** Keeps `fields` apart in the hold's copy now, or until one takes them. */
  keep(fields: readonly KeptField[]): void {
    this.#kept = [...this.#kept.filter((k) => !fields.some((f) => f.key === k.key)), ...fields];
    this.#deliver();
  }

  #deliver(): void {
    const copy = this.#copy;
    if (copy === null || copy.ended() || this.#kept.length === 0) return;
    const fields = this.#kept;
    this.#kept = [];
    copy.keep(fields);
  }
}

/**
 * The names of each pages field in `props`, by key, as the text the copy
 * keeps should the page's type drop the field (B5-OPUS-16): a kept
 * entry's stored text, the label the page's labels give its handle before
 * the text stored with it (`storedLabel()`, M4C3-SOL-07), and a page newly
 * named by the name the menu stores for it, each a name every reader of
 * the page may read, never the link map's title, which can be a real name
 * only this reader reads (docs/design/m4-audiences.md, section 5.11). A
 * field whose entries the store no longer knows keeps the text the copy
 * held, recorded when it was kept, whose rows may be gone.
 */
export function pagesTitles(store: PageStore, props: CopyProps | null, before: Readonly<Record<string, string>> | null): Record<string, string> | null {
  const state = store.snapshot();
  const labels = state.server?.labels;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(props?.fields ?? {})) {
    if (!Array.isArray(value)) continue;
    const stored = state.server === null ? undefined : pageWideFields(state.server)[key];
    const texts = new Map(Array.isArray(stored) ? stored.flatMap((e) => (typeof e === "object" && e !== null && "link" in e && "text" in e ? [[String(e.link), storedLabel(labels, String(e.link), String(e.text))] as const] : [])) : []);
    const titles = value.map((entry) => ("link" in entry ? (texts.get(entry.link) ?? null) : store.targetTitle(entry.pageId)));
    const known = titles.filter((t): t is string => t !== null);
    const text = known.length === titles.length ? known.join(", ") : (before?.[key] ?? known.join(", "));
    if (text !== "") out[key] = text.slice(0, KEPT_TEXT_MAX);
  }
  return Object.keys(out).length === 0 ? null : out;
}

/**
 * The copy's properties follow the store's writes not yet acknowledged,
 * and its drafts the store's, until the store ends. The rule: a title, a
 * name or a field leaves the copy only when an answer to that very write
 * says so, stored, or refused where the person reads why. The store keeps
 * what it gives up without one (`owed`), so a page that turns read only,
 * comes back or closes takes nothing out, and a write stored meanwhile
 * still leaves (TYP-OPUS-1, TYP-OPUS-2).
 *
 * A copy's own properties go again first, and stay in the copy until the
 * route stores them: a write that meets no answer waits in the store for
 * the connection, and any other refusal leaves them for the page's next
 * opening, but a field value the page's type no longer has, which moves to
 * the kept values with its words (M3D-ASTRA-04).
 *
 * A copy's drafts show in their fields at once, and are submitted once
 * those properties are settled, so a value submitted earlier never goes
 * after one typed since, as the rest sent again after a field's refusal
 * would. Each is checked as a blur checks it: one that does not parse
 * stays a draft with its problem, and one for a field the type no longer
 * has moves to the kept values (M3D-ASTRA-06). The title's goes with the
 * properties instead, so the page's title is checked for it too.
 *
 * What goes again shows in its field as typed until its answer comes, a
 * title on its way with the properties included, so no text jumps back to
 * the page's older value under a person's hand.
 *
 * A title goes with the titles the copy knows of (`CopyBase`). When the
 * page was given another since, it moves to the kept values with its words
 * and the rest goes on (D-261223-47).
 *
 * A copy made on the same hold for another body passes the `Replay` of
 * the one before as `carried`: nothing is sent again, and what is still
 * unstored stays in the new copy (M3D-ASTRA-03).
 *
 * A refusal that no edit here can fix, as a campaign out of space, moves
 * what is left into the kept values with the refusal's words, so the page
 * says so with **Copy my text** and **Discard** rather than holding them
 * unseen (M3D-R2-OPUS-2). One that may pass later, a server error or a
 * page that moved on, which its own lines say, leaves them in the copy, and
 * so does any where nobody reads the words (`wordsShow()`), so a value is
 * among the copy's properties or its kept values, never both.
 */
export function followProps(store: PageStore, copy: PropsCopy, taken: CopyReplay, carried?: Replay): { stop: () => void; replay: Replay } {
  // The copy's Other names join the list the store intends, with the person's edits made before over them
  // (M3D-R4-OPUS-1).
  const names = carried === undefined ? (taken.props?.otherNames ?? null) : null;
  const own: CopyReplay = { ...taken, props: taken.props === null ? null : withoutKeys(taken.props, [OTHER_NAMES]) };
  const left = carried === undefined ? newest(store, own) : own;
  const { props: input, drafts } = carried === undefined ? overStored(store, withTitleDraft(store, left)) : own;
  if (carried === undefined) showWaiting(store, input, left.drafts?.fields?.[TITLE]);
  const replay = carried ?? new Replay(input, names !== null);
  // On the base the copy kept with them, so a list another device changed since merges rather than goes over it (M4-NAMES-BASE).
  const base = taken.props?.otherNamesBase;
  const sent = taken.props?.otherNamesSent;
  if (names !== null) store.dispatch({ type: "adoptNames", list: names, ...(base === undefined ? {} : { base }), ...(sent === undefined ? {} : { sent }) });
  let stopped = false;
  const follow = () => {
    if (stopped) return;
    const state = store.snapshot();
    if (state.ended) return;
    // Other names the store gave up go apart in the copy, as values to add or remove again, once (M4-NAMES-BASE).
    const aside = state.namesAside;
    if (aside.length > 0) {
      for (const { edit, why } of aside) replay.keep(keptNames([edit], why));
      // A closed screen's store takes no more events, so what is left follows in this same step.
      if (!state.closing) {
        store.dispatch({ type: "namesAsideKept", count: aside.length });
        return;
      }
    }
    const { props, drafts } = store.stillOurs({ props: mergeProps(replay.input(), unsentProperties(state)), drafts: unsentDrafts(state) });
    copy.props(props);
    copy.titles?.(pagesTitles(store, props, taken.titles ?? null));
    copy.drafts(drafts);
  };
  const stopStore = store.subscribe(follow);
  const stopReplay = replay.listen(follow);
  const stopSuperseded = store.onSuperseded((by) => replay.supersede(by));
  replay.attach(copy);
  copy.onWritten?.((written, taken) => {
    store.inCopy(written);
    if (stopped || Object.keys(taken).length === 0) return;
    replay.takenOut(taken);
    store.takenOut(taken);
  });
  const stop = () => {
    stopped = true;
    stopStore();
    stopReplay();
    stopSuperseded();
    replay.detach(copy);
  };
  if (carried !== undefined) {
    follow();
    return { stop, replay };
  }
  const restored = restoreDrafts(store, copy, drafts);
  // The titles a pages field showed, for one kept apart as text (B5-OPUS-16).
  const titles = taken.titles ?? null;
  const settled: Promise<ReplayResult> = replay.input() === null && !replay.names ? Promise.resolve({ stored: true }) : replayProperties(store, replay, titles);
  void settled.then((result) => {
    if (result.stored) {
      replay.stored();
    } else if (staysRefused(result.error) && wordsShow(store.snapshot())) {
      const why = pageRefusal(result.error, { change: false });
      const left = replay.input();
      // Names another write of this screen's sends, the whole list with it, are that write's to be stored or refused.
      const names = replay.names && !namesOnTheirWay(store.snapshot());
      const kept = [...(left === null ? [] : keptFrom(left, why, titles, linkRefusedField(result.error))), ...(names ? namesKept(store.snapshot(), why) : [])];
      if (kept.length > 0) replay.keep(kept);
      keptApart(store, left);
      if (names) store.dispatch({ type: "dropNames" });
      replay.names = false;
      replay.set(null);
    }
    // A copy let go meanwhile, to another tab or with its sign-in, submits nothing of what it restored: the store has
    // let its writes go, and the copy is no longer the hold's (M3D-R3-OPUS-2).
    if (stopped || copy.ended()) return;
    follow();
    submitDrafts(store, restored);
  });
  return { stop, replay };
}

/** Whether a refusal of a copy's properties stands until the person acts, rather than passing later or being said by the page's own lines. */
function staysRefused(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  const outcome = saveFailure(err);
  return outcome.kind === "refused" && !pageSays(err) && outcome.code !== "session_changed";
}

/**
 * A copy's title and fields as values kept apart, each with the refusal's
 * words, and a pages field as the titles its entries showed (B5-OPUS-16).
 * A clear, a field emptied, is kept too, as `null`, so a refused clear
 * says so and waits for **Discard** as a refused value does
 * (M3D-ASTRA-20, M3D-SEC-10).
 */
function keptFrom(input: CopyProps, why: string, titles: Readonly<Record<string, string>> | null, refusedField: string | null = null): KeptField[] {
  const kept: KeptField[] = [];
  if (input.title !== undefined) kept.push({ key: TITLE, label: keptLabel(TITLE), value: input.title, why });
  for (const [key, value] of Object.entries(input.fields ?? {})) {
    // A pages list whose titles the copy never learned keeps nothing, since `null` here would read as a clear.
    const text = value === null ? null : keptValue(value, titles?.[key]);
    if (value === null || text !== null) kept.push({ key, label: keptLabel(key), value: text, why: key === refusedField ? PAGE_REFUSED : why });
  }
  return kept;
}

/**
 * The pages field a `400 link_refused` names, which says so in the field's
 * own words, as the field does when it refuses a page itself, while the
 * rest of the refused write keeps the shared words.
 */
function linkRefusedField(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.code !== "link_refused") return null;
  const field = err.detail.field;
  return typeof field === "string" && field.startsWith("fields.") ? field.slice("fields.".length) : null;
}

/**
 * The intended Other names a refusal stopped, as values kept apart with its
 * words: each name to add, and each name to remove as a clear that names
 * it, so a refused removal says so too (M3D-R4-OPUS-4).
 */
export function namesKept(state: PageState, why: string): KeptField[] {
  if (state.names === null || state.server === null) return [];
  // The per-key effect against the stored list, as every other kept-names path says it, so a respelling refused for good
  // reads "Changing Ash to ASH" and never as an add and a remove. Adds and respellings go first, then removes, as the page lists them.
  const edits = editsChanging(otherNamesOf(state.server), namesEdits(state.namesBase, state.names));
  return keptNames([...edits.filter((edit) => !("remove" in edit)), ...edits.filter((edit) => "remove" in edit)], why);
}

/**
 * What a copy held of the title and the fields, but for what is older than
 * the last edit this screen made of its key, as while the editor loaded,
 * and for an edit of this screen's on its way already. What is left is the
 * newest there is, so what this screen still holds of those keys from
 * before goes, as when another tab wrote them (TYP-OPUS-7).
 */
function newest(store: PageStore, taken: CopyReplay): CopyReplay {
  const { props, drafts } = taken;
  for (const typed of [props?.typed, drafts?.typed]) editsRead(typed);
  // What this screen left in the copy at its last hold and is there no more was stored, or gone over, meanwhile.
  store.copyTaken(taken);
  const state = store.snapshot();
  const left = withoutTyped(taken, (key, edit) => later(state.typed[key], edit) || later(props?.typed?.[key], edit) || onItsWay(state, key, edit));
  store.dispatch({ type: "supersede", by: latestOf(left.props?.typed, left.drafts?.typed) });
  return left;
}

/**
 * What a copy held, its title typed and never submitted moved among its
 * properties, over the title there, once it parses. One that does not
 * stays a draft, for the person to mend in its field.
 */
function withTitleDraft(store: PageStore, taken: CopyReplay): Pick<CopyReplay, "props" | "drafts"> {
  const { props, drafts } = taken;
  const page = store.snapshot().server;
  const typed = drafts?.fields?.[TITLE];
  if (drafts === null || typed === undefined || page === null) return taken;
  const parsed = parseDraft(page.type, TITLE, typed);
  if (!("ok" in parsed) || typeof parsed.ok !== "string") return taken;
  const { asks: _asks, ...said } = saidOf(drafts, (key) => key === TITLE);
  const title: CopyProps = { title: parsed.ok, ...(drafts.sawAlias === true ? { sawAlias: true } : {}), ...said };
  return { props: mergeProps(props, title), drafts: draftsWithout(drafts, [TITLE]) };
}

/** What a copy held, its title going over the one this screen stored before it was typed, too: another tab may have typed it before it read that one. */
function overStored(store: PageStore, taken: Pick<CopyReplay, "props" | "drafts">): Pick<CopyReplay, "props" | "drafts"> {
  const { props } = taken;
  const before = store.snapshot().titleStored;
  if (before === null || props?.base?.title === undefined || !later(props.typed?.[TITLE], before.edit)) return taken;
  return { ...taken, props: { ...props, base: { ...props.base, [TITLE]: withTitle(props.base.title, before.title) } } };
}

/**
 * Shows in their fields the title and the values `input` sends again, the
 * title as it was typed when that was never submitted (`typed`). One from a
 * copy written before copies kept edits or a title's base shows the page's
 * value until it is answered, as nothing tells its answer from another's.
 */
function showWaiting(store: PageStore, input: CopyProps | null, typed: string | undefined): void {
  const state = store.snapshot();
  for (const key of keysOf(input)) {
    const edit = input?.typed?.[key];
    const value = key === TITLE ? input?.title : input?.fields?.[key];
    if (edit === undefined || value === undefined || Array.isArray(value) || state.server === null) continue;
    if (key === TITLE ? input?.base?.title === undefined : "gone" in parseDraft(state.server.type, key, asText(value))) continue;
    // This screen's own field still holds the very text.
    const own = state.drafts[key];
    const text = own?.edit.id === edit.id ? own.value : key === TITLE ? (typed ?? asText(value)) : asText(value);
    store.dispatch({ type: "waits", key, value: text, edit, seen: seenIn(input ?? {}, key) });
  }
}

/** The edits `held` holds, for its page's fields to let go of as the copy keeps them apart. */
function keptApart(store: PageStore, held: CopyProps | null, keys: readonly string[] = keysOf(held)): void {
  const edits = new Set(keys.flatMap((key) => held?.typed?.[key]?.id ?? []));
  if (edits.size > 0) store.dispatch({ type: "keptApart", edits });
}

/** A draft as a copy restored it to the store: the key, or the name, and the version the store gave it. */
type Restored = { key: string; version: number } | { name: true; version: number };

/** Puts a copy's drafts back in their fields, as typed. One for a field the page's type no longer has is kept apart instead. */
function restoreDrafts(store: PageStore, copy: PropsCopy, drafts: CopyDrafts | null): Restored[] {
  const restored: Restored[] = [];
  const page = store.snapshot().server;
  if (drafts === null || page === null) return restored;
  for (const [key, value] of Object.entries(drafts.fields ?? {})) {
    if ("gone" in parseDraft(page.type, key, value)) {
      if (value !== "") copy.keep([{ key, label: keptLabel(key), value }]);
      // This screen may hold the same text, which shows once.
      store.dispatch({ type: "drop", key });
      continue;
    }
    // It is the edit it was typed as, and says what its own screen showed, never this one's (M4C3-ASTRA-08).
    const edit = drafts.typed?.[key];
    store.dispatch({ type: "type", key, value, ...(edit === undefined ? {} : { edit }), ...(key === TITLE || onlyOf(key) !== null ? { seen: seenIn(drafts, key) } : {}) });
    const draft = store.snapshot().drafts[key];
    if (draft?.value === value) restored.push({ key, version: draft.version });
  }
  if (drafts.name !== undefined) {
    store.dispatch({ type: "openName" });
    store.dispatch({ type: "typeName", value: drafts.name });
    const name = store.snapshot().nameDraft;
    if (name?.value === drafts.name) restored.push({ name: true, version: name.version });
  }
  return restored;
}

/** Submits the restored drafts the person has not changed since, as a blur would. */
function submitDrafts(store: PageStore, restored: readonly Restored[]): void {
  for (const draft of restored) {
    const state = store.snapshot();
    if ("name" in draft) {
      if (state.nameDraft?.version === draft.version) store.dispatch({ type: "submitName" });
    } else if (state.drafts[draft.key]?.version === draft.version) {
      store.dispatch({ type: "submit", key: draft.key });
    }
  }
}

/** How a copy's properties sent again came out: stored, or the refusal that stopped them. */
export type ReplayResult = { stored: true } | { stored: false; error: unknown };

/**
 * Sends a copy's properties again through the page's store, as one write
 * (section 5.6), from what `replay` holds as each try goes, so a property
 * the person wrote since never goes with it (M3D-ASTRA-10). A field value
 * the page's type no longer has comes back as `400 invalid_body` naming
 * the field: it is kept apart, through the replay to the hold's copy now
 * (M3D-ASTRA-11), and the rest goes again (M3-ASTRA-10). So does a title
 * refused for itself (`titleRefusal()`), and one whose copy kept no titles
 * to check it by while the page holds another (D-261223-47). A real name
 * or a value only some read that would go over something its DM has not
 * seen becomes its field's draft again, which asks (D-261225-15,
 * D-261225-21), and the rest goes on. Any other refusal answers with its error, the input still in the replay, and so
 * does every refusal nobody reads.
 */
export async function replayProperties(store: PageStore, replay: Replay, titles: Readonly<Record<string, string>> | null = null): Promise<ReplayResult> {
  for (let tries = 0; tries <= 20; tries++) {
    const input = replay.input();
    if (input === null && !replay.names) return { stored: true };
    if (input?.title !== undefined && input.base?.title === undefined) {
      if (input.title !== store.snapshot().server?.title) replay.keep([keptTitle(input.title)]);
      replay.set(withoutKeys(input, [TITLE]));
      continue;
    }
    try {
      await store.sendProperties(input ?? {}, { names: replay.names, stored: () => replay.stored() });
      return { stored: true };
    } catch (err) {
      // Another tab took a part of it out of the copy as it was to go: the rest goes, as `replay` holds it now.
      if (err instanceof TakenOut) continue;
      // Kept apart, it would show its words to nobody now, and still be in the copy of a store that ended.
      if (!wordsShow(store.snapshot())) return { stored: false, error: err };
      const now = replay.input();
      const refused = refusedUnseen(err);
      const asks = refused === null ? null : keyOfPart(refused.part);
      if (refused !== null && asks !== null && keysOf(input).includes(asks)) {
        // One the person wrote over meanwhile is no longer in the replay.
        if (now !== null && keysOf(now).includes(asks)) {
          store.dispatch({ type: "ask", key: asks, value: textIn(now, asks), edit: now.typed?.[asks] ?? newEdit(), seen: seenIn(now, asks), refused });
          replay.set(withoutKeys(now, [asks]));
        }
        continue;
      }
      const why = input?.title === undefined ? null : titleRefusal(err);
      if (why !== null) {
        // One the person wrote over meanwhile is no longer in the replay, and is not kept.
        if (now?.title !== undefined) {
          replay.keep([keptTitle(now.title, why)]);
          keptApart(store, now, [TITLE]);
          replay.set(withoutKeys(now, [TITLE]));
        }
        continue;
      }
      const field = err instanceof ApiError && err.code === "invalid_body" ? err.detail.field : undefined;
      const key = refusedKey(field);
      const value = key === null ? undefined : (now?.fields?.[key] ?? input?.fields?.[key]);
      if (key === null || value === undefined) return { stored: false, error: err };
      // A pages field's list is kept as the titles its entries showed (B5-OPUS-16).
      const text = value === null ? null : keptValue(value, titles?.[key]);
      if (text !== null) replay.keep([{ key, label: keptLabel(key), value: text }]);
      keptApart(store, input, [key]);
      replay.set(now === null ? null : withoutKeys(now, [key]));
    }
  }
  return { stored: false, error: new Error("a copy's properties refused field by field more than 20 times") };
}
