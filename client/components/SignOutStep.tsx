import { signOutStepWords } from "../lib/pageWords.ts";
import { leading, space } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { Foot } from "./Foot.tsx";
import { breaksAnywhere } from "./Form.tsx";

/**
 * The step **Sign out** shows first while this device keeps copies of
 * unsaved edits, which signing out deletes (docs/design/m3-pages.md,
 * section 5.6, Appendix G): "Changes to Mira Vell aren't saved yet.
 * Signing out deletes them from this device." with **Sign out anyway** and
 * **Stay**. Every **Sign out** shows it: the account menu's, a failed
 * sign-out's and the one a sign-up page offers a device already signed in.
 */
export function SignOutStep({ titles, busy, onAnyway, onStay }: { titles: readonly string[]; busy: boolean; onAnyway: () => void; onStay: () => void }) {
  return (
    <div role="group" aria-label="Sign out" style={{ display: "flex", flexDirection: "column", gap: space(2), minWidth: 0 }}>
      <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{signOutStepWords(titles)}</p>
      <Foot
        leave={
          <Button kind="leave" onClick={onStay}>
            Stay
          </Button>
        }
      >
        <Button kind="remove" armed sign="log-out" onClick={onAnyway} aria-busy={busy || undefined}>
          Sign out anyway
        </Button>
      </Foot>
    </div>
  );
}
