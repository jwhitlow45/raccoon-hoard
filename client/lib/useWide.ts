import { useSyncExternalStore } from "react";

/** The width from which the properties panel stands at the right of the body (docs/design/m3-pages.md, section 8), and the audience picker is a box in place of a sheet (docs/design/m4-audiences.md, section 8). */
const WIDE = "(width >= 1024px)";

function subscribe(onChange: () => void): () => void {
  const list = matchMedia(WIDE);
  list.addEventListener("change", onChange);
  return () => list.removeEventListener("change", onChange);
}

export function useWide(): boolean {
  return useSyncExternalStore(subscribe, () => matchMedia(WIDE).matches);
}
