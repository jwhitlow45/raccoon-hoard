import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type Ref } from "react";
import type { Campaign } from "#shared/campaigns.ts";
import type { PageAudience, RevealItem } from "#shared/pages.ts";
import { PARTY, type KnowsEntry, type KnowsMember } from "#shared/whoKnows.ts";
import { BackButton } from "../components/BackButton.tsx";
import { Button } from "../components/Button.tsx";
import { GoArrow, goRow } from "../components/GoRow.tsx";
import { StatusLine } from "../components/Form.tsx";
import { PageColumn, PageTitle } from "../components/PageColumn.tsx";
import { MARK, PageEntry } from "../components/PageEntry.tsx";
import { usePressGuard } from "../components/rowsInPlace.ts";
import { AudiencePicker, SharingNotice, useDms } from "../components/Sharing.tsx";
import { OpenButton, ShowMore } from "../components/OpenButton.tsx";
import { Words } from "../components/Words.tsx";
import { ApiError, changeAudience, getPage, getPageHistory, listKnowsMembers, listMembers, listWhoKnows } from "../lib/api.ts";
import { AVATAR } from "../lib/coverView.ts";
import { fenceNow, stands } from "../lib/fence.ts";
import { PAGE_WORDS, pageReadWords } from "../lib/pageWords.ts";
import { screenSession } from "../lib/pageSession.ts";
import { itemName } from "../lib/revealWords.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { idsOf, Sharing, type SharingState } from "../lib/sharing.ts";
import { color, font, gap, leading, radius, space, weight } from "../lib/theme.ts";
import { useWide } from "../lib/useWide.ts";
import { appendEntries, itemOf, shareAgainTo, sharesAgain } from "../lib/whoKnows.ts";
import { emptyWords, entryName, entryWords, itemWords, KNOWS_WORDS, memberRowWords, notPlayerWords, partyRowWords, shareAgainName, whoWords, type KnowsWho } from "../lib/whoKnowsWords.ts";

type Members = { status: "loading" } | { status: "failed"; error: unknown } | { status: "ready"; members: KnowsMember[] };
type Entries = { status: "loading" } | { status: "failed"; error: unknown } | { status: "ready"; entries: KnowsEntry[]; after: string | null; more: "idle" | "asking" };
/** The entry whose picker is open, and for an item its page's audience, once read and again with the list, for the lines on who reads it now and who cannot read the page yet. */
type Picking = { entry: KnowsEntry; item: RevealItem; page: PageAudience | null };

/**
 * **Who knows what**, `/c/<id>/who-knows-what`, for a campaign's DMs
 * (docs/design/m4-audiences.md, sections 5.5 and 8, Appendix C,
 * D-261206-16, D-261206-39): each Player, then the party, and for the one
 * opened what they read now, then what they read before and no longer do,
 * 100 at a time, each with **Share again**. **Share again** shares
 * nothing itself: it opens the audience picker for the entry with the
 * member picked beside those who read it now, and the picker's button says
 * who gets it (D-261223-41). It goes through the audience route with
 * sharing's own controller and its words (client/lib/sharing.ts), as the
 * page's picker does, so its line offers **Undo** and its refusals read
 * the same. The screen takes its session as
 * it mounts, as every page screen does, reads again when the tab is shown
 * again, and a `409 session_changed` stops it for good (D-261202-34). The
 * member opened is the screen's own state, not a path, so a reload starts
 * at the members.
 */
