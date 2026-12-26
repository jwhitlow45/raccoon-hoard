import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import type { Campaign } from "#shared/campaigns.ts";
import type { Page, PageAudience, RevealItem } from "#shared/pages.ts";
import { PARTY, type KnowsEntry, type KnowsMember } from "#shared/whoKnows.ts";
import { Button } from "../components/Button.tsx";
import { Fold, FoldCard } from "../components/Folds.tsx";
import { StatusLine } from "../components/Form.tsx";
import { HeldRoom } from "../components/HeldRoom.tsx";
import { ShowMore } from "../components/OpenButton.tsx";
import { PageColumn, PageTitle } from "../components/PageColumn.tsx";
import { PageEntry } from "../components/PageEntry.tsx";
import { usePressGuard } from "../components/rowsInPlace.ts";
import { MARK } from "../components/sectionIcons.ts";
import { AudiencePicker, ChangeHeard, ChangeRefused, ChangeUndo, useDms } from "../components/Sharing.tsx";
import { ApiError, changeAudience, getPage, getPageHistory, listKnowsMembers, listMembers, listWhoKnows } from "../lib/api.ts";
import { audienceChangedWords } from "../lib/audienceWords.ts";
import { AVATAR } from "../lib/coverView.ts";
import { fenceNow, stands } from "../lib/fence.ts";
import { KnowsLists, type KnowsList } from "../lib/knowsLists.ts";
import { screenSession } from "../lib/pageSession.ts";
import { PAGE_WORDS, pageReadWords } from "../lib/pageWords.ts";
import { itemName, pageNewsWords } from "../lib/revealWords.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { Sharing } from "../lib/sharing.ts";
import { color, font, gap, leading, space, touch, weight, wholeLine } from "../lib/theme.ts";
import { useWide } from "../lib/useWide.ts";
import { itemOf, shareAgainTo, sharesAgain } from "../lib/whoKnows.ts";
import { countWords, emptyWords, entryName, entryNamed, entryWords, itemWords, justNowWords, KNOWS_WORDS, notPlayerWords, shareAgainName, sharedRoom, showRestWords, whoWords, type KnowsWho } from "../lib/whoKnowsWords.ts";

type Members = { status: "loading" } | { status: "failed"; error: unknown } | { status: "ready"; members: readonly KnowsMember[] };
/** The entry whose picker is open, in whose list, and its page, once read and again with the lists: for the lines on who reads an item now and who cannot read the page yet, and for what goes out with the page itself. */
type Picking = { who: KnowsWho; entry: KnowsEntry; item: RevealItem; page: Page | null };

/** The list of the party, or of a Player by account ID. */
const keyOf = (who: KnowsWho) => (who.kind === "party" ? PARTY : who.id);
/** One entry of one list, which a page of several Players' has more than once. */
const rowOf = (who: KnowsWho, entry: Pick<KnowsEntry, "entry">) => `${keyOf(who)} ${entry.entry}`;

/** The ID of what a list's line opens. */
const partOfKey = (key: string) => `knows-${key}`;
const partOf = (who: KnowsWho) => partOfKey(keyOf(who));

/** How many of the party's newest entries stand open before **Show more**, since its line is open from the start, with every Player's under it. */
const NEWEST = 4;

/**
 * **Who knows what**, `/c/<id>/who-knows-what`, for a campaign's DMs
 * (docs/design/m4-audiences.md, sections 5.5 and 8, Appendix C,
 * D-261206-16, D-261206-39): one card with a line for the party, open as
 * the page comes up, and one for each Player with what they know beyond
 * it. A line says how much is in it, and opens what they read now, then
 * what was hidden from them again, 100 at a time, each with **Share
 * again**. **Share again** shares nothing itself: it opens the audience
 * picker for the entry with the member picked beside those who read it
 * now, and the picker's button says who gets it (D-261223-41). It goes
 * through the audience route with sharing's own controller and its words
 * (client/lib/sharing.ts), as the page's picker does, so its refusals read
 * the same. What was just shared keeps its place under **Hidden again**
 * and says so, with **Undo** where **Share again** stood, until the page is
 * opened again. The screen takes its session as it mounts, as every page
 * screen does, reads again when the tab is shown again, and a
 * `409 session_changed` stops it for good (D-261202-34). Which lines are
 * open is the screen's own state, not a path, so a reload starts with the
 * party's.
 */
