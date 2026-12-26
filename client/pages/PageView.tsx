import { Component, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { Role } from "#shared/campaigns.ts";
import type { PageImage } from "#shared/images.ts";
import { keptFields, pageTitle, type HistoryChange, type LinkMap, type Page, type PageSecret } from "#shared/pages.ts";
import { fieldOf, PAGE_TYPE_KEYS, PAGE_TYPES, type PageType } from "#shared/pageTypes.ts";
import { Button } from "../components/Button.tsx";
import { CampaignLoadingColumn, TakenOver } from "../components/CampaignHome.tsx";
import { linkAlone, muted } from "../components/Form.tsx";
import { HeldRoom } from "../components/HeldRoom.tsx";
import { visuallyHidden } from "../components/Index.tsx";
import { Icon } from "../components/Icon.tsx";
import { IconButton } from "../components/IconButton.tsx";
import { Link } from "../components/Link.tsx";
import { MARK_ICONS } from "../components/MarkedName.tsx";
import { Menu, MENU_STEP_EDGE, MENU_WORDS_EDGE, MenuDivider, MenuLine, MenuPick, MenuWords, useMenuOpen } from "../components/Menu.tsx";
import { CoverSheet, type SheetStep } from "../components/CoverSheet.tsx";
import { PageTextContext } from "../components/NameInText.tsx";
import { openAfterPress } from "../components/openAfterPress.ts";
import { PageBody } from "../components/PageBody.tsx";
import { PageColumn, useTitleStyle } from "../components/PageColumn.tsx";
import { CoverActions, CoverLine, HeaderCover, useCoverWide, useCovers } from "../components/PageCover.tsx";
import { PreviewAsMenu } from "../components/Preview.tsx";
import { DetailsFold, PageFacts } from "../components/PageFacts.tsx";
import { PropertiesPanel } from "../components/PropertiesPanel.tsx";
import { AudienceControl, ChangeHeard, ChangeRefused, useSharing } from "../components/Sharing.tsx";
import { ItemHeard, RevealingContext, RevealPicker, useItemReveals, usePicking, type Revealing } from "../components/Reveals.tsx";
import { guardPage, usePressGuard } from "../components/rowsInPlace.ts";
import { MoreSeeStep } from "../components/MoreSee.tsx";
import { sectionIcon } from "../components/sectionIcons.ts";
import { guardDoubleTap } from "../components/doubleTap.ts";
import { ALIAS_NAME, AliasBox, AliasCard, aliasWords, useTrueValues, writesValues } from "../components/TrueValues.tsx";
import { TryAgain } from "../components/TryAgain.tsx";
import { SAVES_ITSELF, useUnsaved } from "../live/reload.ts";
import { AudienceGroups, AudienceWord } from "../components/Audience.tsx";
import { Foot } from "../components/Foot.tsx";
import { Words } from "../components/Words.tsx";
import { useLook } from "../lib/look.ts";
import { commonWords } from "../lib/accountWords.ts";
import { audienceInWords, audienceLook } from "../lib/audienceWords.ts";
import { headerFrame } from "../lib/coverView.ts";
import { barSays, EDITOR_WORDS, pageStatusLine, type StatusLine } from "../lib/editorWords.ts";
import { COVER_WORDS } from "../lib/coverWords.ts";
import { ApiError, restorePage } from "../lib/api.ts";
import { useOnline } from "../lib/connection.ts";
import { forgottenSeen, useCopies, wasForgotten, wasForgottenAsFormerDm } from "../lib/device.ts";
import { imageCalls, useImageFetch } from "../lib/imageCalls.ts";
import { fenceNow, forgetCopies, stands } from "../lib/fence.ts";
import { dropKept, keepText, keptKey } from "../lib/keptText.ts";
import { makesPages } from "../lib/newPage.ts";
import { navigate } from "../lib/navigation.ts";
import { accountId, sessionGeneration, signedOut, useSession } from "../lib/session.ts";
import { PageText } from "../lib/nameInText.ts";
import { asksOf, editable, readsAlone, shownPage, textOf, textWaits, TITLE, typeChanging, type PageState } from "../lib/pageState.ts";
import { closeNow, usePageStore, writing, type PageStore } from "../lib/pageStore.ts";
import { settleWrites } from "../lib/reveals.ts";
import { everShared, itemCounts } from "../lib/revealWords.ts";
import { removalHistory, sharesPage } from "../lib/sharing.ts";
import { TITLE_PART, type TrueValuesState } from "../lib/trueValues.ts";
import type { ScreenSession } from "../lib/pageSession.ts";
import { changeTypeWords, fieldNotSaved, PAGE_WORDS, pageRefusal } from "../lib/pageWords.ts";
import { pageStatus } from "../lib/pageStatus.ts";
import { duplicate, useAdded, useCopying } from "../lib/duplicating.ts";
import { deletePage } from "../lib/trashing.ts";
import { TRASH_WORDS, trashedPageWords } from "../lib/trashWords.ts";
import { pagePath } from "../lib/router.ts";
import { SECRET_WORDS } from "../lib/secretWords.ts";
import { sectionOfType, sectionPath } from "../lib/sections.ts";
import { audience, color, font, gap, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { useInView } from "../lib/useInView.ts";
import { useNarrow } from "../lib/useNarrow.ts";
import { useWide } from "../lib/useWide.ts";
import { watchSize } from "../lib/watchSize.ts";
import { partOf } from "../lib/typedEdits.ts";
import { DOING } from "../lib/working.ts";

/**
 * The editor, in a chunk of its own that loads when a page opens, so the
 * app's first load carries no TipTap (docs/design/m3-pages.md, section
 * 5.4). The body draws as plain paragraphs until it arrives.
 */
const PageEditor = lazy(() => import("../editor/PageEditor.tsx"));

/** The line over a page's text when the editor's code could not load (D-261202-35). */
const EDITOR_FAILED = "The editor couldn't load, so this page shows read only. Reload to edit it.";

/**
 * The page's text read only, with a line and **Reload**, when the editor's
 * chunk fails to load, as after a deploy removed the tab's old one or on a
 * flaky connection, rather than a blank app (M3C-OPUS-4, D-261202-35). It
 * never reloads by itself: a reload could loop on a broken deploy, and the
 * title's and the fields' unsaved typing would go without a word. Once the
 * chunk failed, only a reload brings the editor back: `lazy()` keeps its
 * failed load, so another page's boundary meets the same failure.
 */
class EditorBoundary extends Component<{ body: unknown; links: LinkMap; images: readonly PageImage[]; secrets: readonly PageSecret[]; labels: Readonly<Record<string, string>> | undefined; campaignId: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: gap.between }}>
        <div role="status" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within, padding: gap.between, borderRadius: radius.md, border: `1px solid ${color.controlBorder}`, background: color.surfaceRaised }}>
          <p style={{ margin: 0, flex: "1 1 240px", lineHeight: leading.body, overflowWrap: "anywhere" }}>{EDITOR_FAILED}</p>
          <Button onClick={() => location.reload()}>Reload</Button>
        </div>
        <PageBody body={this.props.body} links={this.props.links} images={this.props.images} secrets={this.props.secrets} labels={this.props.labels} campaignId={this.props.campaignId} reads />
      </div>
    );
  }
}

