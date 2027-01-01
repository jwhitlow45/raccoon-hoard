import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { editorExtensions } from "#shared/editor/extensions.ts";
import type { BodyJson } from "#shared/editor/check.ts";
import type { Audience, LinkMap, Page } from "#shared/pages.ts";
import { fieldOf, OTHER_NAMES, type PageType } from "#shared/pageTypes.ts";
import { Add, AddLine } from "../components/Add.tsx";
import { AskStep } from "../components/AskStep.tsx";
import { Button } from "../components/Button.tsx";
import { Foot } from "../components/Foot.tsx";
import { LinkPreviewCard } from "../components/LinkPreview.tsx";
import { PAGE_END_ROOM } from "../components/PageColumn.tsx";
import { usePressGuard } from "../components/rowsInPlace.ts";
import { guardDoubleTap } from "../components/doubleTap.ts";
import { EDIT_FIXES, loadsShownBody, type Halt, type SaveOutcome, type SaveRequest } from "../lib/autosave.ts";
import { onConnection, useOnline } from "../lib/connection.ts";
import { copyForgotten, device } from "../lib/device.ts";
import { SECRET_WORDS } from "../lib/secretWords.ts";
import type { Edits, KeptField, KnownRecord } from "../lib/deviceStore.ts";
import { dmAnswer, fencedAsk, fenceNow, stands, type Fence } from "../lib/fence.ts";
import { Hold } from "../lib/hold.ts";
import { EDITOR_WORDS, haltWords, keptFieldWords, keptTitleWords, shownStatus, statusWords, strayWords, waitingWords, type StatusLine } from "../lib/editorWords.ts";
import { deletesInCopy, dropKept, onKept, peekKept, tabDeletes, type Kept } from "../lib/keptText.ts";
import type { SecretDeletes } from "../lib/secretDeletes.ts";
import { holdsDeletionsAlone, keptLabel, PageCopy, takenAt, type Carried, type PageRead } from "../lib/pageCopy.ts";
import type { LinkCalls } from "../lib/linkCalls.ts";
import { BODY_MAX_IMAGES } from "#shared/editor/check.ts";
import { imageAddress, previewQuery } from "../lib/imageAddress.ts";
import type { ImageCalls } from "../lib/imageCalls.ts";
import { checkImageFile, PickError } from "../lib/imageUpload.ts";
import { IMAGE_WORDS } from "../lib/imageWords.ts";
import { LinkPreviews } from "../lib/linkPreview.ts";
import { unlinkedWords } from "../lib/linkWords.ts";
import { navigate } from "../lib/navigation.ts";
import { pagePath } from "../lib/router.ts";
import { TRASH_WORDS, trashedMeanwhileWords } from "../lib/trashWords.ts";
import { sizeNote } from "../lib/pageSize.ts";
import { partOf } from "../lib/typedEdits.ts";
import { takePageMade } from "../lib/pageMade.ts";
import { goesAgain, strays, TITLE, unsentDrafts, unsentProperties } from "../lib/pageState.ts";
import type { PageStore } from "../lib/pageStore.ts";
import { inLayout } from "../lib/scale.ts";
import { accountId, sessionGeneration, signedOut } from "../lib/session.ts";
import { color, font, gap, leading, radius, touch, wholeLine } from "../lib/theme.ts";
import { addUnsaved, useUnsaved } from "../live/reload.ts";
import "../editor.css";
import { onceComposed } from "./composing.ts";
import { addTextAtEnd, isEmptyLine, mentionsOf, refusedHandles, removeImages, removeMentions, startingContent } from "./content.ts";
import { DeletedSecret, deletedIndex, forgetDeleted, markDeleted } from "./deletedSecret.ts";
import { followProps, type Replay } from "../lib/copyProps.ts";
import { useInView } from "../lib/useInView.ts";
import { useNarrow } from "../lib/useNarrow.ts";
import { DOING } from "../lib/working.ts";
import { copyBody, discardCopy, keptBody, keptText, nodeOf, readCopy, recordEdits, recordKnown, stillKnown, takeUpCopy, withoutBody, type TakenCopy } from "./deviceCopy.ts";
import { FormattingBar, type BarCover, type BarImage, type BarLinks, type BarStatus } from "./FormattingBar.tsx";
import { ImageAdding, imagesIn, isPlacement, placeAtCursor } from "./imageAdding.ts";
import { ImageFacts } from "./imageFacts.ts";
import { editsNow, imageKit, leaveWords, takeWords, useImageQueue, useStopWhenNotEditing, type SurfaceImages } from "./imageKit.ts";
import { imageExtension } from "./imageNode.tsx";
import { MentionMenuView } from "./MentionMenuView.tsx";
import { LinkView, type ShownTarget } from "./linkView.ts";
import { NameShownMark } from "./nameSpots.ts";
import { linkExtensions, MentionMenuStore, storeLabels, unlinkInEditor, type LinkActions } from "./pageLinks.ts";
import { locksSupported, PageLock, pageLockName } from "./pageLock.ts";
import { HoardEditor, TypedInLink } from "./plugins.ts";
import { PageSession, type SessionView } from "./session.ts";
import { SlashMenu, SlashStore } from "./slash.ts";
import { SlashMenuView } from "./SlashMenuView.tsx";
import { SecretEdgeKeys } from "./secretEdges.ts";
import { SecretFacts } from "./secretFacts.ts";
import { useClickBelow } from "./useClickBelow.ts";
import { usePageText } from "./usePageText.ts";
import { secretExtension } from "./secretNode.tsx";
import { addSecret, afterCursor, DeletedLinks, linkHandles, makeSecret, restoreSecret, roomForSecret, runDeleteSecret, SecretRules, showKept, type RemovedSecret, type Returned } from "./secrets.ts";
import { readPage } from "./typeOver.ts";

/*
 * A page's body (docs/design/m3-pages.md, sections 5.4 and 5.5, Appendix
 * G): TipTap on ProseMirror, in a chunk of its own that loads when a page
 * opens, so the app's first load carries none of it.
 *
 * A page a reader may write opens for editing in the one tab that takes
 * its Web Lock, with autosave, the formatting bar, `/` and the hint row.
 * Every other page renders read only: a page in the trash, an archived
 * campaign's, every page a Viewer opens, a browser without Web Locks, and
 * a page another tab is editing, which offers **Edit here**.
 *
 * The tab that edits a page keeps its unsaved edits on the device
 * (section 5.6): it takes up the page's copy with the lock, opens on its
 * body and resends its pending save first, writes the copy as it goes,
 * hands it to another tab on **Edit here**, and leaves it for the next
 * opening when a save cannot go. A page shown read only that keeps a copy
 * shows the copy's text, with **Copy my text** and, for a role that no
 * longer writes, **Discard my changes**.
 */

/** Where the editing of this page stands in this tab. */
type Mode =
  /** Read only: the reader cannot write it. */
  | "read"
  /** Asking for the page's lock. */
  | "taking"
  | "edit"
  | "no_locks"
  /** Another tab holds the lock. */
  | "other_tab"
  /** **Edit here** asked the holder, which is finishing its saves. */
  | "asking"
  /** The holder could not hand over, so this tab may take the lock from it. */
  | "refused"
  /** This tab handed the page to another. */
  | "moved"
  /** Another tab took the lock from this one. */
  | "stolen"
  /** A take-up whose sign-in moved while it waited let the page go (M3D-SEC-12). */
  | "dropped"
  /** This device sent something of the page since this screen read it, and reading it again failed, so the screen lets the page go rather than edit without that. */
  | "behind";

/** The page's lock as one run of the lock's effect holds it: `here` ends as that run's cleanup does. */
type Held = { lock: PageLock; here: Hold };

export type PageEditorProps = {
  /** The page as the page screen shows it now, which a read or a save of this editor's may have moved on since it opened. */
  page: Page;
  campaignId: string;
  /** Whether the reader may write the page now: a writer's page, out of the trash, in an open campaign. */
  canEdit: boolean;
  /** Why the page shows read only, when it does for a reason a copy kept on this device must say: null otherwise. */
  readOnly: ReadOnlyWhy | null;
  narrow: boolean;
  /** The page screen's store, whose writes the page's copy follows while this tab keeps it. */
  store: PageStore;
  /**
   * Reads the page through the page screen, which numbers its reads and
   * writes so an older answer never shows: the page as it is now, or null
   * when the read failed.
   */
  read: () => Promise<Page | null>;
  /** Sends a body save through the page screen, in the same order, `after` the save out that a closing editor's last edits follow. */
  saveBody: (req: SaveRequest, signal: AbortSignal, after: SaveRequest | null) => Promise<unknown>;
  /**
   * Runs a callback as the page screen's store starts to close, so the
   * editor hands over its last save to go with the store's other writes
   * (D-261202-33). The screen closes its store before this editor's own
   * cleanup runs, as React cleans up a parent first. Answers how to stop.
   */
  beforeClose: (run: () => void) => () => void;
  onStatus: (status: StatusLine | null) => void;
  /** What the formatting bar says of the save, while the page's own status is out of sight. */
  barStatus?: BarStatus | null;
  /** A refusal that means the campaign or the reader's role changed, so the page asks for the campaign again. */
  campaignMoved: () => void;
  /** The page's key for text kept in this tab (client/lib/keptText.ts), which this editor shows when it opens. */
  keepKey: string;
  /**
   * Whether a page shown read only shows a copy this device keeps of it.
   * False while the tab previews (docs/design/m4-audiences.md, section 5.4,
   * OPUS-27): the copy is the DM's, whose own view shows it again.
   */
  copies?: boolean;
  /**
   * Keeps what this editor held unsaved as it closes, for the page's next
   * editor, or drops the page's entry (null), under the sign-in the editor
   * opened under, which an ended one never is (M3C-ASTRA-01, M3C-ASTRA-08).
   * The page screen drops it too when its page is gone.
   */
  keep: (entry: Kept | null, signIn: number) => void;
  /** The page screen's calls for links: the match route, a page made from the menu, previews (section 5.7, 5.8). */
  calls: LinkCalls;
  /** Whether the reader may make a page from the menu, and the audience it gets, which the create row says. */
  canCreate: boolean;
  audience: Audience;
  /**
   * **Restore page**, for a page moved to the trash while it was written,
   * when the reader may restore it, and whether a restore is out: the line
   * over the text then says who moved it and offers it (Appendix G). Null
   * when the reader cannot restore it.
   */
  restore?: { run: () => void; busy: boolean } | null;
  /** Tells the page screen whether the line over the text says the page went to the trash, so the screen shows no second line. */
  trashLine?: (shown: boolean) => void;
  /** The page screen's upload for this page, or null where this tab adds no image, as while it previews (docs/design/m4b-images.md, section 5.6). */
  images?: ImageCalls | null;
  /**
   * Told when this editor let go of unsaved text of a DM page because the
   * account is no DM here any more, so the page screen says so
   * (docs/design/m4-audiences.md, section 5.7, D-261206-42).
   */
  formerDm?: () => void;
};

/** Why text kept as an editor closed was not saved: the refusal of its last save, or the line it already showed, or words that say to reload. */
function keptHalt(outcome: SaveOutcome | null, stopped: Halt | null): Halt {
  if (outcome?.kind === "refused") return { kind: "refused", code: outcome.code, detail: outcome.detail };
  return stopped ?? { kind: "refused", code: "not_saved", detail: {} };
}

/** Why the editor stopped as the page turned read only over words not saved: what the server refuses their save with. */
function turnedHalt(readOnly: ReadOnlyWhy | null): Halt {
  const code = readOnly === "trashed" ? "page_in_trash" : readOnly === "archived" ? "campaign_archived" : readOnly === "read_only" ? "read_only" : "not_saved";
  return { kind: "refused", code, detail: {} };
}

