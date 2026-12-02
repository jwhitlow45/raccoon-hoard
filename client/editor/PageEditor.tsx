import type { Editor } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { editorExtensions } from "#shared/editor/extensions.ts";
import type { BodyJson } from "#shared/editor/check.ts";
import type { Page } from "#shared/pages.ts";
import { Button } from "../components/Button.tsx";
import { EDIT_FIXES, loadsShownBody, type Halt, type SaveOutcome, type SaveRequest } from "../lib/autosave.ts";
import { EDITOR_WORDS, haltWords, statusWords, waitingWords } from "../lib/editorWords.ts";
import { dropKept, onKept, peekKept, type Kept } from "../lib/keptText.ts";
import { sizeNote } from "../lib/pageSize.ts";
import { sessionGeneration, sessionState, signedOut } from "../lib/session.ts";
import { color, font, leading, radius, space, touch } from "../lib/theme.ts";
import "../editor.css";
import { addTextAtEnd, startingContent } from "./content.ts";
import { FormattingBar, PHONE_BAR_SPACE } from "./FormattingBar.tsx";
import { locksSupported, PageLock, pageLockName } from "./pageLock.ts";
import { HoardEditor, type PasteLine } from "./plugins.ts";
import { PageSession, type SessionView } from "./session.ts";
import { SlashMenu, SlashStore } from "./slash.ts";
import { SlashMenuView } from "./SlashMenuView.tsx";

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
 */

/** What the row under the page's title shows at its end: the save status and, after a temporary failure, what waits. */
export type StatusLine = { words: string; detail: string | null; tone: "quiet" | "warning" };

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
  | "stolen";

export type PageEditorProps = {
  /** The page as the page screen shows it now, which a read or a save of this editor's may have moved on since it opened. */
  page: Page;
  /** Whether the reader may write the page now: a writer's page, out of the trash, in an open campaign. */
  canEdit: boolean;
  narrow: boolean;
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
  /** A refusal that means the campaign or the reader's role changed, so the page asks for the campaign again. */
  campaignMoved: () => void;
  /** The page's key for text kept in this tab (client/lib/keptText.ts), which this editor shows when it opens. */
  keepKey: string;
  /**
   * Keeps what this editor held unsaved as it closes, for the page's next
   * editor, or drops the page's entry (null), under the sign-in the editor
   * opened under, which an ended one never is (M3C-ASTRA-01, M3C-ASTRA-08).
   * The page screen drops it too when its page is gone.
   */
  keep: (entry: Kept | null, signIn: number) => void;
};

/** Why text kept as an editor closed was not saved: the refusal of its last save, or the line it already showed, or words that say to reload. */
function keptHalt(outcome: SaveOutcome | null, stopped: Halt | null): Halt {
  if (outcome?.kind === "refused") return { kind: "refused", code: outcome.code, detail: outcome.detail };
  return stopped ?? { kind: "refused", code: "not_saved", detail: {} };
}

function accountId(): string | null {
  const state = sessionState();
  return state.status === "ready" ? (state.account?.id ?? null) : null;
}

