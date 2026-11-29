import { useRef, useState } from "react";
import type { Account } from "#shared/accounts.ts";
import { commonWords, stillSignedIn } from "../lib/accountWords.ts";
import { signOut } from "../lib/api.ts";
import { navigate } from "../lib/navigation.ts";
import { useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { sessionGeneration, signedOut } from "../lib/session.ts";
import { color, leading, radius, space } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { breaksAnywhere, StatusLine } from "./Form.tsx";

/**
 * What a signed-in page shows above itself when a sign-out failed while
 * the browser held a live session, which a password change that answered
 * after this device signed out put there (docs/design/m1-accounts.md, As
 * built, review round 2 fixes). The device is signed in, so the page says
 * so, with why the sign-out failed, and **Sign out** tries again. Its
 * words take focus, since the screen it replaced looked signed out.
 * `place` is the frame it sits in: the signed-out pages' one column, or
 * the campaign shell, narrow or wide, whose gutters it keeps.
 */
export function SignOutFailed({ account, words, place }: { account: Account; words: string; place: "column" | "narrow" | "wide" }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const textRef = useRef<HTMLParagraphElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useOutcomeFocus(textRef);

  async function again() {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    const since = sessionGeneration();
    try {
      await signOut();
      signedOut(since);
      navigate("/signin", { replace: true });
    } catch (err) {
      setFailed(commonWords(err));
      statusRef.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label="Still signed in"
      style={{
        margin: place === "column" ? 0 : place === "narrow" ? `${space(4)}px ${space(4)}px 0` : `${space(6)}px ${space(9)}px 0`,
        maxWidth: 400,
        padding: space(4),
        borderRadius: radius.lg,
        background: color.surfaceRaised,
        border: `1px solid ${color.border}`,
        display: "flex",
        flexDirection: "column",
        gap: space(3),
        minWidth: 0,
      }}
    >
      <p ref={textRef} role="status" tabIndex={-1} style={{ margin: 0, lineHeight: leading.body, outline: "none", ...breaksAnywhere }}>
        {stillSignedIn(account.email)} {words}
      </p>
      <StatusLine message={failed} drawn={failed !== null} tone="error" statusRef={statusRef} />
      <Button kind="primary" aria-busy={busy || undefined} onClick={() => void again()} style={{ alignSelf: "flex-start" }}>
        Sign out
      </Button>
    </section>
  );
}
