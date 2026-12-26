import { startTransition, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { CampaignMember } from "#shared/campaigns.ts";
import type { Audience, AudienceIds, HistoryChange, Page, PageAudience, RevealItem } from "#shared/pages.ts";
import { changeAudience, getPageHistory, listMembers } from "../lib/api.ts";
import { AUDIENCE_WORDS, audienceBoxName, audienceInWords, audienceLook, changeKind, changeLabel, changeLine, choiceRoom, historyLine, ledTo, nowWords, onceRestored, onlyDmsLabel, onlyYouLine, pickerHeading, readsNow, whoSeesWords } from "../lib/audienceWords.ts";
import { fenceNow, stands } from "../lib/fence.ts";
import { useBackShuts } from "../lib/navigation.ts";
import type { PageStore } from "../lib/pageStore.ts";
import type { ScreenSession } from "../lib/pageSession.ts";
import { layoutBox, layoutView, safeArea, screenHeight, screenWidth, steadyHeight } from "../lib/scale.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { signedOut } from "../lib/session.ts";
import { goesAlongCounts, notYetRoom, notYetWords, pageNewsWords, REVEAL_WORDS, staysWords } from "../lib/revealWords.ts";
import { idsOf, sameAudience } from "../lib/audienceIds.ts";
import { alongOf } from "../lib/goesAlong.ts";
import { alongKey, choiceOn, historyOf, namesFrom, pickerPlace, readsHistory, Sharing, sharesPage, type PickerPlace, type SharingState, type Shows } from "../lib/sharing.ts";
import { color, fade, font, gap, leading, lineHeight, radius, space, touch, weight, wholeLine } from "../lib/theme.ts";
import { watchSize } from "../lib/watchSize.ts";
import { AudienceBox, AudienceGroups, AudienceWord } from "./Audience.tsx";
import { Button } from "./Button.tsx";
import { Checkbox } from "./Form.tsx";
import { drawnWidth } from "./drawnWidth.ts";
import { Foot } from "./Foot.tsx";
import { HeldRoom } from "./HeldRoom.tsx";
import { visuallyHidden } from "./Index.tsx";
import { OpenButton, ShowMore } from "./OpenButton.tsx";
import { useNews, useSheetAsked, useSheetGuard } from "./rowsInPlace.ts";
import { guardDoubleTap } from "./doubleTap.ts";
import { focusInSheet, showSheet } from "./showSheet.ts";

/*
 * The box under a page's title that says who sees it, the audience picker it
 * opens for a DM, the **Undo** a change leaves beside it, and the page's history
 * (docs/design/m4-audiences.md, sections 5.2, 5.5 and 8, Appendix C).
 * client/lib/sharing.ts holds what they do, and client/lib/audienceWords.ts
 * what they say.
 */

/**
 * One page screen's sharing: made for a DM on any page but an only-me
 * one, with its history read at once and again when the tab is shown, and
 * null for anyone else, who reads who sees it as words and no history. Only a
 * DM who writes the page gets the picker (`sharesPage`).
 */
export function useSharing({
  campaignId,
  page,
  store,
  session,
  moved,
  settle,
}: {
  campaignId: string;
  page: Page | null;
  store: PageStore | null;
  session: ScreenSession | null;
  moved: () => void;
  /** Sends the page's last writes before a widening and answers whether all are stored (`settleWrites()`). */
  settle: () => Promise<boolean>;
}): { sharing: Sharing | null; state: SharingState | null } {
  const reads = page !== null && readsHistory(page);
  const latest = useRef({ page, store, moved, settle });
  latest.current = { page, store, moved, settle };
  const [sharing, setSharing] = useState<Sharing | null>(null);
  const pageId = page?.id ?? null;

  useEffect(() => {
    if (!reads || session === null || pageId === null) return;
    const fence = fenceNow();
    const made: Sharing = new Sharing({
      transport: {
        change: (body) => session.run((id) => changeAudience(id, campaignId, pageId, body)),
        history: () => session.run((id) => getPageHistory(id, campaignId, pageId)),
        members: () => listMembers(campaignId),
      },
      audience: () => latest.current.page?.audience ?? null,
      title: () => latest.current.page?.title ?? "",
      holds: () => latest.current.page,
      own: { wrote: (...of) => latest.current.store?.own.wrote(...of) === true, unaliased: (...of) => latest.current.store?.own.unaliased(...of) === true, gave: (...of) => latest.current.store?.own.gave(...of) === true },
      changed: (audience) => latest.current.store?.dispatch({ type: "audience", audience }),
      moved: () => {
        latest.current.store?.dispatch({ type: "read" });
        latest.current.moved();
      },
      stands: () => stands(fence),
      signedOut: () => signedOut(fence.since),
      // Sharing the page publishes what it stores, so a widening waits for its writes, as a reveal does (B4-FABLE-2).
      settle: { stored: () => latest.current.settle(), words: AUDIENCE_WORDS.unsaved },
      stale: {
        words: (news, shares) => (news === null || latest.current.page === null ? REVEAL_WORDS.stalePage : pageNewsWords(news, shares, latest.current.page)),
        then: () => {
          latest.current.store?.dispatch({ type: "read" });
          void made.readHistory();
        },
      },
    });
    setSharing(made);
    void made.readHistory();
    const again = () => {
      if (document.visibilityState === "visible") void made.readHistory();
    };
    document.addEventListener("visibilitychange", again);
    return () => {
      document.removeEventListener("visibilitychange", again);
      made.end();
      setSharing(null);
    };
  }, [reads, session, campaignId, pageId]);

  const state = useSyncExternalStore(sharing?.subscribe ?? noSubscribe, sharing?.snapshot ?? noState);
  // Before the page is painted, so no **Undo** stands beside an audience its change did not leave.
  useLayoutEffect(() => sharing?.shows(), [sharing, page]);
  return { sharing, state };
}

function noSubscribe(): () => void {
  return () => {};
}

function noState(): null {
  return null;
}

/**
 * How many DMs the campaign has, by whichever counted them last: the
 * campaign's own read, or one that brought a picker's Players. What opens a
 * picker keeps the count and hands it on, since a picker that opens again
 * has only the Players of the last time to go by.
 */
export function useDms(state: SharingState | null, dmCount: number): number {
  const answer = state?.players ?? null;
  const byAnswer = answer === null || state === null ? dmCount : state.dms;
  const [last, setLast] = useState({ answers: [answer], dmCount, now: byAnswer });
  // Another item's picker comes with its own Players, which were read before if it was open before.
  const newer = !last.answers.includes(answer);
  if (!newer && last.dmCount === dmCount) return last.now;
  const now = newer ? byAnswer : dmCount;
  setLast({ answers: newer ? [...last.answers, answer] : last.answers, dmCount, now });
  return now;
}

/**
 * The box under the title of a page its DM may share: who sees it, which
 * opens the audience picker. It stands from the start, before the page's
 * controller is made, so nothing under it moves once that is there, and a
 * tap that comes before it opens the picker then. Whoever reads the page
 * without the box reads the audience in words, never naming the other
 * readers (D-261206-14).
 *
 * `beside` is the alias's box, or null. **Undo** comes and goes at the end
 * of the line, so it moves neither. Where the two and **Undo** don't fit
 * whole on one line, as on a phone or beside the panel of a small window,
 * the alias's box has a line of its own, and **Undo** stands beside this one.
 */
export function AudienceControl({ page, sharing, state, dmCount, wide, beside }: { page: Page; sharing: Sharing | null; state: SharingState | null; dmCount: number; wide: boolean; beside: ReactNode }) {
  const [open, setOpen] = useState(false);
  const dms = useDms(state, dmCount);
  const button = useRef<HTMLButtonElement>(null);
  // The box takes the focus back once the picker closes, a change stored or not, as a reveal's opener does (B4-FABLE-12).
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) button.current?.focus();
    wasOpen.current = open;
  }, [open]);
  useEffect(() => {
    if (!open || sharing === null) return;
    sharing.picker(true);
    void sharing.readPlayers();
    // The page may have been read again since its history was, with another DM's change.
    void sharing.readHistory();
    return () => sharing.picker(false);
  }, [open, sharing]);
  // The alias's box goes with the focus in it, once its name is removed.
  useOutcomeFocus(button, true, beside === null);
  const row = useRef<HTMLDivElement>(null);
  const alias = useRef<HTMLDivElement>(null);
  const stacked = useStacked(row, button, alias, !wide);
  const undo = <ChangeUndo sharing={sharing} state={state} from={button} />;
  return (
    <div ref={row} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within, minWidth: 0, maxWidth: "100%" }}>
      <AudienceBox
        ref={button}
        kind={audienceLook(page.audience.kind)}
        open={open}
        aria-label={audienceBoxName(page.audience, dms)}
        onClick={() => setOpen(true)}
      >
        {audienceInWords(page.audience, dms)}
      </AudienceBox>
      {stacked && undo}
      {beside !== null && (
        <div ref={alias} style={stacked ? { flex: "1 0 100%", minWidth: 0 } : { flex: "0 1 auto", minWidth: 0 }}>
          {beside}
        </div>
      )}
      {!stacked && undo}
      {open && sharing !== null && state !== null && (
        <AudiencePicker shown={page.audience} named={page.title} subject={page.title} page={null} holds={page} trashed={page.trashed} sharing={sharing} state={state} dmCount={dms} wide={wide} anchor={button.current} onClose={() => setOpen(false)} />
      )}
    </div>
  );
}

