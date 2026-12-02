import { useSyncExternalStore } from "react";
import { PAGE_TYPES } from "#shared/pageTypes.ts";
import type { LinkPreviews } from "../lib/linkPreview.ts";
import { LINK_WORDS, previewNamesWords } from "../lib/linkWords.ts";
import { markOf } from "../lib/pageWords.ts";
import { sectionOfType } from "../lib/sections.ts";
import { color, font, leading, radius, space, weight } from "../lib/theme.ts";
import { MarkedName } from "./MarkedName.tsx";

/** The card's widest, and how far it keeps from the link and the screen's edges. */
const CARD_MAX = 320;
const GAP = 8;

/**
 * A link's hover card (docs/design/m3-pages.md, sections 5.8 and 8,
 * Appendix G): the type, the title with its Status mark, Other names and
 * the first 280 characters of the body, or "Nothing written yet.", at most
 * 320 px wide, below the link when there is room, else above it, never
 * covering it. It takes no pointer, so the pointer leaving the link closes
 * it.
 */
export function LinkPreviewCard({ previews }: { previews: LinkPreviews }) {
  const state = useSyncExternalStore(previews.subscribe, previews.get);
  if (!state.open) return null;
  const width = Math.min(CARD_MAX, innerWidth - 2 * GAP);
  const left = Math.max(GAP, Math.min(state.rect.left, innerWidth - width - GAP));
  const below = innerHeight - state.rect.bottom > 200 || state.rect.top < 200;
  const answer = state.answer;
  return (
    <div
      role="tooltip"
      aria-live="polite"
      style={{
        position: "fixed",
        left,
        ...(below ? { top: state.rect.bottom + GAP } : { bottom: innerHeight - state.rect.top + GAP }),
        width,
        zIndex: 40,
        pointerEvents: "none",
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        gap: space(1.5),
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
          <span style={{ display: "flex", alignItems: "center", gap: space(1.5), color: color.textMuted, fontSize: font.small }}>
            <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 2, background: sectionOfType(answer.preview.type).mark }} />
            {PAGE_TYPES[answer.preview.type].label}
          </span>
          <MarkedName title={answer.preview.title} mark={markOf(answer.preview.type, answer.preview.status)} style={{ fontWeight: weight.bold }} />
          {answer.preview.otherNames.length > 0 && <span style={{ color: color.textMuted, fontSize: font.small, overflowWrap: "anywhere" }}>{previewNamesWords(answer.preview.otherNames)}</span>}
          <p style={{ margin: 0, fontSize: font.small, overflowWrap: "anywhere", color: answer.preview.excerpt === "" ? color.textMuted : color.text }}>{answer.preview.excerpt === "" ? LINK_WORDS.nothingWritten : answer.preview.excerpt}</p>
        </>
      )}
    </div>
  );
}
