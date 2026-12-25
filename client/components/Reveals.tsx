import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import type { Page, RevealItem } from "#shared/pages.ts";
import { changeAudience, getPageHistory, listMembers } from "../lib/api.ts";
import { changeLabel, changeLine } from "../lib/audienceWords.ts";
import { fenceNow, stands } from "../lib/fence.ts";
import { itemNamed } from "../lib/itemNamed.ts";
import type { PageStore } from "../lib/pageStore.ts";
import type { ScreenSession } from "../lib/pageSession.ts";
import { ItemReveals, itemKey, storeReveals } from "../lib/reveals.ts";
import { itemAudience, itemCounts, itemName, itemSubject, REVEAL_WORDS } from "../lib/revealWords.ts";
import { signedOut } from "../lib/session.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { idsOf, namesFrom, sharesPage, type Sharing, type SharingState } from "../lib/sharing.ts";
import { color, gap, leading } from "../lib/theme.ts";
import { AskStep } from "./AskStep.tsx";
import { AudienceWord } from "./Audience.tsx";
import { Button } from "./Button.tsx";
import { Foot } from "./Foot.tsx";
import { guardPage } from "./rowsInPlace.ts";
import { AudiencePicker, SharingNotice, useDms } from "./Sharing.tsx";

/*
 * Revealing a secret, a real name or a field's value and hiding it again
 * (docs/design/m4-audiences.md, sections 5.12 and 8, Appendix C): the
 * words under a DM's title that count the page's items by audience, the
 * **Reveal…** panel, which is the page's audience picker for the item, the
 * line a change leaves with **Undo**, and **Hide again** on a real name's
 * or a value's row with its own words. client/lib/reveals.ts holds what
 * they do and client/lib/revealWords.ts what they say.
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
      name: (item) => (latest.current.page === null ? "" : itemSubject(item, latest.current.page)),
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
      stale: REVEAL_WORDS.stale,
      // A reveal publishes what the page stores, so it waits for the page's writes, and a hide goes at once (B4-FABLE-2).
      settle: { stored: () => latest.current.settle(), words: REVEAL_WORDS.unsaved },
    });
    setReveals(made);
    return () => {
      made.end();
      setReveals(null);
    };
  }, [writes, session, store, campaignId, pageId]);
  return reveals;
}

/** The item last opened, its controller and its state, as React reads them. */
function useCurrent(reveals: ItemReveals | null): { item: RevealItem; sharing: Sharing; state: SharingState } | null {
  const current = useSyncExternalStore(reveals?.subscribe ?? noSubscribe, reveals?.snapshot ?? noCurrent);
  const state = useSyncExternalStore(current?.sharing.subscribe ?? noSubscribe, current?.sharing.snapshot ?? noState);
  return current === null || state === null ? null : { ...current, state };
}

const noSubscribe = () => () => undefined;
const noCurrent = () => null;
const noState = (): SharingState | null => null;

/**
 * The words under a DM's title that count the page's items by audience
 * (section 8, Appendix C), each with its color and its icon. A reader's
 * answer names no item's audience, so they show nothing.
 */
export function ItemCounts({ page }: { page: Page }) {
  return (
    <>
      {itemCounts(page).map((count) => (
        <AudienceWord key={count.key} kind={count.look} quiet>
          {count.words}
        </AudienceWord>
      ))}
    </>
  );
}

/** The line a reveal or a hide of an item left, with **Undo**, under the page's own. */
export function ItemNotice({ reveals }: { reveals: ItemReveals | null }) {
  const current = useCurrent(reveals);
  return <SharingNotice sharing={current?.sharing ?? null} state={current?.state ?? null} />;
}

/**
 * The picker of the item last opened (section 5.12, D-261206-33): the
 * page's own with the item's audience, words and history, and the line for a
 * reader who cannot read the page yet. `secret` is the text of a secret as
 * the editor holds it, whose first words name it.
 */
export function RevealPicker({ reveals, page, secret, dmCount, wide, onClose }: { reveals: ItemReveals; page: Page; secret: string | null; dmCount: number; wide: boolean; onClose: () => void }) {
  const current = useCurrent(reveals);
  const dms = useDms(current?.state ?? null, dmCount);
  if (current === null) return null;
  const shown = itemAudience(page, current.item);
  // An item the page no longer holds, as a secret another DM deleted, has nothing to reveal.
  if (shown === null) return null;
  return (
    <AudiencePicker
      key={itemKey(current.item)}
      shown={shown}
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
      onClose={onClose}
    />
  );
}

/**
 * **Reveal…** and **Hide again** on a real name's or a value's row
 * (section 5.12, D-261206-40): **Reveal…** opens the panel, and **Hide
 * again**, while anyone but the DMs reads the value, asks first with its
 * own words, then narrows it back to only you, the page-wide value and
 * the alias standing as they were. `far` stands at the other end of the
 * line, as the value's **Remove** does.
 */
export function ValueReveal({ item, page, reveals, open, far }: { item: Exclude<RevealItem, { kind: "page" | "secret" }>; page: Page; reveals: ItemReveals; open: (item: RevealItem) => void; far?: ReactNode }) {
  const [asking, setAsking] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const revealer = useRef<HTMLButtonElement>(null);
  // Once the value is hidden its step goes, and what hides it.
  useOutcomeFocus(revealer, !asking);
  const current = useCurrent(reveals);
  const shown = itemAudience(page, item);
  if (shown === null) return null;
  const busy = current !== null && itemKey(current.item) === itemKey(item) && current.state.busy;
  const name = itemName(item, page);
  const only = { kind: "dms" as const, readers: [] };
  const [from, names] = [idsOf(shown), namesFrom(shown, null)];
  const step = changeLine(from, only, names, name);
  return (
    <div style={{ ...column, alignSelf: "stretch" }}>
      <Foot far={far}>
        <Button ref={revealer} sign="eye" aria-label={`${REVEAL_WORDS.reveal} ${name}`} onClick={() => open(item)}>
          {REVEAL_WORDS.reveal}
        </Button>
        {shown.kind !== "dms" && (
          <Button ref={opener} sign="lock" aria-label={`${REVEAL_WORDS.hideAgain}: ${name}`} aria-expanded={asking} onClick={() => setAsking(!asking)}>
            {REVEAL_WORDS.hideAgain}
          </Button>
        )}
      </Foot>
      {asking && step !== null && (
        <AskStep
          question={step}
          opener={opener}
          leave={REVEAL_WORDS.cancel}
          onLeave={() => setAsking(false)}
          act={
            <Button
              kind="main"
              sign="lock"
              aria-busy={busy || undefined}
              onClick={() => {
                const sharing = reveals.open(item);
                void sharing.share(only, shown).then(() => {
                  outcomeReplacesControl();
                  guardPage();
                  setAsking(false);
                });
              }}
            >
              {changeLabel(from, only, names)}
            </Button>
          }
        />
      )}
    </div>
  );
}

const column: CSSProperties = { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: gap.within, minWidth: 0 };
const line: CSSProperties = { margin: 0, lineHeight: leading.body, overflowWrap: "anywhere", color: color.text };
