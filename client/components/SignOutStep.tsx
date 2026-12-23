import type { RefObject } from "react";
import { signOutStepWords } from "../lib/pageWords.ts";
import { DOING } from "../lib/working.ts";
import { AskStep } from "./AskStep.tsx";
import { Button } from "./Button.tsx";

/**
 * The step **Sign out** shows first while this device keeps copies of
 * unsaved edits, which signing out deletes (docs/design/m3-pages.md,
 * section 5.6, Appendix G): "Changes to Mira Vell aren't saved yet.
 * Signing out deletes them from this device." with **Sign out anyway** and
 * **Stay**. Every **Sign out** shows it: the account menu's, a failed
 * sign-out's and the one a sign-up page offers a device already signed in.
 */
export function SignOutStep({ titles, busy, opener, inside, onAnyway, onStay }: { titles: readonly string[]; busy: boolean; opener: RefObject<HTMLElement | null>; inside?: boolean; onAnyway: () => void; onStay: () => void }) {
  return (
    <AskStep
      question={signOutStepWords(titles)}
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
  );
}
