import type { Transaction } from "@tiptap/pm/state";
import { cleanDescription } from "#shared/pages.ts";
import { dataImage } from "../lib/imageUpload.ts";

/*
 * Pictures in pasted or dropped HTML (docs/design/m4b-images.md, section
 * 5.6, D-261208-119). The paste's parse rule reads each `img` the cleaner
 * kept: Hoard's own copy of an image of this campaign and this page's
 * budget becomes its image again by its ID, and every other picture a
 * transient marker, an image node whose ID is this registry's key, which
 * is no UUID, so `checkBody()` refuses it on both sides should one ever
 * reach a save. The paste's one transaction then takes each marker out
 * where it stood (`takeMarkers()`), and the editor adds its picture there
 * as a new image of this page's budget: a copy from another budget or
 * campaign read from its address, or a `data:` picture's bytes. An
 * `https:` address from anywhere else is fetched by the server while it
 * fetches images by address, and dropped with words while it does not,
 * as every other `src` is.
 */

/** Where a pasted picture comes from. */
export type PastedSource =
  /** An image of Hoard's from another budget or campaign, read from its address there. */
  | { kind: "copy"; campaign: string; id: string }
  /** A `data:` picture of one of the four types or AVIF, as bytes. */
  | { kind: "data"; image: Blob }
  /** An `https:` address of a picture elsewhere. */
  | { kind: "address"; address: string }
  /** Anything else, which is never requested. */
  | { kind: "none" };

/** Where a marker stood once the paste's transaction took it out, and its picture's source and description. */
export type PastedPlace = { pos: number; source: PastedSource; alt: string };

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** An ID in the form the server writes, or null for anything that is no UUID version 4. */
function idOf(value: string | null): string | null {
  return value !== null && UUID_V4.test(value) ? value.toLowerCase() : null;
}

/** The prefix of a marker's key, which no UUID starts with. */
const MARKER = "paste:";

/** An element as a parse rule reads it, kept to what this reads. */
type Element = { getAttribute(name: string): string | null };

/**
 * The markers of one paste or drop, by key, for one editor. `here` names
 * the page's campaign and its budget, `dms` for a DM page or the writer's
 * own account for an only-me page, as a copy in Hoard names its own.
 */
export class PastedImages {
  readonly #marks = new Map<string, PastedSource>();
  #next = 0;
  readonly #here: { campaign: string; budget: () => string };

  constructor(here: { campaign: string; budget: () => string }) {
    this.#here = here;
  }

  /** A new paste or drop starts: markers of an earlier one are gone. */
  begin(): void {
    this.#marks.clear();
  }

  /** An `img` the cleaner kept, as the image node's attributes: an ID of this page's budget, or a marker's key. */
  read(element: Element): { asset: string; alt: string } {
    const alt = cleanDescription(element.getAttribute("alt") ?? "");
    const id = idOf(element.getAttribute("data-hoard-image"));
    const campaign = idOf(element.getAttribute("data-hoard-campaign"));
    if (id !== null && campaign !== null) {
      if (campaign === this.#here.campaign.toLowerCase() && element.getAttribute("data-hoard-owner") === this.#here.budget()) return { asset: id, alt };
      return this.#mark({ kind: "copy", campaign, id }, alt);
    }
    const src = (element.getAttribute("src") ?? "").trim();
    if (/^data:/i.test(src)) {
      const image = dataImage(src);
      return this.#mark(image === null ? { kind: "none" } : { kind: "data", image }, alt);
    }
    if (/^https:\/\//i.test(src)) return this.#mark({ kind: "address", address: src }, alt);
    return this.#mark({ kind: "none" }, alt);
  }

  /** A marker's source, or null for an image's ID or anything else. */
  source(asset: unknown): PastedSource | null {
    return typeof asset === "string" && asset.startsWith(MARKER) ? (this.#marks.get(asset) ?? null) : null;
  }

  /** Whether an image node's ID is a marker's key, of this paste or an earlier one. */
  static isMarker(asset: unknown): boolean {
    return typeof asset === "string" && asset.startsWith(MARKER);
  }

  #mark(source: PastedSource, alt: string): { asset: string; alt: string } {
    const key = `${MARKER}${++this.#next}`;
    this.#marks.set(key, source);
    return { asset: key, alt };
  }
}

/**
 * Takes every marker out of a paste's or a drop's transaction, after its
 * slice went in: each found in `tr.doc`, deleted from last to first, and
 * its place recorded and mapped through the deletions after it, so the
 * places are where each picture stood once none of the markers is left.
 * A marker whose key this paste did not make is taken out with no source.
 * Answers the places in the document's order.
 */
export function takeMarkers(tr: Transaction, source: (asset: unknown) => PastedSource | null): PastedPlace[] {
  const found: Array<{ pos: number; size: number; source: PastedSource; alt: string }> = [];
  tr.doc.descendants((node, pos) => {
    if (node.type.name !== "image") return true;
    if (PastedImages.isMarker(node.attrs.asset)) found.push({ pos, size: node.nodeSize, source: source(node.attrs.asset) ?? { kind: "none" }, alt: String(node.attrs.alt ?? "") });
    return false;
  });
  const places: PastedPlace[] = [];
  for (const marker of found.reverse()) {
    tr.delete(marker.pos, marker.pos + marker.size);
    const map = tr.steps[tr.steps.length - 1]!.getMap();
    for (const place of places) place.pos = map.map(place.pos, 1);
    places.push({ pos: map.map(marker.pos, -1), source: marker.source, alt: marker.alt });
  }
  return places.reverse();
}
