import type { CSSProperties } from "react";
import type { StatusMark } from "#shared/pageTypes.ts";
import { markedNameWords } from "../lib/pageWords.ts";
import { space } from "../lib/theme.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { visuallyHidden } from "./Index.tsx";

/** Each Status mark's icon, here and beside the Status word in a page's header. */
export const MARK_ICONS: Record<StatusMark, IconName> = { dead: "skull", destroyed: "shield-off", missing: "circle-question-mark" };
const MARK_SIZE = 14;

/**
 * A page's name with its Status mark (docs/design/m3-pages.md, section
 * 5.8): Dead and Destroyed draw a line through it with the skull or the
 * broken shield, and Missing the question mark. A screen reader reads
 * "Mira Vell, dead", from words, never from the line or the icon. The
 * name ends in an ellipsis where its box is too narrow, unless `whole`,
 * which gives it more lines, breaking a word longer than one. There the
 * icon follows the last word, since beside the name it would take its room
 * from every line, and a small phone at 130% has none to spare
 * (D-261223-621).
 */
export function MarkedName({ title, mark, whole = false, style }: { title: string; mark: StatusMark | null; whole?: boolean; style?: CSSProperties }) {
  const crossed = mark === "dead" || mark === "destroyed" ? "line-through" : undefined;
  const heard = mark !== null && <span style={visuallyHidden}>{markedNameWords(title, mark)}</span>;
  const outer: CSSProperties = { display: "inline-flex", alignItems: "center", gap: space(1.5), minWidth: 0, maxWidth: "100%", ...style };
  if (whole && mark !== null)
    return (
      <span style={outer}>
        <span aria-hidden="true" data-words="" data-marked="" style={{ position: "relative", minWidth: 0, overflowWrap: "anywhere" }}>
          {/* A line may break before any picture, so the icon stands out of the line, over room that client/globals.css joins to the last word.
              Its height counts from the foot of the words' box, half a line under the middle of the last line's capitals. The top of a
              line is no measure, since the browser rounds how far its letters reach over their foot. */}
          <span style={{ paddingInlineEnd: space(1.5) + MARK_SIZE }}>
            <span style={{ textDecoration: crossed }}>{title}</span>
            <span data-ends-name="" style={{ position: "absolute", bottom: `calc((1lh - ${MARK_SIZE}px) / 2)`, display: "inline-flex", marginInlineStart: space(1.5) }}>
              <Icon name={MARK_ICONS[mark]} size={MARK_SIZE} />
            </span>
          </span>
        </span>
        {heard}
      </span>
    );
  return (
    <span style={outer}>
      <span aria-hidden={mark === null ? undefined : true} data-words="" style={{ minWidth: 0, ...(whole ? { overflowWrap: "anywhere" } : { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }), textDecoration: crossed }}>
        {title}
      </span>
      {mark !== null && <Icon name={MARK_ICONS[mark]} size={MARK_SIZE} />}
      {heard}
    </span>
  );
}
