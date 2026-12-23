/** What the window hears of a key. */
type KeyPress = Event & { key: string; repeat: boolean; ctrlKey: boolean; metaKey: boolean; isComposing: boolean };

/**
 * Makes a held Enter one press, all over the page, as RaccoonVTT's own
 * `pressEnterOnce()` does. A browser clicks a focused button again at each
 * repeat of the key, about thirty times a second, so Enter held on
 * the audience picker's **Cancel** closed it and then opened it again
 * through the button that got the focus back. The half second of rest after
 * a sheet closes is over sooner than a hold.
 *
 * It holds for the page rather than for each button, so a button added
 * later is covered too. Only text of several lines keeps the repeats of a
 * press that began in it, where each is a new line. Space needs none of
 * this: a browser clicks once, as it is let go. Arrows move on while held.
 */
export function pressEnterOnce(host: EventTarget = window): void {
  let began: EventTarget | null = null;
  // At the window first, before the control that has the focus.
  host.addEventListener(
    "keydown",
    (event) => {
      const e = event as KeyPress;
      if (e.key !== "Enter" || e.isComposing) return;
      if (!e.repeat) {
        began = e.target;
        return;
      }
      if (e.target === began && !e.ctrlKey && !e.metaKey && takesLines(e.target as Element | null)) return;
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );
}

function takesLines(el: Element | null): boolean {
  return typeof el?.matches === "function" && el.matches("textarea, [contenteditable=true]");
}