export function WhoKnows({ campaign, dmCount, narrow, retry }: { campaign: Pick<Campaign, "id" | "archived">; dmCount: number; narrow: boolean; retry: () => void }) {
  const [session] = useState(screenSession);
  const wide = useWide();
  const [stopped, setStopped] = useState(false);
  const [members, setMembers] = useState<Members>({ status: "loading" });
  const [who, setWho] = useState<KnowsWho | null>(null);
  const [entries, setEntries] = useState<Entries>({ status: "loading" });
  const [message, setMessage] = useState<string | null>(null);
  const [sharing, setSharing] = useState<Sharing | null>(null);
  const [picking, setPicking] = useState<Picking | null>(null);
  const pickingRef = useRef(picking);
  pickingRef.current = picking;
  const shared = useSyncExternalStore(sharing?.subscribe ?? noSubscribe, sharing?.snapshot ?? noState);
  const dms = useDms(shared, dmCount);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const stoppedRef = useRef(false);
  // Each read's number, so only the newest answer of each list shows.
  const askedMembers = useRef(0);
  const askedEntries = useRef(0);
  const whoRef = useRef<KnowsWho | null>(null);
  whoRef.current = who;
  const entriesRef = useRef<Entries>(entries);
  entriesRef.current = entries;
  const headingRef = useRef<HTMLHeadingElement>(null);
  // What takes the focus back once the picker closes: the Share again that opened it, or after a share the list's
  // heading, since the entry then leaves its group with its button.
  const backTo = useRef<HTMLElement | null>(null);
  const held = picking === null ? null : entryNow(picking.entry);
  // Once its page is in the trash nobody can share it again before **Restore**, as its row says then.
  const picked = held?.trashed === true ? null : held;
  const pickerShown = picked !== null;
  useEffect(() => {
    if (pickerShown) return () => {
      (backTo.current?.isConnected ? backTo.current : headingRef.current)?.focus({ preventScroll: true });
      backTo.current = null;
    };
    // The list read again holds the entry no more, or in the trash, so there is nothing to pick for.
    setPicking(null);
  }, [pickerShown]);
  const sharingRef = useRef<Sharing | null>(null);

  /** Stops the screen for good once another sign-in took this tab's over. True when it stopped. */
  function stopsOn(error: unknown): boolean {
    if (!(error instanceof ApiError && error.code === "session_changed")) return false;
    stoppedRef.current = true;
    askedMembers.current++;
    askedEntries.current++;
    endSharing();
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
          if (n === askedMembers.current && !stoppedRef.current) setMembers({ status: "ready", members: list });
        },
        (error: unknown) => {
          if (stoppedRef.current || stopsOn(error) || n !== askedMembers.current || movedOn(error, since)) return;
          // A failure keeps the members already shown, which were right a moment ago.
          setMembers((m) => (m.status === "ready" ? m : { status: "failed", error }));
        },
      );
  }

  /** Reads the open list, from the start, or the next 100 after `after`. */
  function loadEntries(after?: string) {
    const open = whoRef.current;
    if (stoppedRef.current || open === null) return;
    const n = ++askedEntries.current;
    const since = sessionGeneration();
    if (after !== undefined) setEntries((e) => (e.status === "ready" ? { ...e, more: "asking" } : e));
    session
      .run((id) => listWhoKnows(id, campaign.id, open.kind === "party" ? PARTY : open.id, after))
      .then(
        (answer) => {
          if (n !== askedEntries.current || stoppedRef.current) return;
          setEntries((e) => ({ status: "ready", entries: after !== undefined && e.status === "ready" ? appendEntries(e.entries, answer.entries) : answer.entries, after: answer.after, more: "idle" }));
        },
        (error: unknown) => {
          if (stoppedRef.current || stopsOn(error) || n !== askedEntries.current || movedOn(error, since)) return;
          if (error instanceof ApiError && error.code === "not_a_player") {
            // The Player left or changed role since the members were read: back to the members, read again.
            close();
            say(notPlayerWords(open));
            loadMembers();
            return;
          }
          // The last entry shown no longer has a place in the list, as when its page went for good: read it again from the start.
          if (after !== undefined && error instanceof ApiError && error.code === "invalid_body" && error.detail.field === "after") {
            loadEntries();
            return;
          }
          setEntries((e) => (e.status === "ready" ? { ...e, more: "idle" } : { status: "failed", error }));
          if (after !== undefined) say(pageReadWords(error));
        },
      );
  }

  function say(text: string) {
    setMessage(text);
    statusRef.current?.focus();
  }

  function endSharing() {
    sharingRef.current?.end();
    sharingRef.current = null;
    setSharing(null);
    setPicking(null);
  }

  function open(next: KnowsWho) {
    endSharing();
    setMessage(null);
    whoRef.current = next;
    setWho(next);
    setEntries({ status: "loading" });
    loadEntries();
  }

  function close() {
    endSharing();
    askedEntries.current++;
    whoRef.current = null;
    setWho(null);
  }

  function closePicker() {
    const now = sharingRef.current?.snapshot();
    if (now !== undefined && (now.notice !== null || now.busy)) backTo.current = headingRef.current;
    setPicking(null);
  }

  /** The entry as the list last read it, or null once the list no longer holds it. */
  function entryNow(entry: KnowsEntry): KnowsEntry | null {
    const list = entriesRef.current;
    return list.status === "ready" ? (list.entries.find((e) => e.entry === entry.entry) ?? null) : null;
  }

  /**
   * **Share again**: opens the picker for the entry, over a sharing
   * controller made for its page, which leaves its line with **Undo** and
   * reads the list again after each change. The member opened is a name it
   * knows, so its line names them, and a refusal does too once they have
   * left.
   */
  function shareAgain(entry: KnowsEntry, button: HTMLElement) {
    const open = whoRef.current;
    const item = itemOf(entry);
    // An item's entry that does not say which item it is changes nothing, never the page in its place (M4C4-OPUS-7).
    if (open === null || item === null || shareAgainTo(entry, open) === null) return;
    endSharing();
    setMessage(null);
    const fence = fenceNow();
    const read = () => (entryNow(entry) ?? entry).audience;
    /** The member opened is no Player now: back to the members, read again, as a refused read of their list does. */
    const left = () => {
      close();
      say(notPlayerWords(open));
      loadMembers();
    };
    const made: Sharing = new Sharing({
      transport: {
        change: async (body, shown) => {
          // Each change sends the audience it was built on, so a change another DM made since is refused rather than undone
          // (D-261207-7): a share the one its picker showed, and Undo the one the share answered.
          const from = idsOf(shown ?? read());
          try {
            // An item's entry changes the item, the page's own its page (docs/design/m4-audiences.md, section 5.12).
            return await session.run((id) => changeAudience(id, campaign.id, entry.pageId, { ...body, item, from: { kind: from.kind, readers: [...from.readers] } }));
          } catch (err) {
            if (stopsOn(err) || !stands(fence) || !(err instanceof ApiError)) throw err;
            // A refusal that lands after the screen moved on, to the members or another member's list, belongs to a list
            // no longer shown, so it touches nothing there: not the list open now, its words or its controller.
            if (sharingRef.current !== made) throw err;
            if (err.code === "readers_changed" && open.kind === "player" && Array.isArray(err.detail.ids) && err.detail.ids.includes(open.id)) left();
            else if (err.code === "audience_changed" || err.code === "readers_changed") {
              // The list is read again, so the next share builds on the page's audience as it is now, and its line says why.
              loadEntries();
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
          const [members, page] = await Promise.all([
            listMembers(campaign.id),
            item.kind === "page" ? null : session.run((id) => getPage(id, campaign.id, entry.pageId)),
          ]).catch((err: unknown) => {
            stopsOn(err);
            throw err;
          });
          if (sharingRef.current !== made || !newest() || !stands(fence)) return members;
          if (open.kind === "player" && !members.some((m) => m.accountId === open.id && m.role === "player")) left();
          else if (page !== null) setPicking((now) => (now?.entry === entry ? { ...now, page: page.audience } : now));
          return members;
        },
      },
      audience: read,
      title: () => entry.title,
      changed: () => loadEntries(),
      moved: () => {
        loadEntries();
        retry();
      },
      stands: () => stands(fence) && !stoppedRef.current,
      signedOut: () => signedOut(fence.since),
      known: () => new Map(open.kind === "player" ? [[open.id, open.displayName]] : []),
    });
    sharingRef.current = made;
    setSharing(made);
    backTo.current = button;
    setPicking({ entry, item, page: null });
    void made.readHistory();
    void made.readPlayers();
  }

  useEffect(() => {
    loadMembers();
    const again = () => {
      if (document.visibilityState !== "visible") return;
      loadMembers();
      loadEntries();
      // An item's page with it, whose own readers say who reads the item now.
      if (pickingRef.current !== null) void sharingRef.current?.readPlayers();
    };
    document.addEventListener("visibilitychange", again);
    return () => {
      document.removeEventListener("visibilitychange", again);
      askedMembers.current++;
      askedEntries.current++;
      sharingRef.current?.end();
      sharingRef.current = null;
    };
  }, [campaign.id]);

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
      {who === null ? (
        <MemberList members={members} open={open} again={loadMembers} />
      ) : (
        <MemberEntries who={who} entries={entries} archived={campaign.archived} campaignId={campaign.id} heading={headingRef} sharing={campaign.archived || picking !== null ? null : sharing} shared={shared} back={() => {
          close();
          setMessage(null);
          loadMembers();
        }} more={(after) => loadEntries(after)} again={() => {
          setEntries({ status: "loading" });
          loadEntries();
        }} shareAgain={shareAgain} opened={picking?.entry.entry ?? null} />
      )}
      {picking !== null && who !== null && sharing !== null && shared !== null && picked !== null && (
        <AudiencePicker
          key={picked.entry}
          shown={picked.audience}
          start={shareAgainTo(picked, who) ?? undefined}
          named={entryName(picked)}
          subject={picking.item.kind === "page" ? picked.title : itemName(picking.item, picked)}
          page={picking.page}
          item={picking.item}
          sharing={sharing}
          state={shared}
          dmCount={dms}
          wide={wide}
          anchor={null}
          onClose={closePicker}
        />
      )}
    </PageColumn>
  );
}