/** The room that **Undo** takes at the end of the line, kept before there is one, so the alias's box never changes its line as it comes. */
const UNDO_ROOM = 84;

/**
 * Whether the alias's box stands under the page's: its words whole, beside
 * the other box and **Undo**, are wider than the line. Measured as it is
 * drawn and as the line changes its width, since both boxes are as long as
 * the names in them. `first` holds until there is a line to measure.
 */
function useStacked(row: RefObject<HTMLElement | null>, box: RefObject<HTMLElement | null>, alias: RefObject<HTMLElement | null>, first: boolean): boolean {
  const [stacked, setStacked] = useState(first);
  const measure = () => {
    const [line, page, beside] = [row.current, box.current, alias.current?.querySelector("button")];
    if (!line || !page || !beside) return;
    const words = beside.querySelector("[data-words]");
    // What its words lose to a cut counts too.
    const whole = beside.offsetWidth + (words === null ? 0 : words.scrollWidth - words.clientWidth);
    setStacked(page.offsetWidth + whole + UNDO_ROOM + 2 * gap.within > line.clientWidth);
  };
  // Each drawing may bring other names.
  useLayoutEffect(measure);
  useEffect(() => {
    if (row.current !== null) return watchSize(row.current, () => flushSync(measure));
  }, []);
  return stacked;
}