export default function PageEditor({ page: latest, canEdit, narrow, read, saveBody, beforeClose, onStatus, campaignMoved, keepKey, keep }: PageEditorProps) {
  // The sign-in this editor opened under: what it keeps is that sign-in's, and nothing of it outlives it (M3C-ASTRA-08).
  const [signIn] = useState(sessionGeneration);
  // Text the page's last editor in this tab could not save opens here again, read only with the line that says why,
  // as after a change of role or archive, whose check closes the editor (M3C-ASTRA-01).
  const [restored] = useState(() => peekKept(keepKey, signIn));
  const [current, setCurrent] = useState(() => ({ page: restored ? { ...latest, body: restored.doc } : latest, generation: 0 }));
  // A refusal that means the campaign or the role changed shows the campaign as it is now. The page reads itself
  // again too, and shows read only, so the line that says why stays over the text that wasn't saved.
  const [stopped, setStopped] = useState<Halt | null>(restored?.halt ?? null);
  const stoppedRef = useRef(stopped);
  stoppedRef.current = stopped;
  /** The revision the text shown after a stop builds on, so saving it again conflicts when the page moved on meanwhile. */
  const keptBase = useRef<number | null>(restored?.baseRev ?? null);
  // The newest revision this editor has had, from the body it loaded or a session's answers, kept once a session ends.
  // Revisions only rise, so the highest is the one to compare a read with.
  const known = useRef(latest.bodyRev);
  known.current = Math.max(known.current, current.page.bodyRev);
  const [mode, setMode] = useState<Mode>(canEdit ? "taking" : "read");
  const [session, setSession] = useState<PageSession | null>(null);
  const [confirming, setConfirming] = useState<"use_newer" | "discard" | null>(null);
  const lockRef = useRef<PageLock | null>(null);
  const sessionRef = useRef<PageSession | null>(null);
  sessionRef.current = session;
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
   * page moved on (M3C-OPUS-11).
   */
  const reload = async (replaceKept: boolean): Promise<boolean> => {
    const page = await read();
    if (page === null) return false;
    if (replaceKept || stoppedRef.current === null) setCurrent((c) => ({ page, generation: c.generation + 1 }));
    return true;
  };

  // The page's lock, held while this tab edits it (D-261202-27).
  useEffect(() => {
    if (!canEdit) {
      setMode("read");
      return;
    }
    const account = accountId();
    if (!locksSupported() || account === null) {
      setMode(account === null ? "read" : "no_locks");
      return;
    }
    const lock = new PageLock(pageLockName(account, latest.id), {
      handOff: () => sessionRef.current?.finish() ?? Promise.resolve(true),
      lost: (why) => setMode(why),
    });
    lockRef.current = lock;
    let live = true;
    void lock.tryTake().then(async (taken) => {
      // After this tab's own earlier hold, whose last save may have landed after the page was read, the page is read again.
      if (taken && lock.followedHere && live) await reload(false);
      if (live) setMode(taken ? "edit" : "other_tab");
    });
    return () => {
      live = false;
      lockRef.current = null;
      // The page closes: what was not yet sent goes once, and the tab keeps the lock until it lands, so a page left
      // a moment after typing keeps that typing, and the next tab to take it reads it. This cleanup runs before the session's.
      // When the whole screen closes, the store's close has already taken the session's last save (below).
      const leaving = sessionRef.current;
      const closing = leaving ? leaving.close() : Promise.resolve(null);
      closingRef.current = closing;
      lock.closeAfter(closing);
      // An editor still on screen, as when the page turned read only under it, says why the last edits it handed
      // over were refused, as for any refused save, and keeps them on screen to copy.
      void closing.then((outcome) => {
        if (!mounted.current || outcome?.kind !== "refused") return;
        keptBase.current = leaving?.storedRevision() ?? null;
        setStopped(keptHalt(outcome, null));
      });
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
      keptBase.current = entry.baseRev;
      setCurrent((c) => ({ page: { ...c.page, body: entry.doc }, generation: c.generation + 1 }));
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
      // Its base is read once its last saves are answered: the highest revision they stored (M3C-OPUS-12).
      void closingRef.current.then((outcome) => {
        const baseRev = leaving ? Math.max(base ?? 0, leaving.storedRevision()) : (base ?? fallback);
        keep(outcome?.kind === "saved" ? null : { doc, baseRev, halt: keptHalt(outcome, halt) }, signIn);
      });
    };
  }, []);

  // The screen's store closes before this editor's cleanup runs, so the session hands its last save over then, while
  // the store still takes writes, and the save goes with the store's others (D-261202-33).
  useEffect(() => beforeClose(() => void sessionRef.current?.close()), []);

  // Autosave, while this tab edits the page, from the body the editor opened with: the editor's own
  // document, since ProseMirror compares documents of one schema, and the editor builds its own.
  const [surface, setSurface] = useState<Editor | null>(null);
  surfaceRef.current = surface;
  useEffect(() => {
    if (mode !== "edit" || !surface) return;
    const since = sessionGeneration();
    // Editing that comes back over text kept after a stop, or over a body older than one this editor saved, starts
    // from the page's newest body, so that text counts as unsaved and never reads Saved. Kept text saves from the
    // revision it builds on, so a page that moved on meanwhile meets it as a conflict (M3C-OPUS-7).
    const kept = stoppedRef.current !== null;
    const behind = kept || known.current > current.page.bodyRev;
    let stored = surface.state.doc;
    if (behind) {
      try {
        stored = surface.schema.nodeFromJSON(latest.body);
      } catch {
        // The page's body passed the server's check, so this does not happen. The editor's own then stands for it.
      }
    }
    const rev = kept && keptBase.current !== null ? keptBase.current : behind ? latest.bodyRev : current.page.bodyRev;
    keptBase.current = null;
    setStopped(null);
    const made = new PageSession({ rev, doc: stored, signedIn: () => sessionGeneration() === since, signedOut: () => signedOut(since), send: saveBody });
    if (behind) made.edited(surface.state.doc);
    setSession(made);
    return () => {
      setSession(null);
      known.current = Math.max(known.current, made.revision());
      // Another tab took the page, or the editor loaded another body: nothing more of this one is sent.
      made.end();
    };
  }, [mode, surface]);

  const view = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.view ?? noView);
  const halt = view?.halt ?? null;

  useEffect(() => {
    if (halt?.kind === "refused" && MOVED_ON.includes(halt.code)) {
      keptBase.current = sessionRef.current?.revision() ?? null;
      setStopped(halt);
      campaignMoved();
    }
  }, [halt]);

  // A newer body the page screen read, as it does when the tab is shown again, loads here, so a laptop left open meets
  // no conflict at its first keystroke. While the lock changes hands, Edit here reads and loads the page itself.
  // A session that stopped for good keeps its unsaved text on screen, to copy.
  useEffect(() => {
    if (mode === "taking" || mode === "asking") return;
    const unsaved = (mode === "edit" && !sessionRef.current?.settled()) || stopped !== null;
    if (!loadsShownBody(latest.bodyRev, Math.max(known.current, sessionRef.current?.revision() ?? 0), unsaved)) return;
    setCurrent((c) => ({ page: latest, generation: c.generation + 1 }));
  }, [latest.bodyRev, mode, session, stopped]);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!view?.waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [view?.waiting?.at]);

  useEffect(() => {
    // A session that stopped for good still says its last changes are not saved, over the page read only.
    if (mode !== "edit" || !view) return onStatus(stopped ? { words: statusWords("not_saved"), detail: null, tone: "warning" } : null);
    const detail = view.status === "saving" && view.waiting ? waitingWords(view.waiting.why, view.waiting.at, now) : null;
    onStatus({ words: statusWords(view.status), detail, tone: view.status === "not_saved" ? "warning" : "quiet" });
  }, [mode, view, now, stopped]);
  useEffect(() => () => onStatus(null), []);

  /** **Edit here**, from a tab that shows the page read only. */
  const editHere = async () => {
    const lock = lockRef.current;
    if (!lock) return;
    setConfirming(null);
    setMode("asking");
    const result = await lock.editHere();
    if (result !== "granted") return setMode("refused");
    await reload(false);
    setMode("edit");
  };

  /** **Discard and edit here**, once its step is confirmed. */
  const discardAndEditHere = async () => {
    const lock = lockRef.current;
    if (!lock) return;
    setConfirming(null);
    if (!(await lock.steal())) return;
    await reload(true);
    setMode("edit");
  };

  const editable = mode === "edit" && session !== null && !(halt?.kind === "refused" && MOVED_ON.includes(halt.code)) && halt?.kind !== "signed_out";

  let notice: ReactNode = null;
  if (mode === "no_locks") notice = <Line>{EDITOR_WORDS.noLocks}</Line>;
  else if (mode === "other_tab" || mode === "moved" || mode === "stolen" || mode === "asking") {
    const words = mode === "moved" ? EDITOR_WORDS.movedAway : mode === "stolen" ? EDITOR_WORDS.stolen : EDITOR_WORDS.otherTab;
    notice = (
      <Line actions={<Button onClick={() => void editHere()} aria-busy={mode === "asking" || undefined} disabled={mode === "asking"}>{EDITOR_WORDS.editHere}</Button>}>{words}</Line>
    );
  } else if (mode === "refused") {
    notice =
      confirming === "discard" ? (
        <Line
          actions={
            <>
              <Button kind="danger" armed onClick={() => void discardAndEditHere()}>
                {EDITOR_WORDS.editHereAnyway}
              </Button>
              <Button onClick={() => setConfirming(null)}>Cancel</Button>
            </>
          }
        >
          {EDITOR_WORDS.discardStep}
        </Line>
      ) : (
        <Line actions={<Button onClick={() => setConfirming("discard")}>{EDITOR_WORDS.discardAndEditHere}</Button>}>{EDITOR_WORDS.couldNotHandOver}</Line>
      );
  }

  return (
    <EditorSurface
      key={current.generation}
      body={current.page.body as BodyJson}
      editable={editable}
      narrow={narrow}
      session={mode === "edit" ? session : null}
      notice={notice}
      view={mode === "edit" ? view : null}
      stopped={stopped}
      confirming={confirming === "use_newer"}
      setConfirming={(on) => setConfirming(on ? "use_newer" : null)}
      useNewer={() => {
        setConfirming(null);
        void reload(true);
      }}
      onEditor={setSurface}
    />
  );
}

