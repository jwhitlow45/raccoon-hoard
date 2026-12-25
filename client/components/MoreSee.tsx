import { useContext, useLayoutEffect, useState, type RefObject } from "react";
import type { AudienceIds, Page, RevealItem } from "#shared/pages.ts";
import { idsOf } from "../lib/audienceIds.ts";
import { withoutMore } from "../lib/moreSee.ts";
import { askedOf, ASKS_WORDS, asksWords, saveWords } from "../lib/moreSeeWords.ts";
import type { Asks } from "../lib/pageState.ts";
import { AskStep } from "./AskStep.tsx";
import { Button } from "./Button.tsx";
import { RevealingContext, useItemRefused } from "./Reveals.tsx";
import { ChangeRefused } from "./Sharing.tsx";
import { guardPage, usePressGuard } from "./rowsInPlace.ts";

/**
 * The question under a value or the title whose text would go over
 * something its DM has not seen (docs/design/m4-audiences.md, D-261225-15,
 * D-261225-21): more people see it than the screen its typing began on
 * showed, or another DM wrote another meanwhile (`asks`). Nothing of it is
 * saved until the DM says so. **Save for the party too** or **Save my
 * change** saves it for everyone who sees it now, **Hide it and save** first hides
 * the stored value from those it names, and **Discard** drops the text and
 * shows the stored value again.
 *
 * It comes by itself, as the field is left, at the title's pause or with a
 * refusal, so the focus stays where the person has it and no press counts
 * for a moment, on it or on what it moved. A screen reader hears it.
 */
export function MoreSeeStep({ item, asks, page, opener, questionId, says = false, save, drop }: {
  item: Extract<RevealItem, { kind: "title" | "field" }>;
  asks: Asks;
  page: Page;
  opener: RefObject<HTMLElement | null>;
  questionId: string;
  /** Whether nothing beside it says why hiding the value was refused. */
  says?: boolean;
  /** Saves the text for `saw`, over the value the question showed. */
  save: (saw: AudienceIds, over: string) => void;
  drop: () => void;
}) {
  const reveals = useContext(RevealingContext)?.reveals ?? null;
  const refused = useItemRefused(item);
  const [hiding, setHiding] = useState(false);
  const words = asksWords(item, asks, page);
  const guard = usePressGuard([words, askedOf(asks)]);
  useLayoutEffect(guardPage, []);
  const hide = async () => {
    if (hiding || reveals === null) return;
    setHiding(true);
    const left = await reveals.change(item, withoutMore(asks.saw, asks.now), asks.now);
    // The text goes by itself once the value is hidden, but for one that another DM's newer value still holds back.
    if (left !== null) save(left, asks.stored);
    setHiding(false);
  };
  return (
    <div {...guard} style={{ width: "100%" }}>
      <AskStep
        question={<span role="status">{words}</span>}
        questionId={questionId}
        opener={opener}
        takesFocus={false}
        discard={ASKS_WORDS.discard}
        onLeave={drop}
        act={
          <>
            <Button kind="main" sign={asks.more === null ? undefined : "eye"} onClick={() => !hiding && save(idsOf(asks.now), asks.stored)}>
              {saveWords(asks.more)}
            </Button>
            {asks.more !== null && (
              <Button kind="act" aria-busy={hiding || undefined} onClick={() => void hide()}>
                {ASKS_WORDS.hide}
              </Button>
            )}
          </>
        }
      >
        {says && refused !== null && <ChangeRefused>{refused}</ChangeRefused>}
      </AskStep>
    </div>
  );
}