/** On a page that couldn't be read: that what its writer changed and the server doesn't have yet is still on this device (section 5.6). */
function CopyKept({ pageId }: { pageId: string }) {
  const session = useSession();
  const copies = useCopies(session.status === "ready" ? (session.account?.id ?? null) : null);
  if (!copies.some((copy) => copy.page === pageId)) return null;
  return (
    <p role="status" style={muted}>
      {PAGE_WORDS.copyKept}
    </p>
  );
}

/**
 * A page (sections 5.1, 5.3 and 8, Appendix G): the title, the type's mark
 * and label with the Status, who sees it, the body, and the
 * properties panel at the right from 1,024 px, else after the body. A
 * writer edits the title and the properties, and **Change type** in the
 * page's menu. `shown` tells the shell the page's type and title, for the
 * index and the breadcrumb. `retry` asks for the campaign again, for a
 * refusal that means its state changed, and for the index's counts after
 * **Change type**. Everything the screen knows of the page, its drafts and
 * its writes is one store (client/lib/pageStore.ts), told each change of
 * `role` and `archived`: a demotion hides the page at once until it is
 * read again, and a change that keeps the page writable keeps its drafts
 * (M3B-SEC-01, M3B-ASTRA-09). The editor's body saves and reads go through
 * the same store, in the same queue (section 5.5).
 *
 * A DM's menu offers **Preview as** (docs/design/m4-audiences.md,
 * section 5.4). While the tab previews, `preview` is set and `role` is the
 * viewer's: the page reads as that Player or the party and draws as their
 * device draws it, read only, with no menu, and the screen neither takes
 * up, shows nor deletes a copy or text kept on this device, which stay the
 * DM's for the DM's own view (OPUS-27).
 */
