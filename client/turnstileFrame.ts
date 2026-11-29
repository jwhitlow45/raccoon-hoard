import { getConfig } from "./lib/api.ts";
import { frameMessage, loadTurnstile, SCRIPT_URL, widgetSize, type FrameMessage } from "./lib/turnstile.ts";

/**
 * The widget page (docs/design/m1-accounts.md, section 6, D-261129-26): a
 * same-origin page that the sign-in and sign-up forms frame when
 * Cloudflare's script fails under the app's Trusted Types. Its own policy
 * lets Cloudflare's script run without them, and only this origin's pages
 * may frame it (server/http/security.ts).
 *
 * It reads the site key itself, draws the widget at the size its frame
 * gives it, and posts each outcome to this origin alone, which is
 * PUBLIC_ORIGIN, since the page is served from it. It never posts to `*`,
 * so a token cannot reach a page of another origin even if one framed it.
 */

function post(message: FrameMessage): void {
  window.parent.postMessage(frameMessage(message), location.origin);
}

async function start(): Promise<void> {
  // Opened on its own, there is nothing to post to.
  if (window.parent === window) return;
  document.body.style.margin = "0";
  const box = document.getElementById("widget");
  if (!box) return;
  try {
    const { turnstileSiteKey } = await getConfig();
    if (!turnstileSiteKey) throw new Error("this server asks for no check");
    const turnstile = await loadTurnstile(() => SCRIPT_URL);
    turnstile.render(box, {
      sitekey: turnstileSiteKey,
      theme: "dark",
      // The frame is as wide as the widget's size (components/Turnstile.tsx).
      size: widgetSize(document.documentElement.clientWidth),
      callback: (token: string) => post({ kind: "token", token }),
      "expired-callback": () => post({ kind: "expired" }),
      "error-callback": () => post({ kind: "error" }),
    });
    // From here the person has the challenge, which the framing page does not time.
    post({ kind: "ready" });
  } catch {
    post({ kind: "failed" });
  }
}

void start();