/**
 * **Undo** on the line of what a change changed, while it can still be
 * undone. What it changed says its new audience in its own label, so the
 * words of the change are for a screen reader (`ChangeHeard`). As this goes
 * with the focus in it, that label, `from`, takes the focus. `of` names
 * what it changed, for a list of more than one.
 */
export function ChangeUndo(rest: { sharing: Sharing | null; state: SharingState | null; from: { readonly current: HTMLElement | null }; of?: string; kind?: "act" | "actQuiet"; style?: CSSProperties | undefined }) {
  const { sharing, state } = rest;
  if (sharing === null || state === null || state.notice === null || state.notice.undo === null) return null;
  return <UndoButton {...rest} sharing={sharing} busy={state.busy} words={state.notice.words} />;
}

function UndoButton({ sharing, busy, words, from, of, kind = "act", style }: { sharing: Sharing; busy: boolean; words: string; from: { readonly current: HTMLElement | null }; of?: string; kind?: "act" | "actQuiet"; style?: CSSProperties | undefined }) {
  const button = useRef<HTMLButtonElement>(null);
  // A read of the page can take it away too, with no press of its own that says where the focus goes.
  useLayoutEffect(
    () => () => {
      if (button.current !== null && document.activeElement === button.current) queueMicrotask(() => from.current?.focus({ preventScroll: true }));
    },
    [],
  );
  return (
    <Button
      ref={button}
      kind={kind}
      // Without a box it needs a sign of its own (docs/design/ux-pass.md, section 6).
      sign={kind === "actQuiet" ? "undo-2" : undefined}
      style={style}
      // The bar over the text has an **Undo** of its own, and the words of the change don't show.
      aria-label={`Undo: ${words}${of === undefined ? "" : ` ${of}`}`}
      aria-busy={busy || undefined}
      onClick={() =>
        void sharing.undo().then(() => {
          guardDoubleTap();
          if (document.activeElement === null || document.activeElement === document.body) from.current?.focus({ preventScroll: true });
        })
      }
    >
      Undo
    </Button>
  );
}

/** What a change did, in the words that a screen reader hears. */
export function ChangeHeard({ state }: { state: SharingState | null }) {
  return (
    <p role="status" style={visuallyHidden}>
      {state?.error == null ? (state?.notice?.words ?? "") : ""}
    </p>
  );
}

const errorLine: CSSProperties = { margin: 0, color: color.dangerText, lineHeight: leading.body, overflowWrap: "anywhere" };

/** Why a change was refused, under what it was of. */
export function ChangeRefused({ children }: { children: string }) {
  return (
    <p role="status" style={errorLine}>
      {children}
    </p>
  );
}

/** How many changes the history shows before **Show more**. */
const HISTORY_SHOWN = 5;

/** A page's own changes for a DM, in the panel's **Who sees this**, from the whole history its controller reads. `audience` is the page's now, for the line when none of them is kept. */
export function HistoryList({ state, audience }: { state: SharingState; audience: Audience }) {
  if (state.history === null) {
    return state.historyError === null ? null : <p style={{ ...muted, color: color.dangerText }}>{state.historyError}</p>;
  }
  const { changes, none } = historyOf(state.history, { kind: "page" }, audience, state.historyTrimmed);
  return none === null ? <History changes={changes} /> : <p style={muted}>{none}</p>;
}

/** Changes of who sees a page or an item, the newest first, with **Show more** past the first few. */
function History({ changes }: { changes: readonly HistoryChange[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? changes : changes.slice(0, HISTORY_SHOWN);
  // The first row that **Show more** brings takes the focus, since the button goes.
  const brought = useRef<HTMLLIElement>(null);
  useOutcomeFocus(brought, all);
  return (
    <>
      <ul aria-label="History" style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: gap.line, width: "100%", minWidth: 0 }}>
        {shown.map((c, i) => (
          <li key={c.id} ref={i === HISTORY_SHOWN ? brought : undefined} tabIndex={i === HISTORY_SHOWN ? -1 : undefined} style={{ ...muted, outline: "none", fontSize: font.small, lineHeight: wholeLine(font.small, leading.body), overflowWrap: "anywhere" }}>
            {historyLine(c)}
          </li>
        ))}
      </ul>
      {!all && changes.length > HISTORY_SHOWN && (
        <ShowMore
          onClick={() => {
            outcomeReplacesControl();
            setAll(true);
          }}
        />
      )}
    </>
  );
}

