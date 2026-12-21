import { MENTION_TEXT_MAX } from "#shared/editor/extensions.ts";
import { bodyHandles } from "#shared/editor/handles.ts";
import type { LinkMap, ListCover } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";

/*
 * What the editor knows of a page's links (docs/design/m3-pages.md,
 * section 5.7): the page's link map, which the server sends with the page
 * and each save and names the targets its reader may read, and the links
 * this editor made, from the menu or a paste of Hoard's own copy, whose
 * targets each save carries in `newLinks` until a save's map names them.
 */

/** A link's target as this editor shows it, with its cover for a mention's avatar, when the map or the menu named one. */
export type ShownTarget = { pageId: string; title: string; type: PageType; status: string | null; cover?: ListCover | null };

/**
 * The page's link map and the links this editor made, for every view of a
 * link in it. The page screen sets the map whenever a read or a save
 * answers one, and the stored labels with it for a writer.
 */
export class LinkView {
  #links: LinkMap;
  /** Each link row's stored label, a name every reader of the page may read, by handle, as the latest read or save gave them. */
  #labels = new Map<string, string>();
  readonly #made = new Map<string, { pageId: string; target: ShownTarget | null }>();
  readonly #listeners = new Set<() => void>();
  readonly path: (pageId: string) => string;
  /** A cover's small file's address in this campaign, with the previewed viewer while the tab previews, or null where none draws. */
  readonly coverAddress: ((imageId: string) => string) | null;

  constructor(links: LinkMap, path: (pageId: string) => string, coverAddress: ((imageId: string) => string) | null = null) {
    this.#links = links;
    this.path = path;
    this.coverAddress = coverAddress;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }

  /** The page's link map, as the latest read or save answered it. */
  setLinks(links: LinkMap): void {
    if (links === this.#links) return;
    this.#links = links;
    this.#emit();
  }

  /**
   * The page's stored labels, as a writer's read or save answered them.
   * Each one replaces what the editor knew of its handle, and an answer
   * with none, a reader's, changes nothing.
   */
  setLabels(labels: Readonly<Record<string, string>> | undefined): void {
    if (labels === undefined) return;
    for (const [handle, label] of Object.entries(labels)) this.#labels.set(handle, label);
  }

  /**
   * The text a mention of `handle` stands for whenever the editor turns it
   * into words: its row's stored label when the editor knows one, else the
   * text it holds, never the map's title, which can be a name only this
   * reader reads (docs/design/m4-audiences.md, section 5.11, M4C3-OPUS-1).
   */
  storedText(handle: string, text: string): string {
    return this.#labels.get(handle) ?? text;
  }

  /** Every stored label the editor knows, by handle. */
  labels(): Record<string, string> {
    return Object.fromEntries(this.#labels);
  }

  /** A link this editor made: its handle and its target, shown at once when the menu named it, or only once a save's map does. */
  made(handle: string, pageId: string, target: ShownTarget | null): void {
    this.#made.set(handle, { pageId: pageId.toLowerCase(), target });
    this.#emit();
  }

  /**
   * A save the server stored: its answer's map is the page's now, and each
   * link that save named in `newLinks` has its row, so the map alone shows
   * it from here, even when the map leaves its target out, as for a page
   * moved to the trash since (M3E-ASTRA-01). A link made after that save
   * began is not in its `newLinks` and stays.
   */
  acknowledged(sent: Readonly<Record<string, string>>, links: LinkMap | null): void {
    if (links !== null) this.#links = links;
    for (const [handle, pageId] of Object.entries(sent)) if (this.#made.get(handle)?.pageId === pageId.toLowerCase()) this.#made.delete(handle);
    this.#emit();
  }

  /** Links the server refused, which no save sends again. */
  forget(handles: Iterable<string>): void {
    for (const handle of handles) this.#made.delete(handle);
    this.#emit();
  }

  /**
   * A body link's target as its reader may read it, or null, when it reads
   * as text. The map's `body` entries alone count, so a body mark naming a
   * field's handle reads as dead text (OPUS-24).
   */
  resolve(handle: string): ShownTarget | null {
    const entry = Object.hasOwn(this.#links, handle) ? this.#links[handle] : undefined;
    if (entry !== undefined) return entry.part === "body" ? entry : null;
    return this.#made.get(handle)?.target ?? null;
  }

  /** The page a copied link names, which the clipboard carries so a paste makes a new handle for it, or null, when it pastes as text. */
  pageOf(handle: string): string | null {
    return this.resolve(handle)?.pageId ?? this.#made.get(handle)?.pageId ?? null;
  }

  /** Each link this editor made whose handle the body holds and the map does not yet know, `{handle: pageId}`, for a save's `newLinks`. */
  newLinks(doc: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    for (const handle of bodyHandles(doc)) {
      const made = this.#made.get(handle);
      if (made !== undefined && !Object.hasOwn(this.#links, handle)) out[handle] = made.pageId;
    }
    return out;
  }
}

/** A mention's text as the check takes it: one line, at most 200 code points, or null when nothing is left. */
export function mentionText(raw: string): string | null {
  const line = raw.replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim();
  const cut = [...line].slice(0, MENTION_TEXT_MAX).join("").trim();
  return cut === "" || !cut.isWellFormed() ? null : cut;
}

