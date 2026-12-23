import { useLayoutFrom } from "./scale.ts";
import { layout } from "./theme.ts";

/**
 * Whether the window lays out narrower than a phone's layout allows the
 * side index (theme.ts layout.narrowBelow).
 */
export function useNarrow(): boolean {
  return !useLayoutFrom(layout.narrowBelow);
}

/** Whether it lays out as narrow as the narrowest phones, where the header has no room for a name beside Menu and the path. */
export function useNarrowest(): boolean {
  return !useLayoutFrom(360);
}
