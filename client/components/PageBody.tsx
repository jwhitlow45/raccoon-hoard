import "../body.css";
import type { PageImage } from "#shared/images.ts";
import type { LinkMap } from "#shared/pages.ts";
import { bodyElements } from "./bodyElements.ts";

/**
 * A page's body, read only, as the editor shows it (docs/design/m3-pages.md,
 * section 5.4, D-261202-35): before the editor's chunk arrives, and in its
 * place when it fails to load. `bodyElements()` draws each node and mark
 * as the editor's DOM holds it, and client/body.css, which loads with the
 * app rather than the editor, gives them the editor's look.
 */
export function PageBody({ body, links, images = [], campaignId }: { body: unknown; links?: LinkMap; images?: readonly PageImage[]; campaignId?: string }) {
  return (
    <div aria-label="Page text" role="region" className="hoard-body">
      {bodyElements(body, links !== undefined && campaignId !== undefined ? { links, campaignId, images } : null)}
    </div>
  );
}
