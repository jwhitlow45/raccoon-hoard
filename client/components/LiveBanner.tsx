import { useEffect, useId, useRef, type RefObject } from "react";
import { KEEPS_BAR } from "../editor/useBarFocus.ts";
import type { PressView, Unsaved } from "../live/reload.ts";
import { useReloadPress } from "../live/tabReload.ts";
import type { LiveView } from "../live/useLive.ts";
import { LIVE_WORDS } from "../lib/liveWords.ts";
import { useBackShuts } from "../lib/navigation.ts";
import { screenWidth } from "../lib/scale.ts";
import { color, font, leading, radius, space, wholeLine } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { Foot } from "./Foot.tsx";
import { useSheetGuard } from "./rowsInPlace.ts";
import { showSheet } from "./showSheet.ts";

/**
 * The connection banner under the header (docs/design/m5-coediting.md,
 * section 8, Appendix C): after 3 seconds without a connection, in words
 * and with no button, one for those who may change the campaign's pages
 * and one for those who only read, or, once the server said a cap refuses
 * the tab's sockets, whose cap it is. Live editing stopped by the server
 * (`4003`) says so with **Reload**, and a new version (`4005`) says Hoard
 * was updated, with **Reload**, while nothing else on the page changes.
 * In a preview either adds that a reload ends it. **Reload** asks first
 * when something on the page may not be saved yet, and stays when Hoard
 * can't be reached, which the banner then adds to its words, as it adds
 * that it reloads while a press runs (client/live/reload.ts).
 */
export function LiveBanner({ live, writer, preview, narrow }: { live: LiveView; writer: boolean; preview: boolean; narrow: boolean }) {
  const reload = useReloadPress();
  const reloadButton = useReloadFocus(reload.view);
  const words = bannerWords(live, writer, preview, reload.view);
  if (words === null) return null;
  const offerReload = live.status === "stopped" || live.status === "updating";
  const asking = reload.view === "asking" || reload.view === "rechecking";
  return (
    <>
      <div
        role="status"
        aria-label="Connection"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: space(2),
          padding: `${space(2)}px ${narrow ? space(4) : space(9)}px`,
          borderBottom: `1px solid ${color.border}`,
          background: color.surfaceRaised,
          fontSize: font.small,
          lineHeight: wholeLine(font.small, leading.body),
          minWidth: 0,
        }}
      >
        <p style={{ margin: 0, flex: "1 1 16rem", minWidth: 0, overflowWrap: "break-word" }}>{words}</p>
        {offerReload && (
          <Button ref={reloadButton} {...KEEPS_BAR} kind="main" aria-busy={pressing(reload.view) || undefined} onClick={reload.press}>
            Reload
          </Button>
        )}
      </div>
      {/* Outside the banner, so its words are read as the dialog's and not as the banner's news. */}
      {offerReload && asking && <ReloadQuestion question={reload.question} busy={reload.view === "rechecking"} answer={reload.answer} stay="Keep editing" />}
    </>
  );
}

/**
 * The ref for a **Reload**, which takes the focus back when a reload never
 * came: `inert` took it as the page froze (M5A1-FABLE-32). So does the
 * question's own **Reload** when Hoard can't be reached, since the question
 * goes while still open, which leaves the focus on the page's body
 * (M5A1-OPUS-31).
 */
export function useReloadFocus(view: PressView): RefObject<HTMLButtonElement | null> {
  const button = useRef<HTMLButtonElement>(null);
  const lastView = useRef(view);
  useEffect(() => {
    if ((lastView.current === "reloading" || lastView.current === "rechecking") && view === "unreachable") button.current?.focus();
    lastView.current = view;
  }, [view]);
  return button;
}

/** Whether a press of **Reload** runs: its saves land, the index is asked for, or the reload is under way. */
export function pressing(view: PressView): boolean {
  return view === "busy" || view === "rechecking" || view === "reloading";
}

