import { useLayoutEffect, type RefObject } from "react";

/**
 * Where focus goes when an action takes away the control that had it, the
 * rule the Account page follows (docs/design/m1-accounts.md, As built,
 * review round 1 fixes): to the outcome's words, or to the first field of
 * the form that took the control's place. Otherwise focus drops to the
 * page, and a keyboard or a screen reader starts again from the top.
 *
 * An action says its outcome will replace the control just before it
 * shows that outcome. Whatever shows next takes focus once, and only when
 * focus has fallen to the page, so focus a person moved meanwhile stays
 * where they put it. A page that only loads, with no action before it,
 * leaves focus alone.
 */
let replaced = false;

/** The action's outcome is about to take the place of the control that started it. */
export function outcomeReplacesControl(): void {
  replaced = true;
}

/** Whether an outcome said to replace a control has not shown yet, so the focus is its own to take. */
export function outcomeAwaited(): boolean {
  return replaced;
}

/** Whether the focus is on `control`, asked as an answer that nobody pressed for is about to take it away. */
export function hasFocus(control: RefObject<HTMLElement | null>): boolean {
  return control.current !== null && document.activeElement === control.current;
}

/**
 * Notes where the focus is as a tap goes out. What comes back says whether
 * the words that answer may take it: it is still there, or fell to the page
 * with its control. Someone who went on meanwhile, as to the next row's
 * question, keeps it.
 */
export function focusWaits(): () => boolean {
  const from = document.activeElement;
  return () => {
    const active = document.activeElement;
    return active === from || active === null || active === document.body;
  };
}

/**
 * Focuses `target` when it shows the outcome of an action that replaced
 * the focused control. `ready` is false for a step that is not the
 * outcome yet, such as "Checking your link…", which leaves the claim for
 * what comes after it. `key` is what changes when the same element shows
 * a new outcome, such as a notice's words. `target` may find the element
 * once it shows, where more than one could stand there.
 */
export function useOutcomeFocus(target: RefObject<HTMLElement | null> | (() => HTMLElement | null), ready = true, key: unknown = null): void {
  useLayoutEffect(() => {
    if (!ready || !replaced) return;
    replaced = false;
    const active = document.activeElement;
    if (active === null || active === document.body || !active.isConnected) (typeof target === "function" ? target() : target.current)?.focus();
  }, [ready, key]);
}
