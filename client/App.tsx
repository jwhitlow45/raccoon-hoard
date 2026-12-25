import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import type { Account as AccountData } from "#shared/accounts.ts";
import { ArchivedBanner } from "./components/ArchivedBanner.tsx";
import { CampaignGone, CampaignLoading, MemberHome, TakenOver } from "./components/CampaignHome.tsx";
import { CampaignShell } from "./components/CampaignShell.tsx";
import type { Crumb } from "./components/Header.tsx";
import { PreviewBanner, PreviewEnded } from "./components/Preview.tsx";
import { ConfirmBanner } from "./components/ConfirmBanner.tsx";
import { DayOne } from "./components/DayOne.tsx";
import { DmCount } from "./components/dmCount.ts";
import { Foot } from "./components/Foot.tsx";
import { LiveBanner } from "./components/LiveBanner.tsx";
import { card, muted, pageHeading } from "./components/Form.tsx";
import { PageColumn } from "./components/PageColumn.tsx";
import { SignedOutShell } from "./components/SignedOutShell.tsx";
import { SignOutFailed } from "./components/SignOutFailed.tsx";
import { TryAgain } from "./components/TryAgain.tsx";
import { commonWords } from "./lib/accountWords.ts";
import { emptySectionsWords } from "./lib/campaignWords.ts";
import { ApiError, getCampaign, getSignedIn } from "./lib/api.ts";
import { campaignAsk, campaignTold } from "./lib/fence.ts";
import { forgetCampaign, lastCampaign } from "./lib/lastCampaign.ts";
import { navigate, useLocation } from "./lib/navigation.ts";
import { makesPages } from "./lib/newPage.ts";
import { PAGE_WORDS } from "./lib/pageWords.ts";
import { useLayoutFrom } from "./lib/scale.ts";
import { layout } from "./lib/theme.ts";
import { pageSessionNow, useSignInTakenOver } from "./lib/pageSession.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { needsSession, parseRoute, signInPath, type PageRoute } from "./lib/router.ts";
import { startCopySender } from "./lib/sendCopies.ts";
import { HOME, MEMBERS, SETTINGS, sectionOfType, TRASH, WHO_KNOWS, type Section } from "./lib/sections.ts";
import { endedSeen, endPreview, usePreviewState } from "./lib/preview.ts";
import { loadSession, onNewSignIn, sessionGeneration, signedOut, useSession } from "./lib/session.ts";
import { useTripInvitesDropped } from "./lib/ssoTrip.ts";
import { useCampaign } from "./lib/useCampaign.ts";
import { useLive } from "./live/useLive.ts";
import { Account } from "./pages/Account.tsx";
import { CampaignSettings } from "./pages/CampaignSettings.tsx";
import { Campaigns } from "./pages/Campaigns.tsx";
import { Confirm } from "./pages/Confirm.tsx";
import { Forgot } from "./pages/Forgot.tsx";
import { Join } from "./pages/Join.tsx";
import { Members } from "./pages/Members.tsx";
import { NewCampaign } from "./pages/NewCampaign.tsx";
import { NewPage } from "./pages/NewPage.tsx";
import { PageList } from "./pages/PageList.tsx";
import { PageView } from "./pages/PageView.tsx";
import { Reset } from "./pages/Reset.tsx";
import { SignIn } from "./pages/SignIn.tsx";
import { SignUp } from "./pages/SignUp.tsx";
import { Sso } from "./pages/Sso.tsx";
import { Trash } from "./pages/Trash.tsx";
import { Welcome } from "./pages/Welcome.tsx";
import { WhoKnows } from "./pages/WhoKnows.tsx";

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
  // For globals.css, where a button's words may break only in a layout that no phone has at its usual size.
  const small = !useLayoutFrom(layout.smallestPhone);
  useLayoutEffect(() => void document.documentElement.toggleAttribute("data-hoard-small", small), [small]);

  useEffect(() => {
    void loadSession();
  }, []);
  // Copies of unsaved edits kept on this device go when the app starts signed in, online again and shown again (docs/design/m3-pages.md, section 5.6).
  useEffect(() => startCopySender(), []);
  // A preview is the sign-in's that started it, and ends with it (docs/design/m4-audiences.md, section 5.4).
  useEffect(() => onNewSignIn(() => endPreview()), []);
  const { preview, generation } = usePreviewState();
  // Join and Sign up open anew once a sign-out took the invite they may show (docs/design/sso.md, section 3).
  const invitesDropped = useTripInvitesDropped();

  const takenOver = useSignInTakenOver();

  const route = parseRoute(pathname, search);
  const account = session.status === "ready" ? session.account : null;
  // A preview lasts across its campaign's screens, and ends once the tab leaves the campaign (D-261206-34).
  const leftPreview = preview !== null && (route.name !== "campaign" || route.id.toLowerCase() !== preview.campaign);
  useEffect(() => {
    if (leftPreview) endPreview();
  }, [leftPreview]);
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
        <Join key={invitesDropped} config={session.config} account={null} />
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
      <SignUp key={invitesDropped} config={session.config} account={account} />
    ) : route.name === "welcome" ? (
      <Welcome config={session.config} account={account} />
    ) : route.name === "forgot" ? (
      <Forgot config={session.config} />
    ) : route.name === "reset" ? (
      <Reset config={session.config} account={account} />
    ) : route.name === "sso" ? (
      <Sso config={session.config} account={account} />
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
  // Only a server with email confirms an address, so only there does an unconfirmed one ask. Not once another sign-in
  // took this tab's over, since the address is the account's before.
  const banner = (narrow: boolean) => (
    <>
      {failedSignOut(narrow ? "narrow" : "wide")}
      {session.config.email && account.emailConfirmed === false && !takenOver && <ConfirmBanner account={account} narrow={narrow} />}
    </>
  );
  // Each of these pages acts for the account it was opened as, so it stops with that account's sign-in, as a campaign does (D-261202-34).
  const outside = (crumbs: readonly Crumb[], page: (narrow: boolean) => ReactNode, back = false) => (
    <CampaignShell account={account} campaign={null} crumbs={crumbs} back={back} pathname={pathname}>
      {(narrow) => (
        <>
          {banner(narrow)}
          {takenOver ? <TakenOver narrow={narrow} /> : page(narrow)}
        </>
      )}
    </CampaignShell>
  );
  switch (route.name) {
    case "home":
      return <OpenLast />;
    case "campaigns":
      return outside([{ words: "Your campaigns" }], (narrow) => <Campaigns narrow={narrow} />);
    case "newCampaign":
      return outside([{ words: "Your campaigns", href: "/campaigns" }, { words: "New campaign" }], (narrow) => <NewCampaign narrow={narrow} />);
    case "account":
      // Keyed by the sign-in, since the page's changes name the session it began under.
      return outside([], (narrow) => <Account key={sessionGeneration()} account={account} narrow={narrow} config={session.config} />, true);
    case "join":
      return outside([{ words: "Your campaigns", href: "/campaigns" }, { words: "Join a campaign" }], (narrow) => (
        <PageColumn narrow={narrow} width="form">
          <Join key={invitesDropped} config={session.config} account={account} />
        </PageColumn>
      ));
    case "campaign":
      // Keyed by the campaign, so another campaign starts from its own load, and by the read generation, so a preview's
      // start and end each start the campaign's screens again from their own reads, as a role change does (OPUS-24).
      return <CampaignPage key={`${route.id}:${generation}`} account={account} id={route.id} section={route.section} page={route.page} pathname={pathname} banner={banner} />;
    default:
      return null;
  }
}

