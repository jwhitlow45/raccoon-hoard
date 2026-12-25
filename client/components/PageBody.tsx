import "../body.css";
import type { PageImage } from "#shared/images.ts";
import type { LinkMap, PageSecret } from "#shared/pages.ts";
import { bodyElements } from "./bodyElements.ts";
import { useDmCount } from "./dmCount.ts";
import { SecretHead } from "./SecretFrame.tsx";

/**
 * A page's body, read only, as the editor shows it (docs/design/m3-pages.md,
 * section 5.4, D-261202-35): before the editor's chunk arrives, and in its
 * place when it fails to load. `bodyElements()` draws each node and mark
 * as the editor's DOM holds it, and client/body.css, which loads with the
 * app rather than the editor, gives them the editor's look. A copy or a
 * drag of it goes through the document's listeners (`copyStored()` and
 * `dragStored()`), which see a selection that starts outside it too. A
 * writer's page passes its stored labels, and each mention takes its
 * stored text from them first, as the editor's view of it does. `reads`
 * says that nobody can write here, so a checklist draws as text.
 */
export function PageBody({ body, links, images = [], secrets = [], labels, campaignId, reads = false }: { body: unknown; links?: LinkMap; images?: readonly PageImage[]; secrets?: readonly PageSecret[]; labels?: Readonly<Record<string, string>>; campaignId?: string; reads?: boolean }) {
  const dmCount = useDmCount();
  return (
    <div aria-label="Page text" role="region" className="hoard-body" data-reads={reads ? "" : undefined}>
      {bodyElements(body, links !== undefined && campaignId !== undefined ? { links, campaignId, images, secrets, labels, dmCount, secretHead: (label) => <SecretHead label={label} /> } : null)}
    </div>
  );
}