export function WhoKnows({ campaign, dmCount, narrow, retry }: { campaign: Pick<Campaign, "id" | "archived">; dmCount: number; narrow: boolean; retry: () => void }) {
  const [session] = useState(screenSession);
  const wide = useWide();
  const [stopped, setStopped] = useState(false);
  const stoppedRef = useRef(false);
  const [members, setMembers] = useState<Members>({ status: "loading" });
  // Each read's number, so only the newest answer shows.
  const askedMembers = useRef(0);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set([PARTY]));
  const openRef = useRef(open);
  openRef.current = open;
  const [message, setMessage] = useState<string | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  // One controller for each entry shared again here, so each keeps its own **Undo**.
  const [sharings, setSharings] = useState<ReadonlyMap<string, Sharing>>(new Map());
  const sharingsRef = useRef(sharings);
  const [picking, setPicking] = useState<Picking | null>(null);
  const pickingRef = useRef(picking);
  pickingRef.current = picking;
  /** What a finger or the mouse's button is down on. */
  const finger = useRef<Element | null>(null);
  const [lists] = useState(
    () =>
      new KnowsLists({
        read: async (key, after) => {
          const since = sessionGeneration();
          try {
            return await session.run((id) => listWhoKnows(id, campaign.id, key, after));
          } catch (error) {
            if (stoppedRef.current || stopsOn(error) || movedOn(error, since)) return null;
            if (error instanceof ApiError && error.code === "not_a_player") {
              left(key);
              return null;
            }
            throw error;
          }
        },
        kept: (key, entry) => (sharingsRef.current.get(`${key} ${entry}`)?.snapshot().notice?.undo ?? null) !== null,
        noMore: (error) => say(pageReadWords(error)),
        touched: (key) => [finger.current, document.activeElement].some((at) => at?.closest("li") != null && document.getElementById(partOfKey(key))?.contains(at)),
      }),
  );
  const shown = useSyncExternalStore(lists.subscribe, lists.snapshot);
  const whos: readonly KnowsWho[] = [{ kind: "party" }, ...(members.status === "ready" ? members.members.map((m) => ({ kind: "player" as const, id: m.id, displayName: m.displayName })) : [])];
  const whosRef = useRef(whos);
  whosRef.current = whos;

  const held = picking === null ? null : lists.entry(keyOf(picking.who), picking.entry.entry);
  // Once its page is in the trash nobody can share it again before **Restore**, as its row says then.
  const picked = held?.trashed === true ? null : held;
  const pickedSharing = picking === null ? undefined : sharings.get(rowOf(picking.who, picking.entry));
  const dms = useDms(useSyncExternalStore(pickedSharing?.subscribe ?? noSubscribe, pickedSharing?.snapshot ?? noState), dmCount);
  const pickerShown = picked !== null;
  // Where the focus goes back to once the picker closes: the row's own button, **Share again** or the **Undo** that took its
  // place, or the line that opened the list where the row has neither any more, as in the trash.
  const backTo = useRef<{ place: HTMLElement | null; opens: string } | null>(null);
  useEffect(() => {
    if (pickerShown)
      return () => {
        const { place = null, opens } = backTo.current ?? {};
        // A row that offers nothing any more took its button off the page, and the place still holds it.
        const own = place?.isConnected ? place.querySelector("button") : null;
        (own ?? document.querySelector<HTMLElement>(`[aria-controls="${opens}"]`))?.focus({ preventScroll: true });
      };
    // The list read again holds the entry no more, or in the trash, so there is nothing to pick for.
    setPicking(null);
  }, [pickerShown]);

  /** Stops the screen for good once another sign-in took this tab's over. True when it stopped. */
  function stopsOn(error: unknown): boolean {
    if (!(error instanceof ApiError && error.code === "session_changed")) return false;
    stoppedRef.current = true;
    askedMembers.current++;
    lists.end();
    endSharings();
    setStopped(true);
    return true;
  }

  /** A refusal that means the campaign moved under the screen: signed out, gone, or no longer a DM's. True when it was one. */
  function movedOn(error: unknown, since: number): boolean {
    if (!(error instanceof ApiError)) return false;
    if (error.code === "no_session") signedOut(since);
    else if (error.code === "not_found" || error.code === "dm_only") retry();
    else return false;
    return true;
  }

  function loadMembers() {
    if (stoppedRef.current) return;
    const n = ++askedMembers.current;
    const since = sessionGeneration();
    session
      .run((id) => listKnowsMembers(id, campaign.id))
      .then(
        (list) => {
          if (n !== askedMembers.current || stoppedRef.current) return;
          setMembers({ status: "ready", members: list });
          endSharings((key) => key !== PARTY && !list.some((m) => m.id === key));
          lists.players(list.map((m) => m.id));
        },
        (error: unknown) => {
          if (stoppedRef.current || stopsOn(error) || n !== askedMembers.current || movedOn(error, since)) return;
          // A failure keeps the members already shown, which were right a moment ago.
          setMembers((m) => (m.status === "ready" ? m : { status: "failed", error }));
        },
      );
  }

  /** Says something of the whole page at its top. It takes the focus only from what goes with it, never from what the DM went on to. */
  function say(text: string, focus = true) {
    setMessage(text);
    if (focus) statusRef.current?.focus();
  }

  /** A member whose list is here is no Player now: says so, and reads the members again, which takes their line away. */
  function left(key: string) {
    const who = whosRef.current.find((w) => keyOf(w) === key);
    const theirs = pickingRef.current !== null && keyOf(pickingRef.current.who) === key;
    if (theirs) setPicking(null);
    if (who !== undefined) say(notPlayerWords(who), theirs);
    loadMembers();
  }

  /** Ends the controllers of the lists that `of` names, all of them by default. */
  function endSharings(of: (key: string) => boolean = () => true) {
    const stay = new Map<string, Sharing>();
    for (const [row, sharing] of sharingsRef.current) {
      if (of(row.slice(0, row.indexOf(" ")))) sharing.end();
      else stay.set(row, sharing);
    }
    sharingsRef.current = stay;
    setSharings(stay);
  }

  function toggle(who: KnowsWho) {
    const key = keyOf(who);
    lists.turned(key, !open.has(key));
    setOpen(new Set(open.has(key) ? [...open].filter((o) => o !== key) : [...open, key]));
  }

  /** Lets the open lists that a change left behind be read, once what goes on now has set the focus and shows its **Undo**. */
  function rest() {
    setTimeout(() => lists.rested());
  }

  /** The controller that shares an entry of a list again and undoes it. The member is a name it knows, so its line names them once they have left too. */
  function sharingOf(who: KnowsWho, entry: KnowsEntry, item: RevealItem): Sharing {
    const [key, row] = [keyOf(who), rowOf(who, entry)];
    const before = sharingsRef.current.get(row);
    if (before !== undefined) return before;
    const fence = fenceNow();
    /** The page as this entry's picker last read it. */
    let held: Page | null = null;
    const made: Sharing = new Sharing({
      transport: {
        change: async (body) => {
          try {
            return await session.run((id) => changeAudience(id, campaign.id, entry.pageId, body));
          } catch (err) {
            if (stopsOn(err) || !stands(fence) || !(err instanceof ApiError)) throw err;
            if (err.code === "readers_changed" && Array.isArray(err.detail.ids) && err.detail.ids.includes(key)) left(key);
            else if (err.code === "audience_changed" || err.code === "readers_changed") {
              // What it left can't be undone any more, so the entry goes where the list read again has it. The next share
              // builds on the audience as it is now, and its line says why.
              made.dismiss();
              lists.again();
              if (err.code === "readers_changed") loadMembers();
              else void made.readPlayers();
            }
            throw err;
          }
        },
        history: () => session.run((id) => getPageHistory(id, campaign.id, entry.pageId)).catch((err: unknown) => {
          stopsOn(err);
          throw err;
        }),
        members: async (newest) => {
          const [all, page] = await Promise.all([
            listMembers(campaign.id),
            session.run((id) => getPage(id, campaign.id, entry.pageId)),
          ]).catch((err: unknown) => {
            stopsOn(err);
            throw err;
          });
          if (sharingsRef.current.get(row) !== made || !newest() || !stands(fence)) return all;
          if (who.kind === "player" && !all.some((m) => m.accountId === who.id && m.role === "player")) left(key);
          else {
            held = page;
            // A share refused over what goes out with the page can say what changed now.
            made.shows();
            setPicking((now) => (now !== null && rowOf(now.who, now.entry) === row ? { ...now, page } : now));
          }
          return all;
        },
      },
      // Each change is made on what the list shows of it, so one that another DM changed since is refused rather than
      // undone (D-261207-7): a share on the audience its picker showed, and Undo on the one the share answered.
      audience: () => (lists.entry(key, entry.entry) ?? entry).audience,
      // An item's entry changes the item, the page's own its page (docs/design/m4-audiences.md, section 5.12).
      item,
      valueAt: () => lists.entry(key, entry.entry)?.valueAt ?? null,
      ...(item.kind === "page" ? { holds: () => held, stale: { words: (news, shares) => (news === null ? audienceChangedWords(entry.title) : pageNewsWords(news, shares, entry)) } } : {}),
      title: () => entry.title,
      changed: (audience) => {
        lists.changed(entry.entry, audience, openRef.current);
        rest();
      },
      moved: () => {
        lists.again();
        retry();
      },
      stands: () => stands(fence) && !stoppedRef.current,
      signedOut: () => signedOut(fence.since),
      known: () => new Map(who.kind === "player" ? [[who.id, who.displayName]] : []),
    });
    sharingsRef.current = new Map([...sharingsRef.current, [row, made]]);
    setSharings(sharingsRef.current);
    return made;
  }

  /** **Share again**: opens the picker for the entry. `place` holds the row's button, now and once it is shared. */
  function shareAgain(who: KnowsWho, entry: KnowsEntry, place: HTMLElement | null) {
    const item = itemOf(entry);
    // An item's entry that does not say which item it is changes nothing, never the page in its place (M4C4-OPUS-7).
    if (item === null) return;
    setMessage(null);
    const sharing = sharingOf(who, entry, item);
    sharing.dismiss();
    backTo.current = { place, opens: partOf(who) };
    setPicking({ who, entry, item, page: null });
    void sharing.readHistory();
    void sharing.readPlayers();
  }

  useEffect(() => {
    lists.start();
    loadMembers();
    const again = () => {
      if (document.visibilityState !== "visible") return;
      loadMembers();
      lists.again();
      // An item's page with it, whose own readers say who reads the item now.
      const now = pickingRef.current;
      if (now !== null) void sharingsRef.current.get(rowOf(now.who, now.entry))?.readPlayers();
    };
    document.addEventListener("visibilitychange", again);
    const down = (e: PointerEvent) => {
      finger.current = e.target as Element;
    };
    const up = () => {
      finger.current = null;
      rest();
    };
    document.addEventListener("pointerdown", down, true);
    for (const type of ["pointerup", "pointercancel"] as const) document.addEventListener(type, up, true);
    document.addEventListener("focusin", rest);
    return () => {
      document.removeEventListener("visibilitychange", again);
      document.removeEventListener("pointerdown", down, true);
      for (const type of ["pointerup", "pointercancel"] as const) document.removeEventListener(type, up, true);
      document.removeEventListener("focusin", rest);
      askedMembers.current++;
      lists.end();
      endSharings();
    };
  }, [campaign.id]);

  // Before a list read again is painted, so no row offers **Undo** beside what another DM made of it.
  useLayoutEffect(() => {
    for (const sharing of sharings.values()) sharing.shows();
  }, [sharings, shown]);
  // A refused **Undo** whose entry the list no longer holds has no row left to say why.
  useEffect(() => {
    for (const [row, sharing] of sharings) {
      const [key, entry] = [row.slice(0, row.indexOf(" ")), row.slice(row.indexOf(" ") + 1)];
      const { error } = sharing.snapshot();
      if (error === null || shown.get(key)?.status !== "ready" || lists.entry(key, entry) !== null) continue;
      sharing.dismiss();
      say(error, false);
    }
  }, [shown, sharings]);

  const [whole, setWhole] = useState(false);
  const newestOf = (who: KnowsWho) => (who.kind === "party" && !whole ? NEWEST : null);
  /** The rows of the lists that stand open, as they are drawn. */
  const rows = whos.flatMap((who) => {
    const list = shown.get(keyOf(who));
    if (!open.has(keyOf(who)) || list?.status !== "ready") return [];
    const { now, before } = drawnOf(list, newestOf(who));
    return [...now, ...before].map((entry) => ({ who, entry }));
  });
  // The words of every row start on one edge, so one cover keeps the room of a cover in all the lists.
  const covers = rows.some(({ entry }) => entry.cover !== null);
  const party = shown.get(PARTY);
  const coming = members.status === "loading" || party === undefined || party.status === "loading";
  // What an open line shows moves every line under it, and so does a list read again.
  const guard = usePressGuard([covers ? "covers" : "", ...whos.flatMap((who) => [keyOf(who), ...rows.filter((r) => r.who === who).map((r) => rowOf(who, r.entry))])]);

  if (stopped) {
    return (
      <PageColumn narrow={narrow}>
        <PageTitle>{KNOWS_WORDS.title}</PageTitle>
        <p role="status" style={muted}>
          {PAGE_WORDS.sessionChanged}
        </p>
        <Button onClick={() => location.reload()} style={{ alignSelf: "flex-start" }}>
          Reload
        </Button>
      </PageColumn>
    );
  }

  return (
    <PageColumn narrow={narrow}>
      <PageTitle line={KNOWS_WORDS.intro}>{KNOWS_WORDS.title}</PageTitle>
      <StatusLine message={message} drawn={message !== null} tone="error" statusRef={statusRef} />
      {coming ? (
        <Loading />
      ) : (
        <>
          <div {...guard}>
            <FoldCard>
              {whos.map((who) => {
                const [key, list] = [keyOf(who), shown.get(keyOf(who)) ?? { status: "loading" as const }];
                return (
                  <Fold
                    key={key}
                    id={partOf(who)}
                    level={2}
                    title={whoWords(who)}
                    under={who.kind === "party" && !narrow ? KNOWS_WORDS.everyone : undefined}
                    value={list.status === "ready" ? countWords(who, list.counts) : list.status === "failed" ? KNOWS_WORDS.notRead : undefined}
                    holds={countWords(who, { reads: 2, hidden: 1 })}
                    keeps
                    whole={narrow}
                    open={open.has(key)}
                    toggle={() => toggle(who)}
                  >
                    <ListPart list={list} again={() => lists.retry(key)}>
                      {(ready) => (
                        <EntryLists
                          who={who}
                          list={ready}
                          covers={covers}
                          campaignId={campaign.id}
                          archived={campaign.archived}
                          sharings={sharings}
                          opened={picking === null ? null : rowOf(picking.who, picking.entry)}
                          share={(entry, place) => shareAgain(who, entry, place)}
                          newest={newestOf(who)}
                          showAll={() => setWhole(true)}
                          more={() => void lists.more(key)}
                        />
                      )}
                    </ListPart>
                  </Fold>
                );
              })}
            </FoldCard>
          </div>
          {members.status === "failed" && <Failed error={members.error} again={loadMembers} />}
          {members.status === "ready" && members.members.length === 0 && <p style={muted}>{KNOWS_WORDS.noPlayers}</p>}
        </>
      )}
      {picking !== null && picked !== null && pickedSharing !== undefined && <Picker key={rowOf(picking.who, picked)} picking={picking} picked={picked} sharing={pickedSharing} dmCount={dms} wide={wide} close={() => setPicking(null)} />}
    </PageColumn>
  );
}