/** A press's own words, which come after the screen's (M5A1-FABLE-29). */
export function pressWords(view: PressView): string[] {
  if (view === "unreachable") return [LIVE_WORDS.unreachable];
  return pressing(view) ? [LIVE_WORDS.reloading] : [];
}

/** The banner's words. A press's own words come after the status's and the preview's, which stay (M5A1-FABLE-29). */
function bannerWords(live: LiveView, writer: boolean, preview: boolean, press: PressView): string | null {
  if (live.status === "stopped" || live.status === "updating") {
    const words: string[] = [live.status === "stopped" ? LIVE_WORDS.stopped : LIVE_WORDS.updated];
    if (preview) words.push(LIVE_WORDS.previewEnds);
    return [...words, ...pressWords(press)].join(" ");
  }
  if (!live.banner) return null;
  if (live.full === "tabs") return LIVE_WORDS.tooManyTabs;
  if (live.full === "crowd") return LIVE_WORDS.tooManyPeople;
  return writer ? LIVE_WORDS.lostWriter : LIVE_WORDS.lostReader;
}

/** The question's words: each part's own sentence, then the changes that may not be saved, or the question alone. */
function questionWords(question: Unsaved): string {
  return [...question.notes, question.changes ? LIVE_WORDS.unsaved : LIVE_WORDS.reloadAnyway].join(" ");
}

/**
 * **Reload**'s question, while something on the page may not be saved
 * yet: a modal dialog, so it takes the browser's own focus trap and
 * Escape, and its way out, `stay`, first, takes the focus. That is **Keep
 * editing** under the banner, and **Wait** on a screen another sign-in
 * stopped, where nothing is left to edit (`TakenOver`). The way out,
 * Escape and the backdrop close it and leave the page as it was, with the
 * focus back on the **Reload** pressed. After its **Reload** it stays
 * open while the index is asked for again, `busy`, so nothing is typed
 * under it, and closing it then still cancels the press. As every sheet
 * and dialog over the page, it holds back a press that comes with it or
 * with a change of its words, and guards what stood behind as it closes
 * (`useSheetGuard()`), so the second tap of a double tap on **Reload** does
 * not reload over unsaved work.
 */
export function ReloadQuestion({ question, busy, answer, stay }: { question: Unsaved; busy: boolean; answer: (reload: boolean) => void; stay: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const words = useId();
  const text = questionWords(question);
  // Mounted only while it asks, so it is open for as long as it is drawn.
  const guard = useSheetGuard(true, [text], content);
  useBackShuts(true, () => ref.current?.close());

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) showSheet(dialog);
  }, []);

  return (
    <dialog
      {...guard}
      {...KEEPS_BAR}
      ref={ref}
      aria-labelledby={words}
      data-hoard-sheet=""
      onClose={() => answer(false)}
      onClick={(e) => {
        // A click on the dialog's own box rather than its content is the backdrop.
        if (e.target === e.currentTarget) e.currentTarget.close();
      }}
      style={{
        boxSizing: "border-box",
        width: `min(400px, calc(${screenWidth(100)} - 32px))`,
        maxWidth: "none",
        padding: 0,
        border: `1px solid ${color.border}`,
        borderRadius: radius.lg,
        background: color.surface,
        color: color.text,
      }}
    >
      <div ref={content} style={{ display: "flex", flexDirection: "column", gap: space(4), padding: space(5) }}>
        <p id={words} style={{ margin: 0, lineHeight: leading.body, overflowWrap: "break-word" }}>
          {text}
        </p>
        <Foot
          over
          small
          leave={
            <Button kind="leave" onClick={() => ref.current?.close()}>
              {stay}
            </Button>
          }
        >
          <Button kind="remove" armed sign="trash-2" aria-busy={busy || undefined} onClick={() => answer(true)}>
            Reload
          </Button>
        </Foot>
      </div>
    </dialog>
  );
}
