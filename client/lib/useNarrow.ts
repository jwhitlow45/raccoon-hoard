import { useLayoutFrom } from "./scale.ts";
import { layout } from "./theme.ts";

/**
 * Whether the window lays out narrower than a phone's layout allows the
 * side index (theme.ts layout.narrowBelow).
 */
export function useNarrow(): boolean {
  return !useLayoutFrom(layout.narrowBelow);
}