/**
 * The audience picker (section 8): a sheet from the bottom on a phone and
 * a popover under the box from 1,024 px, a modal dialog either way, so it
 * takes the browser's own focus trap and Escape. Its heading is the same
 * however it was opened, the line under it (`named`) says which page or
 * item it is of, one more the item's page (`on`) where the screen lists
 * more than one page's, and the next who sees it now and when it was set so. Then
 * **Only you**, **The party** and **Chosen players** with a box for each Player,
 * the line for the audience picked, **Cancel**, and the button that says
 * what it does and to whom. **Earlier changes** opens the history over
 * them. It is the picker of every item too (section 5.12, D-261206-33):
 * `shown` is the item's audience, `subject` names it in the lines, `page`
 * is the page's audience, for the line that says who cannot read the page
 * yet, `holds` is a page's own, whose counts say what goes out with it, and
 * the line under them what stays with the DMs (D-261225-17), `trashed` says
 * that the page is in the trash, where only the DMs read it, `item` picks its history, and `valueAt` is which value the
 * screen shows of a real name or a field, which a share says with it, and
 * beside which those it was hidden from may remember an older one.
 * **Share again** opens it with its choice made (`start`, D-261223-41).
 *
 * No choice moves a row or a button, since a Player's row under a finger
 * that aimed at another's would share with the wrong person: every Player
 * shows whatever is picked, a tap on one picks **Chosen players** too, the
 * lines hold the room of the longest a choice can bring, and the button
 * fills what **Cancel** leaves of its line whatever it says. After what does
 * move them, the picker opening, a refusal, a Player who comes or leaves,
 * the earlier changes, and after another audience or value comes to stand
 * in its lines, no press counts for a moment, on the backdrop
 * either, nor on the page behind once it has closed (`useSheetGuard()`).
 */