export function PageView({ campaignId, pageId, role, archived, dmCount, narrow, shown, retry, preview = false }: { campaignId: string; pageId: string; role: Role; archived: boolean; dmCount: number; narrow: boolean; shown: (page: { type: PageType; title: string } | "none" | null) => void; retry: () => void; preview?: boolean }) {
  const { store, state, calls, session } = usePageStore(campaignId, pageId, { role, archived }, retry, preview);
  // The page's uploads name the same session as its reads and writes, and a tab that previews adds no image (docs/design/m4b-images.md, section 5.8).
  const fetches = useImageFetch();
  const uploads = useMemo(() => (session === null || preview ? null : imageCalls(session, campaignId, pageId, fetches)), [session, preview, campaignId, pageId, fetches]);
  // **Restore** for a page in the trash, and whether the editor's own line already says the page went there (section 5.10).
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [editorTrashLine, setEditorTrashLine] = useState(false);
  const [saveStatus, setSaveStatus] = useState<StatusLine | null>(null);
  const waits = state !== null && (textWaits(state) || saveStatus?.keeps === true);
  const autosave = state === null ? null : pageStatusLine(saveStatus, { writes: writing(state), waits });
  const barWords = barSays(autosave);
  // A failure after a save that went through is news, though it may read as the one before it. The editor counts that for
  // the page's text (`news`), so this count is for the title and the fields, whose changes go in no save of the text.
  const saved = autosave?.words === EDITOR_WORDS.saved;
  const [saves, setSaves] = useState(0);
  useEffect(() => {
    if (saved) setSaves((n) => n + 1);
  }, [saved]);
  const statusLine = useRef<HTMLSpanElement>(null);
  const statusSeen = useInView(statusLine, barWords !== null);
  const wide = useWide();
  const titleStyle = useTitleStyle();
  // "Mira Vell (copy) is added." on a copy just made, until the reader moves on (docs/design/m4-audiences.md, section 5.6).
  const added = useAdded(campaignId, pageId);
  // Whether this page's screen is still open, so a copy that answers after the reader left opens nothing (hoard-m4-build6's OPUS-1).
  // The screen is keyed by its page, and the menu closing alone keeps it open.
  const onScreen = useRef(true);
  useEffect(() => {
    onScreen.current = true;
    return () => {
      onScreen.current = false;
    };
  }, []);
  // **Duplicate**'s state lives with the screen, not its menu, so the menu closed and opened again mid-copy still shows the
  // copy busy and its refusal, and offers no second copy (hoard-m4-build6's OPUS-5).
  const copying = useCopying(campaignId, pageId);
  const [copyError, setCopyError] = useState<string | null>(null);
  const { open: menuOpen, itself: menuCameItself, setOpen: setMenuOpen } = useMenuOpen([copyError, state?.typeError ?? null]);
  // The second press of a double one would shut the menu again that the first opened.
  const menuButton = usePressGuard([menuOpen ? "open" : ""]);
  const page = state === null ? null : shownPage(state);
  // A page gone or that failed to load is of no section, which the shell then marks nowhere.
  const lost = state?.view === "gone" || state?.view === "failed";
  useEffect(() => shown(lost ? "none" : page ? { type: page.type, title: page.title } : null), [lost, page?.type, page?.title]);
  // A DM who writes the page sets its alias and the values only the DMs see (docs/design/m4-audiences.md, section 5.10).
  const { values, state: valuesState } = useTrueValues({ campaignId, page, store, session, moved: retry });
  // A widening of the page or of one of its items publishes what the page stores, so it waits for the screen's writes first (B4-FABLE-2).
  const settle = () => (store === null ? Promise.resolve(false) : settleWrites(store, values));
  // A DM reads the page's history, and one who writes it shares it from the box under its title (docs/design/m4-audiences.md, sections 5.2 and 5.5).
  const { sharing, state: shared } = useSharing({ campaignId, page, store, session, moved: retry, settle });
  // A DM who writes the page reveals its secrets, its real name and its values and hides them again, each through the
  // page's own picker (docs/design/m4-audiences.md, section 5.12).
  // Each item's change is a row of the page's history too, which says whether a value removed takes a reveal history with it (B4-FABLE-4).
  const reveals = useItemReveals({ campaignId, page, store, session, moved: retry, settle, changed: () => void sharing?.readHistory(true) });
  const changing = reveals !== null && !archived && !preview ? reveals : null;
  const picking = usePicking(changing);
  // The label that opened the picker, which takes the focus back once it closes, so a keyboard's place is never lost
  // to the page's top (B4-FABLE-12).
  const pickedFrom = useRef<HTMLElement | null>(null);
  // A secret's text as the editor holds it, whose first words name it in the picker.
  const [secretText, setSecretText] = useState<string | null>(null);
  const revealing = useMemo<Revealing | null>(
    () =>
      changing === null || page === null
        ? null
        : {
            page,
            dmCount,
            reveals: changing,
            open: (item, from, text) => {
              setSecretText(text ?? null);
              pickedFrom.current = from;
              changing.open(item);
            },
          },
    [changing, page, dmCount],
  );
  useEffect(() => {
    if (picking) return;
    pickedFrom.current?.focus();
    pickedFrom.current = null;
  }, [picking]);
  // A writer of the page sets, moves, describes and removes its cover from its header, and a tab that previews changes
  // nothing (docs/design/m4b-covers.md, sections 5.1 and 8).
  const { covers, state: coverState } = useCovers({ campaignId, page, store, session, uploads, moved: retry, writes: state !== null && editable(state) && !preview });
  const coverWide = useCoverWide();
  // **Reload** in the live banner asks first while the page's writes, its drafts, its values only the DMs see or its
  // cover are not stored yet, and sends them at once before it looks (client/live/reload.ts).
  useUnsaved(
    store === null
      ? null
      : {
          unsaved: () => store.unsaved() || (values?.unsaved() ?? false) || covers?.snapshot().uploading === true || covers?.snapshot().busy === true,
          settle: () => Promise.all([store.settle(), values?.settle()]),
        },
  );
  const [aliasOpen, setAliasOpen] = useState(false);
  // What the alias's card asks the page's text, which the editor hands in (docs/design/m4-audiences.md, section 5.10).
  const [pageText] = useState(() => new PageText());
  const [detailsOpen, setDetailsOpen] = useState(false);
  const aliasCard = useRef<HTMLDivElement>(null);
  const openAlias = (open: boolean) => {
    // The name saves as the focus leaves its field, which a tap in Safari doesn't take away.
    const typing = document.activeElement;
    if (!open && typing instanceof HTMLElement && aliasCard.current?.contains(typing)) typing.blur();
    // A name that can't be used stays to fix, with why.
    if (!open && values?.finish(ALIAS_NAME) === false) return;
    values?.dismiss();
    shutSaving.current = !open && values?.snapshot().busy === true;
    setAliasOpen(open);
  };
  // One the server refuses once the card is shut opens it again, with the name and why.
  const shutSaving = useRef(false);
  useEffect(() => {
    if (valuesState?.busy !== false) return;
    if (shutSaving.current && valuesState.error?.part === TITLE_PART) {
      guardPage();
      setAliasOpen(true);
    }
    shutSaving.current = false;
  }, [valuesState]);
  const titleBox = useRef<HTMLTextAreaElement>(null);
  const online = useOnline();
  const [coverMenu, setCoverMenu] = useState(false);
  const [sheet, setSheet] = useState<SheetStep | null>(null);
  // The sheet and the cover's menu last only while what they show does: a step for the cover goes with the cover, as
  // another tab removes it, and both go once the page can no longer be written here (COV2-OPUS-8). So neither opens
  // again by itself when the cover or the writing comes back, and the header's line never waits on a sheet not shown.
  const sheetShown = sheet !== null && covers !== null && page !== null && (sheet.step === "choose" || page.cover !== null);
  if (sheet !== null && !sheetShown) setSheet(null);
  if (coverMenu && (covers === null || page?.cover == null)) setCoverMenu(false);
  // The header's **Cover**, or **Page actions** when the page has no cover, takes the focus as the sheet goes, since the
  // control that opened it went as it opened (D-261212-2).
  const coverButton = useRef<HTMLButtonElement>(null);
  const actionsButton = useRef<HTMLButtonElement>(null);
  const focusCover = () => (coverButton.current ?? actionsButton.current)?.focus();
  const sheetWasShown = useRef(false);
  useEffect(() => {
    if (sheetWasShown.current && !sheetShown) focusCover();
    sheetWasShown.current = sheetShown;
  }, [sheetShown]);
  // A line with **Undo** set before an archive, or by an answer that landed while the campaign was archived, must not
  // show once the campaign reopens, offering to undo a change made before. So it goes at every change of the archive,
  // either way. The page's read under the new membership ends the controller today, but nothing ties the line to that
  // read (commit 3's review, OPUS-5, and hoard-m4-build4's OPUS-3).
  const archivedBefore = useRef(archived);
  useEffect(() => {
    if (archivedBefore.current === archived) return;
    archivedBefore.current = archived;
    sharing?.dismiss();
  }, [archived, sharing]);
  // Text an editor kept unsaved goes with the page once it is no longer there. Another sign-in taking this one over
  // clears all of it from the takeover itself (client/lib/keptText.ts).
  // A preview keeps its own key, so it neither shows nor drops text the DM's editor kept in this tab.
  const keepKey = preview ? `preview:${keptKey(campaignId, pageId)}` : keptKey(campaignId, pageId);
  const gone = state?.view === "gone";
  useEffect(() => {
    if (gone) dropKept(keepKey, sessionGeneration());
  }, [gone, keepKey]);
  // A page this account can no longer read takes its copy on this device with it, as the request that met the `404`
  // is answered, under that request's fence (client/lib/pageStore.ts), and says so when the copy held unsaved edits
  // (docs/design/m3-pages.md, section 5.6).
  const [copyDeleted, setCopyDeleted] = useState(false);
  useEffect(() => {
    if (!gone || preview) return;
    // Said once: the note goes with these words, so a later 404 that finds no copy says only that the page isn't
    // available. Kept in state, so React's second run of an effect in development still shows them.
    setCopyDeleted((shown) => shown || wasForgotten(pageId));
    return () => forgottenSeen(pageId);
  }, [gone, pageId, preview]);

  // An account that is no DM here any more lost its unsaved changes to this DM page from the device, by the page's or the
  // campaign's read, the background sender or the editor, and the page says so once (docs/design/m4-audiences.md,
  // section 5.7, D-261206-42). A preview's page is the viewer's, and deletes nothing.
  // The mark is read at each answer and cleared only as the screen goes, since the read that sets it lands between two
  // renders, after a cleanup of this effect would already have run.
  const [formerDm, setFormerDm] = useState(false);
  useEffect(() => {
    if (!preview && wasForgottenAsFormerDm(pageId)) setFormerDm(true);
  }, [page, pageId, preview]);
  useEffect(
    () => () => {
      if (!preview) forgottenSeen(pageId);
    },
    [pageId, preview],
  );

  if (state?.sessionChanged) return <TakenOver narrow={narrow} />;
  if (store === null || state === null || calls === null || state.view === "loading" || state.view === "checking") return <CampaignLoadingColumn narrow={narrow} words={PAGE_WORDS.loading} />;
  if (state.view === "failed") {
    return (
      <CampaignLoadingColumn narrow={narrow} words={commonWords(state.error)}>
        {!preview && <CopyKept pageId={pageId} />}
        <TryAgain error={state.error} again={(byItself) => store.readAgain(byItself)} />
      </CampaignLoadingColumn>
    );
  }
  if (state.view === "gone" || !page) {
    return (
      <CampaignLoadingColumn narrow={narrow} words={state.view === "gone" && copyDeleted ? PAGE_WORDS.notAvailableCopyDeleted : PAGE_WORDS.notAvailable}>
        <Link href={`/c/${campaignId}`} style={linkAlone}>
          Back to the campaign
        </Link>
      </CampaignLoadingColumn>
    );
  }

  const canEdit = editable(state);
  const asked = asksOf(state, TITLE);
  const section = sectionOfType(page.type);
  // A writer restores a page in the trash in an open campaign: W holds for it, as for any write but the trash's own.
  const mayRestore = page.trashed && page.canEdit && !archived && session !== null;
  const restore = async () => {
    if (restoring || session === null) return;
    // As the store's own requests do, the request that meets a `404` takes the page's copies on this device, those of
    // the sign-in it began under, and nothing after its answer acts once that sign-in is gone (section 5.6).
    const fence = fenceNow();
    setRestoring(true);
    setRestoreError(null);
    try {
      await session.run((id) => restorePage(id, campaignId, page.id));
      if (!stands(fence)) return;
      // The page reads again, out of the trash, so it opens for editing, and the index counts it again.
      await store.readNow();
      guardDoubleTap();
      retry();
    } catch (err) {
      if (err instanceof ApiError && err.code === "not_found") forgetCopies({ page: page.id }, fence);
      if (!stands(fence)) return;
      if (err instanceof ApiError && err.code === "no_session") signedOut(fence.since);
      else if (err instanceof ApiError && err.code === "session_changed") return;
      else {
        setRestoreError(pageRefusal(err, { change: true }));
        // Gone, archived or no longer writable: the page and the campaign read again and show why.
        if (err instanceof ApiError && (err.code === "not_found" || err.code === "campaign_archived" || err.code === "read_only")) {
          store.dispatch({ type: "read" });
          retry();
        }
      }
    } finally {
      setRestoring(false);
    }
  };
  // **Duplicate** (docs/design/m4-audiences.md, section 5.6): the page's last writes go, then the copy, which opens.
  const copy = async () => {
    if (copying || session === null) return;
    setCopyError(null);
    const done = await duplicate({ session, campaignId, pageId: page.id, settle: () => store.settle(), made: retry });
    if (done === null) return;
    // The reader moved on meanwhile: the copy, already counted by `made`, stays where it is, and the page left is not
    // read. A refusal then says nothing, since no copy was made from what the screen showed (hoard-m4-build6's OPUS-1).
    if (!onScreen.current) {
      if ("refused" in done && done.again) retry();
      return;
    }
    if ("copy" in done) {
      openAfterPress(pagePath(campaignId, done.copy.id));
      window.scrollTo(0, 0);
      return;
    }
    setCopyError(done.refused);
    if (done.again) {
      store.dispatch({ type: "read" });
      retry();
    }
  };
  const status = pageStatus(page, dmCount);
  const namesValues = archived || preview ? null : values;
  const panel = (part: "all" | "fields" | "links") => <PropertiesPanel store={store} state={state} dmCount={dmCount} calls={calls} role={role} part={part} sharing={shared} values={namesValues} valuesState={valuesState} />;
  // Whether its DM may change who sees it here, known before the controller that does it is made.
  const shares = sharesPage(page) && !archived;
  const aliased = page.values?.alias != null;
  // The box that changes the alias, for a DM who writes it here. It stands from the first frame, as the page's own does.
  const names = aliased && writesValues(page) && !archived && !preview;
  // The alias is told among them where no box beside the page's own says it.
  const forWhom = [...(aliased && !names ? [{ key: "alias", look: "party" as const, words: aliasWords(page) }] : []), ...itemCounts(page, dmCount)];
  if (aliasOpen && !names) setAliasOpen(false);
  // A DM's menu holds **Preview as** whatever else it holds, a page they read but cannot change now included. A preview has no menu.
  const dmMenu = role === "dm" && !preview;
  const previewAs = dmMenu ? <PreviewAsMenu campaignId={campaignId} chosen={() => setMenuOpen(false)} disabled={copying} /> : null;
  // The cover in its type's shape: a portrait or a square above the title under 768 px and beside it from there, a banner
  // above it and a Map's or a Handout's picture under the title's row (docs/design/m4b-covers.md, section 5.3).
  const coverFrame = headerFrame(page.type, coverWide).kind;
  const coverMenuShown = covers !== null && page.cover !== null && coverMenu;
  const coverAct = (action: "change" | "move" | "description" | "remove") => {
    setCoverMenu(false);
    if (covers === null) return;
    covers.dismiss();
    if (action === "remove") void covers.remove();
    else setSheet(action === "change" ? { step: "choose", mode: "change" } : action === "move" ? { step: "move" } : { step: "describe" });
  };
  const headerCover = (
    <HeaderCover
      campaignId={campaignId}
      page={page}
      wide={coverWide}
      menu={
        covers === null
          ? null
          : {
              open: coverMenuShown,
              close: () => setCoverMenu(false),
              lines: <CoverActions act={coverAct} online={online} busy={coverState?.busy ?? false} />,
              toggle: () => {
                covers.dismiss();
                setCoverMenu(!coverMenuShown);
              },
              button: coverButton,
            }
      }
    />
  );
  // The budget a copied image's paste names, as the editor's does: the DMs' for a DM page, the writer's own for an only-me one.
  const budget = page.audience.kind === "author" ? (accountId() ?? "") : "dms";
  return (
    <PageProvides revealing={revealing} text={pageText}>
      <PageColumn narrow={narrow} width="text" as="article" aside={wide ? panel("all") : undefined}>
        {page.cover !== null && (coverFrame === "across" || (coverFrame === "side" && !coverWide)) && headerCover}
        <div style={{ display: "flex", alignItems: "flex-start", gap: space(coverFrame === "side" && coverWide && page.cover !== null ? 4 : 2) }}>
          {page.cover !== null && coverFrame === "side" && coverWide && headerCover}
          <div style={{ flex: 1, minWidth: 0 }}>{canEdit ? <TitleField store={store} state={state} box={titleBox} /> : <h1 style={titleStyle}>{page.title}</h1>}</div>
          {(canEdit || dmMenu) && (
            <div style={{ position: "relative", flex: "0 0 auto" }}>
              <IconButton ref={actionsButton} kind="open" icon="ellipsis" label="Page actions" aria-expanded={menuOpen} aria-controls="page-actions" onClickCapture={menuButton.onClickCapture} onClick={() => setMenuOpen(!menuOpen)} />
              {menuOpen && (
                <Menu id="page-actions" label="Page actions" button={actionsButton} itself={menuCameItself} close={() => setMenuOpen(false)}>
                  {canEdit && session !== null ? (
                    <PageActions
                      page={page}
                      store={store}
                      state={state}
                      session={session}
                      campaignId={campaignId}
                      moved={retry}
                      changed={() => {
                        setMenuOpen(false);
                        actionsButton.current?.focus();
                      }}
                      previewAs={previewAs}
                      copy={() => void copy()}
                      copying={copying}
                      copyError={copyError}
                      history={removalHistory(page, shared)}
                      addCover={
                        covers !== null && page.cover === null
                          ? {
                              online,
                              busy: coverState?.busy ?? false,
                              open: () => {
                                setMenuOpen(false);
                                covers.dismiss();
                                setSheet({ step: "choose", mode: "add" });
                              },
                            }
                          : null
                      }
                    />
                  ) : (
                    previewAs
                  )}
                </Menu>
              )}
            </div>
          )}
        </div>
        {asked !== null && (
          <MoreSeeStep
            item={{ kind: "title" }}
            asks={asked}
            page={page}
            opener={titleBox}
            questionId={TITLE_ASKS}
            says
            save={(saw, over) => store.dispatch({ type: "save", key: TITLE, saw, over })}
            drop={() => store.dispatch({ type: "drop", key: TITLE })}
          />
        )}
        {page.cover !== null && coverFrame === "whole" && headerCover}
        {/* What the page is and how it stands, in words alone. The boxes that change who sees it and its name have the next
            line, and what they can't say, who sees the parts of the page, has the one after. */}
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: `${gap.line}px ${gap.between}px`, marginTop: gap.within - gap.between, color: color.textMuted, fontSize: font.small }}>
          {/* A word, since the path above already goes to the type's list. */}
          <span style={{ display: "inline-flex", alignItems: "center", gap: space(1.5) }}>
            {sectionIcon(section, 14)}
            <Words>{PAGE_TYPES[page.type].label}</Words>
          </span>
          {status !== null && (
            // The Status word says it here, so it is neither struck nor read twice (D-261202-31). The struck name marks the page in lists, links and search.
            <span style={{ display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: `0 ${gap.within}px`, minWidth: 0 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: space(1.5), color: status.look === null ? undefined : audience[status.look].text, fontWeight: status.look === null ? undefined : weight.strong }}>
                {status.look !== null && <Icon name={audience[status.look].icon} size={12} />}
                <Words>{status.words}</Words>
                {status.mark !== null && <Icon name={MARK_ICONS[status.mark]} size={14} />}
                {status.heard !== "" && <span style={visuallyHidden}>{status.heard}</span>}
              </span>
              {status.others !== null && <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{status.others}</span>}
            </span>
          )}
          {!shares && (
            <AudienceWord kind={audienceLook(page.audience.kind)} quiet>
              {audienceInWords(page.audience, dmCount)}
            </AudienceWord>
          )}
          {/* The save status (section 5.5), read out as it changes. Its name says what it is without "Status", the field's label. */}
          <span ref={statusLine} role="status" aria-label="Autosave" style={{ marginLeft: "auto", minWidth: 0, display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: space(2), color: autosave?.tone === "warning" ? color.dangerText : color.textMuted }}>
            {/* The words wrap: the line for a device that keeps no copy is longer than a phone is wide. As a flex item they
                move under the row's other words first, so short words keep to one line. */}
            <span style={{ display: "grid", gridTemplateColumns: "minmax(0, auto)", justifyItems: "end", minWidth: 0 }}>
              {/* The room of "Saving…", or of the longer words for which it comes while a text waits. A press on what stands
                  under them leaves the field and starts the save, so a line more or less here would move that away between the
                  finger's down and its up. */}
              {canEdit && <span data-room={waits ? EDITOR_WORDS.notSavedYet : EDITOR_WORDS.saving} aria-hidden="true" style={{ gridArea: "1 / 1", visibility: "hidden" }} />}
              {autosave && <span style={{ gridArea: "1 / 1", minWidth: 0, overflowWrap: "anywhere" }}>{autosave.words}</span>}
            </span>
            {autosave?.detail && <span>{autosave.detail}</span>}
          </span>
        </div>
        {(shares || names) && (
          <div style={{ marginTop: gap.within - gap.between, minWidth: 0 }}>
            <AudienceControl
              page={page}
              sharing={sharing}
              state={shared}
              dmCount={dmCount}
              wide={wide}
              beside={names ? <AliasBox page={page} open={aliasOpen} onClick={() => openAlias(!aliasOpen)} /> : null}
            />
          </div>
        )}
        {names && aliasOpen && namesValues !== null && valuesState !== null && (
          <div ref={aliasCard} style={{ marginTop: gap.within - gap.between, minWidth: 0 }}>
            <AliasCard page={page} values={namesValues} state={valuesState} />
          </div>
        )}
        {forWhom.length > 0 && (
          <div style={{ marginTop: gap.within - gap.between, minWidth: 0 }}>
            <AudienceGroups groups={forWhom} />
          </div>
        )}
        {/* An archived campaign's DM still reads the history, but hears of no change there, as a share answered after the archive would tell. */}
        <ChangeHeard state={archived ? null : shared} />
        {!archived && shared?.error != null && !shared.picking && <ChangeRefused>{shared.error}</ChangeRefused>}
        <ItemHeard reveals={changing} />
        {changing !== null && <RevealPicker reveals={changing} page={page} secret={secretText} dmCount={dmCount} wide={wide} />}
        {formerDm && (
          <p role="status" style={{ margin: 0, lineHeight: leading.body, overflowWrap: "anywhere" }}>
            {SECRET_WORDS.formerDm}
          </p>
        )}
        <CoverLine covers={covers} state={coverState} sheetOpen={sheetShown} refocus={focusCover} />
        {sheetShown && sheet !== null && covers !== null && coverState !== null && <CoverSheet campaignId={campaignId} page={page} budget={budget} covers={covers} state={coverState} open={sheet} wide={coverWide} close={() => setSheet(null)} />}
        {added !== null && (
          <p role="status" style={{ margin: 0, lineHeight: leading.body, overflowWrap: "anywhere" }}>
            {added}
          </p>
        )}
        {page.trashed && page.trash !== null && !editorTrashLine && (
          <TrashedLine words={trashedPageWords(page.trash.purgeAt)} restore={mayRestore ? () => void restore() : null} busy={restoring} />
        )}
        {restoreError !== null && (
          <p role="status" style={{ margin: 0, color: color.dangerText, lineHeight: leading.body, overflowWrap: "anywhere" }}>
            {restoreError}
          </p>
        )}
        {!wide &&
          (readsAlone(state) ? (
            <PageFacts page={page} calls={calls} />
          ) : (
            <DetailsFold page={page} calls={calls} refused={refusedIn(state, valuesState, aliasOpen)} open={detailsOpen} setOpen={setDetailsOpen}>
              {panel("fields")}
            </DetailsFold>
          ))}
        <EditorBoundary key={page.id} body={page.body} links={page.links} images={page.images} secrets={page.secrets} labels={page.labels} campaignId={campaignId}>
          <Suspense fallback={<PageBody body={page.body} links={page.links} images={page.images} secrets={page.secrets} labels={page.labels} campaignId={campaignId} reads={!canEdit} />}>
            <PageEditor
              key={page.id}
              page={page}
              campaignId={campaignId}
              canEdit={canEdit}
              readOnly={page.trashed ? "trashed" : archived ? "archived" : !page.canEdit ? "read_only" : null}
              narrow={narrow}
              store={store}
              read={() => store.readNow()}
              saveBody={(req, signal, after) => store.saveBody(req, signal, after)}
              beforeClose={(run) => store.beforeClose(run)}
              onStatus={setSaveStatus}
              barStatus={autosave === null || barWords === null || statusSeen ? null : { words: barWords, warns: autosave.tone === "warning", kind: `${autosave.words} ${autosave.news ?? 0} ${saves}` }}
              campaignMoved={retry}
              keepKey={keepKey}
              copies={!preview}
              calls={calls}
              canCreate={!preview && makesPages(role, archived)}
              audience={role === "dm" ? "dms" : "author"}
              restore={mayRestore ? { run: () => void restore(), busy: restoring } : null}
              trashLine={setEditorTrashLine}
              images={uploads}
              formerDm={() => setFormerDm(true)}
              keep={(entry, signIn) => {
                if (preview) return;
                // Asked as the editor closes, once its last saves are answered: the store says then whether the page is still there.
                const now = store.snapshot();
                if (entry === null || now.sessionChanged || now.view === "gone") dropKept(keepKey, signIn);
                else keepText(keepKey, entry, signIn);
              }}
            />
          </Suspense>
        </EditorBoundary>
        {!wide && <div style={{ marginTop: gap.section - gap.between }}>{panel("links")}</div>}
      </PageColumn>
    </PageProvides>
  );
}

