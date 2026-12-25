import { useEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import type { ServerConfig } from "#shared/accounts.ts";
import { useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { useMaybeAtProvider } from "../lib/signOut.ts";
import { departuresEnded, leftForProvider, signInAtProvider, takeBackDeparture, useDeparturesEnded, type TripFor } from "../lib/ssoTrip.ts";
import { hasPasswordInstead, signInWith, SSO_WORDS, stillAtProvider, tripError, type Ways } from "../lib/ssoWords.ts";
import { color, font, gap, space } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { Foot } from "./Foot.tsx";
import { StatusLine, useFocusOnError, type FormError } from "./Form.tsx";

/**
 * A button whose words hold the sign-in provider's name, which the owner
 * chose and which may be 40 characters long. No shorter word would name the
 * provider, so it may take a second line (docs/design/ux-pass.md, rule 11).
 */
export function SsoButton({ style, ...rest }: ComponentProps<typeof Button>) {
  return <Button data-wraps="" {...rest} style={{ alignSelf: "flex-start", minWidth: 0, flex: "0 1 auto", overflowWrap: "anywhere", ...style }} />;
}

/** "or with a password", between two ways to do the same thing. */
export function OrLine({ children }: { children: ReactNode }) {
  const line = <span aria-hidden="true" style={{ flex: "1 1 0", minWidth: space(4), height: 1, background: color.border }} />;
  return (
    <p style={{ margin: 0, display: "flex", alignItems: "center", gap: gap.within, color: color.textMuted, fontSize: font.small }}>
      {line}
      <span style={{ minWidth: 0 }}>{children}</span>
      {line}
    </p>
  );
}

/**
 * A press that leaves for the provider. It stays busy while the browser
 * goes, and a refusal shows in the status line beside the button, unless
 * `own` says the page words that one itself. `starting` says that a press
 * still waits for the server, so another changes nothing. Once the browser
 * has left, another begins anew: nothing tells the page that its person
 * stopped the load, and this may be the only button on it. `waiting` is what
 * says so to that button. `open` is whether the part it stands in is open,
 * for one that can shut: that takes the press back, and so does leaving the
 * page, so an answer that comes late takes nobody to the provider.
 */
export function useTrip(what: TripFor, name: string, ways: Ways, open?: boolean): { waiting: Pick<ComponentProps<typeof Button>, "aria-busy" | "mayStop">; starting: () => boolean; go: (leave: () => Promise<void>, own?: (err: unknown) => boolean) => void; status: ReactNode; statusRef: RefObject<HTMLParagraphElement | null> } {
  // How many departures had ended when the press began its own, so it is over with the next that ends, whatever ended it.
  const [pressed, setPressed] = useState<number | null>(null);
  const busy = pressed === useDeparturesEnded();
  const last = useRef(pressed);
  last.current = pressed;
  useEffect(() => {
    if (open === true) return () => void (last.current !== null && takeBackDeparture(last.current));
  }, [open]);
  const [error, setError] = useState<FormError | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useFocusOnError(error, {}, statusRef);
  const starting = () => busy && !leftForProvider();
  function go(leave: () => Promise<void>, own: (err: unknown) => boolean = () => false) {
    if (starting()) return;
    setError(null);
    const leaving = leave();
    // Counted after it began, since it gives up an earlier departure first.
    const mine = departuresEnded();
    setPressed(mine);
    leaving.then(
      () => {
        if (mine === departuresEnded() && !leftForProvider()) setPressed(null);
      },
      (err: unknown) => {
        // A refusal of a start that had ended is nobody's any longer, and the button may wait for a newer one.
        if (mine !== departuresEnded()) return;
        setPressed(null);
        if (!own(err)) setError({ field: null, text: tripError(err, what, name, ways) });
      },
    );
  }
  return { waiting: { "aria-busy": busy || undefined, mayStop: true }, starting, go, statusRef, status: <StatusLine message={error?.text ?? null} drawn={error !== null} statusRef={statusRef} /> };
}

/**
 * **Sign in with {name}** on Sign in, and on Sign up for whoever may make
 * an account there (docs/design/sso.md, section 9). It stands above the
 * password form with "or with a password" between, or `alone` where there
 * is no such form, as while passwords are off. It is a main step either
 * way, and so is the form's, since each is a whole way in by itself.
 * `from` is the page it is on, which a cancelled trip comes back to, and
 * `next` where a sign-in goes. After a sign-out of a linked account it says
 * first that the provider may still know that person.
 */
export function SignInWithProvider({ config, sso, from, next, alone = !config.passwordLogin }: { config: ServerConfig; sso: NonNullable<ServerConfig["sso"]>; from: string; next: string; alone?: boolean }) {
  const trip = useTrip({ kind: "sign_in" }, sso.name, { password: hasPasswordInstead(config, from), forgot: false });
  const still = useMaybeAtProvider();
  const stillRef = useRef<HTMLParagraphElement>(null);
  useOutcomeFocus(stillRef, still);
  return (
    <>
      {still && <StatusLine message={stillAtProvider(sso.name)} drawn tone="info" statusRef={stillRef} />}
      <Foot>
        <SsoButton kind="main" {...trip.waiting} onClick={() => trip.go(() => signInAtProvider(from, next))}>
          {signInWith(sso.name)}
        </SsoButton>
      </Foot>
      {trip.status}
      {!alone && <OrLine>{SSO_WORDS.orPassword}</OrLine>}
    </>
  );
}
