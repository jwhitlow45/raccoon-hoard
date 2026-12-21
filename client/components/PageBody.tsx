import "../body.css";
import type { PageImage } from "#shared/images.ts";
import type { LinkMap, PageSecret } from "#shared/pages.ts";
import { bodyElements, copyStored } from "./bodyElements.ts";
import { SecretHead } from "./SecretFrame.tsx";

/**
 * A page's body, read only, as the editor shows it (docs/design/m3-pages.md,
 * section 5.4, D-261202-35): before the editor's chunk arrives, and in its
 * place when it fails to load. `bodyElements()` draws each node and mark
 * as the editor's DOM holds it, and client/body.css, which loads with the
 * app rather than the editor, gives them the editor's look.
 */
export function PageBody({ body, links, images = [], secrets = [], campaignId }: { body: unknown; links?: LinkMap; images?: readonly PageImage[]; secrets?: readonly PageSecret[]; campaignId?: string }) {
  return (
    <div aria-label="Page text" role="region" className="hoard-body" onCopy={(event) => copyStored({ currentTarget: event.currentTarget, clipboardData: event.clipboardData, preventDefault: () => event.preventDefault() })}>
      {bodyElements(body, links !== undefined && campaignId !== undefined ? { links, campaignId, images, secrets, secretHead: (label) => <SecretHead label={label} /> } : null)}
    </div>
  );
}
