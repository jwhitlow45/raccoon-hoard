import type { CampaignMember } from "#shared/campaigns.ts";
import { alongInput, changeOf, widens, type Audience, type AudienceIds, type AudienceInput, type HistoryAnswer, type HistoryChange, type Page, type PageAudience, type RevealItem } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { idsOf, sameAudience } from "./audienceIds.ts";
import { AUDIENCE_WORDS, audienceChangedWords, doneWords, pickedGoneWords, undoneWords, type Names } from "./audienceWords.ts";
import { alongBody, alongKnown, alongNews, alongOf, type Along, type Own } from "./goesAlong.ts";
import { pageReadWords, pageRefusal } from "./pageWords.ts";
import { partName, type PageNews } from "./revealWords.ts";

/*
 * Sharing a page and hiding it again, as one page screen does it
 * (docs/design/m4-audiences.md, sections 5.2 and 5.5): the DM's change of
 * audience through the audience route, the line it leaves under the box with
 * **Undo**, which sends the audience before as a change of its own, the
 * page's history, read again after each change, and the campaign's
 * Players for the picker. Only a DM uses it: one who writes the page to
 * change its audience, and any DM to read its history. The server decides
 * every change again under its lock. Since milestone 4c the same
 * controller reveals a secret, a real name or a field's value and hides
 * it again (section 5.12, `item`). Every change sends the audience its
 * screen showed as `from`, a page's as an item's, so a stale screen never
 * widens anything further than the DM saw, and what **Undo** brings back is
 * what the change really replaced, never what another DM had already changed.
 * A real name's or a field's change also says which value the screen showed,
 * and a share of the page what goes out with it (client/lib/goesAlong.ts),
 * so nothing is ever shown to a player that nobody on this screen had seen.
 */

/** What the screen shows of sharing. */
export type SharingState = {
  /** Whether the page's own picker is open, which says itself why a change was refused. */
  picking: boolean;
  /** A change out now, so a second tap sends nothing. */
  busy: boolean;
  /** The line a change left, the audience **Undo** sends back, or null after an undo, and what the change was about, which **Undo** is about too. */
  notice: { words: string; undo: AudienceIds | null; shows: Shows } | null;
  /** The audience the last change answered, or null before one. **Undo** sends it as `from`, since the screen's own read of it may not have landed. */
  answered: PageAudience | null;
  /** Why the last change was refused, in words. */
  error: string | null;
  /** The page's history, newest first, while it was read, else null. */
  history: readonly HistoryChange[] | null;
  /** Whether the campaign's history had lost a change to its trim when the history was last read (B4-FABLE-20). */
  historyTrimmed: boolean;
  /** Why the history's last read failed. */
  historyError: string | null;
  /** A read asked after an item changed on this screen has not answered, so the history shown may not hold that change. */
  historyBehind: boolean;
  /** The campaign's Players by display name, once read, for the picker's boxes. */
  players: readonly CampaignMember[] | null;
  playersError: string | null;
  /** How many DMs the campaign had in the answer that brought `players`. */
  dms: number;
};

/** What a change shows beside its audience, as the picker drew it: which value a real name or a field has, and what goes out with a page, null for an item. */
export type Shows = { valueAt: string | null; along: readonly Along[] | null };

/** A change that is about no value and takes nothing along. */
const NOTHING: Shows = { valueAt: null, along: null };

/** How sharing reaches the server, each call under the page screen's session (client/lib/api.ts). */
export type SharingTransport = {
  change: (body: AudienceInput) => Promise<PageAudience>;
  history: () => Promise<HistoryAnswer>;
  /** `newest` says whether no later read was asked for since, for what the screen itself takes from the answer. */
  members: (newest: () => boolean) => Promise<readonly CampaignMember[]>;
};

