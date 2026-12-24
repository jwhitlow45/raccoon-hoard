import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import type { CampaignMember } from "#shared/campaigns.ts";
import type { Audience, AudienceIds, Page, PageAudience, RevealItem } from "#shared/pages.ts";
import { changeAudience, getPageHistory, listMembers } from "../lib/api.ts";
import { AUDIENCE_WORDS, audienceChipWords, audienceLook, changeKind, changeLine, changesBoth, chipButtonName, choiceRoom, historyLine, onlyYouLine, pickerHeading, shareWithWords } from "../lib/audienceWords.ts";
import { fenceNow, stands } from "../lib/fence.ts";
import type { PageStore } from "../lib/pageStore.ts";
import type { ScreenSession } from "../lib/pageSession.ts";
import { layoutBox, layoutView, safeArea, screenHeight, screenWidth, steadyHeight } from "../lib/scale.ts";
import { signedOut } from "../lib/session.ts";
import { notYetRoom, notYetWords } from "../lib/revealWords.ts";
import { choiceOn, historyOf, idsOf, namesFrom, pickerPlace, readsHistory, Sharing, sharesPage, type PickerPlace, type SharingState } from "../lib/sharing.ts";
import { color, font, gap, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { AudienceChip, chipTargetPull } from "./AudienceChip.tsx";
import { Button } from "./Button.tsx";
import { Checkbox } from "./Form.tsx";
import { drawnWidth } from "./drawnWidth.ts";
import { Foot } from "./Foot.tsx";
import { HeldRoom } from "./HeldRoom.tsx";
import { ShowMore } from "./OpenButton.tsx";
import { useSheetAsked, useSheetGuard } from "./rowsInPlace.ts";

/*
 * The audience chip under a page's title, the audience picker it opens for
 * a DM, the line a change leaves with **Undo**, and the page's history
 * (docs/design/m4-audiences.md, sections 5.2, 5.5 and 8, Appendix C).
 * client/lib/sharing.ts holds what they do, and client/lib/audienceWords.ts
 * what they say.
 */

/**
 * One page screen's sharing: made for a DM on any page but an only-me
 * one, with its history read at once and again when the tab is shown, and
 * null for anyone else, who reads the chip as words and no history. Only a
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
    const made = new Sharing({
      transport: {
        change: (body) => session.run((id) => changeAudience(id, campaignId, pageId, body)),
        history: () => session.run((id) => getPageHistory(id, campaignId, pageId)),
        members: () => listMembers(campaignId),
      },
      audience: () => latest.current.page?.audience ?? null,
      title: () => latest.current.page?.title ?? "",
      changed: (audience) => latest.current.store?.dispatch({ type: "audience", audience }),
      moved: () => {
        latest.current.store?.dispatch({ type: "read" });
        latest.current.moved();
      },
      stands: () => stands(fence),
      signedOut: () => signedOut(fence.since),
      // Sharing the page publishes what it stores, so a widening waits for its writes, as a reveal does (B4-FABLE-2).
      settle: { stored: () => latest.current.settle(), words: AUDIENCE_WORDS.unsaved },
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
  return { sharing, state };
}

function noSubscribe(): () => void {
  return () => {};
}

function noState(): null {
  return null;
}

/**
 * The chip under the title: for a DM who writes the page a button that
 * opens the audience picker, and for anyone else the audience in words,
 * never naming the other readers (D-261206-14).
 */
export function AudienceControl({ page, sharing, state, dmCount, wide }: { page: Page; sharing: Sharing | null; state: SharingState | null; dmCount: number; wide: boolean }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  // The chip takes the focus back once the picker closes, a change stored or not, as a reveal's opener does (B4-FABLE-12).
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) button.current?.focus();
    wasOpen.current = open;
  }, [open]);
  const chip = <AudienceChip kind={audienceLook(page.audience.kind)}>{audienceChipWords(page.audience)}</AudienceChip>;
  if (sharing === null || state === null || !sharesPage(page)) return chip;
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label={chipButtonName(page.audience)}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          sharing.dismiss();
          void sharing.readPlayers();
          setOpen(true);
        }}
        style={{ cursor: "pointer", display: "inline-flex", alignItems: "center", marginBlock: chipTargetPull, minHeight: touch, minWidth: touch, maxWidth: "100%", padding: 0, border: 0, borderRadius: radius.pill, background: "transparent", color: "inherit", font: "inherit" }}
      >
        {chip}
      </button>
      {open && (
        <AudiencePicker
          shown={page.audience}
          heading={pickerHeading(page.title)}
          subject={page.title}
          page={null}
          primary={AUDIENCE_WORDS.share}
          sharing={sharing}
          state={state}
          dmCount={dmCount}
          wide={wide}
          anchor={button.current}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** The line a change left by the chip, with **Undo** while it can still be undone, or why a change was refused. */
export function SharingNotice({ sharing, state }: { sharing: Sharing | null; state: SharingState | null }) {
  if (sharing === null || state === null) return null;
  if (state.error !== null) {
    return (
      <p role="status" style={{ margin: 0, color: color.dangerText, lineHeight: leading.body, overflowWrap: "anywhere" }}>
        {state.error}
      </p>
    );
  }
  if (state.notice === null) return null;
  return (
    <div role="status" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within, padding: gap.between, borderRadius: radius.md, border: `1px solid ${color.controlBorder}`, background: color.surfaceRaised }}>
      <p style={{ margin: 0, flex: "1 1 200px", minWidth: 0, lineHeight: leading.body, overflowWrap: "anywhere" }}>{state.notice.words}</p>
      {state.notice.undo !== null && (
        <Button aria-busy={state.busy || undefined} onClick={() => void sharing.undo()}>
          Undo
        </Button>
      )}
    </div>
  );
}