/** Whether this device keeps unsaved edits of the page in its copy, beside text kept in the tab. */
function copyHeld(pageId: string): boolean {
  const account = accountId();
  return account !== null && readCopy(account, pageId) !== null;
}

/** The links of text shown again, `{handle: pageId}`, wait in `view` for the save that names their targets, as they did in the editor that made them. */
function linksKept(view: LinkView, links: Readonly<Record<string, string>> = {}): void {
  for (const [handle, pageId] of Object.entries(links)) view.made(handle, pageId, null);
}

export default function PageEditor({ page: latest, campaignId, canEdit, readOnly, narrow, store, read, saveBody, beforeClose, onStatus, barStatus = null, campaignMoved, keepKey, copies = true, keep, calls, canCreate, audience, restore = null, trashLine, images = null, formerDm: toldFormerDm }: PageEditorProps) {
  // The sign-in this editor opened under: what it keeps is that sign-in's, and nothing of it outlives it (M3C-ASTRA-08).
  const [signIn] = useState(sessionGeneration);
  // The page's link map and the links made here, which every view of a link reads (section 5.7), and its previews (section 5.8).
  const [linkView] = useState(() => new LinkView(latest.links, (pageId) => pagePath(campaignId, pageId), (imageId) => imageAddress(campaignId, imageId, "small", previewQuery(campaignId))));
  useEffect(() => linkView.setLinks(latest.links), [latest.links]);
  // A writer's read carries the stored label of each link row, which every mention's text then holds, outside the
  // editor's history, so no copy of it or paste names a name hidden since it opened (section 5.11, M4C3-OPUS-8).
  useEffect(() => {
    linkView.setLabels(latest.labels);
    const editor = surfaceRef.current;
    if (editor !== null) storeLabels(editor, linkView);
  }, [latest.labels]);
  const [previews] = useState(
    () =>
      new LinkPreviews({
        preview: calls.preview,
        schedule: (run, ms) => {
          const timer = setTimeout(run, ms);
          return () => clearTimeout(timer);
        },
      }),
  );
  useEffect(() => () => previews.end(), []);
  const [unlinked, setUnlinked] = useState<string[]>([]);
  // The line a save that kept secrets this editor did not show leaves, until the editor closes (M4C2-SEC-06).
  const [keptBack, setKeptBack] = useState<string | null>(null);
  /**
   * Reads the page again and puts back the secrets a save kept that the
   * editor's document left out, from that read, with a line. A read that
   * fails, or one that no longer holds them, changes nothing: the next
   * save's answer names them again.
   */
  const showKeptSecrets = async (editor: Editor, kept: readonly string[]) => {
    const fresh = await read();
    if (fresh === null || !mounted.current || editor.isDestroyed) return;
    const back = (fresh.secrets ?? []).filter((s) => kept.includes(s.id));
    onceComposed(editor.view, () => {
      const tr = showKept(editor.state, back);
      if (tr === null) return;
      editor.view.dispatch(tr);
      setKeptBack(SECRET_WORDS.keptBack(back.length));
    });
  };
  // The facts of the images the page shows, from its reads, its saves' answers and each upload's (docs/design/m4b-images.md, section 5.3).
  const [facts] = useState(() => new ImageFacts(latest.images));
  useEffect(() => facts.set(latest.images), [latest.images]);
  // Each secret's audience as the page's answer names it, which its frame shows, and the page's own (docs/design/m4-audiences.md, section 5.9).
  const [secretFacts] = useState(() => new SecretFacts(latest.secrets ?? [], latest.audience));
  useEffect(() => secretFacts.set(latest.secrets ?? [], latest.audience), [latest.secrets, latest.audience]);
  // The secrets Delete secret deleted that a save still has to name in `deleted`, the stored secrets they are named
  // against, which only the page's reads made for this DM with no preview and the saves' answers move, and the saves
  // whose outcome is not known, shared with every editor of the page in this tab (client/lib/secretDeletes.ts).
  const [deletes] = useState(() => tabDeletes(keepKey, signIn, latest.audience.kind !== "author"));
  useEffect(() => store.onDmRead((read) => deletes.read(read)), [store]);
  // The base each save goes from, as the page's store sends it, heard once a store however often the editor mounts.
  useEffect(() => deletes.follow(store), [store]);
  // A DM page, one with no owner, holds secrets, and its copy on this device is marked as a DM page's (D-261206-42).
  const dmPage = latest.audience.kind !== "author";
  // A DM page read by an account that is no DM here: whatever this tab or device kept of it unsaved was a DM's
  // document, which can hold secrets this account no longer reads, so none of it shows and the copy goes
  // (section 5.7, D-261206-42). A preview reads as its viewer, and keeps nothing of the DM's here (OPUS-27).
  const formerDm = copies && dmPage && !dmAnswer(latest);
  const formerDmRef = useRef(formerDm);
  formerDmRef.current = formerDm;
  // One object while its parts stay, so the link field's menu, made from it, lives across renders.
  const barLinks = useMemo(() => ({ view: linkView, calls, canCreate, audience, open: openPage(campaignId) }), [calls, canCreate, audience, campaignId]);
  // Text the page's last editor in this tab could not save opens here again, read only with the line that says why,
  // as after a change of role or archive, whose check closes the editor (M3C-ASTRA-01). The page's copy on the
  // device keeps that text across reloads too, and when this tab takes the page up again the copy is what it sends.
  const [restored] = useState(() => {
    const entry = formerDm ? null : peekKept(keepKey, signIn);
    linksKept(linkView, entry?.newLinks);
    return entry;
  });
  const [current, setCurrent] = useState(() => ({ page: restored ? { ...latest, body: restored.doc } : latest, generation: 0 }));
  // A refusal that means the campaign or the role changed shows the campaign as it is now. The page reads itself
  // again too, and shows read only, so the line that says why stays over the text that wasn't saved. Whether the
  // device keeps that text too decides the line's words.
  const [stopped, setStopped] = useState<Halt | null>(restored?.halt ?? null);
  // Not kept until a copy's write that landed says so, so **Reload** asks for text no write kept (H-M5A1-11).
  const [stoppedKept, setStoppedKept] = useState(() => restored !== null && restored.inCopy && copyHeld(latest.id));
  // Beside the state, for a take-up that runs before the screen draws again.
  const stoppedKeptRef = useRef(stoppedKept);
  // When the copy's record holds an older text of this tab's, after a write the device refused or had no room for, the
  // record as this tab last knew it, else null. Not the same as not kept: a record another tab took
  // or wrote since may hold its newer text, which a take-up must open (M5A1-FABLE-33, M5A1-ASTRA-20).
  const stoppedOlderRef = useRef(restored?.older ?? null);
  // The page's record on the device as this tab last knew it, by its stamp and its body (`recordKnown()`): as a
  // take-up found it, or read it when the device refused the take-up, then as each write of a copy that landed left
  // it. Null when this tab never knew it. Not by the holder's token, which the background sender's claim changes too.
  const knownRecord = useRef<KnownRecord | null>(restored?.older ?? null);
  const tellKept = (inCopy: boolean, older: KnownRecord | null) => {
    stoppedKeptRef.current = inCopy;
    stoppedOlderRef.current = older;
    setStoppedKept(inCopy);
  };
  const stoppedRef = useRef(stopped);
  stoppedRef.current = stopped;
  /** The revision the text shown after a stop builds on, so saving it again conflicts when the page moved on meanwhile. */
  const keptBase = useRef<number | null>(restored?.baseRev ?? null);
  // The newest revision this editor has had, from the body it loaded or a session's answers, kept once a session ends.
  // Revisions only rise, so the highest is the one to compare a read with.
  const known = useRef(revisionOf(latest));
  known.current = Math.max(known.current, revisionOf(current.page));
  const [mode, setMode] = useState<Mode>(canEdit ? "taking" : "read");
  const [session, setSession] = useState<PageSession | null>(null);
  const lockRef = useRef<Held | null>(null);
  const sessionRef = useRef<PageSession | null>(null);
  sessionRef.current = session;
  // The page's copy on the device (section 5.6): taken up with the page's lock, kept while this tab edits the page.
  const takenRef = useRef<TakenCopy | null>(null);
  const copyRef = useRef<PageCopy<ProseMirrorNode> | null>(null);
  // Whether this tab let the session's copy go, to another tab or a sign-in that ended, rather than never having one.
  const copyLetGo = useRef(false);
  // The copy's properties sent again and not yet stored, which a copy made for another body on the hold keeps.
  const replayRef = useRef<Replay | null>(null);
  /** Stops the copy following the page's properties. A copy the page closes with takes it over, until its last write. */
  const unfollowRef = useRef<(() => void) | null>(null);
  // The body the server stored as the page was read, beside a copy's that the editor opened on, with its revision,
  // always from one read, so a copy taken up is checked against the read whose body it opens on (M4C2-ASTRA-09).
  const serverRead = useRef<PageRead>({ body: latest.body, rev: revisionOf(latest) });
  const titleRef = useRef(latest.title);
  titleRef.current = latest.title;
  // What the copy kept for this opening: field values the type no longer has, and lines.
  const [kept, setKept] = useState<KeptField[]>([]);
  const [lines, setLines] = useState<string[]>([]);
  // A copy kept for a page this tab shows read only, with its text to copy (OPUS-9).
  const [readCopyEdits, setReadCopy] = useState<Edits | null>(null);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  /** The last saves the editor handed over as its lock let go, which the text it keeps as it closes waits on. */
  const closingRef = useRef<Promise<SaveOutcome | null>>(Promise.resolve(null));

  /**
   * Reads the page again and starts a new editor on its body, with a new
   * history (section 5.5). A failed read leaves the editor as it is. Text
   * kept after a stop stays unless the person chose to give it up: the read
   * still brings the page's newest body, which autosave starts from, so the
   * text saves from the revision it builds on and meets a conflict when the
   * page moved on (M3C-OPUS-11). Answers the read, or null.
   */
  const reload = async (replaceKept: boolean, fence: Fence | null = null): Promise<PageRead | null> => {
    const page = await read();
    if (page === null || (fence !== null && !stands(fence))) return null;
    serverRead.current = { body: page.body, rev: revisionOf(page) };
    if (replaceKept || stoppedRef.current === null) setCurrent((c) => ({ page, generation: c.generation + 1 }));
    return serverRead.current;
  };

  /**
   * Takes up the page's copy with the lock: the editor opens on its body,
   * and shows what it kept for this opening. Under the take-up's `fence`:
   * once the hold went to another tab, or the sign-in moved, while it
   * waited, nothing is taken and nothing shows (M3D-ASTRA-17), and the
   * answer is false. `at` is the newest read, its body and its revision
   * together. Over words the device refused to keep, `older` is the
   * record as this tab last knew it, an older text of its own. While the
   * record still holds that body, as the background sender may have
   * rewritten it, its title, names, fields and kept values come, and the
   * words stay on screen to be saved (TYP-OPUS-4). A record another tab
   * took, or wrote since, is not that: it may hold the other tab's newer
   * text, which opens (M5A1-FABLE-33, M5A1-ASTRA-20, M5A1-ASTRA-22).
   */
  const takeUp = async (account: string, fence: Fence, at: PageRead, older: KnownRecord | null): Promise<boolean> => {
    const found = await takeUpCopy(account, latest.id, fence);
    if (!stands(fence)) return false;
    const record = found !== null ? found.edits : recordEdits(account, latest.id);
    const mine = older !== null && stillKnown(older, record);
    knownRecord.current = recordKnown(record);
    const held = found !== null && mine ? { ...found, edits: withoutBody(found.edits) } : found;
    // A save the background sender built only to delete, from a read older than this one, goes no more, and a copy of
    // deletions alone opens on the page as read, with the secrets it deleted taken out, as the sender builds its save:
    // the DM's own edits, never the server's older document (M4C2-SEC-09).
    const opened = held?.edits ? takenAt(held.edits, at) : null;
    const taken = held === null || opened === null ? held : { ...held, edits: opened.edits };
    takenRef.current = taken;
    const edits = taken?.edits ?? null;
    linksKept(linkView, { ...edits?.pending?.newLinks, ...edits?.newLinks });
    const body = opened?.body ?? copyBody(edits);
    if (body !== null) setCurrent((c) => ({ page: { ...c.page, body }, generation: c.generation + 1 }));
    setKept(taken?.edits?.kept ?? []);
    setLines(taken?.edits?.lines ?? []);
    return true;
  };

  /**
   * Edits the page, at the end of a take-up whose fence still stands after
   * every wait (M3D-ASTRA-17, M3D-R3-OPUS-3). The fence was taken before
   * the lock was asked for and holds `acquisition`, the one the take-up
   * got. One whose fence fell while this run still holds that acquisition,
   * as after a sign-out the server refused, which publishes the sign-in
   * again under a new mark, takes nothing up under the new one: it lets
   * the page go, and the page offers **Edit here** again (M3D-SEC-12).
   */
  const takeUpAndEdit = async (account: string, fence: Fence, held: Held, acquisition: Hold, replaceKept: boolean | null): Promise<void> => {
    // The last edits of an editor closed in this mount, as when the role changed away and back, may still wait in the
    // page's store behind a save out. This editor starts once they went or were answered, so it sends again the save
    // that went last and never one beside it from the same base (docs/design/m4-audiences.md, section 5.9).
    await deletes.allSent();
    const fresh = replaceKept === null ? null : await reload(replaceKept, fence);
    // The person's own last words, stored since the page was read, would be missing under the word Saved, and come back
    // as somebody else's change at the next save (PLAY-1).
    if (fresh === null && store.behind() && stoppedRef.current === null && stands(fence)) {
      held.lock.letGo(acquisition);
      return setMode("behind");
    }
    const older = replaceKept !== true && stoppedRef.current !== null ? stoppedOlderRef.current : null;
    if (stands(fence) && (await takeUp(account, fence, fresh ?? serverRead.current, older))) return setMode("edit");
    if (!acquisition.holds() || !held.here.holds()) return;
    held.lock.letGo(acquisition);
    setMode("dropped");
  };

  /** This tab no longer keeps the page's copy: another tab took the page, or the epoch moved. */
  const letCopyGo = () => {
    copyLetGo.current = copyRef.current !== null || copyLetGo.current;
    copyRef.current?.end();
    copyRef.current = null;
    store.keepCopies(null);
  };

  // The page's lock, held while this tab edits it (D-261202-27).
  useEffect(() => {
    if (!canEdit) {
      // The page turned read only over words typed here, whose last save is only now on its way. The editor stops over
      // them at once, before any answer, so they stay the text on screen with the line that says why.
      const left = sessionRef.current;
      if (left !== null && !left.settled() && stoppedRef.current === null) {
        keptBase.current = left.storedRevision();
        // What the record holds comes with the closing of the copy, which the lock's cleanup has already taken.
        tellKept(left.view().copy !== "unkept", stoppedOlderRef.current);
        setStopped(turnedHalt(readOnly));
      }
      setMode("read");
      return;
    }
    const account = accountId();
    if (!locksSupported() || account === null) {
      setMode(account === null ? "read" : "no_locks");
      return;
    }
    const lock = new PageLock(pageLockName(account, latest.id), {
      handOff: () => sessionRef.current?.handOff() ?? Promise.resolve(true),
      lost: (why) => {
        letCopyGo();
        setMode(why);
      },
    });
    const here = new Hold();
    const held: Held = { lock, here };
    lockRef.current = held;
    // Fenced before the lock is asked for, as this tab's own earlier hold may keep it a while (M3D-SEC-12).
    void fencedAsk(here, () => lock.tryTake(), (acquisition) => acquisition).then(async ({ got }) => {
      if (got === null) {
        if (here.holds()) setMode("other_tab");
        return;
      }
      // After this tab's own earlier hold, whose last save may have landed after the page was read, the page is read again.
      // So it is under text kept after a stop. This device's copy sender may have saved that text under a hold that
      // ended before this asked, while a read the page still shows was out. The kept text saves from the revision it
      // builds on, so it must meet the page as stored now, or it meets its own save as a conflict (M3C-OPUS-7).
      // So is one whose kept copy went before this asked, sent by this tab's sender as the editor's code was still on its
      // way, or by another tab: the read on screen may be from before it (PLAY-1).
      await takeUpAndEdit(account, got.fence, held, got.acquisition, lock.followedHere || stoppedRef.current !== null || store.behind() ? false : null);
    });
    return () => {
      here.end();
      lockRef.current = null;
      // The page closes: what was not yet sent goes once, and the tab keeps the lock until it lands, so a page left
      // a moment after typing keeps that typing, and the next tab to take it reads it. This cleanup runs before the session's.
      // When the whole screen closes, the store's close has already taken the session's last save (below).
      const leaving = sessionRef.current;
      const copy = copyRef.current;
      copyRef.current = null;
      // A session that never got a copy, as when the device refused the take-up, leaves whatever the record held before
      // it, which is older than its words. One whose copy went to another tab leaves that tab's text (M5A1-FABLE-33).
      const older = () => ((copy !== null ? copy.older() : !copyLetGo.current) ? knownRecord.current : null);
      const unfollow = unfollowRef.current;
      unfollowRef.current = null;
      // **Reload** counts the text this session held unsaved until its last saves are answered, however they end, so
      // no check lands between the session leaving and the editor's stop, or the kept text, taking it up (M5A1-ASTRA-14).
      const handing = leaving !== null && !leaving.settled() ? addUnsaved({ unsaved: () => true }) : null;
      const sent = leaving ? leaving.close() : Promise.resolve(null);
      // The copy keeps what the last writes leave unacknowledged, once the store has sent them, then lets the page go.
      // Edits still unsent then stay in the copy, behind the save it records as going, and never go after it is let go.
      // It follows the properties until then, so a title answered after the page closed leaves it: one that stayed
      // would go again at the page's next opening, over a newer name.
      const closing = sent.then(async (outcome) => {
        if (copy !== null) {
          await store.propertiesAnswered();
          store.holdUnsent();
          await copy.close();
          store.keepCopies(null);
          // Its last write holds the tab's deletions and a save whose answer was lost too, once that write landed and
          // the release found the copy still this tab's.
          deletesInCopy(keepKey, signIn, copy.state() !== "unkept");
        }
        // The copy's last write says whether the device holds the words typed last, or an older text (TYP-OPUS-4). With
        // no session nothing was typed since, so what was known stands. A session that never got a copy, or whose copy
        // another tab took, has none kept.
        if (copy !== null && leaving !== null) tellKept(copy.state() !== "unkept", older());
        else if (leaving?.view().copy === "unkept") tellKept(false, older());
        unfollow?.();
        return outcome;
      });
      closingRef.current = closing;
      lock.closeAfter(closing);
      // An editor still on screen, as when the page turned read only under it, says why the last edits it handed
      // over were refused, as for any refused save, and keeps them on screen to copy.
      void sent
        .then((outcome) => {
          if (!mounted.current || outcome?.kind !== "refused") return;
          keptBase.current = leaving?.storedRevision() ?? null;
          // The copy's last write so far: its closing, which comes after this, tells what the device holds in the end.
          tellKept(copy !== null && copy.state() !== "unkept", older());
          // The ref at once, not at the next render, so the check counts the stop from this moment.
          const halt = keptHalt(outcome, null);
          stoppedRef.current = halt;
          setStopped(halt);
        })
        .catch(() => undefined)
        .finally(() => handing?.());
    };
  }, [canEdit, latest.id]);

  // As the editor closes, text it held unsaved is kept for the page's next editor in this tab, once its last saves
  // are answered: dropped when they stored it, kept with the refusal's words when not (M3C-ASTRA-01). This cleanup
  // runs after the lock's, which hands those saves over.
  const surfaceRef = useRef<Editor | null>(null);
  useEffect(() => {
    if (restored) dropKept(keepKey, signIn);
    const stop = onKept(keepKey, signIn, (entry) => {
      // Text kept as another editor of the page closed, after this one opened, shows here unless this one has its own.
      if (sessionRef.current && !sessionRef.current.settled()) return;
      if (formerDmRef.current) {
        dropKept(keepKey, signIn);
        return;
      }
      linksKept(linkView, entry.newLinks);
      keptBase.current = entry.baseRev;
      setCurrent((c) => ({ page: { ...c.page, body: entry.doc }, generation: c.generation + 1 }));
      tellKept(entry.inCopy && copyHeld(latest.id), entry.older);
      // The ref before the kept entry goes, so the check never finds the text in neither.
      stoppedRef.current = entry.halt;
      setStopped(entry.halt);
      dropKept(keepKey, signIn);
    });
    return () => {
      stop();
      const leaving = sessionRef.current;
      const held = stoppedRef.current;
      const unsaved = held !== null || (leaving !== null && !leaving.settled());
      const doc = surfaceRef.current?.getJSON() as BodyJson | undefined;
      if (!unsaved || doc === undefined) return;
      // A session that stopped on its own, as past the size bound, says why with its own line.
      const halt = held ?? leaving?.view().halt ?? null;
      const base = keptBase.current;
      const fallback = known.current;
      // The editor's own count ends with this cleanup, and the text reaches the kept map only once the last saves are
      // answered, after the device's copy closes where there is one. **Reload** counts it in between (M5A1-ASTRA-14).
      const handing = addUnsaved({ unsaved: () => true });
      // Its base is read once its last saves are answered: the highest revision they stored (M3C-OPUS-12). A closing
      // that failed stored nothing it can tell, so the text is kept as unsaved, and as the tab's alone, since the copy's
      // last write may never have come: over the record as this tab last knew it, which the next take-up leaves out
      // only while the record still holds it (M5A1-FABLE-34).
      void closingRef.current
        .then(
          (outcome) => ({ outcome, closed: true }),
          () => ({ outcome: null, closed: false }),
        )
        .then(({ outcome, closed }) => {
          const baseRev = leaving ? Math.max(base ?? 0, leaving.storedRevision()) : (base ?? fallback);
          // The deletions and a save whose answer was lost stay with the tab's deletions, which the next editor shares.
          keep(outcome?.kind === "saved" ? null : { doc, baseRev, newLinks: linkView.newLinks(doc), halt: keptHalt(outcome, halt), inCopy: closed && stoppedKeptRef.current, older: closed ? stoppedOlderRef.current : knownRecord.current }, signIn);
        })
        .finally(handing);
    };
  }, []);

  // The screen's store closes before this editor's cleanup runs, so the session hands its last save over then, while
  // the store still takes writes, and the save goes with the store's others (D-261202-33).
  useEffect(() => beforeClose(() => void sessionRef.current?.close()), []);
  // **Duplicate** copies what is stored, so the session sends its last edits at once first, and the screen stays open.
  useEffect(() => store.beforeCopy(() => sessionRef.current?.finish() ?? Promise.resolve(true)), []);
  // **Reload** in the live banner asks first while the editor holds text the server has not stored, a stopped or
  // restored editor's included, and writes the page's copy at once before it looks, while the store's `settle()` sends
  // the session's last edits (client/live/reload.ts).
  useUnsaved({
    unsaved: () => stoppedRef.current !== null || (sessionRef.current !== null && !sessionRef.current.settled()),
    settle: () => copyRef.current?.flush() ?? Promise.resolve(),
  });

  // Another tab signed out or in, or this one signed out: this tab's copy and saves stop at once, before storage
  // is cleared, and the screen around the editor closes (section 5.6).
  useEffect(
    () =>
      device().epochs.onLost(() => {
        copyRef.current?.end();
        sessionRef.current?.end();
        // The writes the copy held, and its properties sent again, go from the page's store too (M3D-SEC-03).
        letCopyGo();
      }),
    [],
  );

  // Autosave, while this tab edits the page, from the body the editor opened with: the editor's own
  // document, since ProseMirror compares documents of one schema, and the editor builds its own.
  // The editor on screen and the body it was made for: autosave starts only on the one made for the body shown now,
  // so a copy taken up with the lock is never spent on the editor it is about to replace.
  const [shownSurface, setSurface] = useState<{ editor: Editor; generation: number } | null>(null);
  const surface = shownSurface?.generation === current.generation ? shownSurface.editor : null;
  surfaceRef.current = shownSurface?.editor ?? null;
  // An editor made for text kept on this tab or device can hold labels a hide changed since: they follow the page's.
  useEffect(() => {
    if (shownSurface !== null) storeLabels(shownSurface.editor, linkView);
  }, [shownSurface]);
  useEffect(() => {
    if (mode !== "edit" || !surface) return;
    const since = sessionGeneration();
    // Editing that comes back over text kept after a stop, or over a body older than one this editor saved, starts
    // from the page's newest body, so that text counts as unsaved and never reads Saved. Kept text saves from the
    // revision it builds on, so a page that moved on meanwhile meets it as a conflict (M3C-OPUS-7). A copy taken up
    // with edits to send stands in for both: autosave resumes from it instead.
    const kept = stoppedRef.current !== null;
    const behind = kept || known.current > revisionOf(current.page);
    let stored = surface.state.doc;
    // Kept text the page already stores, as once this device's copy sender saved it, has nothing left to send, so
    // autosave goes on from the page's revision. From the base the text built on, its next edit would meet its own
    // save as a conflict (FLK1-OPUS-1).
    let keptStored = false;
    if (behind) {
      try {
        stored = surface.schema.nodeFromJSON(latest.body);
        keptStored = kept && stored.eq(surface.state.doc);
      } catch {
        // The page's body passed the server's check, so this does not happen. The editor's own then stands for it.
      }
    }
    const rev = kept && keptBase.current !== null && !keptStored ? keptBase.current : behind ? revisionOf(latest) : revisionOf(current.page);
    keptBase.current = null;
    setStopped(null);
    let made: PageSession | null = null;
    // The copy taken up with the lock goes to the first editor alone. A later one on the same hold, as after another
    // device's newer body shown again, Use the newer page or kept text reloaded, gets a copy of its own on the same
    // guard, made from the body shown, with the properties, the drafts and the kept values carried over, so the copy
    // never keeps a body the editor no longer shows (M3D-ASTRA-03).
    let taken = takenRef.current;
    takenRef.current = null;
    const previous = copyRef.current;
    let carried: Carried | undefined;
    if (taken === null && previous !== null && !previous.ended()) {
      taken = { guard: previous.guard(), edits: null };
      carried = previous.carry();
      previous.end();
    }
    const opened = openCopy(taken, surface, { rev, doc: stored }, serverRead.current.body, campaignId, () => titleRef.current, carried, linkView, { deletes, dm: dmPage }, {
      stopped: (why) => {
        if (why === "ended") device().epochs.heard();
        made?.end();
        letCopyGo();
        if (why === "taken" && mounted.current) setMode("stolen");
        // The page's copy went with a `404` another flow met: the page is read, and says it is gone (M3D-R4-OPUS-3).
        if (why === "gone") void read().then((page) => page !== null && mounted.current && setMode("stolen"));
      },
      changed: () => {
        made?.copyChanged();
        // Values kept apart as the copy's properties are answered show at once, not only at the next opening (M3D-R2-OPUS-2).
        const now = copyRef.current?.carry().kept;
        if (now !== undefined) setKept((shown) => (JSON.stringify(shown) === JSON.stringify(now) ? shown : now));
        // So does a line the copy adds as it shows, as when it had to let a kept value go (M3D-ASTRA-19).
        const added = copyRef.current?.lines() ?? [];
        if (added.length > 0) setLines((shown) => (added.every((line) => shown.includes(line)) ? shown : [...shown, ...added.filter((line) => !shown.includes(line))]));
      },
      landed: (edits) => (knownRecord.current = recordKnown(edits)),
    });
    // The stored secrets a deletion is named against come from the page's newest read made for this DM with no
    // preview, never from a body this tab holds: the copy's draft, text kept after a stop or the editor's own document
    // (M4C2-SEC-07). A copy's edits taken up bring the deletions the copy kept and its pending save, and the tab's
    // deletions keep what the editors before this one left (client/lib/secretDeletes.ts).
    const resumed = opened.resume === null ? null : (taken?.edits ?? null);
    const earlier = resumed === null ? null : { deleted: [...(resumed.pending?.deleted ?? []), ...(resumed.deleted ?? [])], pending: opened.resume?.pending ?? null };
    deletes.start(store.dmRead(), surface.state.doc.toJSON(), earlier);
    // A save an editor before this one left with its outcome not known, which the read did not settle, goes first and
    // unchanged, as a copy's pending save does, and no new save goes before its answer (section 5.9).
    const waiting = opened.resume === null ? deletes.waiting() : null;
    const waitingDoc = waiting === null ? null : nodeOf(waiting.doc, surface.schema);
    const resume = opened.resume ?? (waiting !== null && waitingDoc !== null ? { pending: waiting, pendingDoc: waitingDoc } : null);
    // The copy records that save with its own document when it goes, as it does a pending save it took up.
    if (opened.resume === null && waiting !== null && waitingDoc !== null) opened.copy?.carries(waiting.saveId, waitingDoc);
    // The tab's deletions count as the tab's alone until this editor's copy closes over them.
    deletesInCopy(keepKey, signIn, false);
    copyRef.current = opened.copy;
    copyLetGo.current = false;
    if (opened.copy !== null) {
      const copy = opened.copy;
      store.keepCopies({ sending: (req) => copy.sending(req), current: () => copy.current() });
      // Lines show at this opening only.
      copy.linesShown();
      // A copy made for a later editor is written at once, so what the copy before it kept goes from the device.
      if (carried !== undefined) void copy.flush();
    } else store.keepCopies(null);
    made = new PageSession({
      rev: opened.rev,
      doc: resume ? surface.state.doc : stored,
      signedIn: () => sessionGeneration() === since,
      signedOut: () => signedOut(since),
      send: saveBody,
      copy: opened.copy,
      newLinks: (doc) => linkView.newLinks(doc),
      links: linkView,
      deleted: (doc) => deletes.deleted(doc),
      sent: (req) => deletes.sent(req),
      answered: (req, outcome) => deletes.answered(req.saveId, outcome),
      owes: () => deletes.owes(),
      saved: (req, answer) => {
        const links = (answer as { links?: unknown } | undefined)?.links;
        linkView.acknowledged(req.newLinks, typeof links === "object" && links !== null ? (links as LinkMap) : null);
        const shown = (answer as { images?: unknown } | undefined)?.images;
        if (Array.isArray(shown)) facts.set(shown);
        // The stored labels, the server's own, set every mention's text once autosave has taken this answer.
        const labels = (answer as { labels?: unknown } | undefined)?.labels;
        if (typeof labels === "object" && labels !== null) {
          linkView.setLabels(labels as Record<string, string>);
          queueMicrotask(() => storeLabels(surface, linkView));
        }
        // Stored secrets the save kept that this document left out, as another DM's secret behind Keep my version: the
        // editor reads the page again and shows them where they stand, never deleting one by leaving it out
        // (docs/design/m4-audiences.md, section 5.9, M4C2-SEC-06).
        const kept = (answer as { kept?: unknown } | undefined)?.kept;
        if (Array.isArray(kept) && kept.length > 0) void showKeptSecrets(surface, kept.filter((id): id is string => typeof id === "string"));
      },
      unlink: (handles) => {
        // A refused mention is never turned into text: its label is the server's, so the save waits until the DM removes
        // it (docs/design/m4-audiences.md, section 5.11, D-261206-46). A page link's text was typed, and becomes text.
        const held = mentionsOf(surface.state.doc, handles);
        const links = handles.filter((h) => !held.has(h));
        const words = unlinkInEditor(surface, new Set(links));
        linkView.forget(links);
        if (mounted.current) setUnlinked((shown) => [...new Set([...shown, ...words.map(unlinkedWords)])]);
        return held.size > 0 ? null : surface.state.doc;
      },
      onceComposed: (change) => void onceComposed(surface.view, change),
      readPage: () => readLast(surface),
      ...(resume ? { resume } : {}),
    });
    if (!resume && behind) made.edited(surface.state.doc);
    setSession(made);
    // A copy made for another body on the same hold sends nothing again: it keeps what the one before still had unstored,
    // the titles of its pages fields included (M3E-ASTRA-10).
    const follower = opened.copy === null ? null : followProps(store, opened.copy, { props: taken?.edits?.props ?? null, drafts: taken?.edits?.drafts ?? null, titles: carried?.titles ?? taken?.edits?.titles ?? null }, carried === undefined ? undefined : (replayRef.current ?? undefined));
    replayRef.current = follower?.replay ?? null;
    const unfollow = follower?.stop ?? null;
    unfollowRef.current = unfollow;
    return () => {
      // Unless the page closes, when its copy still follows its last writes (the lock's cleanup).
      if (unfollowRef.current === unfollow) {
        unfollow?.();
        unfollowRef.current = null;
      }
      setSession(null);
      known.current = Math.max(known.current, made.revision());
      // Another tab took the page, or the editor loaded another body: nothing more of this one is sent.
      made.end();
    };
  }, [mode, surface]);

  const view = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.view ?? noView);
  const halt = view?.halt ?? null;
  const copyKept = view === null || view.copy !== "unkept";
  // Property writes that met no answer go again later whatever the body's state, so the status says so for
  // them too, and warns when the device could not keep them (M3D-ASTRA-07). A copy the device refused while it
  // would hold properties, or text typed into them and not yet saved, as a field that never blurs, warns too,
  // whatever the body and the connection say, since closing the tab loses them: offline as the body would, and online
  // with words of its own that do not say offline.
  const propsHeld = useSyncExternalStore(store.subscribe, () => goesAgain(store.snapshot()));
  const propsUnsaved = useSyncExternalStore(store.subscribe, () => {
    const s = store.snapshot();
    return unsentProperties(s) !== null || unsentDrafts(s) !== null;
  });
  const browserOffline = useSyncExternalStore(onConnection, () => !navigator.onLine);
  const unanswered = useSyncExternalStore(store.subscribe, () => store.snapshot().unanswered);
  const propsUnkept = copyRef.current !== null && !copyKept && propsUnsaved;

  // A page no longer available deletes its copy (section 5.6).
  useEffect(() => {
    if (halt?.kind === "refused" && MOVED_ON.includes(halt.code)) {
      keptBase.current = sessionRef.current?.revision() ?? null;
      setStopped(halt);
      tellKept(copyKept, (copyRef.current?.older() ?? !copyLetGo.current) ? knownRecord.current : null);
      // Nothing can save the tab's deletions of a page that is gone, so **Reload** asks for none (M5A1-FABLE-35).
      if (halt.code === "not_found") deletes.discard();
      if (halt.code === "not_found" && copyRef.current !== null) {
        // The page screen shows the page gone next, and says the unsaved changes went with it.
        if (copyHeld(latest.id)) copyForgotten(latest.id);
        void copyRef.current.discard();
      }
      campaignMoved();
    }
  }, [halt]);

  // The last letters before a reload, or before a phone puts the browser away, go into the copy at once. The write waits
  // for the device's storage lock, which answers in a later turn, so it starts as the page is asked to go: at `pagehide`
  // no later turn comes (PLAY-1).
  useEffect(() => {
    if (mode !== "edit") return;
    const leaving = () => {
      if (surface) readLast(surface);
      copyRef.current?.leaving();
    };
    const hidden = () => {
      if (document.visibilityState === "hidden") leaving();
    };
    window.addEventListener("beforeunload", leaving);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("beforeunload", leaving);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [mode, surface]);

  // A page shown read only that keeps a copy says so, with its text to copy or discard.
  useEffect(() => {
    const account = accountId();
    setReadCopy(canEdit || account === null || !copies || formerDm ? null : readCopy(account, latest.id));
  }, [canEdit, latest.id, copies, formerDm]);

  // An account that is no DM here any more keeps nothing it held unsaved of a DM page in sight: text kept in the tab, a
  // session's stopped text, or the device's copy, which the page's read deletes (D-261206-42). The page screen says so.
  useEffect(() => {
    if (!formerDm) return;
    // The tab's deletions and its saves of unknown outcome are a DM's document too, so they go whatever else was kept,
    // and a promotion back sends nothing of them (M4C2-SEC-11).
    deletes.discard();
    const account = accountId();
    const kept = peekKept(keepKey, signIn) !== null || stopped !== null || readCopyEdits !== null || (account !== null && readCopy(account, latest.id) !== null);
    if (!kept) return;
    dropKept(keepKey, signIn);
    setReadCopy(null);
    setStopped(null);
    keptBase.current = null;
    serverRead.current = { body: latest.body, rev: revisionOf(latest) };
    // The text on screen may be the DM's document a stop kept, so the page as this account reads it now takes its place.
    setCurrent((c) => ({ page: latest, generation: c.generation + 1 }));
    copyForgotten(latest.id, "former_dm");
    toldFormerDm?.();
  }, [formerDm, stopped, readCopyEdits, latest]);

  // A newer body the page screen read, as it does when the tab is shown again, loads here, so a laptop left open meets
  // no conflict at its first keystroke. While the lock changes hands, Edit here reads and loads the page itself.
  // A session that stopped for good keeps its unsaved text on screen, to copy.
  useEffect(() => {
    if (mode === "taking" || mode === "asking") return;
    const unsaved = (mode === "edit" && !sessionRef.current?.settled()) || stopped !== null;
    // A reader's page carries no revision, so each body a read brings shows, as long as nothing unsaved is on screen.
    const newer = latest.bodyRev === null ? !unsaved && JSON.stringify(latest.body) !== JSON.stringify(current.page.body) : loadsShownBody(latest.bodyRev, Math.max(known.current, sessionRef.current?.revision() ?? 0), unsaved);
    if (!newer) return;
    serverRead.current = { body: latest.body, rev: revisionOf(latest) };
    setCurrent((c) => ({ page: latest, generation: c.generation + 1 }));
  }, [latest.bodyRev, latest.body, mode, session, stopped]);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!view?.waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [view?.waiting?.at]);

  useEffect(() => {
    // A session that stopped for good still says its last changes are not saved, over the page read only.
    if (mode !== "edit" || !view) return onStatus(stopped ? { words: statusWords("not_saved"), detail: null, tone: "warning" } : null);
    if (propsUnkept && !browserOffline && view.status !== "not_saved") return onStatus({ words: EDITOR_WORDS.propsUnkept, detail: null, tone: "warning" });
    const status = shownStatus({ body: view.status, held: propsHeld || propsUnkept, offline: browserOffline, unanswered });
    const detail = status === "saving" && view.waiting ? waitingWords(view.waiting.why, view.waiting.at, now, copyKept) : null;
    // With no copy on the device and no way to the server, closing the tab loses the text, so the status warns as Not saved does.
    const warns = status === "not_saved" || ((status === "offline" || status === "unreached") && !copyKept);
    onStatus({ words: statusWords(status, copyKept), detail, tone: warns ? "warning" : "quiet", news: view.news, keeps: kept.length > 0 });
  }, [mode, view, now, stopped, propsHeld, propsUnkept, browserOffline, kept, unanswered]);
  useEffect(() => () => onStatus(null), []);

  /** **Edit here**, from a tab that shows the page read only. Its fence is taken before it asks (M3D-SEC-12). */
  const editHere = async () => {
    const held = lockRef.current;
    const account = accountId();
    if (!held || account === null) return;
    setMode("asking");
    const { got } = await fencedAsk(held.here, () => held.lock.editHere(), (handoff) => (handoff.result === "granted" ? handoff.hold : null));
    if (!held.here.holds()) return;
    if (got === null) return setMode("refused");
    // The other tab wrote its newest edits and its pending save to the copy, which this tab sends first.
    await takeUpAndEdit(account, got.fence, held, got.acquisition, false);
  };

  /** **Discard and edit here**, once its step is confirmed. Its fence is taken before it asks (M3D-SEC-12). */
  const discardAndEditHere = async () => {
    const held = lockRef.current;
    const account = accountId();
    if (!held || account === null) return;
    const { got } = await fencedAsk(held.here, () => held.lock.steal(), (acquisition) => acquisition);
    if (got === null) return;
    // Nothing unsaved of this page in this tab goes either: no deletion, and no save whose answer was lost.
    deletes.discard();
    await takeUpAndEdit(account, got.fence, held, got.acquisition, true);
  };

  /** **Discard my changes**, for a copy this tab can no longer save: the copy goes, and the page shows as stored. */
  const discardMine = async () => {
    const account = accountId();
    if (account === null) return;
    if (!(await discardCopy(account, latest.id))) return;
    deletes.discard();
    setReadCopy(null);
    setStopped(null);
    serverRead.current = { body: latest.body, rev: revisionOf(latest) };
    setCurrent((c) => ({ page: latest, generation: c.generation + 1 }));
  };

  const editable = mode === "edit" && session !== null && !(halt?.kind === "refused" && MOVED_ON.includes(halt.code)) && halt?.kind !== "signed_out";

  // A page whose lock is still on its way is about to be written, so it doesn't draw as one that is only read.
  const reads = !editable && mode !== "taking" && (mode !== "edit" || session !== null);

  let notice: ReactNode = null;
  if (mode === "no_locks") notice = <Line>{EDITOR_WORDS.noLocks}</Line>;
  else if (mode === "other_tab" || mode === "moved" || mode === "stolen" || mode === "asking" || mode === "dropped" || mode === "behind") {
    const words = mode === "moved" ? EDITOR_WORDS.movedAway : mode === "stolen" ? EDITOR_WORDS.stolen : mode === "dropped" ? EDITOR_WORDS.takeUpDropped : mode === "behind" ? EDITOR_WORDS.takeUpBehind : EDITOR_WORDS.otherTab;
    notice = (
      <Line actions={<Button onClick={() => void editHere()} aria-busy={mode === "asking" || undefined} disabled={mode === "asking"}>{EDITOR_WORDS.editHere}</Button>}>{words}</Line>
    );
  } else if (mode === "refused") {
    notice = (
      <Line key="refused" removes={{ word: EDITOR_WORDS.discardAndEditHere, question: EDITOR_WORDS.discardStep, act: EDITOR_WORDS.editHereAnyway, onAct: () => void discardAndEditHere() }}>
        {EDITOR_WORDS.couldNotHandOver}
      </Line>
    );
  }

  // What a page shown read only shows. Words typed here that nobody stored come first: while the editor is stopped over
  // them it is not made again, whatever the page turned into, since a new editor would open on an older body, and
  // **Copy my text** and **Keep my version** would give that one. After them, a copy kept on this device shows its text,
  // and says why it waits. Else the page's own body shows. Only the copy that holds those words takes their place, as
  // the page is taken up again (`takeUp()`), or the person, by giving them up (`reload()`).
  const readOnlyCopy = mode === "read" && stopped === null ? readCopyEdits : null;
  const readOnlyBody = readOnlyCopy === null ? null : copyBody(readOnlyCopy);
  // A page moved to the trash while it was written says who moved it, and offers Restore page, which the reader may use (Appendix G).
  const trashedCopy = readOnlyCopy !== null && readOnly === "trashed";
  const copyLine = readOnlyCopy !== null && readOnly !== null ? (trashedCopy && restore !== null ? trashedMeanwhileWords(latest.trash?.by ?? null) : copyLineFor(readOnly)) : null;
  const shownKept = readOnlyCopy !== null ? readOnlyCopy.kept : kept;
  const shownHalt = halt ?? stopped;
  const trashed = trashedCopy || (shownHalt?.kind === "refused" && shownHalt.code === "page_in_trash");
  // Before the browser paints, so the screen's own trashed line and this one never show together, even for a frame.
  useLayoutEffect(() => trashLine?.(trashed), [trashed]);
  const trashRestore = restore === null || !trashed ? null : { ...restore, by: latest.trash?.by ?? null };

  return (
    <EditorSurface
      key={`${current.generation}:${readOnlyBody === null ? "page" : "copy"}`}
      body={readOnlyBody ?? (current.page.body as BodyJson)}
      editable={editable}
      reads={reads}
      narrow={narrow}
      barStatus={barStatus}
      session={mode === "edit" ? session : null}
      notice={
        <>
          {notice}
          <StrayTexts store={store} type={latest.type} onDevice={copyRef.current !== null && copyKept} />
        </>
      }
      copyLine={copyLine}
      lines={[...lines, ...unlinked, ...(keptBack === null ? [] : [keptBack])]}
      kept={shownKept}
      links={barLinks}
      previews={previews}
      images={{ facts, calls: images, campaignId, budget: latest.audience.kind === "author" ? (accountId() ?? "") : "dms" }}
      secrets={{ facts: secretFacts, deletes, writes: dmPage }}
      type={latest.type}
      dropField={readOnlyCopy === null ? (key) => {
        copyRef.current?.dropKept(key);
        setKept((k) => k.filter((f) => f.key !== key));
      } : null}
      view={mode === "edit" ? view : null}
      stopped={stopped}
      stoppedKept={stoppedKept}
      discardMine={(stopped?.kind === "refused" && stopped.code === "read_only") || readOnly === "read_only" ? () => void discardMine() : null}
      trashRestore={trashRestore}
      useNewer={() => {
        // The person deleted their changes: the copy forgets them on the device at once, before the newer page loads,
        // while this tab still holds the page (M3D-ASTRA-17).
        void copyRef.current?.forgetBody();
        const held = lockRef.current;
        const acquisition = held?.lock.acquisition() ?? null;
        if (held !== null && acquisition !== null) void reload(true, fenceNow(new Hold(held.here, acquisition)));
      }}
      pageId={latest.id}
      onEditor={(editor) => setSurface(editor === null ? null : { editor, generation: current.generation })}
    />
  );
}

