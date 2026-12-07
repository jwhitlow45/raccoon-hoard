import { useSyncExternalStore } from "react";
import { PREVIEW_HEADER, PREVIEW_PARTY } from "#shared/preview.ts";
import { endedWords } from "./previewWords.ts";

/*
 * **Preview as** in the tab (docs/design/m4-audiences.md, section 5.4,
 * D-261206-34, OPUS-13, OPUS-24, OPUS-27). A DM's tab previews one
 * campaign as a Player or as the party. The preview lives in this
 * module's memory alone, so a reload ends it and a tab never starts in
 * one, and it ends too with **Back to DM view**, a new sign-in, or the
 * tab leaving the campaign.
 *
 * Entering and leaving it each start a new read generation, as a role
 * change does: an answer to a read sent before the switch is dropped
 * (`ReadDropped`), so a DM's answer never lands in the preview and a
 * preview's never lands back in the DM's view. Only the read helpers send
 * the header (`viewerRead()`), and every queued write and the device
 * copies' sender wait while a preview lasts (`held()`), so none meets
 * `400 previewing` and nothing waiting on the device sends.
 */

/** Whom a tab previews as: a Player, by account and the display name the list showed, or the party, as a Viewer reads it. */
export type PreviewAs = { kind: "player"; id: string; name: string } | { kind: "party" };

/** The tab's preview: its campaign, by ID in lower case, and whom it reads as. */
export type Preview = { campaign: string; as: PreviewAs };

/** What the tab shows of its preview: the preview, or null, and the read generation it began. A new object at each change. */
export type PreviewState = { preview: Preview | null; generation: number; ended: { campaign: string; words: string } | null };

let state: PreviewState = { preview: null, generation: 0, ended: null };
const listeners = new Set<() => void>();

function set(next: PreviewState): void {
  state = next;
  for (const listener of [...listeners]) listener();
}

/** The tab's preview state now. */
export function previewState(): PreviewState {
  return state;
}

/** The tab's preview now, or null. */
export function previewNow(): Preview | null {
  return state.preview;
}

/** The tab's read generation, which each start and end of a preview moves on. */
export function readGeneration(): number {
  return state.generation;
}

/**
 * Whether the tab previews now, while every write waits: the page's queued
 * writes, its held ones and the device copies' sender (OPUS-13).
 */
export function held(): boolean {
  return state.preview !== null;
}

/** Calls `listener` at each start and end of a preview. Answers how to stop. */
export function onPreviewChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Calls `run` each time a preview ends, when the writes that waited may
 * go: only as `held()` goes from true to false, so another preview
 * starting, or the ended words going, runs nothing (OPUS-6). Answers how
 * to stop.
 */
export function onReleased(run: () => void): () => void {
  let was = held();
  return onPreviewChange(() => {
    const now = held();
    if (was && !now) run();
    was = now;
  });
}

/** Settles at once while no preview lasts, else once it ends: a write's turn to go. */
export function released(): Promise<void> {
  if (!held()) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = onReleased(() => {
      stop();
      resolve();
    });
  });
}

/** The preview state, kept current for a component. */
export function usePreviewState(): PreviewState {
  return useSyncExternalStore(onPreviewChange, previewState);
}

/** Starts previewing `campaign` as `as`, in a new read generation. Another preview, of any campaign, ends with it. */
export function startPreview(campaign: string, as: PreviewAs): void {
  set({ preview: { campaign: campaign.toLowerCase(), as }, generation: state.generation + 1, ended: null });
}

/**
 * Ends the preview, in a new read generation. `words` say why when the
 * server ended it, as when the Player left, and show once over the DM's
 * view. No preview, nothing happens.
 */
export function endPreview(words?: string): void {
  const was = state.preview;
  if (was === null) return;
  set({ preview: null, generation: state.generation + 1, ended: words === undefined ? null : { campaign: was.campaign, words } });
}

/** The words a preview of `campaign` ended with, which the DM's view has shown, so they go. */
export function endedSeen(): void {
  if (state.ended !== null) set({ ...state, ended: null });
}

/** The tab's preview of `campaign`, or null when it previews nothing or another campaign. */
export function previewOf(campaign: string): Preview | null {
  return state.preview?.campaign === campaign.toLowerCase() ? state.preview : null;
}

/** The header's value for a preview: the Player's account ID, or `party`. */
export function headerValue(as: PreviewAs): string {
  return as.kind === "party" ? PREVIEW_PARTY : as.id;
}

/** The headers a read carries: the preview's, or none. */
export function previewHeaders(as: string | null | undefined): Record<string, string> {
  return as === null || as === undefined ? {} : { [PREVIEW_HEADER]: as };
}

/** An answer to a read sent in an earlier read generation, before a preview started or ended, which no screen takes (OPUS-24). */
export class ReadDropped extends Error {
  constructor() {
    super("read answered after a preview started or ended");
    this.name = "ReadDropped";
  }
}

/**
 * A read of `campaign`'s page content, the one way a screen sends the
 * preview's header: `call` gets the header's value while the tab previews
 * that campaign, else null, and its answer, or its refusal, is dropped as
 * `ReadDropped` once the read generation it was sent in has ended.
 *
 * A previewed read the server refuses because the preview no longer
 * stands ends it, whichever screen sent it: `409 not_a_player` once the
 * Player left or stopped being one, with words for the DM's view, and
 * `403 dm_only` once the DM is a DM no more, whose own read then shows the
 * new role. Either is dropped, since the screen that asked goes with the
 * preview.
 */
export function viewerRead<T>(campaign: string, call: (as: string | null) => Promise<T>): Promise<T> {
  const generation = state.generation;
  const preview = previewOf(campaign);
  return call(preview === null ? null : headerValue(preview.as)).then(
    (answer) => {
      if (state.generation !== generation) throw new ReadDropped();
      return answer;
    },
    (err: unknown) => {
      if (state.generation !== generation) throw new ReadDropped();
      const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
      if (preview !== null && (code === "not_a_player" || code === "dm_only")) {
        endPreview(code === "not_a_player" ? endedWords(preview.as) : undefined);
        throw new ReadDropped();
      }
      throw err;
    },
  );
}
