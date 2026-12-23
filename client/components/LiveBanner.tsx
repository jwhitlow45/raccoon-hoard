import { reloadGate } from "../live/reloadGate.ts";
import type { LiveView } from "../live/useLive.ts";
import { LIVE_WORDS } from "../lib/liveWords.ts";
import { color, font, leading, space } from "../lib/theme.ts";
import { Button } from "./Button.tsx";

/**
 * The connection banner under the header (docs/design/m5-coediting.md,
 * section 8, Appendix C): after 3 seconds without a connection, in words
 * and with no button, one for those who may change the campaign's pages
 * and one for those who only read, or, once the server said a cap refuses
 * the tab's sockets, whose cap it is. Live editing stopped by the server
 * (`4003`) says so with **Reload**, and a new version (`4005`) says the
 * page reloads once its changes are saved, what a form must do first, or,
 * with **Reload**, what would be lost or that a reload brought the same
 * version back (client/live/reloadGate.ts).
 */
export function LiveBanner({ live, writer, narrow }: { live: LiveView; writer: boolean; narrow: boolean }) {
  const words = bannerWords(live, writer);
  if (words === null) return null;
  const offerReload = live.status === "updating" && (live.reload.phase === "lost" || live.reload.phase === "again");
  return (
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
      {live.status === "stopped" && (
        <Button kind="main" onClick={() => location.reload()}>
          Reload
        </Button>
      )}
      {offerReload && (
        <Button kind="main" onClick={() => reloadGate().reloadNow()}>
          Reload
        </Button>
      )}
    </div>
  );
}

function bannerWords(live: LiveView, writer: boolean): string | null {
  if (live.status === "stopped") return LIVE_WORDS.stopped;
  if (live.status === "updating") {
    const reload = live.reload;
    if (reload.phase === "typing") return LIVE_WORDS.typing;
    if (reload.phase === "lost") return LIVE_WORDS.lost(reload.what);
    if (reload.phase === "again") return LIVE_WORDS.again;
    return LIVE_WORDS.updating;
  }
  if (!live.banner) return null;
  if (live.full === "tabs") return LIVE_WORDS.tooManyTabs;
  if (live.full === "crowd") return LIVE_WORDS.tooManyPeople;
  return writer ? LIVE_WORDS.lostWriter : LIVE_WORDS.lostReader;
}
