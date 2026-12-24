import type { CSSProperties } from "react";
import type { StatusMark } from "#shared/pageTypes.ts";
import { markedNameWords } from "../lib/pageWords.ts";
import { space } from "../lib/theme.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { visuallyHidden } from "./Index.tsx";

/** Each Status mark's icon, here and beside the Status word in a page's header. */
export const MARK_ICONS: Record<StatusMark, IconName> = { dead: "skull", destroyed: "shield-off", missing: "circle-question-mark" };

/**
 * A page's name with its Status mark (docs/design/m3-pages.md, section
 * 5.8): Dead and Destroyed draw a line through it with the skull or the
 * broken shield, and Missing the question mark. A screen reader reads
 * "Mira Vell, dead", from words, never from the line or the icon. The
 * name ends in an ellipsis where its box is too narrow, unless `whole`,
 * which gives it more lines, breaking a word longer than one.
 */
export function MarkedName({ title, mark, whole = false, style }: { title: string; mark: StatusMark | null; whole?: boolean; style?: CSSProperties }) {
  const cut: CSSProperties = whole ? { overflowWrap: "anywhere" } : { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: space(1.5), minWidth: 0, maxWidth: "100%", ...style }}>
      <span aria-hidden={mark === null ? undefined : true} data-words="" style={{ minWidth: 0, ...cut, textDecoration: mark === "dead" || mark === "destroyed" ? "line-through" : undefined }}>
        {title}
      </span>
      {mark !== null && (
        <>
          <Icon name={MARK_ICONS[mark]} size={14} />
          <span style={visuallyHidden}>{markedNameWords(title, mark)}</span>
        </>
      )}
    </span>
  );
}
