import { createElement, useState, type ReactNode } from "react";
import type { PageImage } from "#shared/images.ts";
import { imageAttributes } from "../lib/imageAddress.ts";
import { IMAGE_WORDS } from "../lib/imageWords.ts";

/**
 * An image of a body drawn without the editor (docs/design/m4b-images.md,
 * sections 5.3 and 8), as the editor's image draws it for a reader: the
 * picture sized from its facts, with both its files in `srcset`, and its
 * description as `alt`, or, when it cannot load, its description or
 * "Image" in a box that says it isn't available. Elements are made with
 * `createElement`, as bodyElements.ts makes its own, so the unit tests load
 * it without a JSX step.
 */
export function BodyImage({ campaignId, id, alt, facts, preview }: { campaignId: string; id: string; alt: string; facts: PageImage | null; preview: string | null }): ReactNode {
  const [failed, setFailed] = useState(false);
  const name = alt || IMAGE_WORDS.image;
  const inner = failed
    ? createElement("div", { className: "hoard-image-missing", role: "img", "aria-label": name }, createElement("span", { className: "hoard-image-missing-name" }, name), createElement("span", null, IMAGE_WORDS.unavailable))
    : createElement("img", { className: "hoard-image-picture", alt, ...imageAttributes(campaignId, id, facts, preview), loading: "lazy", decoding: "async", onError: () => setFailed(true) });
  return createElement("div", { className: "hoard-image", "data-hoard-image": id }, inner);
}
