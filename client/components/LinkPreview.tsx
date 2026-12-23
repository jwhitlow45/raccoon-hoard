import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ListCover } from "#shared/pages.ts";
import { PAGE_TYPES } from "#shared/pageTypes.ts";
import { AVATAR, PREVIEW_BANNER_ASPECT, previewAcross, previewBanner } from "../lib/coverView.ts";
import { previewQuery } from "../lib/imageAddress.ts";
import type { LinkPreviews } from "../lib/linkPreview.ts";
import { LINK_WORDS, previewNamesWords } from "../lib/linkWords.ts";
import { markOf } from "../lib/pageWords.ts";
import { layoutEdges, layoutView } from "../lib/scale.ts";
import { sectionOfType } from "../lib/sections.ts";
import { color, font, gap, leading, radius, space, weight } from "../lib/theme.ts";
import { CoverAvatar } from "./coverAvatar.ts";
import { MarkedName } from "./MarkedName.tsx";

/** A banner's, a Map's or a Handout's cover across the card's top at 3:1, gone when its picture cannot load. */
function PreviewBanner({ campaignId, cover }: { campaignId: string; cover: ListCover }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (failed === cover.id) return null;
  const img = previewBanner(campaignId, cover, previewQuery(campaignId));
  return (
    <img
      src={img.src}
      alt=""
      data-cover={cover.id}
      decoding="async"
      onError={() => setFailed(cover.id)}
      style={{ display: "block", flex: "0 0 auto", width: "100%", aspectRatio: String(PREVIEW_BANNER_ASPECT), objectFit: "cover", objectPosition: img.objectPosition, borderRadius: radius.sm, background: color.surface }}
    />
  );
}

/** The card's widest, and how far it keeps from the link and the screen's edges. */
const CARD_MAX = 320;
const GAP = 8;

/**
 * A link's hover card (docs/design/m3-pages.md, sections 5.8 and 8,
 * Appendix G): the type, the title with its Status mark, Other names and
 * the first 280 characters of the body, or "Nothing written yet.", at most
 * 320 px wide, below the link when it fits there, else above it when it
 * fits there, else on the side with more room and cut to it, never
 * covering the link or leaving the window. Its height is measured as it
 * draws, before the browser paints it, since a cover makes it taller. It
 * takes no pointer, so the pointer leaving the link closes it. The page's
 * cover shows across the card's top at 3:1 from the phone file for a
 * banner's type, a Map and a Handout, and at 48 px beside the title from
 * the small file for a portrait or a square (docs/design/m4b-covers.md,
 * section 5.3).
 */
export function LinkPreviewCard({ previews, campaignId }: { previews: LinkPreviews; campaignId: string }) {
  const state = useSyncExternalStore(previews.subscribe, previews.get);
  const card = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const el = card.current;
    // The content's whole height with the card's border, even while the card is cut to its room.
    if (el !== null) setHeight(el.scrollHeight + el.offsetHeight - el.clientHeight);
  }, [state]);
  if (!state.open) return null;
  const link = layoutEdges(state.rect);
  const view = layoutView();
  const width = Math.min(CARD_MAX, view.width - 2 * GAP);
  const left = Math.max(GAP, Math.min(link.left, view.width - width - GAP));
  const room = { below: view.height - link.bottom - 2 * GAP, above: link.top - 2 * GAP };
  const below = height <= room.below || (height > room.above && room.below >= room.above);
  const answer = state.answer;
  return (
    <div
      ref={card}
      role="tooltip"
      aria-live="polite"
      style={{
        position: "fixed",
        left,
        ...(below ? { top: link.bottom + GAP } : { bottom: view.height - link.top + GAP }),
        width,
        maxHeight: Math.max(0, below ? room.below : room.above),
        overflow: "hidden",
        zIndex: 40,
        pointerEvents: "none",
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        gap: gap.within,
        padding: space(3),
        borderRadius: radius.md,
        border: `1px solid ${color.border}`,
        background: color.surfaceRaised,
        boxShadow: "0 8px 24px rgb(0 0 0 / 0.4)",
        color: color.text,
        lineHeight: leading.body,
      }}
    >
      {answer.kind === "loading" && <p style={{ margin: 0, color: color.textMuted, fontSize: font.small }}>…</p>}
      {answer.kind === "failed" && <p style={{ margin: 0, color: color.textMuted, fontSize: font.small }}>{LINK_WORDS.previewFailed}</p>}
      {answer.kind === "ready" && (
        <>
          {answer.preview.cover !== null && previewAcross(answer.preview.type) && <PreviewBanner campaignId={campaignId} cover={answer.preview.cover} />}
          <span style={{ display: "flex", alignItems: "center", gap: space(1.5), color: color.textMuted, fontSize: font.small }}>
            <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 2, background: sectionOfType(answer.preview.type).mark }} />
            {PAGE_TYPES[answer.preview.type].label}
          </span>
          {answer.preview.cover !== null && !previewAcross(answer.preview.type) ? (
            <span style={{ display: "flex", alignItems: "center", gap: space(2), minWidth: 0 }}>
              <CoverAvatar campaignId={campaignId} type={answer.preview.type} cover={answer.preview.cover} size={AVATAR.preview} slot={false} />
              <MarkedName title={answer.preview.title} mark={markOf(answer.preview.type, answer.preview.status)} style={{ fontWeight: weight.bold }} />
            </span>
          ) : (
            <MarkedName title={answer.preview.title} mark={markOf(answer.preview.type, answer.preview.status)} style={{ fontWeight: weight.bold }} />
          )}
          {answer.preview.otherNames.length > 0 && <span style={{ color: color.textMuted, fontSize: font.small, overflowWrap: "anywhere" }}>{previewNamesWords(answer.preview.otherNames)}</span>}
          <p style={{ margin: 0, fontSize: font.small, overflowWrap: "anywhere", color: answer.preview.excerpt === "" ? color.textMuted : color.text }}>{answer.preview.excerpt === "" ? LINK_WORDS.nothingWritten : answer.preview.excerpt}</p>
        </>
      )}
    </div>
  );
}
