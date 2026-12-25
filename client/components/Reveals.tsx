import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import type { Page, RevealItem } from "#shared/pages.ts";
import { changeAudience, getPageHistory, listMembers } from "../lib/api.ts";
import { audienceBoxName, audienceLook, itemInWords, onlyDmsLabel } from "../lib/audienceWords.ts";
import { fenceNow, stands } from "../lib/fence.ts";
import { itemNamed } from "../lib/itemNamed.ts";
import type { PageStore } from "../lib/pageStore.ts";
import type { ScreenSession } from "../lib/pageSession.ts";
import { itemKey } from "../lib/goesAlong.ts";
import { ItemReveals, storeReveals, type OpenItem } from "../lib/reveals.ts";
import { itemAudience, itemName, itemSubject, itemValueAt, REVEAL_WORDS } from "../lib/revealWords.ts";
import { pastPageWords } from "../lib/secretWords.ts";
import { signedOut } from "../lib/session.ts";
import { sharesPage, type SharingState } from "../lib/sharing.ts";
import { type Audience, color, font, gap, leading, space, touch, wholeLine } from "../lib/theme.ts";
import { AudienceOpen, AudienceWord } from "./Audience.tsx";
import { useDmCount } from "./dmCount.ts";
import { AudiencePicker, ChangeHeard, ChangeRefused, ChangeUndo, useDms } from "./Sharing.tsx";

/*
 * Revealing a secret, a real name or a field's value and hiding it again
 * (docs/design/m4-audiences.md, sections 5.12 and 8, Appendix C): the
 * words under a DM's title that count the page's items by audience, each
 * item's label, which opens the page's audience picker for the item, and the
 * **Undo** a change leaves beside it. client/lib/reveals.ts holds what they
 * do and client/lib/revealWords.ts what they say.
 */

/**
 * One page screen's reveals, made for a DM who writes the page, as its
 * picker is, else null. The item's audience, its name and the page's
 * reads come from the screen's newest page.
 */
export function useItemReveals({
  campaignId,
  page,
  store,
  session,
  moved,
  settle,
  changed,
}: {
  campaignId: string;
  page: Page | null;
  store: PageStore | null;
  session: ScreenSession | null;
  moved: () => void;
  /** Sends the page's last writes before a widening and answers whether all are stored (`settleWrites()`). */
  settle: () => Promise<boolean>;
  /** An item's change was stored, or refused as stale: the page's own history reads again, which lists it. */
  changed: () => void;
}): ItemReveals | null {
  const writes = page !== null && sharesPage(page);
  const latest = useRef({ page, moved, settle, changed });
  latest.current = { page, moved, settle, changed };
  const [reveals, setReveals] = useState<ItemReveals | null>(null);
  const pageId = page?.id ?? null;
  useEffect(() => {
    if (!writes || session === null || store === null || pageId === null) return;
    const fence = fenceNow();
    // In the page's queue, with its reads, so none sent before a change answers after it (M4C3-ASTRA-12's rule).
    const queued = storeReveals(store, (body) => session.run((id) => changeAudience(id, campaignId, pageId, body)));
    const made = new ItemReveals({
      transport: {
        change: queued.change,
        history: () => session.run((id) => getPageHistory(id, campaignId, pageId)),
        members: () => listMembers(campaignId),
      },
      audience: (item) => (latest.current.page === null ? null : itemAudience(latest.current.page, item)),
      valueAt: (item) => (latest.current.page === null ? null : itemValueAt(latest.current.page, item)),
      own: store.own,
      name: (item) => (latest.current.page === null ? "" : itemSubject(item, latest.current.page)),
      changed: (item, audience) => {
        queued.changed(item, audience);
        latest.current.changed();
      },
      read: () => {
        queued.read();
        latest.current.changed();
      },
      moved: () => {
        queued.read();
        latest.current.moved();
      },
      stands: () => stands(fence),
      signedOut: () => signedOut(fence.since),
      stale: (item) => (item.kind === "secret" ? REVEAL_WORDS.stale : REVEAL_WORDS.staleValue),
      // A reveal publishes what the page stores, so it waits for the page's writes, and a hide goes at once (B4-FABLE-2).
      settle: { stored: () => latest.current.settle(), words: REVEAL_WORDS.unsaved },
    });
    setReveals(made);
    return () => {
      made.end();
      setReveals(null);
    };
  }, [writes, session, store, campaignId, pageId]);
  // Before the page is painted, so no **Undo** stands beside what it was never about.
  useLayoutEffect(() => reveals?.shows(), [reveals, page]);
  return reveals;
}

/** The item last opened, its controller and its state, as React reads them. */
function useCurrent(reveals: ItemReveals | null): (OpenItem & { state: SharingState }) | null {
  const current = useSyncExternalStore(reveals?.subscribe ?? noSubscribe, reveals?.snapshot ?? noCurrent);
  const state = useSyncExternalStore(current?.sharing.subscribe ?? noSubscribe, current?.sharing.snapshot ?? noState);
  return current === null || state === null ? null : { ...current, state };
}

/** Whether an item's picker shows. */
export function usePicking(reveals: ItemReveals | null): boolean {
  return useSyncExternalStore(reveals?.subscribe ?? noSubscribe, () => reveals?.snapshot()?.picking === true);
}

/** What the labels of a page's parts need to change who sees them, for a DM who writes the page, else null. */
export type Revealing = { page: Page; dmCount: number; reveals: ItemReveals; /** Opens an item's picker, from its label. `text` is a secret's, as the editor holds it. */ open: (item: RevealItem, from: HTMLElement, text?: string) => void };
export const RevealingContext = createContext<Revealing | null>(null);