/** Refusals that mean the page, the campaign or the role moved on, so the text written since can only be copied. */
const MOVED_ON = ["campaign_archived", "read_only", "not_found", "page_in_trash"];

const noSubscribe = () => () => undefined;
const noView = (): SessionView | null => null;

/** A line above the body, with what can be done about it. */
function Line({ children, actions, tone = "warning" }: { children: ReactNode; actions?: ReactNode; tone?: "warning" | "quiet" }) {
  return (
    <div role="status" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: space(3), padding: space(3), borderRadius: radius.md, border: `1px solid ${tone === "warning" ? color.controlBorder : color.border}`, background: color.surfaceRaised }}>
      <p style={{ margin: 0, flex: "1 1 240px", lineHeight: leading.body, overflowWrap: "anywhere" }}>{children}</p>
      {actions && <div style={{ display: "flex", flexWrap: "wrap", gap: space(2) }}>{actions}</div>}
    </div>
  );
}

/** The editor itself, made again with a new history whenever the page's body is loaded again. */
function EditorSurface({
  body,
  editable,
  narrow,
  session,
  notice,
  view,
  stopped,
  confirming,
  setConfirming,
  useNewer,
  onEditor,
}: {
  body: BodyJson;
  editable: boolean;
  narrow: boolean;
  session: PageSession | null;
  notice: ReactNode;
  view: SessionView | null;
  /** Why the last session stopped for good, kept once the page shows read only. */
  stopped: Halt | null;
  confirming: boolean;
  setConfirming: (on: boolean) => void;
  useNewer: () => void;
  /** Tells the page which editor shows the body, once it exists, and when it goes. */
  onEditor: (editor: Editor | null) => void;
}) {
  const slash = useMemo(() => new SlashStore(), []);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [pasted, setPasted] = useState<PasteLine | null>(null);
  const [copied, setCopied] = useState(false);
  const [focused, setFocused] = useState(false);
  const touchScreen = useMemo(() => typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches, []);

  const editor = useEditor(
    {
      extensions: [...editorExtensions, HoardEditor.configure({ onPasteLine: (which: PasteLine | null) => setPasted(which) }), SlashMenu.configure({ store: slash })],
      content: startingContent(body),
      editable,
      injectCSS: false,
      // TipTap's paste rules read pasted text as Markdown of their own. Core's parser is the one that does
      // (D-261202-14), and Ctrl+Shift+V pastes text alone, so they are off. Its input rules, `# ` for a
      // heading or `- ` for a list as it is typed, stay.
      enablePasteRules: false,
      editorProps: {
        attributes: { class: "hoard-editor", "aria-label": "Page text", "aria-multiline": "true", role: "textbox", spellcheck: "true" },
        // On a phone the bar rides above the keyboard, so the cursor stays clear of it.
        scrollMargin: { top: 8, left: 8, right: 8, bottom: narrow ? PHONE_BAR_SPACE + 8 : 8 },
      },
      onUpdate: ({ editor: e, transaction }) => {
        // A paste's line stays through the paste's own update, and the next edit clears it.
        if (transaction.getMeta("paste") !== true) setPasted(null);
        sessionRef.current?.edited(e.state.doc);
      },
      onFocus: () => setFocused(true),
      onBlur: () => setFocused(false),
    },
    [],
  );

  useEffect(() => {
    if (editor.isEditable !== editable) editor.setEditable(editable);
  }, [editor, editable]);

  useEffect(() => {
    onEditor(editor);
    return () => onEditor(null);
  }, [editor]);

  const halt = view?.halt ?? stopped;
  const note = view?.bytes != null && halt?.kind !== "too_big" ? sizeNote(view.bytes) : null;

  let haltLine: ReactNode = null;
  if (halt?.kind === "conflict") {
    haltLine = confirming ? (
      <Line
        actions={
          <>
            <Button kind="danger" armed onClick={useNewer}>
              {EDITOR_WORDS.deleteMine}
            </Button>
            <Button onClick={() => setConfirming(false)}>Cancel</Button>
          </>
        }
      >
        {EDITOR_WORDS.useNewerStep}
      </Line>
    ) : (
      <Line
        actions={
          <>
            <Button kind="primary" onClick={() => session?.keepMine()}>
              {EDITOR_WORDS.keepMine}
            </Button>
            <Button onClick={() => setConfirming(true)}>{EDITOR_WORDS.useNewer}</Button>
          </>
        }
      >
        {haltWords(halt)}
      </Line>
    );
  } else if (halt && ((halt.kind === "refused" && (MOVED_ON.includes(halt.code) || !EDIT_FIXES.has(halt.code))) || (stopped !== null && !editable))) {
    // The text can only be copied: the page moved on, nothing in the tab can fix the refusal and the words say to reload,
    // or text kept after a stop shows read only, as text past the size bound does once the page turned read only (M3C-ASTRA-09).
    haltLine = <Line actions={<Button onClick={() => void copyText(editor).then(setCopied)}>{EDITOR_WORDS.copyMyText}</Button>}>{copied ? `${haltWords(halt)} ${EDITOR_WORDS.copied}` : haltWords(halt)}</Line>;
  } else if (halt) {
    haltLine = <Line>{haltWords(halt)}</Line>;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: space(3) }}>
      {notice}
      {haltLine}
      {note && !halt && <Line tone={note.over ? "warning" : "quiet"}>{note.text}</Line>}
      {pasted && (
        <p role="status" style={{ margin: 0, color: color.textMuted, fontSize: font.small, lineHeight: leading.body }}>
          {pasted === "image" ? EDITOR_WORDS.image : EDITOR_WORDS.tooMuch}
        </p>
      )}
      {editable && <FormattingBar editor={editor} narrow={narrow} focused={focused} />}
      <div role="region" aria-label="Page text" style={{ minHeight: 96, color: color.text, lineHeight: leading.body, paddingBottom: editable && narrow && focused ? PHONE_BAR_SPACE : 0 }}>
        <EditorContent editor={editor} />
      </div>
      {editable && (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: space(3), color: color.textMuted, fontSize: font.small }}>
          <span style={{ flex: "1 1 200px", lineHeight: leading.body }}>{EDITOR_WORDS.hint(touchScreen)}</span>
          <Button onClick={() => addTextAtEnd(editor)} style={{ minHeight: touch }}>
            {EDITOR_WORDS.addText}
          </Button>
        </div>
      )}
      {editable && <SlashMenuView store={slash} />}
    </div>
  );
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