/** What the parts of a page ask of its screen: how to change who sees one of them, and where its text says a name. */
function PageProvides({ revealing, text, children }: { revealing: Revealing | null; text: PageText; children: ReactNode }) {
  return (
    <RevealingContext value={revealing}>
      <PageTextContext value={text}>{children}</PageTextContext>
    </RevealingContext>
  );
}

/**
 * The title as a writer's single-line field, which wraps to keep the title
 * whole: Enter and blur save it, and so does a pause of a second, which
 * the store keeps. A line break pasted in becomes a space. What it shows
 * is the store's title draft, else the page as last answered.
 */
function TitleField({ store, state, box: ref }: { store: PageStore; state: PageState; box: RefObject<HTMLTextAreaElement | null> }) {
  const value = textOf(state, TITLE);
  const error = state.drafts[TITLE]?.error ?? null;
  const look = useLook();
  const titleStyle = useTitleStyle();

  const fit = useCallback(() => {
    const box = ref.current;
    if (!box) return;
    box.style.height = "auto";
    box.style.height = `${box.scrollHeight}px`;
  }, []);
  useLayoutEffect(fit, [fit, value, look, titleStyle.fontSize]);
  // The title wraps anew when a phone is turned, when the interface size changes its column, and when its font arrives after it was drawn.
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    let width = box.offsetWidth;
    const unwatch = watchSize(box, () => {
      if (box.offsetWidth === width) return;
      width = box.offsetWidth;
      fit();
    });
    document.fonts.addEventListener("loadingdone", fit);
    return () => {
      unwatch();
      document.fonts.removeEventListener("loadingdone", fit);
    };
  }, [fit]);

  return (
    <>
      <textarea
        ref={ref}
        aria-label="Title"
        {...SAVES_ITSELF}
        rows={1}
        value={value}
        spellCheck
        aria-invalid={error !== null || undefined}
        aria-describedby={asksOf(state, TITLE) === null ? undefined : TITLE_ASKS}
        onChange={(e) => store.dispatch({ type: "type", key: TITLE, value: e.target.value.replace(/[\r\n]+/g, " ") })}
        onBlur={() => store.dispatch({ type: "submit", key: TITLE })}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            store.dispatch({ type: "submit", key: TITLE });
          }
        }}
        style={{ ...titleStyle, display: "block", width: "100%", boxSizing: "border-box", resize: "none", overflow: "hidden", minHeight: touch, padding: 0, margin: 0, border: 0, borderRadius: radius.md, background: "transparent", color: color.text, fontFamily: "inherit" }}
      />
      {error !== null && (
        <p role="status" style={{ margin: `${space(1.5)}px 0 0`, color: color.dangerText, lineHeight: leading.body }}>
          {error}
        </p>
      )}
    </>
  );
}

