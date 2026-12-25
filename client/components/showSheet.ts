import { lastByKeys } from "./rowsInPlace.ts";

/** What shows where it is typed in, whatever put the focus there. */
const TYPED_IN = 'input:not([type="radio"], [type="checkbox"]), textarea, select';

/** Gives a control of a sheet the focus, with its ring after a key and with none after a finger's tap or a mouse's click. */
export function focusInSheet(control: HTMLElement): void {
  control.focus({ preventScroll: true, ...(lastByKeys() ? {} : { focusVisible: false }) });
}

/**
 * Opens a dialog over the page. The browser gives its first control the
 * focus, and Safari draws the ring of it even where a tap opened the
 * dialog, though it draws none for a focus that a script moves then. No
 * other browser does.
 */
export function showSheet(dialog: HTMLDialogElement): void {
  dialog.showModal();
  const first = document.activeElement;
  if (lastByKeys() || !(first instanceof HTMLElement) || !dialog.contains(first) || first.matches(TYPED_IN) || !first.matches(":focus-visible")) return;
  // A control that has the focus takes no other word on its ring.
  first.blur();
  focusInSheet(first);
}