/**
 * A page's body revision as this editor compares and saves from it. Only a
 * writer receives one (docs/design/m4-audiences.md, section 5.3), and a
 * page without one never saves, so 0 stands in: below every stored
 * revision, it never makes a read look newer than one this editor had.
 */
function revisionOf(page: Page): number {
  return page.bodyRev ?? 0;
}

/** Why a page shows read only, for the line over a copy it keeps. */
export type ReadOnlyWhy = "read_only" | "archived" | "trashed";

function copyLineFor(why: ReadOnlyWhy): string {
  switch (why) {
    case "read_only":
      return EDITOR_WORDS.readOnlyKept;
    case "archived":
      return EDITOR_WORDS.archivedKept;
    case "trashed":
      return EDITOR_WORDS.trashedKept;
  }
}

/** Has an editor read what the browser put in a moment ago, before its text goes for the last time. */
function readLast(editor: Editor): void {
  if (!editor.isDestroyed) readPage(editor.view);
}

/**
 * The page's copy for an editor that starts on `surface`, and where its
 * autosave starts: a copy taken up again resends its pending save first,
 * then its body since, from the revision the copy last heard (section 5.6).
 * Otherwise autosave starts at `start`, the stored body and its revision.
 * A copy whose body is the server's own, as after a save whose answer came
 * but whose copy was not yet cleared, has nothing to send again.
 */
