import type { LiveView } from "../live/useLive.ts";
import { LIVE_WORDS } from "../lib/liveWords.ts";
import { color, font, leading, space } from "../lib/theme.ts";
import { Button } from "./Button.tsx";

/**
 * The connection banner under the header (docs/design/m5-coediting.md,
 * section 8, Appendix C): after 3 seconds without a connection, in words
 * and with no button, one for those who may change the campaign's pages
 * and one for those who only read. Live editing stopped by the server
 * (`4003`) says so with **Reload**, and a new version (`4005`) says the
 * page reloads once its changes are saved.
 */
export function LiveBanner({ live, writer, narrow }: { live: LiveView; writer: boolean; narrow: boolean }) {
  const words = live.status === "stopped" ? LIVE_WORDS.stopped : live.status === "updating" ? LIVE_WORDS.updating : live.banner ? (writer ? LIVE_WORDS.lostWriter : LIVE_WORDS.lostReader) : null;
  if (words === null) return null;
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
    </div>
  );
}