/** The audience picker of **Share again**, with the member picked. */
function Picker({ picking, picked, sharing, dmCount, wide, close }: { picking: Picking; picked: KnowsEntry; sharing: Sharing; dmCount: number; wide: boolean; close: () => void }) {
  const state = useSyncExternalStore(sharing.subscribe, sharing.snapshot);
  return (
    <AudiencePicker
      shown={picked.audience}
      valueAt={picked.valueAt ?? null}
      start={shareAgainTo(picked, picking.who) ?? undefined}
      {...entryNamed(picked)}
      subject={picking.item.kind === "page" ? picked.title : itemName(picking.item, picked)}
      page={picking.item.kind === "page" ? null : (picking.page?.audience ?? null)}
      holds={picking.item.kind === "page" ? picking.page : null}
      item={picking.item}
      sharing={sharing}
      state={state}
      dmCount={dmCount}
      wide={wide}
      anchor={null}
      onClose={close}
    />
  );
}

function Loading() {
  return (
    <p role="status" style={muted}>
      {KNOWS_WORDS.loading}
    </p>
  );
}

/** Why something wasn't read, and another try. */
function Failed({ error, again }: { error: unknown; again: () => void }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: gap.within }}>
      <p role="status" style={muted}>
        {pageReadWords(error)}
      </p>
      <Button onClick={again}>Try again</Button>
    </div>
  );
}

