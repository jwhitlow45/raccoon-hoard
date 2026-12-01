import { useEffect, useLayoutEffect, type ReactNode } from "react";
import type { Account as AccountData } from "#shared/accounts.ts";
import { ArchivedBanner } from "./components/ArchivedBanner.tsx";
import { Button } from "./components/Button.tsx";
import { CampaignGone, CampaignLoading, MemberHome } from "./components/CampaignHome.tsx";
import { CampaignShell } from "./components/CampaignShell.tsx";
import { ConfirmBanner } from "./components/ConfirmBanner.tsx";
import { DayOne } from "./components/DayOne.tsx";
import { EmptySection } from "./components/EmptySection.tsx";
import { card, muted, pageHeading } from "./components/Form.tsx";
import { SignedOutShell } from "./components/SignedOutShell.tsx";
import { SignOutFailed } from "./components/SignOutFailed.tsx";
import { commonWords } from "./lib/accountWords.ts";
import { ApiError, getCampaign } from "./lib/api.ts";
import { forgetCampaign, lastCampaign } from "./lib/lastCampaign.ts";
import { navigate, useLocation } from "./lib/navigation.ts";
import { needsSession, parseRoute, signInPath } from "./lib/router.ts";
import { HOME, MEMBERS, SETTINGS, type Section } from "./lib/sections.ts";
import { loadSession, sessionGeneration, signedOut, useSession } from "./lib/session.ts";
import { space } from "./lib/theme.ts";
import { useCampaign } from "./lib/useCampaign.ts";
import { Account } from "./pages/Account.tsx";
import { CampaignSettings } from "./pages/CampaignSettings.tsx";
import { Campaigns } from "./pages/Campaigns.tsx";
import { Confirm } from "./pages/Confirm.tsx";
import { Forgot } from "./pages/Forgot.tsx";
import { Join } from "./pages/Join.tsx";
import { Members } from "./pages/Members.tsx";
import { NewCampaign } from "./pages/NewCampaign.tsx";
import { Reset } from "./pages/Reset.tsx";
import { SignIn } from "./pages/SignIn.tsx";
import { SignUp } from "./pages/SignUp.tsx";
import { Welcome } from "./pages/Welcome.tsx";

/**
 * The router (docs/design/m1-accounts.md, section 7, and
 * docs/design/m2-campaigns.md, sections 5.1 and 8). It first asks who
 * this device is signed in as. Signed out, every path of the app shows
 * **Sign in**, at `/signin` with the path to return to, and Sign up,
 * Forgot password, Join and the pages email links open stay open. Signed in,
 * Sign in goes on to where it was headed, `/` opens the campaign this
 * device opened last or Your campaigns, and every other page is in the
 * shell, with the confirm banner above it while the address waits to be
 * confirmed.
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
    else if (account && route.name === "unknown") redirect = "/";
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

  // Join shows signed out, and signed in in the shell, so the account it would join as is in view.
  if (route.name === "join" && !account) {
    return (
      <SignedOutShell>
        <Join config={session.config} account={null} />
      </SignedOutShell>
    );
  }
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
  if (!account) return null;
  // Only a server with email confirms an address, so only there does an unconfirmed one ask.
  const banner = (narrow: boolean) => (
    <>
      {failedSignOut(narrow ? "narrow" : "wide")}
      {session.config.email && account.emailConfirmed === false && <ConfirmBanner account={account} narrow={narrow} />}
    </>
  );
  const outside = (crumbs: readonly string[], page: (narrow: boolean) => ReactNode) => (
    <CampaignShell account={account} campaign={null} crumbs={crumbs} pathname={pathname}>
      {(narrow) => (
        <>
          {banner(narrow)}
          {page(narrow)}
        </>
      )}
    </CampaignShell>
  );
  switch (route.name) {
    case "home":
      return <OpenLast />;
    case "campaigns":
      return outside(["Your campaigns"], (narrow) => <Campaigns narrow={narrow} />);
    case "newCampaign":
      return outside(["Your campaigns", "New campaign"], (narrow) => <NewCampaign narrow={narrow} />);
    case "account":
      return outside(["Account"], (narrow) => <Account account={account} narrow={narrow} email={session.config.email} />);
    case "join":
      return outside(["Your campaigns", "Join a campaign"], (narrow) => (
        <div style={{ boxSizing: "border-box", padding: narrow ? `${space(6)}px ${space(4)}px ${space(8)}px` : `${space(8)}px ${space(9)}px ${space(10)}px` }}>
          <div style={{ maxWidth: 400, display: "flex", flexDirection: "column", gap: space(4) }}>
            <Join config={session.config} account={account} />
          </div>
        </div>
      ));
    case "campaign":
      // Keyed by the campaign, so another campaign starts from its own load.
      return <CampaignPage key={route.id} account={account} id={route.id} section={route.section} pathname={pathname} banner={banner} />;
    default:
      return null;
  }
}

/**
 * `/`: the campaign this device opened last while the account is still a
 * member of it, else Your campaigns (D-261201-22). The server is asked
 * first, so a campaign the account has left, or was removed from, never
 * opens, and one it answers `404` for is forgotten.
 */
