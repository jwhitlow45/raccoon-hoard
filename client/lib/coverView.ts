import { coverPosition, IMAGE_PHONE_PX, smallSize, type ImageSize } from "#shared/images.ts";
import type { ListCover, PageCover } from "#shared/pages.ts";
import { COVER_SHAPES, type CoverShape, type PageType } from "#shared/pageTypes.ts";
import { imageAddress, phoneSize } from "./imageAddress.ts";
import { layout } from "./theme.ts";

/*
 * How a page's cover draws (docs/design/m4b-covers.md, sections 1, 5.3 and
 * 8): the header's frame in its type's shape, with the three files in
 * `srcset`, and the avatars of every list, mention, field chip and preview
 * from the small file. Every frame draws the picture at cover scale,
 * centered on the cover's point through `coverPosition()`, so a frame of
 * fixed aspect needs no measuring and the header, the lists and **Move**'s
 * previews draw the same pixels. Every address carries the previewed
 * viewer while the tab previews, since an `<img>` sends no header of its
 * own (section 5.2).
 */

/** The window width from which a portrait stands beside the title and a banner is 4:1 (section 5.3). */
export const COVER_WIDE_FROM = 768;

/** A portrait's or a square's side in the header, under 768 px and from it. */
export const HEADER_SIDE_NARROW = 72;
export const HEADER_SIDE_WIDE = 112;

/** A banner's width to its height, under 768 px and from it. */
export const BANNER_ASPECT_NARROW = 3;
export const BANNER_ASPECT_WIDE = 4;

/** A Map's or a Handout's picture is at most this share of the window's height. */
export const WHOLE_MAX_VH = 70;

/** The avatars' sides, in CSS pixels (section 5.3). */
export const AVATAR = { list: 40, menu: 28, linkedFrom: 28, whoKnows: 32, trash: 32, preview: 48, tile: 64, moveList: 40 } as const;

/** A preview card's banner, width to height. */
export const PREVIEW_BANNER_ASPECT = 3;

/** Each shape's corners in the header: a circle, 8 px or none. */
const HEADER_CORNERS: Readonly<Record<CoverShape, string>> = { portrait: "50%", square: "8px", banner: "8px", whole: "8px" };

/** An avatar's corners: round for the three portrait types, 6 px for the rest. */
export function avatarCorners(type: PageType): string {
  return COVER_SHAPES[type] === "portrait" ? "50%" : "6px";
}

/** The header frame's corners for a type. */
export function headerCorners(type: PageType): string {
  return HEADER_CORNERS[COVER_SHAPES[type]];
}

