import { useEffect, useState, type CSSProperties } from "react";
import type { LinkedFromAnswer } from "#shared/pages.ts";
import { PAGE_TYPES } from "#shared/pageTypes.ts";
import { AVATAR } from "../lib/coverView.ts";
import type { LinkCalls } from "../lib/linkCalls.ts";
import { LinkedFromReads, sentenceParts, sourcesOf } from "../lib/linkedFrom.ts";
import { LINK_WORDS, linkedFromEmptyWords, linkedFromHeading, morePagesWords } from "../lib/linkWords.ts";
import { markOf } from "../lib/pageWords.ts";
import { pagePath } from "../lib/router.ts";
import { color, font, leading, space, touch, weight } from "../lib/theme.ts";
import { CoverAvatar } from "./coverAvatar.ts";
import { Link } from "./Link.tsx";
import { MarkedName } from "./MarkedName.tsx";

/**
 * **Linked from** (docs/design/m3-pages.md, section 5.8, Appendix G): each
 * readable page outside the trash that links here, by title, with its type
 * and Status marks and the sentence of each link, the link's words in bold,
 * at most 3 sentences a page and 500 pages, then "and 40 more pages". It
 * reads again when the page opens and when the tab is shown again. Empty,
 * it says how to link the page only when `writesPages`.
 */
export function LinkedFrom({ pageId, calls, heading, writesPages }: { pageId: string; calls: LinkCalls; heading: (words: string) => void; writesPages: boolean }) {
  const [answer, setAnswer] = useState<LinkedFromAnswer | "loading" | "failed">("loading");
  useEffect(() => {
    const reads = new LinkedFromReads(
      () => calls.linkedFrom(pageId),
      (next) => setAnswer(next),
      () => setAnswer((now) => (now === "loading" ? "failed" : now)),
    );
    reads.ask();
    const again = () => {
      if (document.visibilityState === "visible") reads.ask();
    };
    document.addEventListener("visibilitychange", again);
    return () => {
      reads.end();
      document.removeEventListener("visibilitychange", again);
    };
  }, [pageId, calls]);

  const sources = typeof answer === "string" ? null : sourcesOf(answer);
  const total = sources === null || typeof answer === "string" ? null : sources.length + answer.more;
  useEffect(() => heading(linkedFromHeading(total)), [total]);

  if (answer === "loading") return <p style={muted}>{LINK_WORDS.linkedFromLoading}</p>;
  if (answer === "failed") return <p style={muted}>{LINK_WORDS.linkedFromFailed}</p>;
  if (sources === null || sources.length === 0) return <p style={muted}>{linkedFromEmptyWords(writesPages)}</p>;
  return (
    <>
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: space(3), width: "100%", minWidth: 0 }}>
        {sources.map((source) => (
          <li key={source.pageId} style={{ display: "flex", flexDirection: "column", gap: space(1), minWidth: 0 }}>
            <span style={{ display: "flex", alignItems: "center", gap: space(2), minWidth: 0 }}>
              {/* The page's cover, or its type's mark in the cover's slot, inside the link, so a short name still makes a whole target (docs/design/m4b-covers.md, section 5.3). */}
              <Link href={pagePath(calls.campaignId, source.pageId)} style={{ minWidth: 0, minHeight: touch, display: "flex", alignItems: "center", gap: space(2), color: color.link, fontWeight: weight.strong }}>
                <CoverAvatar campaignId={calls.campaignId} type={source.row.type} cover={source.row.cover} size={AVATAR.linkedFrom} />
                <MarkedName title={source.title} mark={markOf(source.row.type, source.row.status)} />
              </Link>
              <span style={{ flex: "0 0 auto", color: color.textMuted, fontSize: font.small }}>{PAGE_TYPES[source.row.type].label}</span>
            </span>
            {source.sentences.map((row, i) => {
              const { before, words, after } = sentenceParts(row);
              return (
                <p key={i} style={{ margin: 0, color: color.textMuted, fontSize: font.small, lineHeight: leading.body, overflowWrap: "anywhere" }}>
                  {before}
                  <strong style={{ color: color.text, fontWeight: weight.bold }}>{words}</strong>
                  {after}
                </p>
              );
            })}
          </li>
        ))}
      </ul>
      {typeof answer !== "string" && answer.more > 0 && <p style={muted}>{morePagesWords(answer.more)}</p>}
    </>
  );
}

const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body };