function openCopy(
  taken: TakenCopy | null,
  surface: Editor,
  start: { rev: number; doc: ProseMirrorNode },
  serverBody: unknown,
  campaign: string,
  title: () => string,
  carried: Carried | undefined,
  links: LinkView,
  page: { deletes: SecretDeletes; dm: boolean },
  hooks: { stopped: (why: "ended" | "taken" | "gone") => void; changed: () => void; landed: (edits: Edits | null) => void },
): { copy: PageCopy<ProseMirrorNode> | null; rev: number; resume: { pending: SaveRequest; pendingDoc: ProseMirrorNode } | { pending: null; unsaved: true } | null } {
  if (taken === null) return { copy: null, rev: start.rev, resume: null };
  const edits = taken.edits;
  const doc = surface.state.doc;
  const pendingDoc = edits?.pending ? nodeOf(edits.pending.doc, surface.schema) : null;
  const pending = edits?.pending && pendingDoc !== null ? edits.pending : null;
  const server = nodeOf(serverBody, surface.schema);
  const bodySince = edits !== null && keptBody(edits.body) !== null && !(pending === null && server !== null && server.eq(doc));
  // Deletions alone: the editor opened on the page as read less those secrets, which saves from the read's revision.
  const alone = holdsDeletionsAlone(edits);
  const resuming = edits !== null && (pending !== null || bodySince || alone);
  const copy = new PageCopy<ProseMirrorNode>(
    {
      store: device().store,
      guard: taken.guard,
      campaign,
      title,
      same: (a, b) => a.eq(b),
      json: (d) => d.toJSON() as BodyJson,
      newLinks: (body) => links.newLinks(body),
      deleted: () => page.deletes.kept(),
      possible: (saveId) => page.deletes.possible(saveId),
      dm: page.dm,
      schedule: (run, ms) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      },
      now: () => Date.now(),
      stopped: hooks.stopped,
      changed: hooks.changed,
      landed: hooks.landed,
    },
    {
      ackRev: resuming && !alone ? edits.ackRev : start.rev,
      ackDoc: resuming ? null : start.doc,
      pending,
      pendingDoc: pending === null ? null : pendingDoc,
      latest: resuming && (bodySince || alone) ? doc : null,
      edits: edits === null ? null : { ...edits, body: null, pending: null },
      ...(carried === undefined ? {} : { carried }),
    },
  );
  if (!resuming) return { copy, rev: start.rev, resume: null };
  return { copy, rev: alone ? start.rev : edits.ackRev, resume: pending !== null && pendingDoc !== null ? { pending, pendingDoc } : { pending: null, unsaved: true } };
}