/** `object-position` for a picture in a frame of `aspect`, width to height, centered on the cover's point and clamped at its edges. */
export function objectPosition(cover: Pick<ListCover, "width" | "height" | "x" | "y">, aspect: number): string {
  const p = coverPosition({ width: cover.width, height: cover.height }, aspect, { x: cover.x, y: cover.y });
  return `${round(p.x)}% ${round(p.y)}%`;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Whether an image has a phone file: the decoder writes one only for a picture larger than 1,024 px (docs/design/m4b-images.md, section 5.4). */
export function hasPhone(cover: Pick<ListCover, "width" | "height">): boolean {
  return Math.max(cover.width, cover.height) > IMAGE_PHONE_PX;
}

/** What a list's avatar draws: the small file, decorative, centered on the point in a square frame. */
export type AvatarImage = { src: string; alt: ""; objectPosition: string };

/** A list's, a mention's, a chip's or a preview's avatar (section 5.3): `alt=""`, since the page's name stands beside it. */
export function avatarImage(campaignId: string, cover: ListCover, preview: string | null): AvatarImage {
  return { src: imageAddress(campaignId, cover.id, "small", preview), alt: "", objectPosition: objectPosition(cover, 1) };
}

/** A preview card's banner across its top at 3:1, from the phone file, or the full one when the picture has none. */
export function previewBanner(campaignId: string, cover: ListCover, preview: string | null): AvatarImage {
  return { src: imageAddress(campaignId, cover.id, hasPhone(cover) ? "phone" : "full", preview), alt: "", objectPosition: objectPosition(cover, PREVIEW_BANNER_ASPECT) };
}

/** Whether a preview card shows a cover across its top, as a banner's, a Map's and a Handout's are, rather than at 48 px beside the title. */
export function previewAcross(type: PageType): boolean {
  const shape = COVER_SHAPES[type];
  return shape === "banner" || shape === "whole";
}

/** The header's frame for a shape at a window's width: a fixed side, a share of the column's width at an aspect, or the picture whole. */
export type HeaderFrame = { kind: "side"; side: number; aspect: 1 } | { kind: "across"; aspect: number } | { kind: "whole" };

export function headerFrame(type: PageType, wide: boolean): HeaderFrame {
  switch (COVER_SHAPES[type]) {
    case "portrait":
    case "square":
      return { kind: "side", side: wide ? HEADER_SIDE_WIDE : HEADER_SIDE_NARROW, aspect: 1 };
    case "banner":
      return { kind: "across", aspect: wide ? BANNER_ASPECT_WIDE : BANNER_ASPECT_NARROW };
    case "whole":
      return { kind: "whole" };
  }
}

/**
 * The page's column as `sizes` gives it, from the campaign's layout: the
 * whole window less its padding on a phone, less the index beside it from
 * 640 px, and less the properties panel beside it from 1,024 px, at most
 * the text's width. Each band's width times `widen`, the share a cover frame widens
 * the picture by. A hint for the browser's choice of file, never a size
 * drawn.
 */
function columnSizes(widen: number): string {
  const k = round(widen);
  return `(max-width: 639px) calc((100vw - 32px) * ${k}), (max-width: 1023px) calc((100vw - 328px) * ${k}), (max-width: ${layout.textWidth + 635}px) calc((100vw - 636px) * ${k}), ${Math.round(layout.textWidth * widen)}px`;
}

/** How much wider than its frame a picture draws at cover scale: 1 when it is no wider than the frame's aspect. */
export function widenOf(cover: Pick<ListCover, "width" | "height">, aspect: number): number {
  return Math.max(1, cover.width / cover.height / aspect);
}

/** The header's `<img>`: the three files in `srcset` by their widths, `sizes`, the description as `alt`, its size and its position. */
export type HeaderImage = { src: string; srcSet: string; sizes: string; alt: string; width: number; height: number; objectPosition: string | null };

/**
 * The header's `<img>` (section 5.3): its full file as `src`, the small,
 * phone and full files in `srcset` with their widths, and `sizes` the
 * width it draws at, its frame's widened by the crop, so a portrait on a
 * phone takes the small or the phone file. Its `alt` is the cover's
 * description, `""` when there is none, read as decorative. A Map's or a
 * Handout's picture is whole, with no position.
 */
export function headerImage(campaignId: string, cover: PageCover, type: PageType, wide: boolean, preview: string | null): HeaderImage {
  const full = imageAddress(campaignId, cover.id, "full", preview);
  // Each width once: a smaller file as wide as a larger one, as a thin picture's or a small one's is, would be a second
  // candidate of the same width, which srcset forbids, and the larger file serves it as well.
  const files: Array<{ size: ImageSize; width: number }> = [{ size: "small", width: smallSize(cover.width, cover.height).width }];
  if (cover.phone) files.push({ size: "phone", width: phoneSize(cover.width, cover.height).width });
  files.push({ size: "full", width: cover.width });
  const srcSet = files
    .filter((f, i) => files.slice(i + 1).every((larger) => larger.width !== f.width))
    .map((f) => `${f.size === "full" ? full : imageAddress(campaignId, cover.id, f.size, preview)} ${f.width}w`)
    .join(", ");
  const frame = headerFrame(type, wide);
  const sizes =
    frame.kind === "side"
      ? `(max-width: ${COVER_WIDE_FROM - 1}px) ${Math.round(HEADER_SIDE_NARROW * widenOf(cover, 1))}px, ${Math.round(HEADER_SIDE_WIDE * widenOf(cover, 1))}px`
      : frame.kind === "across"
        ? columnSizes(widenOf(cover, frame.aspect))
        : columnSizes(1);
  return { src: full, srcSet, sizes, alt: cover.description, width: cover.width, height: cover.height, objectPosition: frame.kind === "whole" ? null : objectPosition(cover, frame.aspect) };
}

/** **Move**'s preview of the header's frame: a banner's width, and a Map's or a Handout's widest and tallest, in CSS pixels. A portrait or a square is drawn at the header's own side. */
export const MOVE_PREVIEW = { across: 200, whole: 160 } as const;

/** `sizes` for **Move**'s preview of the header's frame: the width it draws at, widened by the crop as the header's own is. */
export function movePreviewSizes(cover: Pick<ListCover, "width" | "height">, type: PageType, wide: boolean): string {
  const frame = headerFrame(type, wide);
  const width = frame.kind === "side" ? frame.side * widenOf(cover, 1) : frame.kind === "across" ? MOVE_PREVIEW.across * widenOf(cover, frame.aspect) : MOVE_PREVIEW.whole;
  return `${Math.round(width)}px`;
}

/** The tallest **Move** draws the whole picture, in CSS pixels, and at most 45% of the window's height besides. */
export const MOVE_PICTURE_TALLEST = 360;

/**
 * `sizes` for **Move**'s whole picture: the width it draws at, its shape's
 * width at 360 px tall, within the sheet's content, the window less 32 px
 * under 1,024 px and the dialog's 598 px from it, as
 * client/components/CoverSheet.tsx lays them out. A short window draws it
 * smaller still, which this leaves out: a hint for the browser's choice of
 * file, never a size drawn.
 */
export function movePictureSizes(cover: Pick<ListCover, "width" | "height">): string {
  const natural = Math.max(1, Math.round((MOVE_PICTURE_TALLEST * cover.width) / cover.height));
  const wide = Math.min(598, natural);
  // Under 1,024 px the picture is as wide as the sheet until its own width at 360 px tall stops it.
  if (natural + 32 >= 1024) return `(max-width: 1023px) calc(100vw - 32px), ${wide}px`;
  const narrow = `(max-width: ${natural + 31}px) calc(100vw - 32px)`;
  return natural === wide ? `${narrow}, ${natural}px` : `${narrow}, (max-width: 1023px) ${natural}px, ${wide}px`;
}

/**
 * Where a press puts the cover's point in **Move**, as shares of the
 * picture's drawn box, before the sheet rounds them to its steps. A side
 * drawn under 1 px, as a 2,048 × 1 picture's height is, keeps its old
 * share, since no press can aim within it and every press would put the
 * point at an edge (COV2-OPUS-13).
 */
export function pressedPoint(box: { left: number; top: number; width: number; height: number }, press: { x: number; y: number }, old: { x: number; y: number }): { x: number; y: number } {
  return {
    x: box.width >= 1 ? (press.x - box.left) / box.width : old.x,
    y: box.height >= 1 ? (press.y - box.top) / box.height : old.y,
  };
}

/** The tiles of "Or use one from this page": each image of the body once, in the body's order, with its node's description. */
export function bodyPictures(body: unknown, images: ReadonlyArray<{ id: string; width: number; height: number; phone: boolean }>): Array<{ id: string; width: number; height: number; phone: boolean; alt: string }> {
  const facts = new Map(images.map((i) => [i.id, i]));
  const out: Array<{ id: string; width: number; height: number; phone: boolean; alt: string }> = [];
  const seen = new Set<string>();
  const walk = (node: unknown, depth: number): void => {
    if (depth > 32 || typeof node !== "object" || node === null) return;
    const n = node as { type?: unknown; attrs?: { asset?: unknown; alt?: unknown }; content?: unknown };
    if (n.type === "image" && typeof n.attrs?.asset === "string") {
      const fact = facts.get(n.attrs.asset);
      if (fact !== undefined && !seen.has(fact.id)) {
        seen.add(fact.id);
        out.push({ ...fact, alt: typeof n.attrs.alt === "string" ? n.attrs.alt : "" });
      }
    }
    if (Array.isArray(n.content)) for (const child of n.content) walk(child, depth + 1);
  };
  walk(body, 0);
  return out;
}

/**
 * Whether a frame of `aspect` shows the point off its center, as where the
 * picture stops at its edge first, by more than 1% of the frame on either
 * axis, so **Move** says why (Appendix A).
 */
export function offCenter(cover: Pick<ListCover, "width" | "height" | "x" | "y">, aspect: number): boolean {
  const shown = Math.min(cover.width, cover.height * aspect);
  const shownHeight = shown / aspect;
  const p = coverPosition({ width: cover.width, height: cover.height }, aspect, { x: cover.x, y: cover.y });
  const left = ((cover.width - shown) * p.x) / 100;
  const top = ((cover.height - shownHeight) * p.y) / 100;
  const dx = (cover.x * cover.width - left) / shown - 0.5;
  const dy = (cover.y * cover.height - top) / shownHeight - 0.5;
  return Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01;
}
