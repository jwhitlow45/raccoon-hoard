import { cleanDescription, COVER_POINT_START, COVER_POINT_STEPS, type PageCover } from "#shared/pages.ts";
import type { CoverPaste } from "./coverPaste.ts";
import type { Covers } from "./covers.ts";
import { COVER_WORDS } from "./coverWords.ts";
import { PAGE_WORDS } from "./pageWords.ts";
import type { ImageSource } from "./imageAdds.ts";
import { checkImageFile, PickError } from "./imageUpload.ts";

/*
 * What one opening of the cover's sheet does (docs/design/m4b-covers.md,
 * sections 5.1 and 8, Appendix A), apart from how it draws
 * (client/components/CoverSheet.tsx), so its unit test drives every order
 * of picks, pastes, cancels, late answers and leaving. A picture comes
 * from the device, a paste or the page's own tiles, uploads with
 * "Uploading…" and **Cancel** when it is new, then opens **Move**. Each
 * pick, paste, cancel and leave starts a new attempt, and a continuation
 * of any attempt but the latest changes nothing, so a cancelled upload
 * that ends late, or an image's facts that answer after another pick,
 * never undo what the sheet shows now. A save's answer closes only the
 * sheet that sent it, and nothing once that sheet has gone.
 */

/** Where the sheet opens: picking a picture, for a page with no cover or one to change, moving the cover's part to center, or describing it. */
export type SheetStep = { step: "choose"; mode: "add" | "change" } | { step: "move" } | { step: "describe" };

/** What the sheet shows: the pick, a picture on its way, **Move**, or **Description** alone. */
export type SheetView = "choose" | "uploading" | "move" | "describe";

/** An image's facts as the sheet needs them. */
export type SheetFacts = { id: string; width: number; height: number; phone: boolean };

/** A picture on its way to being the cover, with the part to center and its description as the sheet holds them. */
export type Picked = SheetFacts & { x: number; y: number; description: string };

export type SheetState = {
  view: SheetView;
  picked: Picked | null;
  /** The device's own copy of a picture on its way, dimmed under "Uploading…", revoked once nothing shows it. */
  blob: string | null;
  /** Whether the picture on its way is one the server fetches from its address, which the sheet says as "Fetching the image…". */
  fetching: boolean;
  /** Why the last pick or paste added nothing, in words, beside the cover's own refusals. */
  said: string | null;
};

export type SheetDeps = {
  /** The page screen's cover controller now, which a new sign-in's session replaces. */
  covers: () => Pick<Covers, "upload" | "cancelUpload" | "dismiss" | "save" | "snapshot">;
  /** Closes this sheet. */
  close: () => void;
  /** The facts of an image the page already holds, in its body or as its cover, or null. */
  known: (id: string) => SheetFacts | null;
  /** The facts of an image of the page's budget the page does not list, read from its file, or null when this account cannot read it. */
  factsOf: (id: string) => Promise<SheetFacts | null>;
  online: () => boolean;
  /** Makes and revokes a `blob:` address for the device's own copy of a picture. */
  blobs: { make: (picture: Blob) => string; revoke: (address: string) => void };
};

/** One of the point's numbers, kept from 0 to 1 and to the route's 4 places. */
export function point(n: number): number {
  return Math.round(Math.min(1, Math.max(0, n)) * COVER_POINT_STEPS) / COVER_POINT_STEPS;
}

/** One opening of the sheet, as an external store for React. */
export class CoverSheetFlow {
  #state: SheetState;
  readonly #listeners = new Set<() => void>();
  readonly #deps: SheetDeps;
  /** Raised by each pick, paste, cancel and leave, and as the sheet goes. */
  #attempt = 0;
  /**
   * Whether the screen showed an alias as the sheet opened, so its save
   * goes for the cover it showed, the true one or the page's own, whatever
   * a read shows while it is open (B3-FABLE-17, M4C3-ASTRA-09).
   */
  readonly #sawAlias: boolean;