const noSubscribe = () => () => undefined;
const noCurrent = () => null;
const noState = (): SharingState | null => null;

/** What a reveal or a hide of an item did, for a screen reader. */
export function ItemHeard({ reveals }: { reveals: ItemReveals | null }) {
  return <ChangeHeard state={useCurrent(reveals)?.state ?? null} />;
}

/**
 * The picker of the item last opened (section 5.12, D-261206-33): the
 * page's own with the item's audience, words and history, and the line for a
 * reader who cannot read the page yet. `secret` is the text of a secret as
 * the editor holds it, whose first words name it.
 */
export function RevealPicker({ reveals, page, secret, dmCount, wide }: { reveals: ItemReveals; page: Page; secret: string | null; dmCount: number; wide: boolean }) {
  const current = useCurrent(reveals);
  const dms = useDms(current?.state ?? null, dmCount);
  if (current === null || !current.picking) return null;
  const shown = itemAudience(page, current.item);
  // An item the page no longer holds, as a secret another DM deleted, has nothing to reveal.
  if (shown === null) return null;
  return (
    <AudiencePicker
      key={itemKey(current.item)}
      shown={shown}
      valueAt={itemValueAt(page, current.item)}
      named={current.item.kind === "page" ? page.title : itemNamed(current.item, page, secret)}
      subject={itemName(current.item, page)}
      page={page.audience}
      trashed={page.trashed}
      item={current.item}
      sharing={current.sharing}
      state={current.state}
      dmCount={dms}
      wide={wide}
      anchor={null}
      onClose={() => reveals.close()}
    />
  );
}

/** The item last opened, if it is `item`. */
function useItem(item: RevealItem): (OpenItem & { state: SharingState }) | null {
  const current = useCurrent(useContext(RevealingContext)?.reveals ?? null);
  return current !== null && itemKey(current.item) === itemKey(item) ? current : null;
}

type Part = Exclude<RevealItem, { kind: "page" }>;

/**
 * Who sees one part of a page, a secret, the real name or a value, as its
 * label. For a DM who writes the page it opens the picker (section 5.12),
 * with **Undo** beside it while a change can be undone. For everyone else,
 * and while the part is not stored yet, it is the words of `label` alone on
 * the same spot, so nothing moves as one takes the other's place. `text` is
 * a secret's, as the editor holds it. `over` is a label right over its
 * field: its letters stand 8 px over that and 24 px under what is above it,
 * and a finger hits all of both.
 */
export function ItemAudience({ item, label: given, text, over = false }: { item: Part; label?: { look: Audience; words: string }; text?: () => string; over?: boolean }) {
  const revealing = useContext(RevealingContext);
  const mine = useItem(item);
  const label = { look: "only", words: onlyDmsLabel(useDmCount()), ...given } as const;
  const button = useRef<HTMLButtonElement>(null);
  const shown = revealing === null ? null : itemAudience(revealing.page, item);
  if (revealing === null || shown === null) {
    return (
      <div style={over ? { ...overField, ...overWords } : beside}>
        <AudienceWord kind={label.look} cuts>
          {label.words}
        </AudienceWord>
      </div>
    );
  }
  return (
    <div style={over ? overField : beside}>
      <AudienceOpen ref={button} kind={audienceLook(shown.kind)} open={mine?.picking === true} aria-label={audienceBoxName(shown, revealing.dmCount, itemName(item, revealing.page))} onClick={(e) => revealing.open(item, e.currentTarget, text?.())} style={over ? overControl : undefined}>
        {itemInWords(shown, revealing.dmCount)}
      </AudienceOpen>
      <ChangeUndo sharing={mine?.sharing ?? null} state={mine?.state ?? null} from={button} kind={over ? "actQuiet" : "act"} style={over ? overControl : undefined} />
    </div>
  );
}

/** Why a change of who sees the item was refused, which shows under it once its picker shut. */
export function useItemRefused(item: Part): string | null {
  const mine = useItem(item);
  return mine === null || mine.picking ? null : mine.state.error;
}

/** Under the real name or a value: who sees it only once they can read the page, as a secret says it, and why a change was refused. */
export function ItemLines({ item, page }: { item: Extract<RevealItem, { kind: "title" | "field" }>; page: Page }) {
  const refused = useItemRefused(item);
  const past = pastPageWords(page.audience, page.values?.parts.find((p) => p.part === (item.kind === "title" ? "title" : item.key)));
  return (
    <>
      {past !== null && <p style={{ margin: 0, color: color.textMuted, fontSize: font.small, lineHeight: wholeLine(font.small, leading.body), overflowWrap: "anywhere" }}>{past}</p>}
      {refused !== null && <ChangeRefused>{refused}</ChangeRefused>}
    </>
  );
}

const beside: CSSProperties = { display: "flex", alignItems: "center", gap: gap.within, minWidth: 0, minHeight: touch };
/** It reaches up over half of the 16 px between a field's two values, and `overWords` keeps the rest of the 24. */
const overField: CSSProperties = { ...beside, boxSizing: "border-box", marginTop: gap.within - gap.between, maxWidth: "100%" };
const overWords: CSSProperties = { paddingBlock: `${space(4)}px ${gap.within}px`, lineHeight: `${space(5)}px` };
/** The same less a control's own edge. */
const overControl: CSSProperties = { ...overWords, paddingBlock: `${space(4) - 1}px ${gap.within - 1}px` };
