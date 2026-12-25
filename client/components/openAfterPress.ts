import { navigate } from "../lib/navigation.ts";
import { guardDoubleTap } from "./doubleTap.ts";

/**
 * Opens the page that the answer to a press leads to. It comes up under
 * the finger, so for a moment a second tap there does nothing: that of a
 * double tap on **Save password** would press **Forgot password?** on
 * Sign in, and on **Sign in** the first campaign of the list.
 */
export function openAfterPress(path: string, options: Parameters<typeof navigate>[1] = {}): void {
  guardDoubleTap();
  navigate(path, options);
}
