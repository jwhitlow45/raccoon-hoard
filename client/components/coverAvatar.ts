import { createElement, useState, type CSSProperties, type ReactNode } from "react";
import type { ListCover } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { avatarCorners, avatarImage, objectPosition } from "../lib/coverView.ts";
import { previewQuery } from "../lib/imageAddress.ts";
import { sectionOfType } from "../lib/sections.ts";
import { color } from "../lib/theme.ts";

/*
 * A page's cover as lists draw it (docs/design/m4b-covers.md, section 5.3,
 * D-261211-111): the small file alone, lazily, in a square frame, round
 * for the three portrait types and with 6 px corners for the rest,
 * centered on the cover's point through `coverPosition()`, with `alt=""`,
 * since the page's name stands beside it. A list row keeps the avatar's
 * slot, holding the type's mark where the page has no cover or its
 * picture cannot load, so the names line up. Elements are made with
 * `createElement`, as bodyElements.ts makes its own, so the unit tests
 * load this without a JSX step.
 */

/** The type's mark, its colored square, as the index draws it, centered in a slot of the avatar's size, or alone in a list without covers, whose slot is the mark's own. */
function markSlot(type: PageType, size: number, style: CSSProperties): ReactNode {
  return createElement("span", { "aria-hidden": true, "data-cover-slot": "", style: { ...style, borderRadius: 0 } }, createElement("span", { style: { width: Math.min(8, size), height: Math.min(8, size), borderRadius: 2, background: sectionOfType(type).mark } }));
}

/**
 * A list's avatar, `size` px square. With no cover, or one whose picture
 * cannot load, the slot holds the type's mark, unless `slot` is false,
 * when nothing draws.
 */
export function CoverAvatar({ campaignId, type, cover, size, slot = true }: { campaignId: string; type: PageType; cover: ListCover | null; size: number; slot?: boolean }): ReactNode {
  const [failed, setFailed] = useState<string | null>(null);
  const frame: CSSProperties = { flex: "0 0 auto", boxSizing: "border-box", width: size, height: size, borderRadius: avatarCorners(type), overflow: "hidden", display: "inline-flex", alignItems: "center", justifyContent: "center" };
  if (cover === null || failed === cover.id) return slot ? markSlot(type, size, frame) : null;
  const img = avatarImage(campaignId, cover, previewQuery(campaignId));
  return createElement("img", {
    src: img.src,
    alt: img.alt,
    width: size,
    height: size,
    loading: "lazy",
    decoding: "async",
    "data-cover": cover.id,
    onError: () => setFailed(cover.id),
    style: { ...frame, display: "block", objectFit: "cover", objectPosition: img.objectPosition, background: color.surfaceRaised },
  });
}

/** A mention's and a field chip's avatar, by its class, which the browser tests find it by. */
export const MENTION_COVER_CLASS = "hoard-mention-cover";

/**
 * The inline style of a mention's avatar: 1.25em square before the name,
 * inside the line's own height, so the line keeps its height, with its
 * corners by type and its position. Every key is a property of the DOM's
 * style, so the editor's view sets the same.
 */
export function mentionCoverStyle(cover: ListCover, type: PageType) {
  return { width: "1.25em", height: "1.25em", flex: "0 0 auto", objectFit: "cover", objectPosition: objectPosition(cover, 1), borderRadius: avatarCorners(type), verticalAlign: "-0.25em" } as const;
}

/**
 * A mention's or a pages field chip's avatar, before the name, or nothing
 * when the page has no cover or its picture cannot load. The editor's
 * view of a mention builds the same element (client/editor/pageLinks.ts).
 */
export function MentionCover({ campaignId, type, cover, style }: { campaignId: string; type: PageType; cover: ListCover; style?: CSSProperties }): ReactNode {
  const [failed, setFailed] = useState<string | null>(null);
  if (failed === cover.id) return null;
  return createElement("img", {
    className: MENTION_COVER_CLASS,
    src: avatarImage(campaignId, cover, previewQuery(campaignId)).src,
    alt: "",
    loading: "lazy",
    decoding: "async",
    "data-cover": cover.id,
    onError: () => setFailed(cover.id),
    style: { ...mentionCoverStyle(cover, type), ...style },
  });
}