/** Refusals that mean the page, the campaign or the role moved on, so the text written since can only be copied. */
const MOVED_ON = ["campaign_archived", "read_only", "not_found", "page_in_trash"];

const noSubscribe = () => () => undefined;
const noView = (): SessionView | null => null;

/** What a line's red button takes away for good: its words, what it asks first, and the words and the act of the button that does it. A line that can come to hold another thing under the same words has a `key` for it, so no question goes on to that one. */
type Removes = { word: string; question: string; act: string; onAct: () => void };

/**
 * A line above the body, with what can be done about it. The step its red
 * button opens stands under them and moves none of them, so **Copy my
 * text** stays in reach while it asks, and no second tap lands on the
 * button that acts. `far` is a red button that asks nothing, since one
 * Undo brings back what it takes.
 */
function Line({ children, actions, removes = null, far = null, tone = "warning" }: { children: ReactNode; actions?: ReactNode; removes?: Removes | null; far?: ReactNode; tone?: "warning" | "quiet" }) {
  const narrow = useNarrow();
  const [asking, setAsking] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  // One line can say one thing after another, and a question asked of what is gone must not come up again by itself.
  if (asking && removes === null) setAsking(false);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.between, padding: gap.between, borderRadius: radius.md, border: `1px solid ${tone === "warning" ? color.controlBorder : color.border}`, background: color.surfaceRaised }}>
      <div role="status" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.between }}>
        <p style={{ margin: 0, flex: "1 1 240px", lineHeight: leading.body, overflowWrap: "anywhere" }}>{children}</p>
        {(actions || removes || far) && (
          // What takes something away needs the whole width to stand away from the rest, and a main step on a phone fills it.
          <div style={{ flex: removes || narrow ? "1 1 100%" : "0 1 auto", minWidth: 0 }}>
            <Foot
              far={
                removes ? (
                  <Button ref={opener} kind="remove" sign="trash-2" aria-expanded={asking} onClick={() => setAsking(!asking)}>
                    {removes.word}
                  </Button>
                ) : (
                  far
                )
              }
            >
              {actions}
            </Foot>
          </div>
        )}
      </div>
      {asking && removes !== null && (
        <AskStep
          inside
          question={removes.question}
          opener={opener}
          onLeave={() => setAsking(false)}
          act={
            <Button
              kind="remove"
              armed
              sign="trash-2"
              onClick={() => {
                setAsking(false);
                opener.current?.focus({ preventScroll: true });
                removes.onAct();
              }}
            >
              {removes.act}
            </Button>
          }
        />
      )}
    </div>
  );
}

