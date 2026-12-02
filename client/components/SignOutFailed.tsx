import { useRef, useState } from "react";
import type { Account } from "#shared/accounts.ts";
import { commonWords, stillSignedIn } from "../lib/accountWords.ts";
import { useCopies } from "../lib/device.ts";
import { navigate } from "../lib/navigation.ts";
import { useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { signOutDevice } from "../lib/signOut.ts";
import { color, leading, radius, space } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { breaksAnywhere, StatusLine } from "./Form.tsx";
import { SignOutStep } from "./SignOutStep.tsx";

/**
 * What a signed-in page shows above itself when a sign-out failed while
 * the browser held a live session, which a password change that answered
 * after this device signed out put there (docs/design/m1-accounts.md, As
 * built, review round 2 fixes). The device is signed in, so the page says
 * so, with why the sign-out failed, and **Sign out** tries again. Its
 * words take focus, since the screen it replaced looked signed out. While
 * the device keeps copies of unsaved edits, **Sign out** asks first, as
 * the account menu's does (docs/design/m3-pages.md, section 5.6).
 * `place` is the frame it sits in: the signed-out pages' one column, or
 * the campaign shell, narrow or wide, whose gutters it keeps.
 */
export function SignOutFailed({ account, words, place }: { account: Account; words: string; place: "column" | "narrow" | "wide" }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const textRef = useRef<HTMLParagraphElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useOutcomeFocus(textRef);

  const copies = useCopies(account.id);
  const [asking, setAsking] = useState(false);

  async function again(anyway: boolean) {
    if (busy) return;
    if (!anyway && copies.length > 0) {
      setAsking(true);
      return;
    }
    setBusy(true);
    setFailed(null);
    try {
      await signOutDevice();
      navigate("/signin", { replace: true });
    } catch (err) {
      setAsking(false);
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
      {asking ? (
        <SignOutStep titles={copies.map((c) => c.title)} busy={busy} onAnyway={() => void again(true)} onStay={() => setAsking(false)} />
      ) : (
        <Button kind="primary" aria-busy={busy || undefined} onClick={() => void again(false)} style={{ alignSelf: "flex-start" }}>
          Sign out
        </Button>
      )}
    </section>
  );
}
