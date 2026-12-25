import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Page } from "#shared/pages.ts";
import type { NameShown, PageText } from "../lib/nameInText.ts";
import { layoutBox } from "../lib/scale.ts";
import { color, font, gap, leading, wholeLine } from "../lib/theme.ts";
import { TITLE_PART } from "../lib/trueValues.ts";
import { valueWords } from "../lib/valueWords.ts";
import { Button } from "./Button.tsx";
import { HeldRoom } from "./HeldRoom.tsx";
import { visuallyHidden } from "./Index.tsx";
import { guardDoubleTap } from "./doubleTap.ts";

/** The page's text, which its editor hands itself in to, or null outside a page. */
export const PageTextContext = createContext<PageText | null>(null);

const noSubscribe = () => () => undefined;
const noVersion = () => 0;

/**
 * Under an alias: that the text still says the real name, and in how many
 * places, with **Show**, which goes to the next one at each press
 * (docs/design/m4-audiences.md, section 5.10, D-261225-20). The words are
 * the DM's to change, so the app changes none. Nothing while no place says
 * it, nor once the whole party reads the real name. The line keeps the
 * room of the longest words it said as they get shorter and as the last
 * place goes, since the text it stands over is being written.
 */
export function NameInText({ page }: { page: Page }) {
  const text = useContext(PageTextContext);
  const version = useSyncExternalStore(text?.subscribe ?? noSubscribe, text?.version ?? noVersion);
  const open = page.values?.parts.find((p) => p.part === TITLE_PART)?.audience !== "party";
  const alias = page.values?.alias ?? "";
  const said = useMemo(() => (open ? (text?.said({ name: page.title, alias }) ?? null) : null), [text, version, page.title, alias, open]);
  const [longest, setLongest] = useState<string | null>(null);
  const [shown, setShown] = useState<NameShown | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => () => text?.clear(), [text]);
  const words = said === null || said.places === 0 ? null : valueWords.stillSays(said.says, page.title, said.places);
  if (words !== null && words.length > (longest?.length ?? 0)) setLongest(words);
  if (!open || longest === null) return null;
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: gap.within, width: "100%", minWidth: 0 }}>
      <div style={{ flex: "1 1 0", minWidth: 0 }}>
        <HeldRoom room={[longest, valueWords.saysNoMore(page.title)]} style={{ color: color.textMuted, fontSize: font.small, lineHeight: wholeLine(font.small, leading.body), overflowWrap: "anywhere" }}>
          {words ?? valueWords.saysNoMore(page.title)}
        </HeldRoom>
      </div>
      <Button
        ref={button}
        aria-label={valueWords.showInText(page.title)}
        style={words === null ? { visibility: "hidden" } : undefined}
        onClick={() => {
          const at = () => (button.current === null ? null : layoutBox(button.current.getBoundingClientRect()).top);
          const before = at();
          setShown(text?.next({ name: page.title, alias }) ?? null);
          // The text comes up under the finger as the page moves to the place.
          if (at() !== before) guardDoubleTap();
        }}
      >
        {valueWords.show}
      </Button>
      <span role="status" style={visuallyHidden}>
        {shown === null ? "" : valueWords.shownPlace(shown.place, shown.places, shown.around)}
      </span>
    </div>
  );
}