  constructor(deps: SheetDeps, open: SheetStep, cover: PageCover | null, sawAlias: boolean) {
    this.#deps = deps;
    this.#sawAlias = sawAlias;
    this.#state = { view: open.step, picked: open.step !== "choose" && cover !== null ? { ...cover } : null, blob: null, fetching: false, said: null };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly snapshot = (): SheetState => this.#state;

  #set(next: Partial<SheetState>): void {
    const old = this.#state.blob;
    this.#state = { ...this.#state, ...next };
    if (old !== null && old !== this.#state.blob) this.#deps.blobs.revoke(old);
    for (const listener of [...this.#listeners]) listener();
  }

  /** Starts a new attempt, answering whether it is still the latest. */
  #begin(): () => boolean {
    const mine = ++this.#attempt;
    return () => this.#attempt === mine;
  }

  /**
   * The sheet went: nothing on its way changes it any more, and the device's
   * copy it showed is revoked. StrictMode's second mount in development
   * shows the sheet again after this, with nothing on its way yet.
   */
  hide(): void {
    this.#attempt++;
    if (this.#state.blob !== null) this.#set({ blob: null });
  }

  /** **Choose a picture**: a file from the device, checked here first, then uploaded. */
  choose(file: File): void {
    this.#begin();
    try {
      checkImageFile(file);
    } catch (err) {
      if (err instanceof PickError) return this.#set({ said: err.message });
      throw err;
    }
    if (!this.#deps.online()) return this.#set({ said: COVER_WORDS.offline });
    void this.#upload({ kind: "file", file }, "", file);
  }

  /** A paste anywhere in the sheet while it offers a pick (client/lib/coverPaste.ts). */
  paste(what: CoverPaste | null): void {
    if (what === null) return;
    this.#begin();
    if (what.kind === "refused") return this.#set({ said: what.words });
    if (!this.#deps.online()) return this.#set({ said: COVER_WORDS.offline });
    if (what.kind === "upload") return void this.#upload(what.source, what.alt, what.source.kind === "file" ? what.source.file : what.source.kind === "data" ? what.source.image : null);
    void this.#byId(what.id, what.alt);
  }

  /** A tile of "Or use one from this page". */
  pick(tile: SheetFacts & { alt: string }): void {
    this.#begin();
    this.#picked(tile, tile.alt);
  }

  /** **Cancel** over the picture on its way: its upload ends, and whatever it answers later shows nothing. */
  cancelUpload(): void {
    this.#begin();
    this.#deps.covers().cancelUpload();
    this.#set({ view: "choose", blob: null });
  }

  /** **Cancel**, Escape or the backdrop. Leaving takes the sheet's words with it, so the header's line never repeats a refusal the sheet already said. */
  leave(): void {
    this.#begin();
    if (this.#state.view === "uploading") this.#deps.covers().cancelUpload();
    this.#deps.covers().dismiss();
    this.#deps.close();
  }

  /** **Move**'s and **Description**'s changes to the picture on its way. */
  change(next: Picked): void {
    this.#set({ picked: next });
  }

  /**
   * **Save**: the sheet closes once the route stored the cover, and a
   * picture the page can no longer use is chosen again (Appendix A's
   * words). One refused because the alias changed since the sheet opened
   * closes it too, leaving the words in the header's line, so the DM opens
   * it again on the cover the page shows now.
   */
  async save(cover: Picked): Promise<void> {
    // A save is no pick, so the marker moved while it waits keeps it the sheet's. Leaving, or the sheet going, is.
    const mine = this.#attempt;
    const ok = await this.#deps.covers().save({ image: cover.id, x: point(cover.x), y: point(cover.y), description: cleanDescription(cover.description) }, this.#sawAlias);
    if (this.#attempt !== mine) return;
    const error = this.#deps.covers().snapshot().error;
    if (ok || error === PAGE_WORDS.aliasChanged) this.#deps.close();
    else if (error === COVER_WORDS.refused) this.#set({ view: "choose" });
  }

  /** A picture chosen: **Move**, its part to center in the middle, its description the one it came with, and the last words gone. */
  #picked(facts: SheetFacts, alt: string): void {
    this.#deps.covers().dismiss();
    this.#set({ view: "move", blob: null, said: null, picked: { id: facts.id, width: facts.width, height: facts.height, phone: facts.phone, x: COVER_POINT_START, y: COVER_POINT_START, description: cleanDescription(alt) } });
  }

  /** An image of this page's budget pasted by its ID: the page's own facts for it, else its file's. */
  async #byId(id: string, alt: string): Promise<void> {
    const stands = this.#begin();
    const facts = this.#deps.known(id) ?? (await this.#deps.factsOf(id));
    if (!stands()) return;
    if (facts === null) return this.#set({ said: COVER_WORDS.refused });
    this.#picked({ ...facts, id }, alt);
  }

  /** A picture from the device or a paste: uploaded for the page, then moved. */
  async #upload(source: ImageSource, alt: string, preview: Blob | null): Promise<void> {
    const stands = this.#begin();
    this.#deps.covers().dismiss();
    this.#set({ view: "uploading", fetching: source.kind === "address", said: null, blob: preview === null ? null : this.#deps.blobs.make(preview) });
    const facts = await this.#deps.covers().upload(source);
    if (!stands()) return;
    if (facts === null) return this.#set({ view: "choose", blob: null });
    this.#picked(facts, alt);
  }
}
