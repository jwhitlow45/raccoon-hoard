import { useSyncExternalStore } from "react";
import { layout } from "./theme.ts";

/**
 * Whether the window is narrower than a phone's layout allows the side
 * index (theme.ts layout.narrowBelow). An inline style cannot hold a media
 * query, so the layout reads the query here and React restyles on a change.
 */
const QUERY = `(width < ${layout.narrowBelow}px)`;

function subscribe(onChange: () => void): () => void {
  const list = matchMedia(QUERY);
  list.addEventListener("change", onChange);
  return () => list.removeEventListener("change", onChange);
}

export function useNarrow(): boolean {
  return useSyncExternalStore(subscribe, () => matchMedia(QUERY).matches);
}