type Ready = Extract<KnowsList, { status: "ready" }>;

/** What a line opens: its list, or that it is on its way or couldn't be read. */
function ListPart({ list, again, children }: { list: KnowsList; again: () => void; children: (list: Ready) => ReactNode }) {
  if (list.status === "loading") return <Loading />;
  if (list.status === "failed") return <Failed error={list.error} again={again} />;
  return children(list);
}

/** The rows a list draws: what its member reads now and what was hidden again, or only its `newest`, with how many more there are. One more alone is shown rather than counted. */
function drawnOf(list: Ready, newest: number | null): { now: readonly KnowsEntry[]; before: readonly KnowsEntry[]; left: { now: number; before: number } | null } {
  const now = list.entries.filter((e) => e.reads);
  const before = list.entries.filter((e) => !e.reads);
  return newest !== null && now.length > newest + 1 ? { now: now.slice(0, newest), before: [], left: { now: now.length - newest, before: before.length } } : { now, before, left: null };
}

/**
 * What a member reads now, then under **Hidden again** what they no longer
 * do. `newest` cuts it to its newest entries, with what opens the rest under
 * them. `opened` is the row whose picker is open.
 */
function EntryLists({ who, list, covers, campaignId, archived, sharings, opened, share, newest, showAll, more }: { who: KnowsWho; list: Ready; covers: boolean; campaignId: string; archived: boolean; sharings: ReadonlyMap<string, Sharing>; opened: string | null; share: (entry: KnowsEntry, place: HTMLElement | null) => void; newest: number | null; showAll: () => void; more: () => void }) {
  const { now, before, left } = drawnOf(list, newest);
  const goesOn = list.after !== null || list.short;
  const part = useRef<HTMLDivElement>(null);
  // The first row that **Show more** brings takes the focus where the button goes with it.
  const from = useRef<number | null>(null);
  const rows = now.length + before.length;
  useLayoutEffect(() => {
    if (from.current === null || rows <= from.current) return;
    if (document.activeElement === null || document.activeElement === document.body) part.current?.querySelectorAll<HTMLElement>("li a")[from.current]?.focus({ preventScroll: true });
    from.current = null;
  }, [rows]);
  const shows = (then: () => void) => () => {
    from.current = rows;
    then();
  };
  const rowsOf = (entries: readonly KnowsEntry[], label: string) => (
    <ul aria-label={label} style={{ listStyle: "none", margin: `-${ROW}px 0`, padding: 0, display: "flex", flexDirection: "column" }}>
      {entries.map((e, i) => (
        <EntryRow key={e.entry} entry={e} given={list.given.get(e.entry)} first={i === 0} who={who} campaignId={campaignId} covers={covers} archived={archived} sharing={sharings.get(rowOf(who, e)) ?? null} opened={opened === rowOf(who, e)} share={share} />
      ))}
    </ul>
  );
  return (
    <div ref={part} style={{ display: "flex", flexDirection: "column", gap: gap.between }}>
      {now.length === 0 ? <p style={muted}>{emptyWords(who, before.length > 0)}</p> : rowsOf(now, KNOWS_WORDS.readsNow)}
      {before.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: gap.within }}>
          <h3 style={sub}>{KNOWS_WORDS.hiddenAgain}</h3>
          {rowsOf(before, KNOWS_WORDS.hiddenAgain)}
        </div>
      )}
      {left !== null ? (
        <ShowMore edge={wordsStart(covers)} onClick={shows(showAll)}>
          {/* The list may go on past what is read of it, so then no number is promised. */}
          {goesOn ? KNOWS_WORDS.showMore : showRestWords(left.now, left.before)}
        </ShowMore>
      ) : (
        goesOn && (
          <ShowMore edge={wordsStart(covers)} busy={list.asking} onClick={shows(more)}>
            {KNOWS_WORDS.showMore}
          </ShowMore>
        )
      )}
    </div>
  );
}