function noSubscribe(): () => void {
  return () => {};
}

function noState(): null {
  return null;
}

/** Each Player by display name, then the party, each row a whole 44 px target. */
function MemberList({ members, open, again }: { members: Members; open: (who: KnowsWho) => void; again: () => void }) {
  if (members.status === "loading") {
    return (
      <p role="status" style={muted}>
        {KNOWS_WORDS.loading}
      </p>
    );
  }
  if (members.status === "failed") {
    return (
      <>
        <p role="status" style={muted}>
          {pageReadWords(members.error)}
        </p>
        <Button onClick={again} style={{ alignSelf: "flex-start" }}>
          Try again
        </Button>
      </>
    );
  }
  return (
    <>
      {members.members.length === 0 && <p style={muted}>{KNOWS_WORDS.noPlayers}</p>}
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: gap.within }}>
        {members.members.map((m) => (
          <li key={m.id}>
            <RowButton onClick={() => open({ kind: "player", id: m.id, displayName: m.displayName })}>{memberRowWords(m)}</RowButton>
          </li>
        ))}
        <li>
          <RowButton onClick={() => open({ kind: "party" })}>{partyRowWords()}</RowButton>
        </li>
      </ul>
    </>
  );
}

/** A member's row: the whole row goes to their list. */
function RowButton({ onClick, children }: { onClick: () => void; children: string }) {
  return (
    <button type="button" onClick={onClick} {...goRow({ width: "100%", fontFamily: "inherit", fontWeight: weight.strong, textAlign: "left", overflowWrap: "anywhere" })}>
      <Words style={{ flex: "1 1 0" }}>{children}</Words>
      <GoArrow />
    </button>
  );
}

