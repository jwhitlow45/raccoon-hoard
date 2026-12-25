import { navigate } from "../lib/navigation.ts";
import { guardPage } from "./rowsInPlace.ts";

/**
 * Opens the page that the answer to a press leads to. It comes up under
 * the finger, so for a moment no press does anything there: the second tap
 * of a double tap on **Save password** would press **Forgot password?** on
 * Sign in, and on **Sign in** the first campaign of the list.
 */
export function openAfterPress(path: string, options: Parameters<typeof navigate>[1] = {}): void {
  guardPage();
  navigate(path, options);
}