/**
 * An entry: its title and its line, which go to the page, and where they no
 * longer read it **Share again** under them. Once it is shared the row says
 * so in the white of plain text, over the heading above it, and **Undo**
 * stands where the button was. No change of its words moves the row under it.
 */
function EntryRow({ entry, given, first, who, campaignId, covers, archived, sharing, opened, share }: { entry: KnowsEntry; given: PageAudience | undefined; first: boolean; who: KnowsWho; campaignId: string; covers: boolean; archived: boolean; sharing: Sharing | null; opened: boolean; share: (entry: KnowsEntry, place: HTMLElement | null) => void }) {
  const state = useSyncExternalStore(sharing?.subscribe ?? noSubscribe, sharing?.snapshot ?? noState);
  const place = useRef<HTMLDivElement>(null);
  // A secret, a real name or a value says what it is under its page's title (docs/design/m4-audiences.md, section 5.12).
  const item = itemWords(entry);
  const now = given === undefined ? entry : { ...entry, audience: given };
  const change = given === undefined ? null : justNowWords(entry, who, given);
  const offered = sharesAgain(entry, who, archived);
  const undo = state?.notice != null && state.notice.undo !== null;
  return (
    <li style={{ display: "flex", flexDirection: "column", paddingBlock: ROW, borderTop: first ? 0 : `1px solid ${color.border}`, minWidth: 0 }}>
      <PageEntry
        campaignId={campaignId}
        pageId={entry.pageId}
        type={entry.type}
        cover={entry.cover}
        size={AVATAR.whoKnows}
        title={entry.title}
        go="line"
        covers={covers}
        lines={
          <>
            {item !== null && <span style={{ color: color.text }}>{item}</span>}
            <HeldRoom room={offered ? [entryWords(entry, who), ...sharedRoom(who)] : []} style={change?.shared ? { color: color.text } : undefined}>
              {change?.words ?? entryWords(now, who)}
            </HeldRoom>
          </>
        }
      />
      {offered && (
        <div style={{ display: "flex", flexDirection: "column", gap: gap.line, margin: `${gap.line}px 0 ${gap.line}px ${wordsStart(covers)}px`, minWidth: 0 }}>
          {/* A change made in another list can leave nothing to share here, and the room stays. */}
          <div ref={place} style={{ display: "flex", minHeight: touch }}>
            {undo ? (
              <ChangeUndo sharing={sharing} state={state} of={entryName(entry)} from={{ get current() { return place.current?.querySelector("button") ?? null; } }} />
            ) : (
              shareAgainTo(now, who) !== null && (
                <Button sign="eye" aria-label={shareAgainName(entry.title, item)} aria-haspopup="dialog" aria-busy={state?.busy || undefined} onClick={() => share(entry, place.current)}>
                  {KNOWS_WORDS.shareAgainLine}
                </Button>
              )
            )}
          </div>
          <ChangeHeard state={opened ? null : state} />
          {!opened && state?.error != null && <ChangeRefused>{state.error}</ChangeRefused>}
        </div>
      )}
    </li>
  );
}

function noSubscribe(): () => void {
  return () => {};
}

function noState(): null {
  return null;
}

/** The room over and under an entry, beside its link's own. */
const ROW = space(1.5);
/** How far in the entries' words start, past their covers or, while no row has one, their types' marks. */
const wordsStart = (covers: boolean) => (covers ? AVATAR.whoKnows + space(3) : MARK + space(2));

const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body };
const sub: CSSProperties = { margin: 0, fontSize: font.small, fontWeight: weight.bold, color: color.textMuted, lineHeight: wholeLine(font.small, leading.tight) };
