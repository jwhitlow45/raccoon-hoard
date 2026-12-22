import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import type { Campaign } from "#shared/campaigns.ts";
import { PAGE_TYPES } from "#shared/pageTypes.ts";
import { PARTY, type KnowsEntry, type KnowsMember } from "#shared/whoKnows.ts";
import { Button } from "../components/Button.tsx";
import { CoverAvatar } from "../components/coverAvatar.ts";
import { StatusLine } from "../components/Form.tsx";
import { Link } from "../components/Link.tsx";
import { SharingNotice } from "../components/Sharing.tsx";
import { ApiError, changeAudience, listKnowsMembers, listMembers, listWhoKnows } from "../lib/api.ts";
import { AVATAR } from "../lib/coverView.ts";
import { fenceNow, stands } from "../lib/fence.ts";
import { PAGE_WORDS, pageReadWords } from "../lib/pageWords.ts";
import { screenSession } from "../lib/pageSession.ts";
import { pagePath } from "../lib/router.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { idsOf, Sharing, type SharingState } from "../lib/sharing.ts";
import { color, font, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { appendEntries, itemOf, shareAgainTo, sharesAgain } from "../lib/whoKnows.ts";
import { emptyWords, entryWords, itemWords, KNOWS_WORDS, memberRowWords, notPlayerWords, partyRowWords, shareAgainName, whoWords, type KnowsWho } from "../lib/whoKnowsWords.ts";

type Members = { status: "loading" } | { status: "failed"; error: unknown } | { status: "ready"; members: KnowsMember[] };
type Entries = { status: "loading" } | { status: "failed"; error: unknown } | { status: "ready"; entries: KnowsEntry[]; after: string | null; more: "idle" | "asking" };

/**
 * **Who knows what**, `/c/<id>/who-knows-what`, for a campaign's DMs
 * (docs/design/m4-audiences.md, sections 5.5 and 8, Appendix C,
 * D-261206-16, D-261206-39): each Player, then the party, and for the one
 * opened what they read now, then what they read before and no longer do,
 * 100 at a time, each with **Share again**. **Share again** goes through
 * the audience route with sharing's own controller and its words
 * (client/lib/sharing.ts), as the chip's picker does, so its line offers
 * **Undo** and its refusals read the same. The screen takes its session as
 * it mounts, as every page screen does, reads again when the tab is shown
 * again, and a `409 session_changed` stops it for good (D-261202-34). The
 * member opened is the screen's own state, not a path, so a reload starts
 * at the members.
 */
export function WhoKnows({ campaign, narrow, retry }: { campaign: Pick<Campaign, "id" | "archived">; narrow: boolean; retry: () => void }) {
  const [session] = useState(screenSession);
  const [stopped, setStopped] = useState(false);
  const [members, setMembers] = useState<Members>({ status: "loading" });
  const [who, setWho] = useState<KnowsWho | null>(null);
  const [entries, setEntries] = useState<Entries>({ status: "loading" });
  const [message, setMessage] = useState<string | null>(null);
  const [sharing, setSharing] = useState<Sharing | null>(null);
  const shared = useSyncExternalStore(sharing?.subscribe ?? noSubscribe, sharing?.snapshot ?? noState);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const stoppedRef = useRef(false);
  // Each read's number, so only the newest answer of each list shows.
  const askedMembers = useRef(0);
  const askedEntries = useRef(0);
  const whoRef = useRef<KnowsWho | null>(null);
  whoRef.current = who;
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

  /**
   * **Share again**: the audience route through a sharing controller made
   * for the entry's page, which leaves its line with **Undo** and reads the
   * list again after each change. The member opened is a name it knows, so
   * its line names them, and a refusal does too once they have left.
   */
  async function shareAgain(entry: KnowsEntry) {
    const open = whoRef.current;
    if (open === null) return;
    const to = shareAgainTo(entry, open);
    const item = itemOf(entry);
    // An item's entry that does not say which item it is changes nothing, never the page in its place (M4C4-OPUS-7).
    if (to === null || item === null) return;
    sharingRef.current?.end();
    setMessage(null);
    const fence = fenceNow();
    // The audience this screen last read of the page, which each change sends as the one it was built on, so a change
    // another DM made since is refused rather than undone (D-261207-7). Undo builds on what the share answered.
    let read = entry.audience;
    const made = new Sharing({
      transport: {
        change: async (body) => {
          try {
            // An item's entry changes the item, the page's own its page (docs/design/m4-audiences.md, section 5.12).
            const audience = await session.run((id) => changeAudience(id, campaign.id, entry.pageId, { ...body, item, from: { kind: read.kind, readers: [...idsOf(read).readers] } }));
            read = audience;
            return audience;
          } catch (err) {
            if (stopsOn(err) || !stands(fence) || !(err instanceof ApiError)) throw err;
            // A refusal that lands after the screen moved on, to the members or another member's list, belongs to a list
            // no longer shown, so it touches nothing there: not the list open now, its words or its controller.
            if (sharingRef.current !== made) throw err;
            if (err.code === "readers_changed" && open.kind === "player" && Array.isArray(err.detail.ids) && err.detail.ids.includes(open.id)) {
              // The member opened is no Player now: back to the members, read again, as a refused read of their list does.
              close();
              say(notPlayerWords(open));
              loadMembers();
            } else if (err.code === "audience_changed" || err.code === "readers_changed") {
              // The list is read again, so the next tap builds on the page's audience as it is now, and its line says why.
              loadEntries();
              if (err.code === "readers_changed") loadMembers();
            }
            throw err;
          }
        },
        // The page's own history shows on the page. Here each change reads the member's list again instead.
        history: async () => ({ changes: [], trimmed: false }),
        members: () => listMembers(campaign.id),
      },
      audience: () => read,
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
    await made.share(to);
  }

  useEffect(() => {
    loadMembers();
    const again = () => {
      if (document.visibilityState !== "visible") return;
      loadMembers();
      loadEntries();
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

  const column: CSSProperties = { boxSizing: "border-box", padding: narrow ? `${space(6)}px ${space(4)}px ${space(8)}px` : `${space(8)}px ${space(9)}px ${space(10)}px`, display: "flex", flexDirection: "column", gap: space(4), maxWidth: 760, minWidth: 0 };
  const heading = <h1 style={{ margin: 0, fontSize: font.pageTitle, fontWeight: weight.bold, letterSpacing: "-0.015em", lineHeight: leading.tight }}>{KNOWS_WORDS.title}</h1>;
  if (stopped) {
    return (
      <div style={column}>
        {heading}
        <p role="status" style={muted}>
          {PAGE_WORDS.sessionChanged}
        </p>
        <Button onClick={() => location.reload()} style={{ alignSelf: "flex-start" }}>
          Reload
        </Button>
      </div>
    );
  }

  return (
    <div style={column}>
      <div style={{ display: "flex", flexDirection: "column", gap: space(1) }}>
        {heading}
        <p style={muted}>{KNOWS_WORDS.intro}</p>
      </div>
      <StatusLine message={message} drawn={message !== null} tone="error" statusRef={statusRef} />
      {who === null ? (
        <MemberList members={members} open={open} again={loadMembers} />
      ) : (
        <MemberEntries who={who} entries={entries} archived={campaign.archived} campaignId={campaign.id} sharing={campaign.archived ? null : sharing} shared={shared} back={() => {
          close();
          setMessage(null);
          loadMembers();
        }} more={(after) => loadEntries(after)} again={() => {
          setEntries({ status: "loading" });
          loadEntries();
        }} shareAgain={(entry) => void shareAgain(entry)} />
      )}
    </div>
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
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: space(2) }}>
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

/** A member's row: the whole row opens their list. */
function RowButton({ onClick, children }: { onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{ boxSizing: "border-box", width: "100%", minHeight: touch, display: "flex", alignItems: "center", padding: `${space(2)}px ${space(3)}px`, borderRadius: radius.md, border: `1px solid ${color.border}`, background: color.surface, color: color.text, fontFamily: "inherit", fontSize: "inherit", fontWeight: weight.strong, textAlign: "left", cursor: "pointer", overflowWrap: "anywhere", minWidth: 0 }}
    >
      {children}
    </button>
  );
}

/** One member's list: what they read now, then what they no longer read, with **Share again**, the line it leaves, and **Show more**. */
function MemberEntries({
  who,
  entries,
  archived,
  campaignId,
  sharing,
  shared,
  back,
  more,
  again,
  shareAgain,
}: {
  who: KnowsWho;
  entries: Entries;
  archived: boolean;
  campaignId: string;
  sharing: Sharing | null;
  shared: SharingState | null;
  back: () => void;
  more: (after: string) => void;
  again: () => void;
  shareAgain: (entry: KnowsEntry) => void;
}) {
  const busy = shared?.busy === true;
  return (
    <>
      <Button onClick={back} style={{ alignSelf: "flex-start" }}>
        {KNOWS_WORDS.allMembers}
      </Button>
      <h2 style={{ margin: 0, fontSize: font.heading, fontWeight: weight.bold, lineHeight: leading.tight, overflowWrap: "anywhere" }}>{whoWords(who)}</h2>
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
        <EntryLists who={who} entries={entries.entries} archived={archived} campaignId={campaignId} busy={busy} shareAgain={shareAgain} after={entries.after} asking={entries.more === "asking"} more={more} />
      )}
    </>
  );
}

function EntryLists({ who, entries, archived, campaignId, busy, shareAgain, after, asking, more }: { who: KnowsWho; entries: readonly KnowsEntry[]; archived: boolean; campaignId: string; busy: boolean; shareAgain: (entry: KnowsEntry) => void; after: string | null; asking: boolean; more: (after: string) => void }) {
  const now = entries.filter((e) => e.reads);
  const before = entries.filter((e) => !e.reads);
  if (entries.length === 0) return <p style={muted}>{emptyWords(who, false)}</p>;
  return (
    <>
      <section aria-label={KNOWS_WORDS.readsNow} style={{ display: "flex", flexDirection: "column", gap: space(2) }}>
        <h3 style={sub}>{KNOWS_WORDS.readsNow}</h3>
        {now.length === 0 ? (
          <p style={muted}>{emptyWords(who, true)}</p>
        ) : (
          <ul style={list}>
            {now.map((e) => (
              <EntryRow key={e.entry} entry={e} who={who} campaignId={campaignId} share={null} busy={busy} />
            ))}
          </ul>
        )}
      </section>
      {before.length > 0 && (
        <section aria-label={KNOWS_WORDS.noLonger} style={{ display: "flex", flexDirection: "column", gap: space(2) }}>
          <h3 style={sub}>{KNOWS_WORDS.noLonger}</h3>
          <ul style={list}>
            {before.map((e) => (
              <EntryRow key={e.entry} entry={e} who={who} campaignId={campaignId} share={sharesAgain(e, who, archived) ? () => shareAgain(e) : null} busy={busy} />
            ))}
          </ul>
        </section>
      )}
      {after !== null && (
        <Button aria-busy={asking || undefined} onClick={() => !asking && more(after)} style={{ alignSelf: "flex-start" }}>
          {KNOWS_WORDS.showMore}
        </Button>
      )}
    </>
  );
}

/** An entry: its title, which opens the page, its line, and **Share again** where it applies. */
function EntryRow({ entry, who, campaignId, share, busy }: { entry: KnowsEntry; who: KnowsWho; campaignId: string; share: (() => void) | null; busy: boolean }) {
  // A secret, a real name or a value says what it is under its page's title (docs/design/m4-audiences.md, section 5.12).
  const item = itemWords(entry);
  return (
    <li style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: `${space(2)}px ${space(3)}px`, padding: `${space(2)}px ${space(3)}px`, borderRadius: radius.md, background: color.surface, border: `1px solid ${color.border}`, minWidth: 0 }}>
      <div style={{ flex: "1 1 200px", minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
        <Link href={pagePath(campaignId, entry.pageId)} style={{ display: "flex", alignItems: "center", gap: space(2), minHeight: touch, minWidth: 0, color: color.text, fontWeight: weight.strong, textDecoration: "none" }}>
          <CoverAvatar campaignId={campaignId} type={entry.type} cover={entry.cover} size={AVATAR.whoKnows} />
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{entry.title}</span>
          <span style={{ flex: "0 0 auto", color: color.textMuted, fontSize: font.small, fontWeight: weight.regular }}>{PAGE_TYPES[entry.type].label}</span>
        </Link>
        {item !== null && <span style={{ fontSize: font.small, color: color.text, lineHeight: leading.body, overflowWrap: "anywhere" }}>{item}</span>}
        <span style={{ fontSize: font.small, color: color.textMuted, lineHeight: leading.body, overflowWrap: "anywhere" }}>{entryWords(entry, who)}</span>
      </div>
      {share !== null && (
        <Button aria-label={shareAgainName(entry.title, item)} aria-busy={busy || undefined} onClick={() => !busy && share()}>
          {KNOWS_WORDS.shareAgain}
        </Button>
      )}
    </li>
  );
}

const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body };
const sub: CSSProperties = { margin: 0, fontSize: font.body14, fontWeight: weight.bold, color: color.textMuted, lineHeight: leading.tight };
const list: CSSProperties = { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: space(2) };