/**
 * `/`: the campaign this device opened last while the account is still a
 * member of it, else Your campaigns (D-261201-22). The server is asked
 * first, so a campaign the account has left, or was removed from, never
 * opens, and one it answers `404` for is forgotten, with its pages' copies
 * on this device.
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
    const asking = campaignAsk();
    getCampaign(id).then(
      ({ role }) => {
        // A request begun before this one may still answer once the campaign's own screen has asked, and is older (NL-12).
        campaignTold(id, role, asking);
        if (live) navigate(`/c/${id}`, { replace: true });
      },
      (err: unknown) => {
        // Its pages' copies go with it, as every campaign read answering `404` takes them (M3D-SEC-05), those of the
        // sign-in that asked, while its fence stands (M3D-SEC-08, M3D-ASTRA-18).
        if (err instanceof ApiError && err.code === "not_found") campaignTold(id, null, asking);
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
 * A campaign's page in its shell (docs/design/m2-campaigns.md, section 8,
 * and docs/design/m3-pages.md, section 8): Day one for a DM's Home, a
 * Player's or Viewer's own Home words, Members, Settings, the trash, a
 * type's list, New page or a page, under the archived banner while the campaign is
 * archived. The campaign is asked for again on each move and when the tab
 * is shown again (section 5.5), so a removal shows at the next tap and the
 * index's counts follow each new page. A page's section and breadcrumb are
 * its type's and its title once it loads. Once a request is refused
 * because another sign-in took this tab's over, the whole campaign stops:
 * its name, index and counts go with the page, since they were read as the
 * account before, and it says so with **Reload** (D-261202-34, M3B-SEC-12).
 *
 * While the tab previews the campaign (docs/design/m4-audiences.md,
 * section 5.4), every screen reads as the Player or the party, under the
 * banner, with the role they read: the index keeps to the page types,
 * Trash, Members, Settings, **Who knows what** and New page read the Home
 * at their paths, and nothing offers a change.
 */
