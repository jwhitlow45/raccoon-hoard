import { useState, type RefObject } from "react";
import { signOutStepWords } from "../lib/pageWords.ts";
import { DOING } from "../lib/working.ts";
import { AskStep } from "./AskStep.tsx";
import { Button } from "./Button.tsx";
import { usePressGuard } from "./rowsInPlace.ts";

/**
 * The step **Sign out** shows first while this device keeps copies of
 * unsaved edits, which signing out deletes (docs/design/m3-pages.md,
 * section 5.6, Appendix G): "Changes to Mira Vell aren't saved yet.
 * Signing out deletes them from this device." with **Sign out anyway** and
 * **Stay**. Every **Sign out** shows it: the account menu's, a failed
 * sign-out's and the one a sign-up page offers a device already signed in.
 *
 * The pages it names can change while it asks, as another tab saves or
 * keeps one, so the presses of a finger on its way to the pages named
 * before don't count. With none left there is nothing to ask (`useAsks()`).
 */
export function SignOutStep({ titles, busy, opener, inside, onAnyway, onStay }: { titles: readonly string[]; busy: boolean; opener: RefObject<HTMLElement | null>; inside?: boolean; onAnyway: () => void; onStay: () => void }) {
  const words = signOutStepWords(titles);
  // As one row: a page more would stand at the end of them, where one that comes in stops no press.
  const guard = usePressGuard([words]);
  return (
    <div {...guard}>
      <AskStep
        question={words}
        opener={opener}
        inside={inside}
        leave="Stay"
        onLeave={onStay}
        act={
          <Button kind="remove" armed sign="log-out" onClick={onAnyway} aria-busy={busy || undefined} doing={DOING.signOut}>
            Sign out anyway
          </Button>
        }
      />
    </div>
  );
}

/** Whether a **Sign out** has its step open, which goes for good once no page is left to name, unless the sign-out it led to is out. */
export function useAsks(pages: number, busy: boolean): [asking: boolean, setAsking: (asking: boolean) => void] {
  const [asking, setAsking] = useState(false);
  if (asking && pages === 0 && !busy) setAsking(false);
  return [asking, setAsking];
}
