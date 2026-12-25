import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Page } from "#shared/pages.ts";
import type { NameShown, PageText } from "../lib/nameInText.ts";
import { layoutBox } from "../lib/scale.ts";
import { color, gap, leading } from "../lib/theme.ts";
import { TITLE_PART } from "../lib/trueValues.ts";
import { valueWords } from "../lib/valueWords.ts";
import { watchSize } from "../lib/watchSize.ts";
import { Button } from "./Button.tsx";
import { HeldRoom } from "./HeldRoom.tsx";
import { visuallyHidden } from "./Index.tsx";
import { guardDoubleTap } from "./doubleTap.ts";

/** The page's text, which its editor hands itself in to, or null outside a page. */
export const PageTextContext = createContext<PageText | null>(null);

const noSubscribe = () => () => undefined;
const noVersion = () => 0;

const longer = (a: string, b: string) => (a.length > b.length ? a : b);

/** How wide the sentence is where its button and the place stand beside it, in px. With less left for it they stand under it, at the left edge. */
const SENTENCE = 260;

/**
 * Under an alias: that the text keeps the real name, and in how many
 * places, with **Show**, which rings them all and goes to the first, and
 * from then on **Show next** (docs/design/m4-audiences.md, section 5.10,
 * D-261225-20). The words are the DM's to change, so the app changes none.
 * Nothing while no place says it, nor once the whole party reads the real
 * name. "Place 2 of 3." stands on the button's line, in room held for it
 * from the start, so no press changes the sentence or moves the button
 * (WORDS-FABLE-15). Under the sentence it follows the button, and beside it
 * it comes before, so the button stands at the line's end with no gap after
 * it. The line keeps the room of the longest words it said, and keeps it
 * once no place is left, since the text it stands over is being written. It
 * says nothing then: an alias that holds the name, a secret hidden again
 * and a page renamed take the last place away as an edit of the text does,
 * so "no longer says" would often be untrue (WORDS-OPUS-1).
 */
export function NameInText({ page, under = 0 }: { page: Page; under?: number }) {
  const text = useContext(PageTextContext);
  const version = useSyncExternalStore(text?.subscribe ?? noSubscribe, text?.version ?? noVersion);
  const open = page.values?.parts.find((p) => p.part === TITLE_PART)?.audience !== "party";
  const alias = page.values?.alias ?? "";
  const said = useMemo(() => (open ? (text?.said({ name: page.title, alias }) ?? null) : null), [text, version, page.title, alias, open]);
  const [room, setRoom] = useState({ words: "", place: "" });
  const [went, setWent] = useState<NameShown | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const sentence = useRef<HTMLDivElement>(null);
  const act = useRef<HTMLDivElement>(null);
  const [beside, setBeside] = useState(false);
  // Another name or another alias has other places.
  useEffect(() => () => text?.clear(), [text, page.title, alias, open]);
  const words = said === null || said.places === 0 ? null : valueWords.textSays(said.says, page.title, said.places);
  // One place has no next.
  const several = said !== null && said.places > 1;
  const last = several ? valueWords.shownPlace(said.places, said.places) : "";
  if ((words ?? "").length > room.words.length || last.length > room.place.length) setRoom({ words: longer(words ?? "", room.words), place: longer(last, room.place) });
  const shown = open && room.words !== "";
  useLayoutEffect(() => {
    if (!shown) return;
    const box = (el: HTMLElement) => layoutBox(el.getBoundingClientRect());
    const look = () => setBeside(box(act.current!).top < box(sentence.current!).bottom);
    look();
    return watchSize(act.current!.parentElement!, look);
  }, [shown, room]);
  if (!shown) return null;
  const next = several && said.goesOn;
  // A screen reader hears a press alone, and not what the writing makes of it since.
  const heard = went !== null && said?.at === went.place && said.places === went.places ? went : null;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within, width: "100%", minWidth: 0, marginBottom: under }}>
      <div ref={sentence} style={{ flex: `1 1 ${SENTENCE}px`, minWidth: 0 }}>
        <HeldRoom room={[room.words]} style={{ color: color.textMuted, lineHeight: leading.body, overflowWrap: "anywhere" }}>
          {words}
        </HeldRoom>
      </div>
      <div ref={act} style={{ display: "flex", flexDirection: beside ? "row-reverse" : "row", alignItems: "center", gap: gap.within }}>
        <Button
          ref={button}
          aria-label={next ? valueWords.showNextInText(page.title) : valueWords.showInText(page.title)}
          widest={valueWords.showNext}
          style={words === null ? { visibility: "hidden" } : undefined}
          onClick={() => {
            const at = () => (button.current === null ? null : layoutBox(button.current.getBoundingClientRect()).top);
            const before = at();
            setWent(text?.next({ name: page.title, alias }) ?? null);
            // The text comes up under the finger as the page moves to the place.
            if (at() !== before) guardDoubleTap();
          }}
        >
          {next ? valueWords.showNext : valueWords.show}
        </Button>
        {room.place !== "" && (
          <HeldRoom room={[room.place]} style={{ color: color.textMuted, lineHeight: leading.body, fontVariantNumeric: "tabular-nums" }}>
            {several && said.at !== null && valueWords.shownPlace(said.at, said.places)}
          </HeldRoom>
        )}
      </div>
      <span role="status" style={visuallyHidden}>
        {heard === null ? "" : valueWords.heardPlace(heard.place, heard.places, heard.around)}
      </span>
    </div>
  );
}