/** One member's list: what they read now, then what they no longer read, with **Share again**, the line it leaves, and **Show more**. */
function MemberEntries({
  who,
  entries,
  archived,
  campaignId,
  heading,
  sharing,
  shared,
  back,
  more,
  again,
  shareAgain,
  opened,
}: {
  who: KnowsWho;
  entries: Entries;
  archived: boolean;
  campaignId: string;
  heading: Ref<HTMLHeadingElement>;
  sharing: Sharing | null;
  shared: SharingState | null;
  back: () => void;
  more: (after: string) => void;
  again: () => void;
  shareAgain: (entry: KnowsEntry, button: HTMLElement) => void;
  /** The entry whose picker is open. */
  opened: string | null;
}) {
  const busy = shared?.busy === true;
  return (
    <>
      <BackButton onClick={back} style={{ alignSelf: "flex-start" }}>
        {KNOWS_WORDS.allMembers}
      </BackButton>
      <h2 ref={heading} tabIndex={-1} style={{ margin: 0, fontSize: font.heading, fontWeight: weight.bold, lineHeight: leading.tight, overflowWrap: "anywhere", outline: "none" }}>
        {whoWords(who)}
      </h2>
      <SharingNotice sharing={sharing} state={shared} />
      {entries.status === "loading" ? (
        <p role="status" style={muted}>
          {KNOWS_WORDS.loading}
        </p>
      ) : entries.status === "failed" ? (
        <>
          <p role="status" style={muted}>
            {pageReadWords(entries.error)}
          </p>
          <Button onClick={again} style={{ alignSelf: "flex-start" }}>
            Try again
          </Button>
        </>
      ) : (
        <EntryLists who={who} entries={entries.entries} archived={archived} campaignId={campaignId} busy={busy} shareAgain={shareAgain} opened={opened} after={entries.after} asking={entries.more === "asking"} more={more} />
      )}
    </>
  );
}

