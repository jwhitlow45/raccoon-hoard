import { useLayoutFrom } from "./scale.ts";

/** The width from which the properties panel stands at the right of the body (docs/design/m3-pages.md, section 8), and the audience picker is a box in place of a sheet (docs/design/m4-audiences.md, section 8). */
const WIDE_FROM = 1024;

export function useWide(): boolean {
  return useLayoutFrom(WIDE_FROM);
}
