import { useEffect, useLayoutEffect } from "react";
import { Button } from "./components/Button.tsx";
import { CAMPAIGN, CampaignShell } from "./components/CampaignShell.tsx";
import { DayOne } from "./components/DayOne.tsx";
import { EmptySection } from "./components/EmptySection.tsx";
import { card, muted, pageHeading } from "./components/Form.tsx";
import { SignedOutShell } from "./components/SignedOutShell.tsx";
import { WORDS } from "./lib/accountWords.ts";
import { navigate, useLocation } from "./lib/navigation.ts";
import { needsSession, parseRoute, signInPath } from "./lib/router.ts";
import { HOME, type Section } from "./lib/sections.ts";
import { loadSession, useSession } from "./lib/session.ts";
import { Account } from "./pages/Account.tsx";
import { SignIn } from "./pages/SignIn.tsx";
import { SignUp } from "./pages/SignUp.tsx";

/**
 * The router (docs/design/m1-accounts.md, section 7). It first asks who
 * this device is signed in as. Signed out, every path of the app shows
 * **Sign in**, at `/signin` with the path to return to, and Sign up stays
 * open. Signed in, Sign in goes on to where it was headed, and every other
 * path is the campaign's shell.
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
  if (session.status === "failed") return <Unreachable />;
  if (redirect !== null) return null;

  if (route.name === "signIn") {
    return (
      <SignedOutShell>
        <SignIn next={route.next} />
      </SignedOutShell>
    );
  }
  if (route.name === "signUp") {
    return (
      <SignedOutShell>
        <SignUp config={session.config} account={account} />
      </SignedOutShell>
    );
  }
  if (!account) return null;
  if (route.name === "account") {
    return (
      <CampaignShell account={account} section={ACCOUNT} pathname={pathname}>
        {(narrow) => <Account account={account} narrow={narrow} />}
      </CampaignShell>
    );
  }
  const { section } = route;
  return (
    <CampaignShell account={account} section={section} pathname={pathname}>
      {(narrow) => (section === HOME ? <DayOne campaign={CAMPAIGN} narrow={narrow} /> : <EmptySection section={section} narrow={narrow} />)}
    </CampaignShell>
  );
}

/** The Account page in the shell's breadcrumb. It is no section of the campaign, so no index row is current on it. */
const ACCOUNT: Section = { slug: "account", label: "Account", mark: HOME.mark, empty: "" };

function Unreachable() {
  return (
    <SignedOutShell>
      <section aria-labelledby="unreachable-title" style={card()}>
        <h1 id="unreachable-title" style={pageHeading}>
          Raccoon Hoard
        </h1>
        <p role="status" style={muted}>
          {WORDS.network}
        </p>
        <Button kind="primary" onClick={() => void loadSession()} style={{ alignSelf: "flex-start" }}>
          Try again
        </Button>
      </section>
    </SignedOutShell>
  );
}