function EntryLists({ who, entries, archived, campaignId, busy, shareAgain, opened, after, asking, more }: { who: KnowsWho; entries: readonly KnowsEntry[]; archived: boolean; campaignId: string; busy: boolean; shareAgain: (entry: KnowsEntry, button: HTMLElement) => void; opened: string | null; after: string | null; asking: boolean; more: (after: string) => void }) {
  const now = entries.filter((e) => e.reads);
  const before = entries.filter((e) => !e.reads);
  const covers = entries.some((e) => e.cover !== null);
  // The entries that **Show more** brings come up where it was pressed, so their number counts, and not only their order.
  const guard = usePressGuard([String(entries.length), ...entries.map((e) => e.entry)]);
  if (entries.length === 0) return <p style={muted}>{emptyWords(who, false)}</p>;
  return (
    <>
      <section aria-label={KNOWS_WORDS.readsNow} style={{ display: "flex", flexDirection: "column", gap: gap.within }}>
        <h3 style={sub}>{KNOWS_WORDS.readsNow}</h3>
        {now.length === 0 ? (
          <p style={muted}>{emptyWords(who, true)}</p>
        ) : (
          <ul {...guard} style={list}>
            {now.map((e) => (
              <EntryRow key={e.entry} entry={e} who={who} campaignId={campaignId} covers={covers} share={null} busy={busy} />
            ))}
          </ul>
        )}
      </section>
      {before.length > 0 && (
        <section aria-label={KNOWS_WORDS.noLonger} style={{ display: "flex", flexDirection: "column", gap: gap.within, marginTop: gap.section - gap.between }}>
          <h3 style={sub}>{KNOWS_WORDS.noLonger}</h3>
          <ul {...guard} style={list}>
            {before.map((e) => (
              <EntryRow key={e.entry} entry={e} who={who} campaignId={campaignId} covers={covers} share={sharesAgain(e, who, archived) ? (button) => shareAgain(e, button) : null} opened={opened === e.entry} busy={busy} />
            ))}
          </ul>
        </section>
      )}
      {after !== null && (
        <ShowMore edge={wordsStart(covers)} busy={asking} onClick={() => more(after)}>
          {KNOWS_WORDS.showMore}
        </ShowMore>
      )}
    </>
  );
}

/** An entry: its title and its line, which go to the page, and **Share again** under them where it applies. */
function EntryRow({ entry, who, campaignId, covers, share, opened = false, busy }: { entry: KnowsEntry; who: KnowsWho; campaignId: string; covers: boolean; share: ((button: HTMLElement) => void) | null; opened?: boolean; busy: boolean }) {
  // A secret, a real name or a value says what it is under its page's title (docs/design/m4-audiences.md, section 5.12).
  const item = itemWords(entry);
  return (
    <li style={{ display: "flex", flexDirection: "column", gap: gap.within, padding: `${space(2)}px ${space(3)}px`, borderRadius: radius.md, background: color.surface, border: `1px solid ${color.border}`, minWidth: 0 }}>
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
            <span>{entryWords(entry, who)}</span>
          </>
        }
      />
      {share !== null && (
        <OpenButton open={opened} sign="eye" aria-label={shareAgainName(entry.title, item)} aria-haspopup="dialog" aria-busy={busy || undefined} onClick={(e) => share(e.currentTarget)} style={{ alignSelf: "flex-start", marginLeft: wordsStart(covers) - EDGE }}>
          {KNOWS_WORDS.shareAgain}
        </OpenButton>
      )}
    </li>
  );
}

/** An entry's own edge and the room inside it. */
const EDGE = 1 + space(3);
/** How far in from the column's edge the entries' words start, past their covers or, in a list without one, their types' marks. */
const wordsStart = (covers: boolean) => EDGE + (covers ? AVATAR.whoKnows : MARK) + space(3);

const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body };
const sub: CSSProperties = { margin: 0, fontSize: font.body14, fontWeight: weight.bold, color: color.textMuted, lineHeight: leading.tight };
const list: CSSProperties = { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: gap.within };
