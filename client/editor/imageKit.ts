import type { EditorView } from "@tiptap/pm/view";
import { useEffect, useRef } from "react";
import { imageAddress, previewQuery } from "../lib/imageAddress.ts";
import { ImageAdds, type ImageSource } from "../lib/imageAdds.ts";
import { sendImage, type ImageCalls } from "../lib/imageCalls.ts";
import { PickError } from "../lib/imageUpload.ts";
import { IMAGE_WORDS, imageRefusalWords } from "../lib/imageWords.ts";
import { onceComposed } from "./composing.ts";
import { dropAdding, placeAdded, withAdding } from "./imageAdding.ts";
import type { ImageFacts } from "./imageFacts.ts";
import type { ImageViewDeps } from "./imageNode.tsx";
import { PastedImages } from "./pastedImages.ts";
import type { EditorImages, ImageToAdd } from "./plugins.ts";

/*
 * One editor's images (docs/design/m4b-images.md, sections 5.6 to 5.8):
 * the paste's markers, the images to ask a description of, and the queue
 * that sends each image to add, one at a time. Each image ends once:
 * placed at its adding state's place with its facts, its description
 * asked for, refused with words in the status line, cancelled, or closed
 * with the editor, and its `blob:` address is revoked as it ends.
 */

/** What the editor's images need from the page: their facts, its upload, its campaign and its budget. */
export type SurfaceImages = { facts: ImageFacts; calls: ImageCalls | null; campaignId: string; budget: string };

/** What the kit reads of its editor: its view, while it has one, and whether this tab edits the page now. */
export type KitEditor = {
  view(): Pick<EditorView, "state" | "dispatch" | "hasFocus" | "composing" | "isDestroyed" | "dom"> | null;
  /** Whether the page is open for editing in this tab, with its save session live (D-261211-23). */
  editing(): boolean;
};

/**
 * Whether an editor edits its page now, for its kit: editable, with a
 * save session that is still live, so an answer that lands during a
 * handoff, before the render that makes the editor read only, places
 * nothing (M4B3-OPUS-10).
 */
export function editsNow(editable: boolean, session: { live(): boolean } | null): boolean {
  return editable && session !== null && session.live();
}

/**
 * An image to add's picture while it is on its way: a `blob:` address of
 * the device's bytes, revoked when it ends, an image's own address, or
 * none for an address elsewhere, which only the server fetches, since a
 * picture loaded from another host would tell it who reads the page
 * (section 5.5).
 */
function pictureOf(source: ImageSource): { url: string; blob: boolean } | null {
  if (source.kind === "address") return null;
  if (source.kind === "copy") return { url: imageAddress(source.campaign, source.id, "phone", null), blob: false };
  return { url: URL.createObjectURL(source.kind === "file" ? source.file : source.image), blob: true };
}

/**
 * The kit of one editor. `send` uploads an image to add, `note` says
 * words in the status line. An answer that lands while this tab no longer
 * edits the page places nothing, and its image ends as interrupted
 * (D-261211-23).
 */
