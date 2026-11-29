import { useEffect, useLayoutEffect } from "react";
import { Button } from "./components/Button.tsx";
import { CAMPAIGN, CampaignShell } from "./components/CampaignShell.tsx";
import { ConfirmBanner } from "./components/ConfirmBanner.tsx";
import { DayOne } from "./components/DayOne.tsx";
import { EmptySection } from "./components/EmptySection.tsx";
import { card, muted, pageHeading } from "./components/Form.tsx";
import { SignedOutShell } from "./components/SignedOutShell.tsx";
import { SignOutFailed } from "./components/SignOutFailed.tsx";
import { commonWords } from "./lib/accountWords.ts";
import { navigate, useLocation } from "./lib/navigation.ts";
import { needsSession, parseRoute, signInPath } from "./lib/router.ts";
import { HOME, type Section } from "./lib/sections.ts";
import { loadSession, useSession } from "./lib/session.ts";
import { Account } from "./pages/Account.tsx";
import { Confirm } from "./pages/Confirm.tsx";
import { Forgot } from "./pages/Forgot.tsx";
import { Reset } from "./pages/Reset.tsx";
import { SignIn } from "./pages/SignIn.tsx";
import { SignUp } from "./pages/SignUp.tsx";
import { Welcome } from "./pages/Welcome.tsx";

/**
 * The router (docs/design/m1-accounts.md, section 7). It first asks who
 * this device is signed in as. Signed out, every path of the app shows
 * **Sign in**, at `/signin` with the path to return to, and Sign up,
 * Forgot password and the pages email links open stay open. Signed in,
 * Sign in goes on to where it was headed, and every other path is the
 * campaign's shell, with the confirm banner above it while the address
 * waits to be confirmed.
 */
export function App() {
  const session = useSession();
  const { pathname, search } = useLocation();

  useEffect(() => {
    void loadSession();
  }, []);

  const route = parseRoute(pathname, search);
  const account = session.status === "ready" ? session.account : null;
  // Where the page belongs, now that the device is known. The address
  // changes before paint, so it never shows a page it is about to leave.
  let redirect: string | null = null;
  if (session.status === "ready") {
    if (!account && needsSession(route)) redirect = signInPath(pathname + search);
    else if (account && route.name === "signIn") redirect = route.next;
  }
  useLayoutEffect(() => {
    if (redirect !== null) navigate(redirect, { replace: true });
  }, [redirect]);

  if (session.status === "loading") {
    // Styled in globals.css as index.html's own message is, shown only after 300 ms so a quick load never flashes it.
    return (
      <p className="hoard-boot" role="status">
        Loading Raccoon Hoard…
      </p>
    );
  }
  if (session.status === "failed") return <Unreachable error={session.error} />;
  if (redirect !== null) return null;

  if (route.name === "signIn") {
    return (
      <SignedOutShell>
        <SignIn next={route.next} config={session.config} />
      </SignedOutShell>
    );
  }
  const signedOutPage =
    route.name === "signUp" ? (
      <SignUp config={session.config} account={account} />
    ) : route.name === "welcome" ? (
      <Welcome account={account} />
    ) : route.name === "forgot" ? (
      <Forgot config={session.config} />
    ) : route.name === "reset" ? (
      <Reset account={account} />
    ) : route.name === "confirm" ? (
      <Confirm account={account} />
    ) : null;
  // A failed sign-out shows on every page, Sign up's and the link pages'
  // too, since a live session behind a screen that looks signed out is
  // what it must never leave on a shared device.
  const failedSignOut = (place: "column" | "narrow" | "wide") =>
    account && session.signOutFailed !== undefined ? <SignOutFailed account={account} words={session.signOutFailed} place={place} /> : null;
  if (signedOutPage) {
    return (
      <SignedOutShell>
        {failedSignOut("column")}
        {signedOutPage}
      </SignedOutShell>
    );
  }
  if (!account || (route.name !== "account" && route.name !== "campaign")) return null;
  // Only a server with email confirms an address, so only there does an unconfirmed one ask.
  const banner = (narrow: boolean) => (
    <>
      {failedSignOut(narrow ? "narrow" : "wide")}
      {session.config.email && account.emailConfirmed === false && <ConfirmBanner account={account} narrow={narrow} />}
    </>
  );
  if (route.name === "account") {
    return (
      <CampaignShell account={account} section={ACCOUNT} pathname={pathname}>
        {(narrow) => (
          <>
            {banner(narrow)}
            <Account account={account} narrow={narrow} email={session.config.email} />
          </>
        )}
      </CampaignShell>
    );
  }
  const { section } = route;
  return (
    <CampaignShell account={account} section={section} pathname={pathname}>
      {(narrow) => (
        <>
          {banner(narrow)}
          {section === HOME ? <DayOne campaign={CAMPAIGN} narrow={narrow} /> : <EmptySection section={section} narrow={narrow} />}
        </>
      )}
    </CampaignShell>
  );
}

/** The Account page in the shell's breadcrumb. It is no section of the campaign, so no index row is current on it. */
const ACCOUNT: Section = { slug: "account", label: "Account", mark: HOME.mark, empty: "" };

/** The boot's own failure: unreachable only when no answer came, and otherwise what the answer said, such as a limit. */
function Unreachable({ error }: { error: unknown }) {
  return (
    <SignedOutShell>
      <section aria-labelledby="unreachable-title" style={card()}>
        <h1 id="unreachable-title" style={pageHeading}>
          Raccoon Hoard
        </h1>
        <p role="status" style={muted}>
          {commonWords(error)}
        </p>
        <Button kind="primary" onClick={() => void loadSession()} style={{ alignSelf: "flex-start" }}>
          Try again
        </Button>
      </section>
    </SignedOutShell>
  );
}