export type SharingDeps = {
  transport: SharingTransport;
  /** The page's audience as the screen shows it now, in a DM's shape. */
  audience: () => PageAudience | null;
  /** The page's title, for the words. */
  title: () => string;
  /** Shows the audience a change answered, with a read of the page behind it (the page store's `audience` event). */
  changed: (audience: PageAudience) => void;
  /** A refusal that means the page or the campaign changed: the page and the campaign read again and show why. */
  moved: () => void;
  /** Whether an answer still belongs to the sign-in and the screen it was asked under. */
  stands: () => boolean;
  /** A refusal that means the account is signed out. */
  signedOut: () => void;
  /**
   * Names the screen knows beyond the page's readers and the Players, so a
   * line names a Player who left since: **Who knows what** knows the member
   * it shares with again, whom the Players read just before may no longer
   * hold.
   */
  known?: () => Names;
  /** The item a change is of, absent for the page itself (section 5.12). */
  item?: RevealItem;
  /**
   * Which value the screen shows of a real name or a field now
   * (`TrueValuePart.valueAt`), null once the page holds none. A change that
   * shows it to more people is refused once another one is stored.
   */
  valueAt?: () => string | null;
  /** The page as the screen shows it now, for what goes out with it, absent for an item. */
  holds?: () => Pick<Page, "secrets" | "values"> | null;
  /** What this screen did itself. A widening waits for the page's writes, so what it goes out with can be newer than its picker's drawing, and still what the DM did. Absent where no page is on screen, as in **Who knows what**. */
  own?: Own;
  /** Words for `409 audience_changed`, in place of **Who knows what**'s, with what the screen does then. Of the page itself they are asked for again, with what changed, once the screen shows it. */
  stale?: { words: (news: PageNews | null, shares: boolean) => string; then?: () => void };
  /**
   * Sends the page's last writes and waits for them before a widening,
   * answering whether all are stored, and the words for when they are not
   * (B4-FABLE-2). A widening publishes what the page stores, so without it
   * a reader could get text the screen no longer shows, as a line cut while
   * a save waits on a conflict. A narrowing goes at once. Absent where no
   * page's editor is on screen, as in **Who knows what**.
   */
  settle?: { stored: () => Promise<boolean>; words: string };
};

/**
 * Whether the reader sees the page's history: a DM, as only a DM's answer
 * carries the chosen Players, on any page but an only-me one, in an
 * archived campaign too, where the DM changes nothing but still reads who
 * was shown the page (M4C-SOL-02).
 */
export function readsHistory(page: Page): boolean {
  return page.audience.readers !== undefined && page.audience.kind !== "author";
}

/**
 * The page's history as far as it tells whether a value removed, or
 * dropped by **Change type**, takes a reveal history with it (B4-FABLE-4,
 * M4C4-ASTRA-13): the changes read, none on a page whose history no one
 * reads, or null while it cannot tell, which `everShared()` counts as
 * shared: before its first read answers, once a read failed, and while
 * the read after an item changed on this screen is out.
 */
export function removalHistory(page: Page, state: SharingState | null): readonly HistoryChange[] | null {
  if (!readsHistory(page)) return [];
  if (state === null || state.historyError !== null || state.historyBehind) return null;
  return state.history;
}

/** Whether the reader may change the page's audience: a DM who reads its history and writes it, so not in an archived campaign. */
export function sharesPage(page: Page): boolean {
  return readsHistory(page) && page.canEdit;
}

/**
 * A page's or an item's own changes, newest first, from the page's
 * history, which holds the page's newest 500 changes and its items'
 * among them, and the line its history shows when none is kept
 * (Appendix C). One with none kept may still have had changes
 * (B4-FABLE-12, M4C4-ASTRA-12), trimmed past the 500 or the campaign's
 * cap, which no count of the changes kept can tell, since another
 * item's deletion can take it below 500 again. So one anyone but the
 * DMs reads now was shared before the history kept, and one only they
 * read is "Not shared yet." while the campaign's history never lost a
 * change to its trim (`trimmed`, B4-FABLE-20), and not shared in the
 * history kept once it did. A deletion that takes an item's own changes
 * with it leaves no other item's history short, so it leaves the history
 * whole.
 */
