import { IMAGE_PHONE_PX, IMAGE_PREVIEW_QUERY, type ImageSize, type PageImage } from "#shared/images.ts";
import { headerValue, previewOf } from "./preview.ts";
import { layout } from "./theme.ts";

/*
 * An image's address and its `<img>` attributes (docs/design/m4b-images.md,
 * sections 5.3 and 5.8), for the editor's image and the body drawn without
 * it. The page's `<img>` lists both files in `srcset` with their widths and
 * `sizes` gives the column's width, so a narrow screen of ordinary density
 * takes the phone file, and its size is set before its bytes come. While
 * the tab previews a Player or the party, every address carries the
 * preview's viewer, since an `<img>` sends no header of its own
 * (D-261208-117).
 */

/** The viewer a tab previews in this campaign, as the image route's `preview` query names it, or null. */
export function previewQuery(campaignId: string): string | null {
  const preview = previewOf(campaignId);
  return preview === null ? null : headerValue(preview.as);
}

/** An image's address in the app, its full, its phone or its small file, with the preview's viewer when there is one. */
export function imageAddress(campaignId: string, id: string, size: ImageSize, preview: string | null): string {
  const path = `/api/campaigns/${encodeURIComponent(campaignId)}/images/${encodeURIComponent(id)}/${size}`;
  return preview === null ? path : `${path}?${IMAGE_PREVIEW_QUERY}=${encodeURIComponent(preview)}`;
}

/** The phone file's size: the full file's fit inside 1,024 px, each side at least 1 px. */
export function phoneSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, IMAGE_PHONE_PX / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** The width a picture takes: the whole window on a phone, else at most the page's text's. */
export const IMAGE_COLUMN_SIZES = `(max-width: 800px) 100vw, ${layout.textWidth}px`;

/** What an `<img>` of an image holds beside its description. */
export type ImageAttributes = { src: string; srcSet?: string; sizes?: string; width?: number; height?: number };

/**
 * An image's `<img>` attributes: its full file as `src`, and with its
 * facts, its size and, when it has a phone file, both files in `srcset` by
 * their widths. An image whose facts the page does not have yet, as one
 * pasted by its ID before its save answers, shows its full file alone.
 */
export function imageAttributes(campaignId: string, id: string, facts: PageImage | null, preview: string | null): ImageAttributes {
  const src = imageAddress(campaignId, id, "full", preview);
  if (facts === null) return { src };
  const sized = { src, width: facts.width, height: facts.height };
  if (!facts.phone) return sized;
  return { ...sized, srcSet: `${imageAddress(campaignId, id, "phone", preview)} ${phoneSize(facts.width, facts.height).width}w, ${src} ${facts.width}w`, sizes: IMAGE_COLUMN_SIZES };
}