/** Opens a page in the app from one of its links, at the top as the app's own links do. */
function openPage(campaignId: string): (pageId: string) => void {
  return (pageId) => {
    navigate(pagePath(campaignId, pageId));
    window.scrollTo(0, 0);
  };
}

const keepFocus = (event: { preventDefault: () => void }) => event.preventDefault();

/** A link of a deleted secret: its target page, and what showed for it, so **Undo** links it again. */
type LinkBack = { pageId: string; target: ShownTarget | null };

/** What **Delete secret** took away, for its **Undo**: the secret, its links' targets when it went, and the element of the text that says so in its place. */
type Deleted = { id: string; secret: RemovedSecret; targets: Map<string, LinkBack>; line: HTMLElement };

/**
 * What an editor needs of a page's secrets (docs/design/m4-audiences.md,
 * section 5.9): their facts, the deletions every save names, and whether
 * the page holds secrets at all, a DM page, one with no owner.
 */
type SurfaceSecrets = { facts: SecretFacts; deletes: SecretDeletes; writes: boolean };

/** The words that client/body.css draws on the empty line of a page without text. */
const writeHere = { "--hoard-write-here": JSON.stringify(EDITOR_WORDS.writeHere) } as CSSProperties;

/** The editor itself, made again with a new history whenever the page's body is loaded again. */
function EditorSurface({
  body,
  editable,
  reads,
  links,
  previews,
  images,
  secrets,
  narrow,
  barStatus,
  session,
  notice,
  copyLine,
  lines,
  kept,
  type,
  dropField,
  view,
  stopped,
  stoppedKept,
  discardMine,
  trashRestore,
  useNewer,
  onEditor,
  pageId,
}: {
  body: BodyJson;
  editable: boolean;
  /** Whether nobody can write here, so a checklist draws as text (client/body.css). */
  reads: boolean;
  /** The page's links and calls, for mentions, page links and the menu (section 5.7). */
  links: BarLinks;
  previews: LinkPreviews;
  /** The page's images: their facts, its upload, or null where this tab adds none, its campaign and its budget. */
  images: SurfaceImages;
  secrets: SurfaceSecrets;
  narrow: boolean;
  /** What the formatting bar says of the save, or null. */
  barStatus: BarStatus | null;
  session: PageSession | null;
  notice: ReactNode;
  /** Why a page shown read only keeps a copy on this device, over the copy's text. */
  copyLine: string | null;
  /** Lines the copy kept for this opening. */
  lines: readonly string[];
  /** Field values the page's type no longer has, kept apart (M3-ASTRA-10). */
  kept: readonly KeptField[];
  type: PageType;
  /** **Discard** for a kept field value, or null where this tab cannot change the copy. */
  dropField: ((key: string) => void) | null;
  view: SessionView | null;
  /** Why the last session stopped for good, kept once the page shows read only. */
  stopped: Halt | null;
  /** Whether the device kept that session's edits. */
  stoppedKept: boolean;
  /** **Discard my changes**, for a copy whose role no longer writes the page, or null. */
  discardMine: (() => void) | null;
  /** **Restore page** and who moved the page to the trash, for a page moved there while it was written, or null. */
  trashRestore: { run: () => void; busy: boolean; by: string | null } | null;
  useNewer: () => void;
  /** Tells the page which editor shows the body, once it exists, and when it goes. */
  onEditor: (editor: Editor | null) => void;
  /** The page's ID, under which an editor that goes leaves its status line's words for the next. */
  pageId: string;
}) {
  const slash = useMemo(() => new SlashStore(), []);
  const mentionMenu = useMemo(() => new MentionMenuStore(), []);
  const linksRef = useRef(links);
  linksRef.current = links;
  // The extensions are made once with the editor, so they read the page's calls through a ref that follows the newest.
  const linkKit = useMemo(() => {
    const actions: LinkActions = { open: (pageId) => linksRef.current.open(pageId), previews };
    return linkExtensions({
      store: mentionMenu,
      view: links.view,
      calls: { campaignId: links.calls.campaignId, match: (...a) => linksRef.current.calls.match(...a), create: (...a) => linksRef.current.calls.create(...a), preview: (id) => linksRef.current.calls.preview(id), linkedFrom: (id) => linksRef.current.calls.linkedFrom(id) },
      get canCreate() {
        return linksRef.current.canCreate;
      },
      get audience() {
        return linksRef.current.audience;
      },
      actions,
    });
  }, []);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  // The status line under the halts: a paste's words, an image's refusal, the offline words (Appendix C).
  const [said, setSaid] = useState<string | null>(null);
  // Why a button of the bar that was pressed is off, which the bar says too while the status line is out of sight. It answers
  // the press just made, so it goes before what the bar says of the save, whose words are back once the person goes on, or the save has other news.
  const [off, setOff] = useState<string | null>(null);
  const saidLine = useRef<HTMLParagraphElement>(null);
  const saidInSight = useInView(saidLine, said !== null);
  const offStatus: BarStatus | null = off === null || said !== off || saidInSight ? null : { words: off, warns: false };
  const sayOff = (words: string) => {
    setSaid(words);
    setOff(words);
  };
  const [addOpen, setAddOpen] = useState(false);
  // A halt can show the page again in a new editor, so the status line's words go with the old one to the next, and an
  // image the halt stopped still says why (D-261211-23). The images' words reach the ref at once, since the old editor
  // can go before it draws them.
  const saidRef = useRef(said);
  saidRef.current = said;
  const say = (words: string | null) => {
    saidRef.current = words;
    setSaid(words);
  };
  useEffect(() => {
    // say(), not setSaid(), so StrictMode's second mount in development finds the words left again.
    const left = takeWords(pageId);
    if (left !== null) say(left);
    return () => {
      if (saidRef.current !== null) leaveWords(pageId, saidRef.current);
    };
  }, []);
  const imagesRef = useRef(images);
  imagesRef.current = images;
  // A secret Delete secret took away, for its Undo, until that or another deletion (Appendix C: "Secret deleted.").
  const [removed, setRemoved] = useState<Deleted | null>(null);
  // **Undo** comes up in the text as **Delete secret** goes from it.
  const undoGuard = usePressGuard([removed === null ? "" : removed.id]);
  const removedRef = useRef(removed);
  removedRef.current = removed;
  const secretsRef = useRef(secrets);
  secretsRef.current = secrets;
  const editorRef = useRef<Editor | null>(null);
  const editingRef = useRef(false);
  editingRef.current = editable && session !== null;
  const kit = useMemo(
    () =>
      imageKit(
        images,
        () => imagesRef.current,
        {
          view: () => {
            const e = editorRef.current;
            return e === null || e.isDestroyed ? null : e.view;
          },
          editing: () => editsNow(editingRef.current, sessionRef.current),
        },
        (words) => say(words),
      ),
    [],
  );
  // Images still on their way end with their editor, and say so in the next one's status line.
  useImageQueue(kit.adds, () => leaveWords(pageId, IMAGE_WORDS.interrupted));
  useStopWhenNotEditing(kit.adds, editable && session !== null);
  // An image on its way is an edit the server has not stored yet, which **Reload** asks about (client/live/reload.ts).
  useUnsaved({ unsaved: () => kit.adds.pending() > 0 });
  const busy = useSyncExternalStore(kit.subscribe, () => kit.adds.retrying());
  const [copied, setCopied] = useState(false);
  const touchScreen = useMemo(() => typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches, []);
  // What the formatting bar covers of the window. ProseMirror reads the scroll threshold and margin below each time it
  // brings the cursor into view, so their getters follow the bar as it sticks, rides above a keyboard, wraps or grows.
  const barCover = useRef<BarCover>({ top: 0, bottom: 0 });
  // On a phone the bar covers the window's bottom, so the page gets as much room at its end (PageColumn.tsx). The room
  // stays once the text loses the focus. A tap elsewhere takes the focus before its click, and a page at its end that grew
  // shorter in between would scroll, so the click would land on something else.
  const barRoom = useRef(0);
  const coverBy = useCallback((covered: BarCover) => {
    barCover.current = covered;
    // The browser brings what Tab reaches just inside the window, where the bar would lie over it. The 8 px are the cursor's own.
    const clear = (over: number) => (over > 0 ? `${inLayout(over) + 8}px` : "");
    document.documentElement.style.scrollPaddingTop = clear(covered.top);
    document.documentElement.style.scrollPaddingBottom = clear(covered.bottom);
    const room = inLayout(covered.bottom);
    if (room <= barRoom.current) return;
    barRoom.current = room;
    document.documentElement.style.setProperty(PAGE_END_ROOM, `${room}px`);
  }, []);
  useEffect(() => () => void document.documentElement.style.removeProperty(PAGE_END_ROOM), []);

  // The secrets' steps (client/editor/secrets.ts), each dispatched on the editor that shows the page now, on a DM page alone.
  const secretSteps = useMemo(() => {
    // What each deleted secret's links pointed at, for every secret history can still bring back (M4C2-ASTRA-07).
    const deletedLinks = new DeletedLinks<LinkBack>();
    const live = () => {
      const e = editorRef.current;
      return e === null || e.isDestroyed || !editingRef.current || !secretsRef.current.writes ? null : e;
    };
    /** Runs a step that adds a secret, or says the page holds 100 already. */
    const adding = (make: (e: Editor) => Transaction | null) => {
      const e = live();
      if (e === null) return;
      if (!roomForSecret(e.state.doc)) return say(SECRET_WORDS.tooMany);
      const tr = make(e);
      if (tr === null) return;
      e.view.dispatch(tr);
      e.view.focus();
    };
    return {
      atEnd: () => adding((e) => addSecret(e.state, e.state.doc.childCount, crypto.randomUUID())),
      afterCursor: () => adding((e) => addSecret(e.state, afterCursor(e.state), crypto.randomUUID())),
      make: () => adding((e) => makeSecret(e.state, crypto.randomUUID())),
      remove: (id: string) => {
        const e = live();
        if (e === null) return;
        const line = document.createElement("div");
        line.className = "hoard-secret-deleted";
        let index = 0;
        runDeleteSecret(
          e.state,
          id,
          (secret) => {
            // Each link's target as it is now: the save that deletes the secret takes its links from the page's map.
            const view = linksRef.current.view;
            const targets = new Map<string, LinkBack>();
            for (const handle of linkHandles(secret.content)) {
              const pageId = view.pageOf(handle);
              if (pageId !== null) targets.set(handle, { pageId, target: view.resolve(handle) });
            }
            secretsRef.current.deletes.add(id);
            deletedLinks.took(id, targets);
            index = secret.index;
            setRemoved({ id, secret, targets, line });
          },
          (tr) => e.view.dispatch(markDeleted(tr, index, line)),
        );
      },
      undo: ({ secret, targets }: Deleted) => {
        const e = live();
        if (e === null) return;
        if (!roomForSecret(e.state.doc)) return say(SECRET_WORDS.tooMany);
        const back = restoreSecret(e.state, { ...secret, index: deletedIndex(e.state) ?? secret.index }, crypto.randomUUID(), undefined, (old) => targets.has(old), (old, text) => linksRef.current.view.storedText(old, text));
        if (back === null) return;
        // Each link comes back as a new link, its target sent in the next save's newLinks as a paste's is (OPUS-19). A
        // link whose target this editor could not name comes back as the dead link it was.
        const view = linksRef.current.view;
        for (const [old, handle] of back.renewed) {
          const was = targets.get(old);
          if (was !== undefined) view.made(handle, was.pageId, was.target);
        }
        e.view.dispatch(back.tr);
        setRemoved(null);
        guardDoubleTap();
        // Its button goes with the line, so the writing goes on from where it stood.
        e.view.focus();
      },
      // Ctrl+Z or redo brought back secrets Delete secret took, as new ones (B2-FABLE-10). Their links are new links,
      // named as Undo names them, from the page's map or from each deletion's own record, kept past a save that
      // dropped the links from the map and past a later deletion, and the line whose Undo would bring a second copy goes.
      // Whether a link a secret history brings back held can be named with its target, from the page's map or from
      // that secret's deletion: one that cannot comes back as text (docs/design/m4-audiences.md, section 5.11).
      known: (handle: string, secret: string) => linksRef.current.view.pageOf(handle) !== null || deletedLinks.knows(secret, handle),
      returned: (back: Returned) => {
        const view = linksRef.current.view;
        const now = (old: string): LinkBack | null => {
          const pageId = view.pageOf(old);
          return pageId === null ? null : { pageId, target: view.resolve(old) };
        };
        for (const [handle, was] of deletedLinks.targets(back, now)) view.made(handle, was.pageId, was.target);
        const line = removedRef.current;
        if (line !== null && back.ids.has(line.id)) setRemoved(null);
      },
    };
  }, []);
  const secretView = useMemo(() => secretExtension({ facts: secrets.facts, remove: (id) => secretSteps.remove(id) }), []);

  const editor = useEditor(
    {
      // The shared mention and page link give way to the client's, which hold the same schema with their views and menus.
      // The shared image gives way to the client's, which holds the same schema with its view, its paste rule and its copy.
      // So does the shared secret, to the client's with its frame and its bin (docs/design/m4-audiences.md, section 5.9).
      extensions: [
        ...editorExtensions.filter((e) => e.name !== "pageMention" && e.name !== "pageLink" && e.name !== "image" && e.name !== "secret"),
        ...linkKit,
        imageExtension(kit.deps),
        secretView,
        DeletedSecret,
        NameShownMark,
        SecretRules.configure({
          refused: (words) => setSaid(words),
          returned: (back) => secretSteps.returned(back),
          known: (handle, secret) => secretSteps.known(handle, secret),
          stored: (handle, text) => linksRef.current.view.storedText(handle, text),
          // A step that left one handle in two secrets gave the later one's copy a handle of its own, a new link whose
          // target the next save sends in newLinks (M4C4-ASTRA-09).
          targets: { pageOf: (handle) => linksRef.current.view.pageOf(handle), storedText: (handle, text) => linksRef.current.view.storedText(handle, text) },
          renewed: (renewed) => {
            const view = linksRef.current.view;
            for (const { old, handle, pageId } of renewed) if (pageId !== null) view.made(handle, pageId, view.resolve(old));
          },
        }),
        SecretEdgeKeys.configure({ said: (words) => setSaid(words) }),
        ImageAdding,
        HoardEditor.configure({ onNote: (words: string | null) => setSaid(words), images: kit.editorImages, links: links.view }),
        SlashMenu.configure({
          store: slash,
          image: () => {
            if (!navigator.onLine) setSaid(IMAGE_WORDS.offline);
            else if (imagesRef.current.calls !== null) setAddOpen(true);
          },
          secrets: () => secretsRef.current.writes,
          secret: () => secretSteps.afterCursor(),
        }),
        TypedInLink,
      ],
      content: startingContent(body),
      editable,
      injectCSS: false,
      // TipTap's paste rules read pasted text as Markdown of their own. Core's parser is the one that does
      // (D-261202-14), and Ctrl+Shift+V pastes text alone, so they are off. Its input rules, `# ` for a
      // heading or `- ` for a list as it is typed, stay.
      enablePasteRules: false,
      editorProps: {
        attributes: { class: "hoard-editor", "aria-label": "Page text", "aria-multiline": "true", role: "textbox", spellcheck: "true" },
        // The cursor stays clear of the bar: under it where the bar sticks to the window's top, and above it where it rides
        // above a phone's keyboard. A cursor the bar covers counts as out of view, so typing there scrolls it out.
        scrollThreshold: {
          left: 0,
          right: 0,
          get top() {
            return barCover.current.top;
          },
          get bottom() {
            return barCover.current.bottom;
          },
        },
        scrollMargin: {
          left: 8,
          right: 8,
          get top() {
            return barCover.current.top + 8;
          },
          get bottom() {
            return barCover.current.bottom + 8;
          },
        },
      },
      onSelectionUpdate: () => setOff(null),
      onUpdate: ({ editor: e, transaction }) => {
        // A paste's line stays through the paste's own update and an image's landing, and the writer's next edit clears it once
        // no image is on its way, so an image's words outlast the images after it (M4B3-FABLE-04). TipTap also says the
        // editor updated when only whether it edits changed, and a body shown read only after a halt changes the text, neither
        // the writer's edit, so both keep the words a stop just said.
        if (editingRef.current && transaction.docChanged && transaction.getMeta("paste") !== true && !isPlacement(transaction) && kit.adds.pending() === 0) setSaid(null);
        if (transaction.docChanged) setOff(null);
        sessionRef.current?.edited(e.state.doc);
      },
    },
    [],
  );
  const empty = useEditorState({ editor, selector: ({ editor: e }) => e.isEmpty });
  const oneEmptyLine = useEditorState({ editor, selector: ({ editor: e }) => e.state.doc.childCount === 1 && isEmptyLine(e.state.doc.firstChild) });

  useEffect(() => {
    if (editor.isEditable !== editable) editor.setEditable(editable);
  }, [editor, editable]);

  usePageText(editor, secrets.facts);
  useClickBelow(editor, editable);

  // A page just made opens with the cursor in it, where a keyboard is at hand and nobody has gone on to something else.
  useEffect(() => {
    if (editable && takePageMade(pageId) && !touchScreen && (document.activeElement === null || document.activeElement === document.body)) editor.commands.focus("start");
  }, [editor, editable, pageId, touchScreen]);

  // The secret is back, by its **Undo** or by Ctrl+Z, so nothing stands in its place.
  useLayoutEffect(() => {
    const tr = removed === null ? forgetDeleted(editor.state) : null;
    if (tr !== null) editor.view.dispatch(tr);
  }, [editor, removed]);

  // As the screen leaves, TipTap draws the text anew before the session closes, and a letter not read yet would be gone.
  useLayoutEffect(() => () => readLast(editor), [editor]);

  useEffect(() => {
    onEditor(editor);
    return () => onEditor(null);
  }, [editor]);
  editorRef.current = editor;
  const online = useOnline();
  // A save that starts to fail shows. While its next try is under way the bar has nothing to say of it, which is no news.
  const saveKind = barStatus?.kind;
  const toldKind = useRef(saveKind);
  useEffect(() => {
    if (saveKind === undefined || saveKind === toldKind.current) return;
    toldKind.current = saveKind;
    setOff(null);
  }, [saveKind]);
  // "Once you're back online" goes as the connection is back.
  useEffect(() => setOff(null), [online]);
  const barImage: BarImage | null =
    images.calls === null
      ? null
      : {
          open: addOpen,
          setOpen: setAddOpen,
          offline: !online,
          choose: (file) => {
            try {
              checkImageFile(file);
            } catch (err) {
              if (err instanceof PickError) return err.message;
              throw err;
            }
            if (!navigator.onLine) return IMAGE_WORDS.offline;
            if (imagesIn(editor.state.doc) + kit.adds.pending() + 1 > BODY_MAX_IMAGES) return IMAGE_WORDS.tooMany;
            // The text takes the focus back from Add an image, so the picture's description takes it when it lands, unless the
            // writer moves on meanwhile (D-261211-22).
            editor.view.focus();
            setSaid(null);
            kit.editorImages.add(editor.view, editor.state.tr, [{ place: placeAtCursor(editor.state), source: { kind: "file", file }, alt: "", focus: true }]);
            return null;
          },
          // An address added in Add an image is chosen there as a picture is, so its description takes the focus as a
          // picked one's does (D-261211-22).
          address:
            images.calls.fetch === null
              ? null
              : (address) => {
                  if (!navigator.onLine) return IMAGE_WORDS.offline;
                  if (imagesIn(editor.state.doc) + kit.adds.pending() + 1 > BODY_MAX_IMAGES) return IMAGE_WORDS.tooMany;
                  editor.view.focus();
                  setSaid(null);
                  kit.editorImages.add(editor.view, editor.state.tr, [{ place: placeAtCursor(editor.state), source: { kind: "address", address }, alt: "", focus: true }]);
                  return null;
                },
        };

  const halt = view?.halt ?? stopped;
  const onDevice = view !== null ? view.copy !== "unkept" : stoppedKept;
  const note = view?.bytes != null && halt?.kind !== "too_big" ? sizeNote(view.bytes) : null;
  const copyMine = <Button onClick={() => void copyText(editor).then(setCopied)}>{EDITOR_WORDS.copyMyText}</Button>;
  const discard: Removes | null = discardMine === null ? null : { word: EDITOR_WORDS.discardMine, question: EDITOR_WORDS.discardMineStep, act: EDITOR_WORDS.discardMine, onAct: discardMine };
  const restorePage =
    trashRestore === null ? null : (
      <Button kind="main" aria-busy={trashRestore.busy || undefined} doing={DOING.restore} onClick={trashRestore.run}>
        {TRASH_WORDS.restorePage}
      </Button>
    );

  let haltLine: ReactNode = null;
  if (halt?.kind === "conflict") {
    haltLine = (
      <Line
        key="conflict"
        actions={
          <Button kind="main" onClick={() => session?.keepMine()}>
            {EDITOR_WORDS.keepMine}
          </Button>
        }
        removes={{ word: EDITOR_WORDS.useNewer, question: EDITOR_WORDS.useNewerStep, act: EDITOR_WORDS.deleteMine, onAct: useNewer }}
      >
        {haltWords(halt, onDevice)}
      </Line>
    );
  } else if (halt && ((halt.kind === "refused" && (MOVED_ON.includes(halt.code) || !EDIT_FIXES.has(halt.code))) || (stopped !== null && !editable))) {
    // The text can only be copied: the page moved on, nothing in the tab can fix the refusal and the words say to reload,
    // or text kept after a stop shows read only, as text past the size bound does once the page turned read only (M3C-ASTRA-09).
    const words = halt.kind === "refused" && halt.code === "page_in_trash" && trashRestore !== null ? trashedMeanwhileWords(trashRestore.by) : haltWords(halt, onDevice);
    haltLine = (
      <Line
        actions={
          <>
            {halt.kind === "refused" && halt.code === "page_in_trash" && restorePage}
            {copyMine}
          </>
        }
        removes={halt.kind === "refused" && halt.code === "read_only" && onDevice ? discard : null}
      >
        {copied ? `${words} ${EDITOR_WORDS.copied}` : words}
      </Line>
    );
  } else if (halt?.kind === "refused" && halt.code === "link_refused" && editor !== null && mentionsOf(editor.state.doc, refusedHandles(halt.detail)).size > 0) {
    // A mention whose page isn't available holds the save until the DM removes it (docs/design/m4-audiences.md, section 5.11).
    // The page itself stays, so the button has no bin and no red (D-261223-620).
    const refused = mentionsOf(editor.state.doc, refusedHandles(halt.detail));
    haltLine = <Line far={editable ? <Button onClick={() => removeMentions(editor, refused)}>{EDITOR_WORDS.removeLink}</Button> : undefined}>{EDITOR_WORDS.linkHeld}</Line>;
  } else if (halt?.kind === "refused" && halt.code === "image_refused") {
    // An image the page cannot use holds the save until the writer removes it, and no client turns it into anything else (D-261208-121).
    const refused = new Set(Array.isArray(halt.detail.ids) ? halt.detail.ids.filter((id): id is string => typeof id === "string") : []);
    haltLine = <Line far={editable ? <Button kind="remove" sign="trash-2" onClick={() => removeImages(editor, refused)}>{EDITOR_WORDS.removeImage}</Button> : undefined}>{haltWords(halt, onDevice)}</Line>;
  } else if (halt) {
    haltLine = <Line>{haltWords(halt, onDevice)}</Line>;
  } else if (copyLine !== null) {
    haltLine = (
      <Line
        actions={
          <>
            {restorePage}
            {copyMine}
          </>
        }
        removes={discard}
      >
        {copied ? `${copyLine} ${EDITOR_WORDS.copied}` : copyLine}
      </Line>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.between }}>
      {notice}
      {haltLine}
      {lines.map((line, i) => (
        <Line key={`line-${i}`} tone="quiet">
          {line}
        </Line>
      ))}
      {kept.map((field) => (
        <KeptLine key={`${field.key} ${JSON.stringify(field.value)}`} field={field} type={type} drop={dropField} />
      ))}
      {note && !halt && <Line tone={note.over ? "warning" : "quiet"}>{note.text}</Line>}
      {(said !== null || busy) && (
        <p ref={saidLine} role="status" style={{ margin: 0, color: color.textMuted, fontSize: font.small, lineHeight: wholeLine(font.small, leading.body) }}>
          {busy ? IMAGE_WORDS.busyRetrying : said}
        </p>
      )}
      {removed !== null &&
        createPortal(
          <div role="status" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: gap.between, minHeight: touch, color: color.textMuted, fontSize: font.body14 }}>
            {SECRET_WORDS.deleted}
            {editable && (
              <Button {...undoGuard} onMouseDown={keepFocus} onClick={() => secretSteps.undo(removed)}>
                {SECRET_WORDS.undo}
              </Button>
            )}
          </div>,
          removed.line,
        )}
      {/* The bar sticks to the window's top only while its own box holds text to work on, so it leaves with the end of the
          text and never lies over the buttons under it, where a tap meant for **Add text** would hit the bar. */}
      <div style={{ display: "flex", flexDirection: "column", gap: gap.between }}>
        {editable && <FormattingBar editor={editor} narrow={narrow} finger={touchScreen} links={links} image={barImage} secret={secrets.writes ? { make: secretSteps.make } : null} status={offStatus ?? barStatus} say={sayOff} cover={coverBy} />}
        <div role="region" aria-label="Page text" data-reads={reads ? "" : undefined} data-write-here={editable && oneEmptyLine ? "" : undefined} style={{ minHeight: 96, color: color.text, lineHeight: leading.body, ...writeHere }}>
          <EditorContent editor={editor} />
        </div>
      </div>
      {editable && (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: `${gap.within}px ${gap.between}px`, color: color.textMuted, fontSize: font.small }}>
          {/* Each keeps the editor's focus as it is pressed, so a phone's keyboard stays up for the words that come next. */}
          <AddLine under="words">
            <Add onMouseDown={keepFocus} onClick={() => addTextAtEnd(editor)}>
              {EDITOR_WORDS.addText}
            </Add>
            {secrets.writes && (
              <Add onMouseDown={keepFocus} onClick={secretSteps.atEnd}>
                {SECRET_WORDS.addSecret}
              </Add>
            )}
          </AddLine>
          {/* A phone has no room beside them, and someone who has written knows. Under them it stands closer than their
              targets reach, so a finger goes through it. */}
          {(!narrow || empty) && <span style={{ pointerEvents: "none" }}>{EDITOR_WORDS.hint(touchScreen)}</span>}
        </div>
      )}
      {editable && <SlashMenuView store={slash} />}
      {editable && <MentionMenuView store={mentionMenu} audience={links.audience} focusEditor={() => editor.commands.focus()} />}
      <LinkPreviewCard previews={previews} campaignId={images.campaignId} />
    </div>
  );
}

