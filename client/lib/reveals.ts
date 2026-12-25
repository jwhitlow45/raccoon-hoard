import type { AudienceIds, AudienceInput, PageAudience, RevealItem } from "#shared/pages.ts";
import { itemKey, type Own } from "./goesAlong.ts";
import { DMS_ALONE } from "./moreSee.ts";
import type { PageStore } from "./pageStore.ts";
import { Sharing, type SharingDeps, type SharingTransport } from "./sharing.ts";
import type { TrueValues } from "./trueValues.ts";

/*
 * Revealing a page's items and hiding them again, as one page screen does
 * it (docs/design/m4-audiences.md, sections 5.12 and 8): one `Sharing`
 * controller for the item the DM last opened, a secret, the real name or a
 * field's value, which the audience picker and the **Undo** beside the item's
 * label use as the page's own do. Opening another item ends the one before,
 * so one **Undo** of an item shows at a time. Each change sends the audience the
 * screen showed as `from`, so a stale screen is refused rather than widen
 * an item further than the DM saw, and reads the page again after.
 */

type Change = (body: AudienceInput) => Promise<PageAudience>;

/**
 * A page screen's reveals through its page's store: each change in the
 * store's queue, as the alias and the values go (`storeWrites()`), and the
 * audience it answered shown at once, with a read after it in the same
 * queue. So no read sent before a reveal or a
 * hide answers after it, and nothing that shows an item's audience from
 * the page, the counts, a value's row or the audience the picker sends as
 * `from`, shows the one it had once the change is stored (M4C3-ASTRA-12's
 * rule).
 */
export function storeReveals(store: Pick<PageStore, "sendReveal" | "dispatch">, change: Change): { change: Change; read: () => void; changed: (item: RevealItem, audience: PageAudience) => void } {
  return {
    change: (body) => store.sendReveal(() => change(body)),
    read: () => store.dispatch({ type: "read" }),
    changed: (item, audience) => store.dispatch({ type: "audience", item, audience }),
  };
}

/**
 * The page's last writes before a widening from its screen (B4-FABLE-2):
 * its values only the DMs see first, whose fields must show what is stored,
 * then everything the page's store sends, the editor's last edits among
 * them, as **Duplicate** waits for them (`PageStore.settle()`). True when
 * all are stored.
 */
export async function settleWrites(store: Pick<PageStore, "settle">, values: Pick<TrueValues, "settle"> | null): Promise<boolean> {
  if (values !== null && !(await values.settle())) return false;
  return store.settle();
}

/** What an item's controller needs of the page screen. */
export type RevealsDeps = {
  /** The audience route under the screen's session, and the page's history and the campaign's members, as the page's own sharing reads them. */
  transport: SharingTransport;
  /** The item's audience as the screen shows it now, or null when the page no longer holds it. */
  audience: (item: RevealItem) => PageAudience | null;
  /** Which value the screen shows of a real name or a field now, and what was done on it (`SharingDeps`). */
  valueAt: (item: RevealItem) => string | null;
  own: Own;
  /** The item as the lines name it, "this secret", "the real name", "Status". */
  name: (item: RevealItem) => string;
  /** Shows the audience an item's change answered, with a read of the page behind it. */
  changed: (item: RevealItem, audience: PageAudience) => void;
  /** Reads the page again, when a refusal says the screen is stale. */
  read: () => void;
  /** A refusal that means the page or the campaign changed: the page and the campaign read again. */
  moved: () => void;
  /** Whether an answer still belongs to the sign-in and the screen it was asked under. */
  stands: () => boolean;
  signedOut: () => void;
  /** Words for `409 audience_changed`. */
  stale: (item: RevealItem) => string;
  /** What a widening waits for first, and its words when the page's writes are not stored (`SharingDeps.settle`). */
  settle?: SharingDeps["settle"];
};

/** The item last opened, its controller, and whether its picker shows. */
export type OpenItem = { item: RevealItem; sharing: Sharing; picking: boolean };

export class ItemReveals {
  readonly #deps: RevealsDeps;
  #current: OpenItem | null = null;
  readonly #listeners = new Set<() => void>();
  #ended = false;

  constructor(deps: RevealsDeps) {
    this.#deps = deps;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** The item last opened, or null. */
  readonly snapshot = (): OpenItem | null => this.#current;

  #show(current: OpenItem): void {
    this.#current = current;
    if (!this.#ended) for (const listener of [...this.#listeners]) listener();
  }

  /** The picker shut. The item stays the one last opened, whose change can be undone. */
  close(): void {
    if (this.#current?.picking === true) this.#show({ ...this.#current, picking: false });
  }

  /**
   * The controller for an item, made when another item, or none, was open,
   * with its history and the Players read at once, as the page's picker
   * reads them when it opens.
   */
  open(item: RevealItem): Sharing {
    return this.#sharingOf(item, true);
  }

  /**
   * Changes whom an item is set for with no picker, as the question under a
   * field does (client/components/MoreSee.tsx), from the audience it
   * `shown` there. Nobody picked those it is left for here, so any of them
   * who are no players any more, as the server's refusal says, are left out.
   * Answers whom it is set for once stored, or null.
   */
  async change(item: RevealItem, to: AudienceIds, shown: PageAudience): Promise<AudienceIds | null> {
    const sharing = this.#sharingOf(item, false);
    if (await sharing.share(to, shown)) return to;
    const readers = to.readers.filter((id) => !sharing.left.includes(id));
    if (readers.length === to.readers.length) return null;
    const rest: AudienceIds = readers.length === 0 ? DMS_ALONE : { kind: "chosen", readers };
    return (await sharing.share(rest, shown)) ? rest : null;
  }

  #sharingOf(item: RevealItem, picking: boolean): Sharing {
    if (this.#current !== null && itemKey(this.#current.item) === itemKey(item)) {
      const { sharing } = this.#current;
      sharing.dismiss();
      void sharing.readPlayers();
      this.#show({ item, sharing, picking });
      return sharing;
    }
    this.#current?.sharing.end();
    const deps = this.#deps;
    const sharing = new Sharing({
      // The page's whole history, every item's changes in it, which the picker's list takes the item's own from
      // (`historyOf()`), and whether the campaign's history ever lost a change to its trim.
      transport: deps.transport,
      audience: () => deps.audience(item),
      title: () => deps.name(item),
      valueAt: () => deps.valueAt(item),
      own: deps.own,
      changed: (audience) => deps.changed(item, audience),
      moved: deps.moved,
      stands: () => !this.#ended && deps.stands(),
      signedOut: deps.signedOut,
      item,
      stale: { words: () => deps.stale(item), then: deps.read },
      ...(deps.settle === undefined ? {} : { settle: deps.settle }),
    });
    this.#show({ item, sharing, picking });
    void sharing.readHistory();
    void sharing.readPlayers();
    return sharing;
  }

  /**
   * The screen shows the page anew, which can take **Undo** of the item last
   * opened away (`Sharing.shows()`). The picker of an item the page holds no
   * more closes for good, or it would open by itself once that item is back,
   * as after a secret's **Undo**.
   */
  shows(): void {
    if (this.#current === null) return;
    if (this.#current.picking && this.#deps.audience(this.#current.item) === null) this.close();
    this.#current.sharing.shows();
  }

  /** The screen closed, or its reader is no DM who writes the page: nothing more shows. */
  end(): void {
    this.#ended = true;
    this.#current?.sharing.end();
    this.#listeners.clear();
  }
}