export function AudiencePicker({
  shown,
  valueAt = null,
  named,
  on = null,
  subject,
  page,
  holds = null,
  trashed = false,
  item = { kind: "page" },
  start,
  sharing,
  state,
  dmCount,
  wide,
  anchor,
  onClose,
}: {
  shown: PageAudience;
  valueAt?: string | null;
  /** Which page or item it is of, as the reader knows it, or null for what has no words of its own. */
  named: string | null;
  /** The page that `named` stands on, for a list of more than one page's. */
  on?: string | null;
  subject: string;
  page: PageAudience | null;
  /** The page itself where the picker is a page's, null while it is still being read. */
  holds?: Pick<Page, "audience" | "secrets" | "values"> | null;
  trashed?: boolean;
  item?: RevealItem;
  /** The choice it opens with, the audience shown unless another. */
  start?: AudienceIds;
  sharing: Sharing;
  state: SharingState;
  dmCount: number;
  wide: boolean;
  anchor: HTMLElement | null;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const namedId = useId();
  const whyId = useId();
  const from = idsOf(shown);
  const [kind, setKind] = useState<AudienceIds["kind"]>((start ?? from).kind);
  const [picked, setPicked] = useState<readonly string[]>((start ?? from).readers);
  const [place, setPlace] = useState<PickerPlace | null>(null);

  // The Players and the history are on their way as the picker opens, and in **Who knows what** the page, which says what
  // goes out with it. The picker waits for all of them, since what came in later would move the rest, but for 300 ms at
  // most, as the app's own start does. Then it opens with what there is, so no share waits for the history.
  const ready = (state.players !== null && (item.kind !== "page" || holds !== null)) || state.playersError !== null;
  const told = state.history !== null || state.historyError !== null;
  const [late, setLate] = useState(false);
  // One wait for them all, so the first answer never starts it anew.
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), 300);
    return () => clearTimeout(timer);
  }, []);
  const opens = (ready && told) || late;
  useSheetAsked();
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog === null || !opens) return;
    if (!dialog.open) showSheet(dialog);
    // The choices that came late take the focus the dialog gave **Cancel**, as they have it from the start otherwise.
    else if (ready) {
      const first = dialog.querySelector("input");
      if (first !== null) focusInSheet(first);
    }
  }, [opens, ready]);

  // Another DM's change, read while the picker is open, joins the choice, so a share drops no one they added unsaid. As
  // it renders and not once it is drawn, or a press between the two would send the old choice as made on the new audience.
  const [builtOn, setBuiltOn] = useState(from);
  if (!sameAudience(builtOn, from)) {
    const next = choiceOn(from, builtOn, { kind, readers: kind === "chosen" ? picked : [] });
    setBuiltOn(from);
    setKind(next.kind);
    setPicked(next.readers);
  }

  // From 1,024 px the picker hangs under the box, kept inside the window, moving up over the box as far as its
  // content needs, and follows the box when the window moves or its content grows.
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!wide || anchor === null) {
      setPlace(null);
      return;
    }
    const follow = () => {
      const box = layoutBox(anchor.getBoundingClientRect());
      // The dialog's border-box holds its 1 px border around the content.
      setPlace(pickerPlace(box, (content.current?.scrollHeight ?? 0) + 2, layoutView(), PICKER_WIDTH, space(4)));
    };
    follow();
    // As a transition, since the foot's own measuring below draws at once, and would draw any other change with it. The
    // picker would then get another size in the very round that the browser told of the last one.
    const grows = new ResizeObserver(() => startTransition(follow));
    if (content.current) grows.observe(content.current);
    addEventListener("resize", follow);
    addEventListener("scroll", follow, true);
    return () => {
      grows.disconnect();
      removeEventListener("resize", follow);
      removeEventListener("scroll", follow, true);
    };
  }, [wide, anchor]);

  // What the history keeps of it: the newest change stands in the line of who sees it now, and what came before under its own button.
  const { changes, none } = state.history === null ? { changes: [], none: null } : historyOf(state.history, item, shown.kind, state.historyTrimmed);
  const [past, setPast] = useState(false);
  // Whether a key was the last to touch the choices, which Safari forgets of a radio (globals.css).
  const [byKey, setByKey] = useState(false);
  const players = state.players ?? [];
  const names = namesFrom(shown, state.players);
  // Who can read it now but for the trash, null while an item's page is still being read, and what its page or the trash keeps from whom.
  const outside = item.kind === "page" ? shown : page === null ? null : readsNow(shown, page);
  const reads = trashed ? DMS_ALONE : outside;
  const kept = [trashed && outside !== null ? onceRestored(outside, item.kind) : null, page === null ? null : notYetWords(page, from, names)].filter((words) => words !== null).join(" ") || null;
  const earlier = reads !== null && kept === null && ledTo(shown, changes[0] ?? null) ? changes.slice(1) : changes;
  const noPlayers = state.players !== null && players.length === 0;
  // A chosen reader the members list no longer names stays listed, ticked, so the DM sees who the page names until they pick again.
  const listed: Array<Pick<CampaignMember, "accountId" | "displayName">> = [...players, ...(shown.readers ?? []).filter((r) => !players.some((p) => p.accountId === r.id)).map((r) => ({ accountId: r.id, displayName: r.displayName }))];
  const listedIds = new Set(listed.map((p) => p.accountId));
  // A Player who left since they were picked drops out once the Players are read again, as after `409 readers_changed`, so the
  // next **Share** sends only Players the picker shows (M4C-SOL-03).
  const stillPicked = picked.filter((id) => listedIds.has(id));
  useEffect(() => {
    if (state.players !== null) setPicked((now) => now.filter((id) => listedIds.has(id)));
  }, [state.players]);
  const to: AudienceIds = { kind, readers: kind === "chosen" ? [...stillPicked].sort() : [] };
  const what = kind === "chosen" && stillPicked.length === 0 ? null : changeKind(from, to);
  const ids = listed.map((p) => p.accountId);
  // The lines hold the room of the widest names.
  const widths = new Map(listed.map((p) => [p.accountId, drawnWidth(p.displayName)]));
  const widestFirst = [...ids].sort((a, b) => (widths.get(b) ?? 0) - (widths.get(a) ?? 0));
  const lineFor = (choice: AudienceIds) => changeLine(from, choice, names, subject, trashed ? item.kind : null);
  const line = what === null ? null : lineFor(to);
  // Who read it before a hide may remember another value than the one said here.
  const value = valueAt !== null && (item.kind === "title" || item.kind === "field") ? { kind: item.kind, valueAt } : null;
  // An item that reaches past its page says who cannot read the page yet (Appendix C).
  const notYet = what === "share" && page !== null ? notYetWords(page, to, names) : null;
  const notYetHeld = page === null ? [] : notYetRoom(page, widestFirst, names);
  // What the page holds for more than the DMs goes to whoever reads it from now on.
  const shows: Shows = { valueAt, along: holds === null ? null : alongOf(holds) };
  const goes = holds === null ? [] : goesAlongCounts(holds, dmCount);
  const stays = holds === null ? null : staysWords(holds, dmCount);
  // Whatever an answer moves, the content's height tells, so none has to be thought of here. Beside it stands what changes
  // the meaning of a button or the order of the Players at one height: the audience it builds on, whether its page can be
  // read, the value it speaks of or what goes out with it, unless the DM wrote that here, and the Players.
  const news = useNews(shows, (a, b) => a.valueAt === b.valueAt && alongKey(a.along) === alongKey(b.along), (was, now) => sharing.news(was, now));
  const guard = useSheetGuard(opens, [`${from.kind} ${from.readers.join()}`, `${page?.kind ?? ""} ${page?.readers?.map((r) => r.id).join() ?? ""} ${trashed}`, news, ...ids], content);
  useBackShuts(opens, onClose);

  const tick = (id: string, on: boolean) => {
    // The boxes stand unticked under another choice, so the first tick there starts from none.
    const now = kind === "chosen" ? picked.filter((other) => other !== id) : [];
    setKind("chosen");
    setPicked(on ? [...now, id] : now);
  };

  const share = async () => {
    if (what === null) return;
    if (await sharing.share(to, shown, shows)) onClose();
  };

  // From 1,024 px with nothing to hang under, as an item's menu that closed as it opened the picker, the picker stands
  // in the window's middle, under its top.
  const sheet: CSSProperties = wide
    ? place === null && anchor === null
      ? { position: "fixed", top: steadyHeight(12), left: "50%", transform: "translateX(-50%)", margin: 0, width: `min(${PICKER_WIDTH}px, calc(${screenWidth(100)} - ${2 * space(4)}px))`, maxHeight: steadyHeight(76), borderRadius: radius.lg }
      : { position: "fixed", top: place?.top ?? 0, left: place?.left ?? 0, margin: 0, width: `min(${PICKER_WIDTH}px, calc(${screenWidth(100)} - ${2 * space(4)}px))`, maxHeight: place?.maxHeight ?? "none", borderRadius: radius.lg }
    : { position: "fixed", top: "auto", right: 0, bottom: 0, left: 0, margin: 0, width: "100%", maxWidth: "none", maxHeight: screenHeight(85), borderRadius: `${radius.lg}px ${radius.lg}px 0 0` };

  // The words and the buttons stay in view while a long list scrolls, with the room of the longest words as long as two
  // whole choices show over it. On a lower window, as a small phone's with larger letters, the words said now stand `over`
  // the list, as tall as they are, and the room they hold is at the list's end, so a choice still changes no height. Where
  // one line of them and the buttons would leave less than 180 px, as on a phone held sideways, the foot `flows` after the
  // list.
  const [footIs, setFootIs] = useState<"held" | "over" | "flows">("held");
  /** What the foot and the fade over it cover, which a row that the keyboard reaches stands clear of. */
  const [covered, setCovered] = useState(0);
  /** Whether more of the list comes under the foot, whose line would else look like the list's end. */
  const [more, setMore] = useState(false);
  const choices = useRef<HTMLFieldSetElement>(null);
  const footWords = useRef<HTMLDivElement>(null);
  const footRoom = useRef<HTMLDivElement>(null);
  const footButtons = useRef<HTMLDivElement>(null);
  const lookFurther = () => {
    const [words, room] = [footWords.current, footRoom.current];
    if (words === null) return;
    // All but the foot itself, and the room that its words may hold at the list's end.
    const last = Array.from(content.current?.children ?? []).findLast((part) => !part.contains(words) && !part.contains(room));
    setMore(last !== undefined && layoutBox(last.getBoundingClientRect()).bottom - layoutBox(words.getBoundingClientRect()).top >= 1);
  };
  /** Reads the sheet, its choices, the buttons and the room, none of which is another size for where the words stand. */
  const placeFoot = () => {
    const [dialog, words, room, buttons] = [ref.current, footWords.current, footRoom.current, footButtons.current];
    if (dialog === null || words === null || room === null || buttons === null) return;
    const second = choices.current?.children[1] as HTMLElement | undefined;
    const choicesEnd = second === undefined ? 0 : second.offsetTop + second.offsetHeight;
    const left = dialog.clientHeight - buttons.offsetHeight - WORDS_EDGE;
    const is = left - room.offsetHeight >= Math.max(choicesEnd, 180) ? "held" : left - lineHeight >= 180 ? "over" : "flows";
    setFootIs(is);
    setCovered(is === "flows" ? 0 : buttons.offsetHeight + words.offsetHeight + fade);
    lookFurther();
  };
  // As it is drawn, or the foot would show once at the end of a list that has just come, past the screen's edge.
  useLayoutEffect(placeFoot);
  // And in the frame after a size changed with nothing drawn, as with the window's or the letters'. It reads elements alone,
  // so the first drawing's own does.
  useEffect(() => {
    const unwatch = [ref.current, footWords.current, footButtons.current].flatMap((box) => (box === null ? [] : [watchSize(box, () => flushSync(placeFoot))]));
    return () => unwatch.forEach((stop) => stop());
  }, []);
  /** The lines for the audience picked, as said now, with the room of the longest where they hold it, or that room alone. */
  const footLines = (says: boolean, holds: boolean) => (
    <>
      <HeldRoom id={says ? whyId : undefined} room={holds && ready ? choiceRoom(from, widestFirst, lineFor) : []} style={{ lineHeight: leading.body, overflowWrap: "anywhere", color: line === null ? color.textMuted : undefined }}>
        {!says ? null : !ready ? AUDIENCE_WORDS.loadingPlayers : (line ?? (kind === "chosen" && stillPicked.length === 0 ? AUDIENCE_WORDS.pickOne : AUDIENCE_WORDS.nothingChanged))}
      </HeldRoom>
      {ready && notYetHeld.length > 0 && (holds || notYet !== null) && (
        <HeldRoom room={holds ? notYetHeld : []} style={{ lineHeight: leading.body, overflowWrap: "anywhere" }}>
          {says ? notYet : null}
        </HeldRoom>
      )}
    </>
  );

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={namedId}
      data-hoard-sheet=""
      {...guard}
      onClose={onClose}
      onScroll={lookFurther}
      onClick={(e) => {
        // A click on the dialog's own box rather than its content is the backdrop.
        if (e.target === e.currentTarget) onClose();
      }}
      style={{ boxSizing: "border-box", padding: 0, border: `1px solid ${color.border}`, background: color.surface, color: color.text, overflowY: "auto", scrollPaddingBottom: covered, ...sheet }}
    >
      <div ref={content} style={{ display: "flex", flexDirection: "column", gap: gap.between, padding: `${space(5)}px ${space(5)}px calc(${space(5)}px + ${safeArea("bottom")})` }}>
        <div style={{ display: "flex", flexDirection: "column", gap: gap.line, minWidth: 0 }}>
          <h2 id={titleId} style={{ margin: 0, fontSize: font.heading, fontWeight: weight.bold, lineHeight: wholeLine(font.heading, leading.tight) }}>
            {pickerHeading(item.kind)}
          </h2>
          <div id={namedId} style={{ display: "flex", flexDirection: "column", gap: gap.line, minWidth: 0 }}>
            {[named, on].map((name, i) => name !== null && <p key={i} style={{ margin: 0, fontWeight: i === 0 ? weight.strong : undefined, lineHeight: leading.body, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</p>)}
            <p style={{ ...muted, overflowWrap: "anywhere" }}>{nowWords({ set: shown, reads, dmCount, past: kept, value }, changes[0] ?? null, none)}</p>
            {goes.length > 0 && <AudienceGroups groups={goes} />}
            {stays !== null && <p style={{ ...muted, overflowWrap: "anywhere" }}>{stays}</p>}
          </div>
          {state.historyError !== null && <p style={{ ...muted, color: color.dangerText }}>{state.historyError}</p>}
        </div>
        {ready && (
          <fieldset ref={choices} aria-labelledby={titleId} data-by-key={byKey ? "" : undefined} onKeyDown={() => setByKey(true)} onPointerDown={() => setByKey(false)} style={{ margin: 0, padding: 0, border: 0, display: "flex", flexDirection: "column", gap: gap.within, minWidth: 0 }}>
            <Choice name={titleId} kind="dms" checked={kind === "dms"} onPick={() => setKind("dms")} line={onlyYouLine(dmCount)}>
              {onlyDmsLabel(dmCount)}
            </Choice>
            <Choice name={titleId} kind="party" checked={kind === "party"} onPick={() => setKind("party")} line={AUDIENCE_WORDS.partySees}>
              {AUDIENCE_WORDS.theParty}
            </Choice>
            <Choice name={titleId} kind="chosen" checked={kind === "chosen"} disabled={noPlayers && listed.length === 0} onPick={() => setKind("chosen")}>
              {AUDIENCE_WORDS.chosenPlayers}
            </Choice>
            {listed.length > 0 && (
              <div role="group" aria-label={AUDIENCE_WORDS.chosenPlayers} style={{ display: "flex", flexDirection: "column", gap: gap.line, marginTop: gap.line - gap.within, paddingLeft: touch + space(2) - 2 * RADIO_INSET, minWidth: 0 }}>
                {listed.map((p) => (
                  <Checkbox key={p.accountId} id={`${titleId}-${p.accountId}`} checked={kind === "chosen" && stillPicked.includes(p.accountId)} onChange={(on) => tick(p.accountId, on)}>
                    {p.displayName}
                  </Checkbox>
                ))}
              </div>
            )}
          </fieldset>
        )}
        {noPlayers && <p style={muted}>{AUDIENCE_WORDS.noPlayers}</p>}
        {state.playersError !== null && <p style={{ ...muted, color: color.dangerText }}>{state.playersError}</p>}
        {earlier.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: gap.line, minWidth: 0 }}>
            <OpenButton open={past} words controls={`${titleId}-earlier`} onClick={() => setPast(!past)}>
              {AUDIENCE_WORDS.earlier}
            </OpenButton>
            {past && (
              <div id={`${titleId}-earlier`} style={{ width: "100%", minWidth: 0 }}>
                <History changes={earlier} />
              </div>
            )}
          </div>
        )}
        {footIs === "over" && (
          // Up to the foot, which the words' own edge stands on, wherever they end.
          <div aria-hidden="true" style={{ ...lines, visibility: "hidden", padding: `${gap.between}px 0`, borderTop: "1px solid transparent", marginBottom: -gap.between }}>
            <div ref={footRoom} style={lines}>
              {footLines(false, true)}
            </div>
            {state.error !== null && <div style={errorLine}>{state.error}</div>}
          </div>
        )}
        {/* Its ground reaches the sheet's edges. */}
        <div style={{ position: footIs === "flows" ? "relative" : "sticky", bottom: 0, zIndex: 1, margin: `0 -${space(5)}px ${under(-1)}`, background: color.surface }}>
          <div
            ref={footWords}
            style={{ ...lines, padding: `${gap.between}px ${space(5)}px`, borderTop: `1px solid ${color.border}`, background: color.surface, ...(footIs === "over" ? { position: "absolute", right: 0, bottom: "100%", left: 0 } : { position: "relative" }) }}
          >
            {more && <div aria-hidden="true" data-more="" style={{ position: "absolute", right: 0, bottom: "calc(100% + 1px)", left: 0, height: fade, background: `linear-gradient(to top, ${color.surface}, transparent)`, pointerEvents: "none" }} />}
            <div ref={footIs === "over" ? undefined : footRoom} style={lines}>
              {footLines(true, footIs !== "over")}
            </div>
            {state.error !== null && <ChangeRefused>{state.error}</ChangeRefused>}
          </div>
          <div ref={footButtons} style={{ padding: `0 ${space(5)}px ${under(1)}` }}>
            <Foot
              over
              oneLine
              // From 1,024 px it hangs under its box as a picker, `PICKER_WIDTH` wide.
              small={wide}
              edge={space(5) + 1}
              leave={
                <Button kind="leave" onClick={onClose}>
                  Cancel
                </Button>
              }
            >
              <Button kind="main" sign={what === "hide" ? "lock" : "eye"} disabled={what === null || !ready} aria-describedby={ready && what === null ? whyId : undefined} aria-busy={state.busy || undefined} onClick={() => void share()} cuts>
                {what === null ? AUDIENCE_WORDS.share : changeLabel(from, to, names)}
              </Button>
            </Foot>
          </div>
        </div>
      </div>
    </dialog>
  );
}

