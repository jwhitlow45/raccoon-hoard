import { useState } from "react";
import type { CopyListing } from "../lib/device.ts";
import { useUnsavedPages } from "../lib/keptTyped.ts";
import { useLocation } from "../lib/navigation.ts";
import { notSavedWords } from "../lib/pageWords.ts";
import { color, font, space, touch, weight } from "../lib/theme.ts";
import { Link } from "./Link.tsx";
import { OpenArrow } from "./OpenButton.tsx";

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
    <div role="status" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: space(2), padding: `${space(1)}px ${narrow ? space(3) : space(6)}px`, borderBottom: `1px solid ${color.border}`, background: color.surface, fontSize: font.small, fontWeight: weight.strong }}>
      {waiting.length === 1 && first !== undefined ? (
        <Link href={pathOf(first)} style={lineLink}>
          {words}
        </Link>
      ) : (
        <>
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} style={{ ...lineLink, gap: space(1), textDecoration: "none", cursor: "pointer", border: 0, background: "transparent", padding: 0, font: "inherit" }}>
            {words}
            <OpenArrow open={open} on="their" />
          </button>
          {open && (
            <ul style={{ flexBasis: "100%", listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" }}>
              {waiting.map((copy) => (
                <li key={copy.page} style={{ minWidth: 0 }}>
                  <Link href={pathOf(copy)} style={{ ...lineLink, display: "flex", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {copy.title}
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

const lineLink = { display: "inline-flex", alignItems: "center", minHeight: touch, color: color.dangerText, textDecoration: "underline" } as const;