/** The question under the title, which describes it. */
const TITLE_ASKS = "title-asks";

/** Why something in the page's fields was not saved or read, or that one of them asks first, for the line that keeps them out of sight. The title and the alias's card say their own. */
function refusedIn(state: PageState, values: TrueValuesState | null, aliasOpen: boolean): string | null {
  const field = Object.entries(state.drafts).find(([key, draft]) => key !== TITLE && draft.error !== null)?.[1].error;
  const value = values?.error != null && !(aliasOpen && values.error.part === TITLE_PART) ? values.error.words : null;
  const problem = Object.entries(values?.problems ?? {}).find(([place]) => place !== ALIAS_NAME)?.[1];
  const asks = Object.keys(state.drafts).find((key) => key !== TITLE && asksOf(state, key) !== null);
  const asking = asks === undefined || state.server === null ? null : fieldNotSaved(fieldOf(state.server.type, partOf(asks))?.label ?? asks);
  return state.notice ?? state.readError ?? field ?? state.namesError ?? problem ?? value ?? asking;
}

/**
 * The line over a page in the trash, with **Restore** for a writer of an
 * open campaign (section 5.10, Appendix G).
 */
function TrashedLine({ words, restore, busy }: { words: string; restore: (() => void) | null; busy: boolean }) {
  const narrow = useNarrow();
  return (
    <div role="status" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within, padding: gap.between, borderRadius: radius.md, border: `1px solid ${color.controlBorder}`, background: color.surfaceRaised }}>
      <p style={{ margin: 0, flex: "1 1 240px", lineHeight: leading.body, overflowWrap: "anywhere" }}>{words}</p>
      {restore !== null && (
        <div style={{ flex: narrow ? "1 1 100%" : "0 0 auto" }}>
          <Foot>
            <Button kind="main" aria-busy={busy || undefined} doing={DOING.restore} onClick={restore}>
              {TRASH_WORDS.restore}
            </Button>
          </Foot>
        </div>
      )}
    </div>
  );
}

