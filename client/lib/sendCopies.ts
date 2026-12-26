import { getPage, savePageBody, setPageProperties } from "./api.ts";
import { withPageLock } from "../editor/pageLock.ts";
import { RETRY_LATER_MS, RETRY_STEPS_MS } from "./autosave.ts";
import type { SenderDeps } from "./copySender.ts";
import { copyForgotten, device } from "./device.ts";
import { waitsOnPerson } from "./deviceStore.ts";
import { fenceNow, stands } from "./fence.ts";
import { screenSession, type ScreenSession } from "./pageSession.ts";
import { held, onReleased } from "./preview.ts";
import { onAdopted, sessionState, signedOut } from "./session.ts";

/*
 * This tab's sender of the copies kept on the device
 * (docs/design/m3-pages.md, section 5.6): it runs when this tab adopts its
 * sign-in's epoch, at start or after a sign-in, when the browser comes back
 * online, and when the tab becomes visible. The sender checks each body
 * with the editor's schema, so it loads, with the editor's code, only when
 * a copy waits to be sent. While the tab previews a campaign it sends
 * nothing, a run already going stopping at its next check, and it runs
 * again once the preview ends (docs/design/m4-audiences.md, section 5.4,
 * OPUS-13). Its reads never carry the preview's header, so no previewed
 * answer marks or deletes a copy (OPUS-27).
 */

function account(): string | null {
  const state = sessionState();
  return state.status === "ready" ? (state.account?.id ?? null) : null;
}

/** Runs that met a temporary failure in a row, for autosave's steps of 2, 4 and 8 seconds, then every 30. */
let failures = 0;
let retry: ReturnType<typeof setTimeout> | null = null;

let started = false;

/** What a run asks the server, on its session. Its read has the 30 seconds of a write, since the page's lock and every copy behind it wait for that answer (NEVER-OPUS-5). */
export function senderNet(session: Pick<ScreenSession, "run">): SenderDeps["net"] {
  return {
    read: (campaign, page) => session.run((id) => getPage(id, campaign, page, null, true)),
    saveBody: (campaign, page, req) => session.run((id) => savePageBody(id, campaign, page, req)),
    setProperties: (campaign, page, props) => session.run((id) => setPageProperties(id, campaign, page, props)),
  };
}

/** Starts this tab's sender, once. Answers how to stop it. */
export function startCopySender(): () => void {
  if (started) return () => undefined;
  started = true;
  const { store, epochs } = device();
  const go = () => {
    if (retry !== null) clearTimeout(retry);
    retry = null;
    const owner = account();
    // Copies that wait on the person go at their page's opening, so they alone load no sending code (M3D-R2-OPUS-3).
    // A preview's check here is only an early exit: the run's own account check below stops a run already going.
    if (held() || owner === null || epochs.mine() === null || store.copies(owner).every(({ edits }) => waitsOnPerson(edits))) return;
    // Each run's requests name the session it began under, as a page screen's do (D-261202-34), and the run holds the
    // fence it began with: the sign-in, the epoch and its mark, and the account they name.
    const fence = fenceNow();
    void import("./copySender.ts")
      .then(({ CopySender }) => {
        if (!stands(fence) || fence.account !== owner) return;
        const session = screenSession();
        const sender = new CopySender({
          store,
          epochs,
          // A preview stops the run before its next request, as a sign-in's end does, and leaves each copy as it was. This
          // is the guard that stops a run already going when a preview starts, which the early exit above has passed
          // (OPUS-1, e2e/preview.e2e.ts).
          account: () => (stands(fence) && !held() ? fence.account : null),
          withPageLock,
          net: senderNet(session),
          token: () => crypto.randomUUID(),
          newId: () => crypto.randomUUID(),
          signedOut: () => signedOut(fence.since),
          gone: copyForgotten,
          formerDm: (page) => copyForgotten(page, "former_dm"),
        });
        return sender.run();
      })
      .then((result) => {
        // A run that met a temporary failure, as a server that restarted or an answer lost, goes again on autosave's
        // steps, or after the server's Retry-After, without waiting for the connection or the tab (M3D-ASTRA-08).
        if (result === undefined || !result.temporary) {
          failures = 0;
          return;
        }
        const step = RETRY_STEPS_MS[failures] ?? RETRY_LATER_MS;
        failures++;
        retry = setTimeout(go, result.retryAfter !== null ? Math.max(step, result.retryAfter * 1_000) : step); // The longer, as autosave's wait (WAITING-OPUS-4).
      })
      // A run that failed leaves every copy as it was, for the next one.
      .catch(() => undefined);
  };
  const visible = () => {
    if (document.visibilityState === "visible") go();
  };
  const stopAdopted = onAdopted(go);
  const stopReleased = onReleased(go);
  addEventListener("online", go);
  document.addEventListener("visibilitychange", visible);
  return () => {
    started = false;
    if (retry !== null) clearTimeout(retry);
    retry = null;
    stopAdopted();
    stopReleased();
    removeEventListener("online", go);
    document.removeEventListener("visibilitychange", visible);
  };
}