export function historyOf(history: readonly HistoryChange[], item: RevealItem, shown: Audience, trimmed: boolean): { changes: HistoryChange[]; none: string | null } {
  const changes = history.filter((change) => changeOf(change, item));
  if (changes.length > 0) return { changes, none: null };
  if (shown === "party" || shown === "chosen") return { changes, none: AUDIENCE_WORDS.sharedBeforeHistory };
  return { changes, none: trimmed ? AUDIENCE_WORDS.notSharedInHistory : AUDIENCE_WORDS.notShared };
}

/**
 * The picker's choice once the audience it was made on is read again and
 * is no longer the same: the DM's own ticks and unticks, made on the
 * audience as it is now, so a Player another DM added since stays in and
 * one they hid stays out, and a share drops no one that change added unsaid
 * (D-261223-41). A choice not touched yet follows the audience, and so
 * does one of chosen Players once the party sees it all.
 */
export function choiceOn(is: AudienceIds, was: AudienceIds, choice: AudienceIds): AudienceIds {
  if (choice.kind !== "chosen") return choice.kind === was.kind ? is : choice;
  if (is.kind === "party") return is;
  const added = choice.readers.filter((id) => !was.readers.includes(id));
  const removed = was.readers.filter((id) => !choice.readers.includes(id));
  const readers = [...new Set([...is.readers.filter((id) => !removed.includes(id)), ...added])].sort();
  return readers.length === 0 ? is : { kind: "chosen", readers };
}

/** The request a change sends for an audience. */
export function bodyOf(to: AudienceIds): AudienceInput {
  if (to.kind === "author") throw new Error("an only-me page's audience is its owner's");
  return to.kind === "chosen" ? { audience: "chosen", readers: [...to.readers] } : { audience: to.kind };
}

/** Each account's display name the picker and the page's own readers know of. */
export function namesFrom(audience: PageAudience | null, players: readonly CampaignMember[] | null): Map<string, string> {
  const names = new Map<string, string>();
  for (const r of audience?.readers ?? []) names.set(r.id, r.displayName);
  for (const p of players ?? []) names.set(p.accountId, p.displayName);
  return names;
}

/** The refusals that mean the page or the campaign changed under the screen, which then reads both again. */
const MOVED = ["not_found", "read_only", "campaign_archived", "page_in_trash"];

/**
 * One page screen's sharing, as an external store for React
 * (`useSyncExternalStore`). Answers that arrive after the screen's
 * sign-in ended, or out of order for the history, are dropped.
 */
export class Sharing {
  #state: SharingState = { picking: false, busy: false, notice: null, answered: null, error: null, history: null, historyTrimmed: false, historyError: null, historyBehind: false, players: null, dms: 0, playersError: null };
  readonly #listeners = new Set<() => void>();
  readonly #deps: SharingDeps;
  /** Raised by each history read, so only the newest answer shows. */
  #historyAsk = 0;
  /** The same for the Players and the DMs, so an answer that comes late brings back nobody who has left. */
  #playersAsk = 0;
  #ended = false;
  /** The change of the page that `409 audience_changed` refused and whose `error` stands: what it was made on, for the words once the page is read again. */
  #outdated: { from: AudienceIds | null; knew: Shows; shares: boolean } | null = null;