/**
 * The lines of the page's menu (⋯, "Page actions"), which hangs under its
 * button over the page:
 * a DM's **Preview as** (`previewAs`, section 5.4), disabled while a copy
 * is under way (D-261208-1), **Add a cover…** while the page has none
 * (docs/design/m4b-covers.md, section 8), then **Duplicate**, which sends the page's
 * last writes, copies it and opens the copy
 * (docs/design/m4-audiences.md, section 5.6), **Change type** with its
 * list on the line, whose step shows once another type is picked and says
 * which fields would go (section 5.3, D-261202-17) in the room of the
 * longest, so no other choice moves a button, and set apart
 * **Delete page**, which moves the page to the trash at once and opens its
 * type's list, which offers **Undo** (section 5.10). The page's store
 * closes first, so the page's last writes go before it moves
 * (D-261202-33). The page's screen makes the copy (`copy`), and while it
 * does the menu's other lines do nothing.
 */
function PageActions({
  page,
  store,
  state,
  session,
  campaignId,
  moved,
  changed,
  previewAs,
  copy,
  copying,
  copyError,
  addCover,
  history,
}: {
  page: Page;
  store: PageStore;
  state: PageState;
  session: ScreenSession;
  campaignId: string;
  moved: () => void;
  changed: () => void;
  previewAs: ReactNode;
  copy: () => void;
  copying: boolean;
  copyError: string | null;
  addCover: { online: boolean; busy: boolean; open: () => void } | null;
  /** The page's history as the DM last read it, which says whether a value Change type drops was ever shared, or null while it cannot tell (`removalHistory()`). */
  history: readonly HistoryChange[] | null;
}) {
  const [picked, setPicked] = useState<PageType | null>(null);
  // The change sent from here. Its step waits as it stood until the menu closes, though the page has its new type a
  // moment before, so the menu goes by the person's own press (`useGuardAsTaken()`).
  const [sent, setSent] = useState<{ to: PageType; words: string } | null>(null);
  // The page can come to have the type picked here, from a change that went out before.
  const to = sent?.to ?? (picked === page.type ? null : picked);
  // A menu still open closes with the focus in it or on its button, since it goes as the focus goes anywhere else.
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const [coverOffline, setCoverOffline] = useState(false);
  const busy = sent !== null || typeChanging(state);
  const error = state.typeError;
  // A DM's `fields` hold each value only some read, so a dropped key drops that value, and its reveal history goes with it (B4-FABLE-4).
  const stepWords = (type: PageType): string => {
    const dropped = keptFields(page.type, type, page.fields).dropped;
    if (dropped.length === 0) return PAGE_WORDS.typeKeepsAll;
    const sharedDropped = (page.values?.parts ?? []).filter((p) => p.part !== "title" && dropped.includes(p.part) && everShared(p, history)).map((p) => p.part);
    return changeTypeWords(page.title, type, dropped, page.type, sharedDropped);
  };
  const change = async (type: PageType) => {
    if (busy) return;
    setSent({ to: type, words: stepWords(type) });
    const done = await store.changeType(type);
    if (!shown.current) return;
    if (done) changed();
    else setSent(null);
  };

  return (
    <>
      {previewAs}
      {addCover !== null && (
        // **Add a cover** for a writer while the page has none (docs/design/m4b-covers.md, section 8), off offline but not
        // `disabled`, so a tap still says why. While a cover write is out, as a save the sheet left behind, it opens
        // nothing, as the cover's menu does, so no second sheet waits on the first one's answer.
        <>
          <MenuLine sign="image" aria-disabled={!addCover.online || copying || undefined} aria-busy={addCover.busy || undefined} onClick={() => (copying ? undefined : addCover.online ? addCover.open() : setCoverOffline(true))}>
            {COVER_WORDS.addLine}
          </MenuLine>
          {coverOffline && !addCover.online && <MenuWords>{COVER_WORDS.offline}</MenuWords>}
        </>
      )}
      <MenuLine sign="copy" aria-busy={copying || undefined} doing={DOING.duplicate} onClick={copy}>
        Duplicate
      </MenuLine>
      {copyError !== null && <MenuWords tone="refused">{copyError}</MenuWords>}
      <MenuPick
        sign="shapes"
        id="change-type"
        label="Change type"
        disabled={copying}
        waits={sent !== null}
        value={to ?? page.type}
        // Its own type is no choice, also once the page has another one.
        onChange={(e) => setPicked(e.target.value === page.type ? null : (e.target.value as PageType))}
        options={PAGE_TYPE_KEYS.map((t) => (
          <option key={t} value={t}>
            {PAGE_TYPES[t].label}
          </option>
        ))}
      />
      {to !== null && (
        // Only once another type is picked.
        <TypeStep key={to} words={sent?.words ?? stepWords(to)} room={PAGE_TYPE_KEYS.filter((t) => t !== page.type).map(stepWords)}>
          <Button kind="main" disabled={copying} aria-describedby="type-step" aria-busy={busy || undefined} doing="Changing the type" onClick={() => void change(to)}>
            Change type
          </Button>
        </TypeStep>
      )}
      {error !== null && <MenuWords tone="refused">{error}</MenuWords>}
      <MenuDivider />
      <MenuLine
        kind="remove"
        sign="trash-2"
        disabled={copying}
        onClick={() => {
          // A title typed and not yet answered goes before the page moves, so the list names the page by it.
          const title = pageTitle(textOf(state, TITLE)) ?? page.title;
          void deletePage({ session, campaignId, pageId: page.id, title, type: page.type, drained: closeNow(campaignId, page.id, store), moved });
          navigate(sectionPath(campaignId, sectionOfType(page.type)));
          window.scrollTo(0, 0);
        }}
      >
        {TRASH_WORDS.deletePage}
      </MenuLine>
    </>
  );
}

/**
 * The step that changes the type, under what the page would lose. The words
 * hold the room of the longest step any type has, so another choice moves
 * nothing. What another DM fills in or shares meanwhile adds to them in
 * place, so no press counts for a moment after they change. Another choice
 * is a step of its own, by its `key`, whose words the DM asked for.
 */
function TypeStep({ words, room, children }: { words: string; room: string[]; children: ReactNode }) {
  const guard = usePressGuard([words]);
  return (
    <div {...guard} style={{ display: "flex", flexDirection: "column", gap: gap.between, padding: `${gap.within}px ${MENU_STEP_EDGE}px ${gap.within}px ${MENU_WORDS_EDGE}px` }}>
      <HeldRoom id="type-step" room={room} style={{ lineHeight: leading.body, overflowWrap: "anywhere" }}>
        {words}
      </HeldRoom>
      <Foot>{children}</Foot>
    </div>
  );
}
