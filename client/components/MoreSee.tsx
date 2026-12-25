import { useContext, useLayoutEffect, useState, type RefObject } from "react";
import type { AudienceIds, PageAudience, RevealItem } from "#shared/pages.ts";
import { idsOf } from "../lib/audienceIds.ts";
import { MORE_SEE_WORDS, moreSeeWords, withoutMore } from "../lib/moreSee.ts";
import { AskStep } from "./AskStep.tsx";
import { Button } from "./Button.tsx";
import { RevealingContext, useItemRefused } from "./Reveals.tsx";
import { ChangeRefused } from "./Sharing.tsx";
import { guardPage, usePressGuard } from "./rowsInPlace.ts";

/**
 * The question under a value or the title that a DM typed while another
 * one shared it (docs/design/m4-audiences.md, D-261225-15): `more` see it
 * `now` whom the screen its typing began on, `saw`, did not show, and
 * nothing of it is saved until the DM says so. **Save for them too** saves
 * it for everyone who sees it now, **Hide it from them** hides the stored
 * value from those it names, after which nobody has to be asked and the
 * field saves by itself, and **Cancel** shows the stored one again.
 *
 * It comes by itself, as the field is left, at the title's pause or with a
 * refusal, so the focus stays where the person has it and no press counts
 * for a moment, on it or on what it moved. A screen reader hears it.
 */
export function MoreSeeStep({ item, saw, now, more, page, opener, questionId, says = false, save, drop }: {
  item: Extract<RevealItem, { kind: "title" | "field" }>;
  saw: AudienceIds;
  now: PageAudience;
  more: PageAudience;
  /** Who sees the page the value is on. */
  page: PageAudience;
  opener: RefObject<HTMLElement | null>;
  questionId: string;
  /** Whether nothing beside it says why hiding the value was refused. */
  says?: boolean;
  save: (saw: AudienceIds) => void;
  drop: () => void;
}) {
  const reveals = useContext(RevealingContext)?.reveals ?? null;
  const refused = useItemRefused(item);
  const [hiding, setHiding] = useState(false);
  const words = moreSeeWords(more, page);
  const guard = usePressGuard([words]);
  useLayoutEffect(guardPage, []);
  const hide = async () => {
    if (hiding || reveals === null) return;
    setHiding(true);
    await reveals.change(item, withoutMore(saw, now), now);
    setHiding(false);
  };
  return (
    <div {...guard} style={{ width: "100%" }}>
      <AskStep
        question={<span role="status">{words}</span>}
        questionId={questionId}
        opener={opener}
        takesFocus={false}
        leave={MORE_SEE_WORDS.cancel}
        onLeave={drop}
        act={
          <>
            <Button kind="main" onClick={() => !hiding && save(idsOf(now))}>
              {MORE_SEE_WORDS.save}
            </Button>
            <Button kind="act" aria-busy={hiding || undefined} onClick={() => void hide()}>
              {MORE_SEE_WORDS.hide}
            </Button>
          </>
        }
      >
        {says && refused !== null && <ChangeRefused>{refused}</ChangeRefused>}
      </AskStep>
    </div>
  );
}
