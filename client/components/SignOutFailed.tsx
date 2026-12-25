import { useRef, useState } from "react";
import type { Account } from "#shared/accounts.ts";
import { commonWords, stillSignedIn } from "../lib/accountWords.ts";
import { useUnsavedPages } from "../lib/keptTyped.ts";
import { useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { signOutDevice } from "../lib/signOut.ts";
import { leading } from "../lib/theme.ts";
import { DOING } from "../lib/working.ts";
import { Button } from "./Button.tsx";
import { Foot } from "./Foot.tsx";
import { breaksAnywhere, StatusLine } from "./Form.tsx";
import { openAfterPress } from "./openAfterPress.ts";
import { Banner } from "./PageColumn.tsx";
import { SignOutStep, useAsks } from "./SignOutStep.tsx";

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

  const copies = useUnsavedPages(account.id);
  const [asking, setAsking] = useAsks(copies.length, busy);
  const signOut = useRef<HTMLButtonElement>(null);

  async function again(anyway: boolean) {
    if (busy) return;
    if (!anyway && copies.length > 0) {
      setAsking(!asking);
      return;
    }
    setBusy(true);
    setFailed(null);
    try {
      await signOutDevice();
      openAfterPress("/signin", { replace: true });
    } catch (err) {
      setAsking(false);
      setFailed(commonWords(err));
      statusRef.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Banner label="Still signed in" narrow={place === "column" ? null : place === "narrow"}>
      <p ref={textRef} role="status" tabIndex={-1} style={{ margin: 0, lineHeight: leading.body, outline: "none", ...breaksAnywhere }}>
        {stillSignedIn(account.email)} {words}
      </p>
      <StatusLine message={failed} drawn={failed !== null} tone="error" statusRef={statusRef} />
      <Foot>
        <Button ref={signOut} kind="main" aria-expanded={copies.length > 0 ? asking : undefined} aria-busy={busy || undefined} doing={DOING.signOut} onClick={() => void again(false)}>
          Sign out
        </Button>
      </Foot>
      {asking && <SignOutStep inside titles={copies.map((c) => c.title)} busy={busy} opener={signOut} onAnyway={() => void again(true)} onStay={() => setAsking(false)} />}
    </Banner>
  );
}
