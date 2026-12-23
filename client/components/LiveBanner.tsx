import { useEffect, useId, useRef } from "react";
import type { PressView } from "../live/reload.ts";
import { useReloadPress } from "../live/tabReload.ts";
import type { LiveView } from "../live/useLive.ts";
import { LIVE_WORDS } from "../lib/liveWords.ts";
import { color, font, leading, radius, space } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { Foot } from "./Foot.tsx";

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
 * can't be reached (client/live/reload.ts).
 */
export function LiveBanner({ live, writer, preview, narrow }: { live: LiveView; writer: boolean; preview: boolean; narrow: boolean }) {
  const reload = useReloadPress();
  const words = bannerWords(live, writer, preview, reload.view);
  if (words === null) return null;
  const offerReload = live.status === "stopped" || live.status === "updating";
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
          lineHeight: leading.body,
          minWidth: 0,
        }}
      >
        <p style={{ margin: 0, flex: "1 1 16rem", minWidth: 0, overflowWrap: "break-word" }}>{words}</p>
        {offerReload && (
          <Button kind="main" aria-busy={reload.view === "busy" || reload.view === "reloading" || undefined} onClick={reload.press}>
            Reload
          </Button>
        )}
      </div>
      {/* Outside the banner, so its words are read as the dialog's and not as the banner's news. */}
      {offerReload && reload.view === "asking" && <ReloadQuestion answer={reload.answer} />}
    </>
  );
}

function bannerWords(live: LiveView, writer: boolean, preview: boolean, press: PressView): string | null {
  if (live.status === "stopped" || live.status === "updating") {
    if (press === "unreachable") return LIVE_WORDS.unreachable;
    const words = live.status === "stopped" ? LIVE_WORDS.stopped : LIVE_WORDS.updated;
    return preview ? `${words} ${LIVE_WORDS.previewEnds}` : words;
  }
  if (!live.banner) return null;
  if (live.full === "tabs") return LIVE_WORDS.tooManyTabs;
  if (live.full === "crowd") return LIVE_WORDS.tooManyPeople;
  return writer ? LIVE_WORDS.lostWriter : LIVE_WORDS.lostReader;
}

/**
 * **Reload**'s question, while something on the page may not be saved
 * yet: a modal dialog, so it takes the browser's own focus trap and
 * Escape, and **Keep editing**, first, takes the focus. **Keep editing**,
 * Escape and the backdrop close it and leave the page as it was, with the
 * focus back on the banner's **Reload**.
 */
function ReloadQuestion({ answer }: { answer: (reload: boolean) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const words = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  return (
    <dialog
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
        width: "min(400px, calc(100vw - 32px))",
        maxWidth: "none",
        padding: 0,
        border: `1px solid ${color.border}`,
        borderRadius: radius.lg,
        background: color.surface,
        color: color.text,
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: space(4), padding: space(5) }}>
        <p id={words} style={{ margin: 0, lineHeight: leading.body, overflowWrap: "break-word" }}>
          {LIVE_WORDS.unsaved}
        </p>
        <Foot
          over
          leave={
            <Button kind="leave" onClick={() => ref.current?.close()}>
              Keep editing
            </Button>
          }
        >
          <Button kind="remove" armed sign="trash-2" onClick={() => answer(true)}>
            Reload
          </Button>
        </Foot>
      </div>
    </dialog>
  );
}