  constructor(deps: SharingDeps) {
    this.#deps = deps;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly snapshot = (): SharingState => this.#state;

  #set(next: Partial<SharingState>): void {
    if (this.#ended) return;
    this.#state = { ...this.#state, ...next };
    for (const listener of this.#listeners) listener();
  }

  /** The screen closed, or the page's DM is a DM no more: nothing more shows or reaches the page. */
  end(): void {
    this.#ended = true;
    this.#listeners.clear();
  }

  /**
   * Whether an answer may still show. An answer that lands after `end()`
   * reaches nothing, not the page's audience either: the screen may since
   * have read the page under a role that must not see its readers' names
   * (M4C-SOL-01).
   */
  #stands(): boolean {
    return !this.#ended && this.#deps.stands();
  }

  /**
   * Reads the page's history again. Only the newest read's answer shows.
   * `changed` says an item changed on this screen since the last read, so
   * until a read answers, the history shown is `historyBehind`.
   */
  async readHistory(changed = false): Promise<void> {
    const ask = ++this.#historyAsk;
    if (changed && !this.#state.historyBehind) this.#set({ historyBehind: true });
    try {
      const { changes, trimmed } = await this.#deps.transport.history();
      if (ask === this.#historyAsk && this.#stands()) this.#set({ history: changes, historyTrimmed: trimmed, historyError: null, historyBehind: false });
    } catch (err) {
      if (ask !== this.#historyAsk || !this.#stands()) return;
      this.#set({ historyError: pageReadWords(err) });
    }
  }

  /** Reads the campaign's Players for the picker, and counts its DMs, again each time it opens, so a Player who left is not offered. */
  async readPlayers(): Promise<void> {
    const ask = ++this.#playersAsk;
    const newest = () => ask === this.#playersAsk;
    try {
      const members = await this.#deps.transport.members(newest);
      if (newest() && this.#stands()) this.#set({ players: members.filter((m) => m.role === "player"), dms: members.filter((m) => m.role === "dm").length, playersError: null });
    } catch (err) {
      if (newest() && this.#stands()) this.#set({ playersError: pageReadWords(err) });
    }
  }

  /** Clears the line under the box, as when the picker opens again. */
  dismiss(): void {
    this.#outdated = null;
    this.#set({ notice: null, error: null });
  }

  /**
   * The page's own picker opens or shuts. What it said was refused goes
   * with it, and only a change that is refused after it shut, or an
   * **Undo**, is left for the page to say.
   */
  picker(open: boolean): void {
    this.#outdated = null;
    this.#set({ picking: open, error: null, ...(open ? { notice: null } : {}) });
  }

  /**
   * The screen shows the page anew: a change can be undone only while its
   * audience is still the one the change left, its value the one the
   * change was about, and what goes out with a page no other than then, but
   * for what this screen did. Once one of them is another, **Undo** is gone
   * for good. It would otherwise come back with an audience that somebody
   * else set again, or stand beside a value it was never about. A change
   * refused because the page had changed then says what did.
   */
  shows(): void {
    const { busy, notice, answered, error } = this.#state;
    const words = this.#newsWords();
    if (words !== null && words !== error) this.#set({ error: words });
    if (busy || answered === null || notice === null || notice.undo === null) return;
    const now = this.#deps.audience();
    if (now !== null && sameAudience(idsOf(now), idsOf(answered)) && (this.#deps.valueAt?.() ?? null) === notice.shows.valueAt && !this.#newsAlong(notice.shows, this.#now())) return;
    this.#set({ notice: null });
  }

  /**
   * Changes the page's audience to `to`. True when the change was stored
   * or the page already had it, so the picker closes. The line it leaves
   * says what changed, with **Undo** back to the audience before, and a
   * share that changed nothing leaves none. `before` is the audience the
   * choice was made on, from the same drawing of the picker, since a read
   * that lands after that may bring a newer one, and so is what it `shows`
   * beside it. The server makes the change only on that audience, so it is
   * what was really there before.
   */
  async share(to: AudienceIds, before: PageAudience | null = this.#deps.audience(), shows: Shows = this.#now()): Promise<boolean> {
    // A page's own screen shows the page, so with none it sends nothing. An item's goes on to `#send()`, which refuses it.
    if (this.#state.busy || (before === null && !this.#ofItem())) return false;
    const from = before === null ? null : idsOf(before);
    const names = this.#names(before);
    // The page's writes go before the change, so what the DM did meanwhile is what it is about.
    const about = () => this.#known(shows, this.#now());
    return this.#send(to, before, about, () => (from === null || sameAudience(from, to) ? null : { words: doneWords(from, to, names), undo: from, shows: about() }));
  }

  /** What the screen shows beside the audience now. */
  #now(): Shows {
    const page = this.#deps.holds?.() ?? null;
    return { valueAt: this.#deps.valueAt?.() ?? null, along: page === null ? null : alongOf(page) };
  }

  /** What the DM knows of `now`: what was `shown` to them, and what this screen did itself since. */
  #known(shown: Shows, now: Shows): Shows {
    const { own, item } = this.#deps;
    if (own === undefined) return shown;
    const part = item === undefined ? null : partName(item);
    return {
      valueAt: part !== null && now.valueAt !== null && own.wrote(part, now.valueAt) ? now.valueAt : shown.valueAt,
      along: shown.along === null || now.along === null ? shown.along : alongKnown(shown.along, now.along, own),
    };
  }

  /**
   * Whether what a picker `shows` now is news to the DM who had it open
   * while it showed `was`. This screen's own write that lands as the picker
   * opens is none, so it takes no press (MEMBERS-FIRST-OPUS-15).
   */
  news(was: Shows, now: Shows): boolean {
    return this.#known(was, now).valueAt !== now.valueAt || this.#newsAlong(was, now);
  }

  #newsAlong(was: Shows, now: Shows): boolean {
    return alongKey(this.#known(was, now).along) !== alongKey(now.along);
  }

  /** What changed of the page since the refused change was made on it, in words, or null while the screen shows nothing else. */
  #newsWords(): string | null {
    const { stale, audience } = this.#deps;
    if (this.#outdated === null || stale === undefined) return null;
    const { from, knew, shares } = this.#outdated;
    const [is, now] = [audience(), this.#now()];
    const news = { audience: from !== null && is !== null && !sameAudience(from, idsOf(is)), items: now.along === null ? [] : alongNews(this.#known(knew, now).along ?? [], now.along) };
    return news.audience || news.items.length > 0 ? stale.words(news, shares) : null;
  }

  /** Whether the change is of one of the page's items. */
  #ofItem(): boolean {
    const item = this.#deps.item;
    return item !== undefined && item.kind !== "page";
  }

  /**
   * **Undo**: sends the audience before the last change, as a change of its
   * own, with its own history row. The server refuses it once somebody else
   * changed the audience since, and one that shows a value again once
   * another is stored, whoever wrote it: it brings back what was there. A
   * page's takes what this screen set on its items since along, which stands
   * on the page as **Undo** does.
   */
  async undo(): Promise<boolean> {
    const { busy, notice, answered } = this.#state;
    if (busy || notice === null || notice.undo === null) return false;
    return this.#send(notice.undo, answered ?? this.#deps.audience(), () => ({ valueAt: notice.shows.valueAt, along: this.#known(notice.shows, this.#now()).along }), () => ({ words: undoneWords(this.#deps.title()), undo: null, shows: NOTHING }));
  }

  /** Each account's name the line may need: the screen's own, then the Players' and the page's readers'. */
  #names(audience: PageAudience | null): Names {
    return new Map([...(this.#deps.known?.() ?? []), ...namesFrom(audience, this.#state.players)]);
  }

  /** Those the last refusal said are no players any more, none for any other. */
  left: readonly string[] = [];

  /** Sends one change, made on `shown` and of what `about` names once the page's writes are stored, and leaves the line that `notice` says after it. */
  async #send(to: AudienceIds, shown: PageAudience | null, about: () => Shows, notice: () => SharingState["notice"]): Promise<boolean> {
    // An item's change with no audience on screen could not say what it was built on, so it is refused, never sent
    // without `from`, and the page reads again (M4C4-OPUS-7).
    if (shown === null && this.#ofItem()) {
      this.#set({ error: this.#deps.stale?.words(null, false) ?? audienceChangedWords(this.#deps.title(), this.#deps.item) });
      this.#deps.stale?.then?.();
      return false;
    }
    const names = this.#names(this.#deps.audience());
    this.#outdated = null;
    this.#set({ busy: true, error: null });
    const shares = shown !== null && widens(idsOf(shown), to);
    try {
      const settle = this.#deps.settle;
      if (settle !== undefined && shares && !(await settle.stored().catch(() => false))) {
        if (this.#stands()) this.#set({ busy: false, error: settle.words });
        return false;
      }
      if (!this.#stands()) return false;
      // Every change says which audience it was made on, so the server refuses one whose audience has changed since.
      const from = shown === null ? {} : { from: { kind: shown.kind, readers: [...idsOf(shown).readers] } };
      const { valueAt, along } = about();
      const goes = shares && along !== null ? alongBody(along) : [];
      const body: AudienceInput = { ...bodyOf(to), ...(this.#ofItem() ? { item: this.#deps.item } : {}), ...from, ...(valueAt === null ? {} : { valueAt }), ...(goes.length === 0 ? {} : { along: alongInput(goes) }) };
      const audience = await this.#deps.transport.change(body);
      if (!this.#stands()) return false;
      const left = notice();
      this.#deps.changed(audience);
      this.#set({ busy: false, notice: left, answered: audience });
      void this.readHistory();
      return true;
    } catch (err) {
      if (!this.#stands()) return false;
      // What the last change left is no longer what stands, so there is nothing to undo.
      const gone = err instanceof ApiError && err.code === "audience_changed" ? { notice: null } : {};
      this.left = leftIds(err);
      if (err instanceof ApiError && err.code === "audience_changed" && !this.#ofItem()) this.#outdated = { from: shown === null ? null : idsOf(shown), knew: about(), shares };
      this.#set({ busy: false, error: this.#refusal(err, names), ...gone });
      if (err instanceof ApiError && err.code === "no_session") this.#deps.signedOut();
      else if (err instanceof ApiError && err.code === "readers_changed") void this.readPlayers();
      else if (err instanceof ApiError && err.code === "audience_changed") this.#deps.stale?.then?.();
      else if (err instanceof ApiError && MOVED.includes(err.code ?? "")) this.#deps.moved();
      return false;
    }
  }

  #refusal(err: unknown, names: Names): string {
    if (err instanceof ApiError && err.code === "readers_changed") {
      return pickedGoneWords(leftIds(err), names);
    }
    if (err instanceof ApiError && err.code === "read_only") return AUDIENCE_WORDS.readOnly;
    if (err instanceof ApiError && err.code === "audience_changed") return this.#deps.stale?.words(null, false) ?? audienceChangedWords(this.#deps.title(), this.#deps.item);
    return pageRefusal(err, { change: true });
  }
}

/** Those a `409 readers_changed` says are no players any more. */
function leftIds(err: unknown): string[] {
  const ids = err instanceof ApiError && err.code === "readers_changed" ? err.detail.ids : [];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/** What goes out with a page as one text, which another one differs from. */
export function alongKey(along: readonly Along[] | null): string {
  return along === null ? "" : JSON.stringify(alongBody(along));
}

/** Where the picker stands from 1,024 px: its top and left edges and its tallest, in CSS pixels. */
export type PickerPlace = { top: number; left: number; maxHeight: number };

/**
 * The picker as a popover (docs/design/m4-audiences.md, section 8): under
 * the box, its left edge at the box's, and kept `margin` inside the
 * window. Content taller than the room under the box moves it up, over
 * the box if it must, so the whole picker shows without scrolling when
 * the window holds it, and scrolls inside the window when it does not.
 */
export function pickerPlace(opener: { bottom: number; left: number }, contentHeight: number, view: { width: number; height: number }, width: number, margin: number): PickerPlace {
  const shown = Math.min(width, view.width - 2 * margin);
  const left = Math.max(margin, Math.min(opener.left, view.width - shown - margin));
  const top = Math.max(margin, Math.min(opener.bottom + margin / 2, view.height - margin - contentHeight));
  return { top, left, maxHeight: view.height - margin - top };
}