/** The lines over the picker's buttons, and the room around them with their edge. */
const lines: CSSProperties = { display: "flex", flexDirection: "column", gap: gap.between, minWidth: 0 };
const WORDS_EDGE = 2 * gap.between + 1;

/** The picker's width from 1,024 px. */
const PICKER_WIDTH = 400;

/** The sheet's own room at its bottom, a phone's strip there included, which the picker's buttons bring with them, or the pull that takes it back, so they stand in one place with the list scrolled to its end or not. */
const under = (sign: 1 | -1) => `calc(${sign} * (${space(5)}px + ${safeArea("bottom")}))`;

/** The circle's size, and how far inside its square it is drawn. */
const RADIO = 22;
const RADIO_INSET = (touch - RADIO) / 2;

/**
 * One audience in the picker, whose whole line takes the tap: a radio as
 * `Checkbox` draws its box, the audience in words with its color and icon,
 * and the line under it. The circle stands on the column's edge, and what
 * takes the tap reaches past it.
 */
function Choice({ name, kind, checked, disabled = false, onPick, line, children }: { name: string; kind: AudienceIds["kind"]; checked: boolean; disabled?: boolean; onPick: () => void; line?: string; children: string }) {
  const id = `${name}-${kind}`;
  return (
    <label htmlFor={id} data-hangs="" style={{ display: "flex", alignItems: "flex-start", gap: space(2), marginLeft: -RADIO_INSET, cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.6 : 1, minWidth: 0 }}>
      <span style={{ position: "relative", flex: "0 0 auto", width: touch, height: touch, display: "grid", placeItems: "center" }}>
        <span aria-hidden="true" style={{ boxSizing: "border-box", width: RADIO, height: RADIO, borderRadius: "50%", border: `2px solid ${checked ? color.crest : color.controlBorder}`, background: color.bg, display: "grid", placeItems: "center" }}>
          {checked && <span style={{ width: 10, height: 10, borderRadius: "50%", background: color.crest }} />}
        </span>
        <input
          id={id}
          type="radio"
          name={name}
          checked={checked}
          disabled={disabled}
          onChange={() => onPick()}
          style={{ appearance: "none", WebkitAppearance: "none", position: "absolute", inset: 0, width: touch, height: touch, margin: 0, border: 0, borderRadius: radius.md, background: "transparent", cursor: "inherit", fontSize: font.input }}
        />
      </span>
      <span style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", minWidth: 0, paddingTop: (touch - lineHeight) / 2 }}>
        <AudienceWord kind={audienceLook(kind)} body>
          {children}
        </AudienceWord>
        {/* Its words start under the audience's, past its icon. */}
        {line !== undefined && <span style={{ ...muted, paddingLeft: 14 + space(1.5), fontSize: font.small, lineHeight: wholeLine(font.small, leading.body) }}>{line}</span>}
      </span>
    </label>
  );
}

const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body };
const DMS_ALONE: PageAudience = { kind: "dms", readers: [] };

/** Who sees this, in the properties panel: what the short words under the title leave out, and for a DM the page's history. */
export function WhoSeesThis({ page, dmCount, state }: { page: Page; dmCount: number; state: SharingState | null }): ReactNode {
  const dms = useDms(state, dmCount);
  return (
    <>
      <p style={{ ...muted, overflowWrap: "anywhere" }}>{whoSeesWords(page.audience, dms, page.trashed)}</p>
      {state !== null && <HistoryList state={state} audience={page.audience.kind} />}
    </>
  );
}