export function imageKit(first: SurfaceImages, current: () => SurfaceImages, editor: KitEditor, note: (words: string | null) => void, send = sendImage) {
  const asks = new Map<string, { focus: boolean }>();
  const pasted = new PastedImages({ campaign: first.campaignId, budget: () => current().budget });
  const items = new Map<number, { alt: string; picture: { url: string; blob: boolean } | null }>();
  const listeners = new Set<() => void>();
  /** Once no input method is putting a word together in the editor. */
  const wordDone = () =>
    new Promise<void>((done) => {
      const pm = editor.view();
      if (pm === null) done();
      else onceComposed(pm, done);
    });
  const adds = new ImageAdds({
    send: async (source, signal) => {
      const calls = current().calls;
      if (calls === null) throw new PickError(IMAGE_WORDS.interrupted);
      try {
        return await send(source, signal, calls);
      } finally {
        // Until then the image still counts as on its way, so a page that closes meanwhile says it was interrupted.
        await wordDone();
      }
    },
    ended: (id, end) => {
      const item = items.get(id);
      items.delete(id);
      if (item?.picture?.blob) URL.revokeObjectURL(item.picture.url);
      const pm = editor.view();
      if (pm === null || end.kind === "closed") return;
      if (end.kind === "placed" && !editor.editing()) {
        dropAdding(pm, id);
        note(IMAGE_WORDS.interrupted);
        return;
      }
      if (end.kind === "placed") {
        current().facts.set([end.image]);
        // The node view reads its ask as it is made, so the ask is set just before the image goes in.
        const placed = placeAdded(pm, id, { id: end.image.id, alt: item?.alt ?? "" }, (focus) => asks.set(end.image.id, { focus }));
        if (placed.kind === "full") note(IMAGE_WORDS.tooMany);
        else if (placed.kind === "placed" && end.image.still) note(IMAGE_WORDS.animated);
        return;
      }
      dropAdding(pm, id);
      if (end.kind === "refused") note(end.words);
    },
    words: (err, source) => (err instanceof PickError ? err.message : imageRefusalWords(err, source.kind === "address")),
    schedule: (run, ms) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
    now: () => Date.now(),
    changed: () => {
      for (const listener of [...listeners]) listener();
    },
  });
  const editorImages: EditorImages = {
    pasted,
    add: (pm, tr, list: readonly ImageToAdd[]) => {
      if (list.length === 0) {
        pm.dispatch(tr);
        return;
      }
      adds.add(
        list.map((item) => item.source),
        (ids) => {
          const shown = ids.map((id, i) => {
            const item = list[i]!;
            const picture = pictureOf(item.source);
            items.set(id, { alt: item.alt, picture });
            return { place: item.place, adding: { id, picture: picture?.url ?? null, cancel: () => adds.cancel(id), fetching: item.source.kind === "address" }, focus: item.focus };
          });
          pm.dispatch(withAdding(tr, shown));
        },
      );
    },
    pending: () => adds.pending(),
    online: () => navigator.onLine,
    fetches: () => current().calls?.fetch != null,
  };
  const deps: ImageViewDeps = { facts: first.facts, campaignId: first.campaignId, budget: () => current().budget, preview: () => previewQuery(first.campaignId), pasted, asks };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return { adds, editorImages, deps, subscribe };
}

/**
 * Keeps an editor's queue open while its editor is mounted, and closes it
 * as the editor goes, so no answer places anything afterwards, telling
 * `stopped` first when images were still on their way. StrictMode in
 * development runs an effect's cleanup once at mount and its setup again,
 * so the setup opens the queue the cleanup closed (M4B3-FABLE-05).
 */
export function useImageQueue(adds: ImageAdds, stopped: () => void = () => undefined): void {
  const said = useRef(stopped);
  said.current = stopped;
  useEffect(() => {
    adds.open();
    return () => {
      if (adds.pending() > 0) said.current();
      adds.close();
    };
  }, [adds]);
}

/**
 * Ends every image on its way, with "The upload was interrupted. Try
 * again.", once this tab stops editing the page, as when another tab took
 * it or the editor halted (D-261211-23).
 */
export function useStopWhenNotEditing(adds: ImageAdds, editing: boolean): void {
  useEffect(() => {
    if (!editing) adds.stopAll(IMAGE_WORDS.interrupted);
  }, [adds, editing]);
}

/** Words an editor of a page left in its status line as it went, for the next editor of that page, taken once. */
const left = new Map<string, { words: string; at: number }>();

/** How long words an editor left wait for the next: a halt or a body loaded again makes it at once. */
const LEFT_FOR_MS = 5_000;

/** Leaves `words` for the next editor of `page`, as an editor that goes with images on their way does (D-261211-23). */
export function leaveWords(page: string, words: string): void {
  left.set(page, { words, at: Date.now() });
}

/** The words the last editor of `page` left, if it went a moment ago, taken once. */
export function takeWords(page: string): string | null {
  const found = left.get(page);
  left.delete(page);
  return found !== undefined && Date.now() - found.at < LEFT_FOR_MS ? found.words : null;
}