/** How many changes the history shows before **Show more**. */
const HISTORY_SHOWN = 5;

/**
 * A page's history, newest first, for a DM: in the panel's **Who sees
 * this** and below the picker, the page's own changes, and below an
 * item's picker that item's (`historyOf()`), from the page's whole history
 * its controller reads. `audience` is the page's or the item's now, for
 * the line when none of its changes is kept.
 */
export function HistoryList({ state, item = { kind: "page" }, audience }: { state: SharingState; item?: RevealItem; audience: Audience }) {
  const [all, setAll] = useState(false);
  if (state.history === null) {
    return state.historyError === null ? null : <p style={{ ...muted, color: color.dangerText }}>{state.historyError}</p>;
  }
  const { changes, none } = historyOf(state.history, item, audience, state.historyTrimmed);
  if (none !== null) return <p style={muted}>{none}</p>;
  const shown = all ? changes : changes.slice(0, HISTORY_SHOWN);
  return (
    <>
      <ul aria-label="History" style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: gap.line, width: "100%", minWidth: 0 }}>
        {shown.map((c) => (
          <li key={c.id} style={{ ...muted, fontSize: font.small, overflowWrap: "anywhere" }}>
            {historyLine(c)}
          </li>
        ))}
      </ul>
      {!all && changes.length > HISTORY_SHOWN && <ShowMore onClick={() => setAll(true)} />}
    </>
  );
}

/**
 * The audience picker (section 8): a sheet from the bottom on a phone and
 * a popover under the chip from 1,024 px, a modal dialog either way, so it
 * takes the browser's own focus trap and Escape. **Only you**, **The
 * party** and **Chosen players** with a box for each Player, the line for
 * the audience picked, **Share** for a widening, **Hide again** for a
 * narrowing or **Share and hide** for both, **Cancel**, and the page's
 * history below. It is the **Reveal…** panel of every item too (section
 * 5.12, D-261206-33): `shown` is the item's audience, `subject` names it in
 * the lines, `page` is the page's audience, for the line that says who
 * cannot read the page yet, and `item` picks its history. **Share again**
 * opens it with its choice made (`start`) and a button that names who gets
 * it (`naming`, D-261223-41).
 *
 * No choice moves a row or a button, since a Player's row under a finger
 * that aimed at another's would share with the wrong person: every Player
 * shows whatever is picked, a tap on one picks **Chosen players** too, the
 * lines hold the room of the longest a choice can bring, and the button
 * fills what **Cancel** leaves of its line whatever it says. After what does move them, the picker opening, a refusal, a
 * Player who comes or leaves, a longer history, no press counts for a
 * moment, on the backdrop either, nor on the page behind once it has closed
 * (`useSheetGuard()`).
 */
