import { useState } from "react";
import type { CopyListing } from "../lib/device.ts";
import { useUnsavedPages } from "../lib/keptTyped.ts";
import { SIGN } from "../lib/kinds.ts";
import { useLocation } from "../lib/navigation.ts";
import { notSavedWords } from "../lib/pageWords.ts";
import { color, space, weight } from "../lib/theme.ts";
import { linkTarget } from "./Form.tsx";
import { Icon } from "./Icon.tsx";
import { Link } from "./Link.tsx";
import { OpenButton } from "./OpenButton.tsx";
import { Words } from "./Words.tsx";

/**
 * The header's "1 page not saved" (docs/design/m3-pages.md, section 5.6,
 * Appendix G): the pages whose copies on this device met a conflict or a
 * refusal when they were sent, keep a field value apart, or hold a text
 * whose page asks about it, and those this tab alone holds such a text of
 * (client/lib/keptTyped.ts), each linking to its page, where the person
 * chooses. A copy that only waits for the connection is not listed: it goes
 * by itself. Nor is the text of the page on screen, whose question stands
 * under its field.
 */
export function UnsavedPages({ account, narrow }: { account: string; narrow: boolean }) {
  const { pathname } = useLocation();
  const waiting = useUnsavedPages(account).filter((copy) => stopped(copy) || (copy.asks && pathname !== pathOf(copy)));
  const [open, setOpen] = useState(false);
  if (waiting.length === 0) return null;
  const words = notSavedWords(waiting.length);
  const first = waiting[0];
  return (
    <div role="status" style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", padding: `${space(1)}px ${narrow ? space(3) : space(6)}px`, borderBottom: `1px solid ${color.border}`, background: color.surface }}>
      {waiting.length === 1 && first !== undefined ? (
        <div style={{ display: "flex", alignItems: "center", gap: space(2) }}>
          <Icon name={WAITS} size={SIGN} />
          <Link href={pathOf(first)} style={{ ...linkTarget, fontWeight: weight.strong }}>
            {words}
          </Link>
        </div>
      ) : (
        <>
          <OpenButton words sign={WAITS} open={open} onClick={() => setOpen(!open)}>
            {words}
          </OpenButton>
          {open && (
            // From the edge of the words over them, past their sign.
            <ul style={{ listStyle: "none", margin: 0, paddingBlock: 0, paddingInline: `${SIGN + space(2)}px 0`, boxSizing: "border-box", maxWidth: "100%", display: "flex", flexDirection: "column" }}>
              {waiting.map((copy) => (
                <li key={copy.page} style={{ minWidth: 0 }}>
                  <Link href={pathOf(copy)} style={{ ...linkTarget, maxWidth: "100%" }}>
                    <Words style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{copy.title}</Words>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

/** A copy that stopped and waits on the person, rather than on the connection. */
function stopped(copy: CopyListing): boolean {
  return copy.stuck !== null || copy.kept > 0;
}

function pathOf(copy: CopyListing): string {
  return `/c/${copy.campaign}/pages/${copy.page}`;
}

/** The line's sign, in the color of plain words. Red would say that something is taken away, and amber and blue are audiences'. */
const WAITS = "triangle-alert";
