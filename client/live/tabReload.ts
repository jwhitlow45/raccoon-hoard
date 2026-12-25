import { useEffect, useState, useSyncExternalStore } from "react";
import { changesLanded, changesOutNow } from "../lib/api.ts";
import { keptUnsaved } from "../lib/keptText.ts";
import { onTyped, typedUnsaved } from "../lib/keptTyped.ts";
import { reloadPage, reloadsNow, stopReload } from "../lib/navigation.ts";
import { closedUnsaved } from "../lib/pageStore.ts";
import { onPreviewChange, readGeneration } from "../lib/preview.ts";
import { FieldChanges, ReloadPress, SAVES_ITSELF_SELECTOR, settleSources, sourcesUnsaved, type FieldReader, type PressDeps, type PressView, type Unsaved } from "./reload.ts";

/*
 * **Reload** in this tab (client/live/reload.ts): the browser's index, its
 * reload, and what may still be unsaved here.
 */

type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

/**
 * Inputs whose value is no change of the person's to keep: buttons, and a
 * file picked for an upload, which its upload counts while it is on its way.
 */
const PASSED = new Set(["button", "submit", "reset", "image", "file", "hidden"]);

const reader: FieldReader<Field> = {
  value(field) {
    if (field.closest(SAVES_ITSELF_SELECTOR) !== null) return null;
    if (field instanceof HTMLInputElement) {
      if (PASSED.has(field.type)) return null;
      if (field.type === "checkbox" || field.type === "radio") return String(field.checked);
    }
    return field.value;
  },
  guess(field) {
    if (field instanceof HTMLSelectElement) return null;
    if (field instanceof HTMLInputElement && field.type === "checkbox") return String(!field.checked);
    if (field instanceof HTMLInputElement && field.type === "radio") return "false";
    return "";
  },
  group(field) {
    if (!(field instanceof HTMLInputElement) || field.type !== "radio" || field.name === "") return [field];
    const scope = field.form ?? field.ownerDocument;
    return [...scope.querySelectorAll<HTMLInputElement>('input[type="radio"]')].filter((r) => r.name === field.name && r.form === field.form);
  },
  shown: (field) => field.isConnected,
};

const fields = new FieldChanges(reader);

function fieldOf(target: EventTarget | null): Field | null {
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return target;
  // A press on a field's label changes the field with no press of its own, and Safari gives a clicked checkbox no focus.
  const control = target instanceof Element ? target.closest("label")?.control : null;
  return control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement || control instanceof HTMLSelectElement ? control : null;
}

/** Watches the document's fields for **Reload**'s question, from before the first thing is typed. */
export function watchFields(doc: Document): void {
  const touching = (event: Event) => {
    const field = fieldOf(event.target);
    if (field !== null) fields.touching(field);
  };
  const changed = (event: Event) => {
    const field = fieldOf(event.target);
    if (field !== null) fields.changed(field);
  };
  for (const type of ["focusin", "pointerdown", "beforeinput"]) doc.addEventListener(type, touching, true);
  for (const type of ["input", "change"]) doc.addEventListener(type, changed, true);
}

/**
 * Has the browser ask before a reload or a closed tab takes a text that the
 * device has not recorded (docs/design/m4-audiences.md, D-261225-15). That
 * is so for up to 300 ms after a key where the page's copy keeps up too,
 * since the write it makes as the tab goes can come too late. Never for the
 * app's own **Reload**, which has asked. It listens only while there is
 * such a text, since some browsers keep no page to come back to that
 * listens for this.
 */
export function guardTyped(win: Window): void {
  const leaves = (event: Event) => {
    if (!reloadsNow()) event.preventDefault();
  };
  onTyped(() => (typedUnsaved() ? win.addEventListener("beforeunload", leaves) : win.removeEventListener("beforeunload", leaves)));
}

/**
 * What on the page may not be saved yet: what the open page's store, its
 * editor, its values only the DMs see, its images and its cover hold
 * (`useUnsaved()`), a closed page's writes still out and its held name,
 * the text and the deletions this tab keeps for a page's next editor, a
 * value or a title it keeps for the page to ask about, any
 * other field the person changed, any request still out that may change
 * something (client/lib/api.ts), and an open dialog. An invite on screen
 * adds its own sentence (client/lib/madeInvites.ts).
 */
export function tabUnsaved(): Unsaved {
  const parts = sourcesUnsaved();
  return { changes: parts.changes || closedUnsaved() || keptUnsaved() || typedUnsaved() || fields.any() || changesOutNow() > 0 || dialogOpen(), notes: parts.notes };
}

/**
 * Whether a dialog is open, each of the app's a modal one. **Reload** is
 * inert under it, so one open at the check was opened after the press, and
 * may hold a choice not yet sent that no field shows, as a cover picked
 * and not yet uploaded (M5A1-FABLE-30).
 */
function dialogOpen(): boolean {
  return document.querySelector("dialog[open]") !== null;
}

/** Sends what the page's parts hold at once, then waits for every request that may change something to be answered, until `signal` aborts. */
async function settleTab(signal: AbortSignal): Promise<void> {
  await settleSources();
  await changesLanded(signal);
}

/** Statuses that say the reload would show a page the person can go on from: Hoard, or a sign-in or check in front of it. */
const ANSWERS = new Set([200, 401, 403]);

/**
 * Whether the index answers so that a reload would show something the
 * person can go on from, asked past every cache: Hoard's `200`, or a
 * sign-in or check that something in front of Hoard puts first, as a
 * redirect elsewhere, a `401` or a `403` (M5A1-OPUS-27). The redirect is
 * not followed, since a sign-in on another address can't be read from
 * here. Every other status keeps the page as it is, `429` included: a
 * front end's error page or an empty answer would replace the page with
 * something that is not Hoard and can't be left.
 */
export async function indexAnswers(signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<boolean> {
  const res = await fetcher("/", { cache: "no-store", redirect: "manual", signal });
  void res.body?.cancel().catch(() => undefined);
  return res.type === "opaqueredirect" || ANSWERS.has(res.status);
}

/** Makes the page and each open dialog, which a modal one's top layer would keep apart from the page, take no input. */
function freeze(): () => void {
  const frozen = [document.body, ...document.querySelectorAll<HTMLDialogElement>("dialog[open]")];
  const was = frozen.map((element) => element.inert);
  for (const element of frozen) element.inert = true;
  return () => frozen.forEach((element, i) => (element.inert = was[i]!));
}

const browser: PressDeps = {
  settle: settleTab,
  unsaved: tabUnsaved,
  reachable: (signal) => indexAnswers(signal),
  freeze,
  reload: reloadPage,
  stop: stopReload,
  schedule(run, ms) {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

/**
 * A **Reload**, the live banner's or a stopped screen's: where a press
 * stands, what its question says, the press, and the question's answer. A
 * press is cancelled as its **Reload** leaves the screen and as a preview
 * starts or ends, so it never reloads a screen it was not pressed on, nor
 * ends a preview without its words.
 */
export function useReloadPress(): { view: PressView; question: Unsaved; press: () => void; answer: (reload: boolean) => void } {
  const [press] = useState(() => new ReloadPress(browser));
  const view = useSyncExternalStore(press.subscribe, press.view);
  useEffect(() => {
    let generation = readGeneration();
    const stop = onPreviewChange(() => {
      if (readGeneration() === generation) return;
      generation = readGeneration();
      press.cancel();
    });
    return () => {
      stop();
      press.cancel();
    };
  }, [press]);
  return { view, question: press.question(), press: () => void press.press(), answer: (reload) => void press.answer(reload) };
}