function OpenLast() {
  useEffect(() => {
    const id = lastCampaign();
    if (id === null) {
      navigate("/campaigns", { replace: true });
      return;
    }
    let live = true;
    const since = sessionGeneration();
    getCampaign(id).then(
      () => {
        if (live) navigate(`/c/${id}`, { replace: true });
      },
      (err: unknown) => {
        if (!live) return;
        if (err instanceof ApiError && err.code === "no_session") {
          signedOut(since);
          return;
        }
        if (err instanceof ApiError && err.code === "not_found") forgetCampaign(id);
        navigate("/campaigns", { replace: true });
      },
    );
    return () => {
      live = false;
    };
  }, []);
  return null;
}

/**
 * A campaign's page in its shell (docs/design/m2-campaigns.md, section 8):
 * Day one for a DM's Home, a Player's or Viewer's own Home words,
 * Members, Settings, or a section, under the archived banner while the
 * campaign is archived. The campaign is asked for again on each move and
 * when the tab is shown again (section 5.5), so a removal shows at the
 * next tap.
 */
function CampaignPage({ account, id, section, pathname, banner }: { account: AccountData; id: string; section: Section; pathname: string; banner: (narrow: boolean) => ReactNode }) {
  const { view, retry, change } = useCampaign(id, pathname);
  if (view.status !== "ready") {
    return (
      <CampaignShell account={account} campaign={null} crumbs={[]} pathname={pathname}>
        {(narrow) => (
          <>
            {banner(narrow)}
            {view.status === "gone" ? <CampaignGone narrow={narrow} /> : <CampaignLoading narrow={narrow} error={view.status === "failed" ? view.error : undefined} retry={retry} />}
          </>
        )}
      </CampaignShell>
    );
  }
  const { campaign, role } = view.membership;
  return (
    <CampaignShell account={account} campaign={campaign} section={section} pathname={pathname}>
      {(narrow) => (
        <>
          {banner(narrow)}
          {/* Keyed by the path, so its "Campaign reopened." stays only until the page moves. */}
          <ArchivedBanner key={pathname} campaign={campaign} role={role} narrow={narrow} change={change} />
          {section === SETTINGS ? (
            <CampaignSettings campaign={campaign} role={role} narrow={narrow} change={change} retry={retry} />
          ) : section === MEMBERS ? (
            <Members campaign={campaign} role={role} narrow={narrow} retry={retry} />
          ) : section !== HOME ? (
            <EmptySection section={section} narrow={narrow} />
          ) : role === "dm" ? (
            <DayOne campaign={campaign} narrow={narrow} retry={retry} />
          ) : (
            <MemberHome campaign={campaign} role={role} narrow={narrow} />
          )}
        </>
      )}
    </CampaignShell>
  );
}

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