function CampaignPage({ account, id, section, page, pathname, banner }: { account: AccountData; id: string; section: Section; page: PageRoute | null; pathname: string; banner: (narrow: boolean) => ReactNode }) {
  const takenOver = useSignInTakenOver();
  const { view, retry, change } = useCampaign(id, pathname, takenOver);
  // The sign-in this screen began under: a recheck after it ended asks nothing.
  const [since] = useState(sessionGeneration);
  // The tab's live socket for the campaign, while the campaign is on screen (docs/design/m5-coediting.md, section 5.1).
  const live = useLive(id, {
    enabled: !takenOver && view.status === "ready",
    // After a 4001: the account first, then the campaign, read again only to decide whether to reconnect. The screens
    // learn what changed at their next tap, as before, and a cookie that now names another account or session reads
    // no campaign (M3B-SEC-12). Both requests share the connection's signal, so its 8 seconds bound the two together.
    recheck: async (signal) => {
      if (sessionGeneration() !== since) return false;
      const signedIn = await getSignedIn(signal);
      const kept = pageSessionNow();
      if (signedIn === null || signedIn.account.id !== account.id || (kept !== null && signedIn.sessionId !== kept)) return false;
      try {
        await getCampaign(id, null, signal);
        return true;
      } catch (err) {
        // Refused is an answer. A lost connection, a busy server or an error is none, and is asked again.
        if (err instanceof ApiError && [401, 403, 404, 409].includes(err.status)) return false;
        throw err;
      }
    },
  });
  const [shown, setShown] = useState<{ type: PageType; title: string } | "none" | null>(null);
  // The generation is this screen's key, so the preview it shows stays the same while it is mounted.
  const { preview: tabPreview, ended } = usePreviewState();
  const previewing = tabPreview !== null && tabPreview.campaign === id.toLowerCase() ? tabPreview : null;
  // The banner stands on every screen of the preview, those that wait for, failed or lost the campaign's read too, so
  // **Back to DM view** is always there and the DM's unsaved pages' line never shows in it (M4E-SOL-02).
  const previewBanner = previewing === null ? null : <PreviewBanner as={previewing.as} />;
  // Why the server ended a preview of this campaign, said over the DM's view until the page moves from where the words
  // were first drawn. A move made while the DM's view still loads takes them to the page it lands on, so a move within
  // the campaign never loses them.
  const [endedLine, setEndedLine] = useState(() => (ended !== null && ended.campaign === id.toLowerCase() ? ended.words : null));
  const [linePath, setLinePath] = useState<string | null>(null);
  useEffect(() => endedSeen(), []);
  if (endedLine !== null && linePath !== null && pathname !== linePath) setEndedLine(null);
  if (takenOver) {
    return (
      <CampaignShell account={account} campaign={null} crumbs={[]} preview={previewBanner} pathname={pathname}>
        {(narrow) => (
          <>
            {banner(narrow)}
            <TakenOver narrow={narrow} />
          </>
        )}
      </CampaignShell>
    );
  }
  if (view.status !== "ready") {
    return (
      <CampaignShell account={account} campaign={null} loading={view.status === "loading"} crumbs={[]} preview={previewBanner} pathname={pathname}>
        {(narrow) => (
          <>
            {banner(narrow)}
            {view.status === "gone" ? <CampaignGone narrow={narrow} /> : <CampaignLoading narrow={narrow} error={view.status === "failed" ? view.error : undefined} retry={retry} />}
          </>
        )}
      </CampaignShell>
    );
  }
  // Only the DM's view, which is ready from here on, draws the words.
  if (endedLine !== null && linePath === null) setLinePath(pathname);
  const { campaign, role, pageCounts, dmCount, onlyMePages } = view.membership;
  const pages = Object.values(pageCounts).reduce((a, b) => a + b, 0);
  const opened = page?.kind === "page" ? shown : null;
  // **Who knows what** is the DMs' alone (docs/design/m4-audiences.md, section 5.5): anyone else at its path reads their Home, as at any other unknown section.
  // A preview shows none of the campaign's own screens, and makes no page, so their paths read the Home too (section 5.4).
  const hidden = previewing !== null && (page?.kind === "new" || section === TRASH || section === MEMBERS || section === SETTINGS || section === WHO_KNOWS);
  const at = hidden || (section === WHO_KNOWS && role !== "dm") ? HOME : section;
  if (hidden) page = null;
  const adds = previewing === null && makesPages(role, campaign.archived);
  // Until the page says its type, the shell keeps the section it showed before, and a page gone or failed has none.
  const shellSection = page?.kind === "page" ? (opened === "none" ? "none" : opened ? sectionOfType(opened.type) : null) : at;
  const crumb = page?.kind === "page" ? (opened === "none" ? undefined : (opened?.title ?? null)) : page?.kind === "new" ? PAGE_WORDS.newPage : undefined;
  return (
    <CampaignShell
      account={account}
      campaign={campaign}
      section={shellSection}
      page={crumb}
      counts={pageCounts}
      trash={previewing === null && role !== "viewer"}
      whoKnows={previewing === null && role === "dm"}
      fills={adds ? emptySectionsWords(role, dmCount) : null}
      preview={previewBanner}
      pathname={pathname}
    >
      {(narrow) => (
        <>
          <LiveBanner live={live} writer={previewing === null && role !== "viewer"} preview={previewing !== null} narrow={narrow} />
          {banner(narrow)}
          {endedLine !== null && <PreviewEnded words={endedLine} narrow={narrow} />}
          {/* Keyed by the path, so its "Campaign reopened." stays only until the page moves. */}
          <ArchivedBanner key={pathname} campaign={campaign} role={role} narrow={narrow} change={change} />
          <DmCount value={dmCount}>
            {page?.kind === "new" ? (
              <NewPage campaign={campaign} role={role} dmCount={dmCount} startType={page.type} narrow={narrow} retry={retry} />
            ) : page?.kind === "page" ? (
              // The page's store takes the role and the archive, so a change that keeps the page writable keeps its drafts (M3B-ASTRA-09).
              <PageView key={page.id} campaignId={campaign.id} pageId={page.id} role={role} archived={campaign.archived} dmCount={dmCount} narrow={narrow} shown={setShown} retry={retry} preview={previewing !== null} />
            ) : at.type !== undefined ? (
              // Keyed by the role and the archive too, so a change to either drops the rows at once and reads again (M3B-SEC-01).
              <PageList key={`${at.slug}:${role}:${campaign.archived}`} campaign={campaign} role={role} dmCount={dmCount} section={at} type={at.type} count={pageCounts[at.type]} narrow={narrow} retry={retry} preview={previewing !== null} />
            ) : at === SETTINGS ? (
              <CampaignSettings campaign={campaign} role={role} onlyMePages={onlyMePages} narrow={narrow} change={change} retry={retry} />
            ) : at === TRASH ? (
              // Keyed by the role and the archive, so a change to either draws its buttons again from a fresh read.
              <Trash key={`${role}:${campaign.archived}`} campaign={campaign} role={role} narrow={narrow} retry={retry} />
            ) : at === MEMBERS ? (
              <Members campaign={campaign} role={role} narrow={narrow} retry={retry} />
            ) : at === WHO_KNOWS ? (
              // Keyed by the archive, so **Share again** shows or goes with it from a fresh read.
              <WhoKnows key={String(campaign.archived)} campaign={campaign} dmCount={dmCount} narrow={narrow} retry={retry} />
            ) : role === "dm" ? (
              // Keyed by the campaign, since what was done as its Home opened stays until the next visit.
              <DayOne key={campaign.id} campaign={campaign} pages={pages} dmCount={dmCount} narrow={narrow} retry={retry} />
            ) : (
              <MemberHome campaign={campaign} role={role} adds={adds} dmCount={dmCount} pages={pages} narrow={narrow} />
            )}
          </DmCount>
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
        <Foot>
          <TryAgain kind="main" error={error} again={(byItself) => void loadSession(byItself)} />
        </Foot>
      </section>
    </SignedOutShell>
  );
}