/** The texts typed on this screen whose fields the page's type no longer has, each as a copy's kept value shows. */
function StrayTexts({ store, type, onDevice }: { store: PageStore; type: PageType; onDevice: boolean }) {
  const state = useSyncExternalStore(store.subscribe, store.snapshot);
  return strays(state).map(([key, value]) => <KeptLine key={key} field={{ key, label: keptLabel(key), value }} type={type} onDevice={onDevice} drop={() => store.dispatch({ type: "drop", key })} />);
}

/** A value kept apart on this device or in this tab alone, as one whose field the page's type no longer has, with **Copy my text** and **Discard** (Appendix G). */
function KeptLine({ field, type, onDevice = true, drop }: { field: KeptField; type: PageType; onDevice?: boolean; drop: ((key: string) => void) | null }) {
  const [copied, setCopied] = useState(false);
  // A refused clear has no text to copy, only **Discard** (M3D-ASTRA-20).
  const cleared = field.value === null;
  // An Other name kept apart to add again (`keptNames()`), said by its name.
  const added = field.key.startsWith(`${OTHER_NAMES}+`) && typeof field.value === "string" ? field.value : undefined;
  const words =
    field.key === TITLE && typeof field.value === "string" && field.why !== undefined
      ? keptTitleWords(field.value, field.why)
      : onDevice
        ? keptFieldWords(field.label, fieldOf(type, partOf(field.key)) === undefined ? type : null, field.why, cleared, field.removed, added, field.respelled)
        : strayWords(field.label, type);
  const copy = !cleared && <Button onClick={() => void copyPlain(keptText(field)).then(setCopied)}>{EDITOR_WORDS.copyMyText}</Button>;
  return (
    <Line actions={copy} removes={drop === null ? null : { word: EDITOR_WORDS.discard, question: EDITOR_WORDS.discardKeptStep(field.label), act: EDITOR_WORDS.discard, onAct: () => drop(field.key) }}>
      {copied ? `${words} ${EDITOR_WORDS.copied}` : words}
    </Line>
  );
}

/** Text on the clipboard. Whether it was copied. */
async function copyPlain(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** **Copy my text**: the body as plain text on the clipboard, a blank line between blocks. Whether it was copied. */
async function copyText(editor: Editor): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(editor.getText({ blockSeparator: "\n\n" }));
    return true;
  } catch {
    return false;
  }
}