export function AudiencePicker({
  shown,
  heading,
  subject,
  page,
  item = { kind: "page" },
  start,
  primary,
  naming = false,
  sharing,
  state,
  dmCount,
  wide,
  anchor,
  onClose,
}: {
  shown: PageAudience;
  heading: string;
  subject: string;
  page: PageAudience | null;
  item?: RevealItem;
  /** The choice it opens with, the audience shown unless another. */
  start?: AudienceIds;
  primary: string;
  /** Whether the button names who gets it, "Share with Tamsin", in place of `primary`. */
  naming?: boolean;
  sharing: Sharing;
  state: SharingState;
  dmCount: number;
  wide: boolean;
  anchor: HTMLElement | null;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const whyId = useId();
  const from = idsOf(shown);
  const [kind, setKind] = useState<AudienceIds["kind"]>((start ?? from).kind);
  const [picked, setPicked] = useState<readonly string[]>((start ?? from).readers);
  const [place, setPlace] = useState<PickerPlace | null>(null);

  // The Players and the history are on their way as the picker opens. It waits for both, since what came in later would
  // move the rest, but for 300 ms at most, as the app's own start does. Then it opens with what there is, so no share
  // waits for the history.
  const ready = state.players !== null || state.playersError !== null;
  const told = state.history !== null || state.historyError !== null;
  const [late, setLate] = useState(false);
  // One wait for both, so the first answer never starts it anew.
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), 300);
    return () => clearTimeout(timer);
  }, []);
  const opens = (ready && told) || late;
  useSheetAsked();
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog === null || !opens) return;
    if (!dialog.open) dialog.showModal();
    // The choices that came late take the focus the dialog gave **Cancel**, as they have it from the start otherwise.
    else if (ready) dialog.querySelector("input")?.focus({ preventScroll: true });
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

  // From 1,024 px the picker hangs under the chip, kept inside the window, moving up over the chip as far as its
  // content needs, and follows the chip when the window moves or its content grows.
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
    const grows = new ResizeObserver(follow);
    if (content.current) grows.observe(content.current);
    addEventListener("resize", follow);
    addEventListener("scroll", follow, true);
    return () => {
      grows.disconnect();
      removeEventListener("resize", follow);
      removeEventListener("scroll", follow, true);
    };
  }, [wide, anchor]);

  const players = state.players ?? [];
  const names = namesFrom(shown, state.players);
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
  const lineFor = (choice: AudienceIds) => changeLine(from, choice, names, subject);
  const labelFor = (choice: AudienceIds) => (naming ? shareWithWords(from, choice, names) : changesBoth(from, choice) ? AUDIENCE_WORDS.shareAndHide : changeKind(from, choice) === "hide" ? AUDIENCE_WORDS.hideAgain : primary);
  const line = what === null ? null : lineFor(to);
  // An item that reaches past its page says who cannot read the page yet (Appendix C).
  const notYet = what === "share" && page !== null ? notYetWords(page, to, names) : null;
  const notYetHeld = page === null ? [] : notYetRoom(page, widestFirst, names);
  // Whatever an answer moves, the content's height tells, so none has to be thought of here. Beside it stands what changes
  // the meaning of a button or the order of the Players at one height: the audience it builds on, and the Players.
  const guard = useSheetGuard(opens, [`${from.kind} ${from.readers.join()}`, ...ids], content);

  const tick = (id: string, on: boolean) => {
    // The boxes stand unticked under another choice, so the first tick there starts from none.
    const now = kind === "chosen" ? picked.filter((other) => other !== id) : [];
    setKind("chosen");
    setPicked(on ? [...now, id] : now);
  };

  const share = async () => {
    if (what === null) return;
    if (await sharing.share(to, shown)) onClose();
  };

  // From 1,024 px with nothing to hang under, as an item's menu that closed as it opened the picker, the picker stands
  // in the window's middle, under its top.
  const sheet: CSSProperties = wide
    ? place === null && anchor === null
      ? { position: "fixed", top: steadyHeight(12), left: "50%", transform: "translateX(-50%)", margin: 0, width: `min(${PICKER_WIDTH}px, calc(${screenWidth(100)} - ${2 * space(4)}px))`, maxHeight: steadyHeight(76), borderRadius: radius.lg }
      : { position: "fixed", top: place?.top ?? 0, left: place?.left ?? 0, margin: 0, width: `min(${PICKER_WIDTH}px, calc(${screenWidth(100)} - ${2 * space(4)}px))`, maxHeight: place?.maxHeight ?? "none", borderRadius: radius.lg }
    : { position: "fixed", top: "auto", right: 0, bottom: 0, left: 0, margin: 0, width: "100%", maxWidth: "none", maxHeight: screenHeight(85), borderRadius: `${radius.lg}px ${radius.lg}px 0 0` };

  // The words and the buttons stay in view while a long list scrolls, unless they would leave it less than 180 px, as on
  // a phone held sideways. The room they cover keeps a row the keyboard reaches out from under them.
  const foot = useRef<HTMLDivElement>(null);
  const [footStays, setFootStays] = useState(true);
  const [footHeight, setFootHeight] = useState(0);
  useLayoutEffect(() => {
    const dialog = ref.current;
    const box = foot.current;
    if (dialog === null || box === null) return;
    const measure = () => {
      setFootHeight(box.offsetHeight);
      setFootStays(dialog.clientHeight - box.offsetHeight >= 180);
    };
    const sizes = new ResizeObserver(measure);
    sizes.observe(dialog);
    sizes.observe(box);
    return () => sizes.disconnect();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      data-hoard-sheet=""
      {...guard}
      onClose={onClose}
      onClick={(e) => {
        // A click on the dialog's own box rather than its content is the backdrop.
        if (e.target === e.currentTarget) onClose();
      }}
      style={{ boxSizing: "border-box", padding: 0, border: `1px solid ${color.border}`, background: color.surface, color: color.text, overflowY: "auto", scrollPaddingBottom: footStays ? footHeight : 0, ...sheet }}
    >
      <div ref={content} style={{ display: "flex", flexDirection: "column", gap: gap.between, padding: `${space(5)}px ${space(5)}px calc(${space(5)}px + ${safeArea("bottom")})` }}>
        <h2 id={titleId} style={{ margin: 0, fontSize: font.heading, fontWeight: weight.bold, lineHeight: leading.tight, overflowWrap: "anywhere" }}>
          {heading}
        </h2>
        {ready && (
          <fieldset aria-labelledby={titleId} style={{ margin: 0, padding: 0, border: 0, display: "flex", flexDirection: "column", gap: gap.within, minWidth: 0 }}>
            <Choice name={titleId} kind="dms" checked={kind === "dms"} onPick={() => setKind("dms")} line={onlyYouLine(dmCount)}>
              {AUDIENCE_WORDS.onlyYou}
            </Choice>
            <Choice name={titleId} kind="party" checked={kind === "party"} onPick={() => setKind("party")} line={AUDIENCE_WORDS.partySees}>
              {AUDIENCE_WORDS.theParty}
            </Choice>
            <Choice name={titleId} kind="chosen" checked={kind === "chosen"} disabled={noPlayers && listed.length === 0} onPick={() => setKind("chosen")}>
              {AUDIENCE_WORDS.chosenPlayers}
            </Choice>
            {listed.length > 0 && (
              <div role="group" aria-label={AUDIENCE_WORDS.chosenPlayers} style={{ display: "flex", flexDirection: "column", gap: gap.line, paddingLeft: space(6), minWidth: 0 }}>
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
        <div
          ref={foot}
          style={{
            position: footStays ? "sticky" : "relative",
            bottom: 0,
            zIndex: 1,
            display: "flex",
            flexDirection: "column",
            gap: gap.between,
            // Its ground reaches the sheet's edges, and the room under the buttons lies behind the history until the list scrolls under them.
            margin: `0 -${space(5)}px ${under(-1)}`,
            padding: `${gap.between}px ${space(5)}px ${under(1)}`,
            borderTop: `1px solid ${color.border}`,
            background: color.surface,
          }}
        >
          <HeldRoom id={whyId} room={ready ? choiceRoom(from, widestFirst, lineFor) : []} style={{ lineHeight: leading.body, overflowWrap: "anywhere", color: line === null ? color.textMuted : undefined }}>
            {!ready ? AUDIENCE_WORDS.loadingPlayers : (line ?? (kind === "chosen" && stillPicked.length === 0 ? AUDIENCE_WORDS.pickOne : AUDIENCE_WORDS.nothingChanged))}
          </HeldRoom>
          {ready && notYetHeld.length > 0 && (
            <HeldRoom room={notYetHeld} style={{ lineHeight: leading.body, overflowWrap: "anywhere" }}>
              {notYet}
            </HeldRoom>
          )}
          {state.error !== null && (
            <p role="status" style={{ margin: 0, color: color.dangerText, lineHeight: leading.body, overflowWrap: "anywhere" }}>
              {state.error}
            </p>
          )}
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
            <Button kind="main" disabled={what === null || !ready} aria-describedby={ready && what === null ? whyId : undefined} aria-busy={state.busy || undefined} onClick={() => void share()} cuts>
              {what === null ? primary : labelFor(to)}
            </Button>
          </Foot>
        </div>
        {told && (
          <div style={{ position: "relative", zIndex: 1, display: "flex", flexDirection: "column", alignItems: "flex-start", gap: gap.within, borderTop: `1px solid ${color.border}`, paddingTop: gap.between, minWidth: 0 }}>
            <HistoryList state={state} item={item} audience={shown.kind} />
          </div>
        )}
      </div>
    </dialog>
  );
}

/** The picker's width from 1,024 px. */
const PICKER_WIDTH = 400;

/** The room under the picker's buttons while its list scrolls below them, a phone's own strip at the bottom included, or the pull that takes it back. */
const under = (sign: 1 | -1) => `calc(${sign} * (${gap.between}px + ${safeArea("bottom")}))`;

/** Whether two audiences name the same readers, `idsOf()`'s own order of them. */
function sameAudience(a: AudienceIds, b: AudienceIds): boolean {
  return a.kind === b.kind && a.readers.join() === b.readers.join();
}

/**
 * One audience in the picker: a radio whose whole 44 px square takes the
 * tap, as `Checkbox` draws its box, the audience as its chip with its
 * color and icon, and the line under it.
 */
function Choice({ name, kind, checked, disabled = false, onPick, line, children }: { name: string; kind: AudienceIds["kind"]; checked: boolean; disabled?: boolean; onPick: () => void; line?: string; children: string }) {
  const id = `${name}-${kind}`;
  return (
    <label htmlFor={id} style={{ display: "flex", alignItems: "flex-start", gap: space(2), cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.6 : 1, minWidth: 0 }}>
      <span style={{ position: "relative", flex: "0 0 auto", width: touch, height: touch, display: "grid", placeItems: "center" }}>
        <span aria-hidden="true" style={{ boxSizing: "border-box", width: 22, height: 22, borderRadius: "50%", border: `2px solid ${checked ? color.crest : color.controlBorder}`, background: color.bg, display: "grid", placeItems: "center" }}>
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
      <span style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: gap.line, minWidth: 0, paddingTop: (touch - 28) / 2 }}>
        <AudienceChip kind={kind === "dms" ? "only" : kind === "party" ? "party" : "chosen"}>{children}</AudienceChip>
        {line !== undefined && <span style={{ ...muted, fontSize: font.small }}>{line}</span>}
      </span>
    </label>
  );
}

const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body };

/** Who sees this, in the properties panel: the chip, its line, and for a DM the page's history. */
export function WhoSeesThis({ page, words, state }: { page: Page; words: string; state: SharingState | null }): ReactNode {
  return (
    <>
      <AudienceChip kind={audienceLook(page.audience.kind)}>{audienceChipWords(page.audience)}</AudienceChip>
      <p style={{ ...muted, overflowWrap: "anywhere" }}>{words}</p>
      {state !== null && <HistoryList state={state} audience={page.audience.kind} />}
    </>
  );
}
