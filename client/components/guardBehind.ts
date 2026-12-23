import { useLayoutEffect } from "react";
import { PressGuard, SteeredPresses } from "../lib/pressAgain.ts";

const WINDOW = "window";
const gone = new PressGuard();
const presses = new SteeredPresses();
let listening = false;

function refuse(e: MouseEvent): void {
  // As in `usePressGuard()`, Tab or an arrow since the last press says that the person went to what they press now.
  const steered = e.type === "click" && presses.press(e.detail);
  if (steered || !gone.refuses(WINDOW, e.timeStamp)) return;
  e.preventDefault();
  e.stopPropagation();
}

/**
 * For a sheet that closes on a press: for a moment after it has gone, no
 * press does anything, whatever stands there (docs/design/ux-pass.md,
 * section 5). The second tap of a double tap on its button lands on the
 * page behind, where **Delete page** may be, and since a sheet's backdrop
 * lay over the whole window, all of it is guarded. The first events of a
 * press are taken as well as its click, or it would put the focus, and a
 * phone's keyboard, in the text behind.
 */
export function useGuardBehind(): void {
  // As the sheet leaves the page and not once the page is drawn, so no press comes between.
  useLayoutEffect(() => {
    if (!listening) {
      // For good, since the press to refuse comes once the sheet is gone.
      listening = true;
      for (const type of ["pointerdown", "mousedown", "click"] as const) window.addEventListener(type, refuse, true);
      window.addEventListener("keydown", (e) => presses.key(e.key), true);
    }
    return () => gone.moved(WINDOW, performance.now());
  }, []);
}
