import { useCallback, useLayoutEffect, useRef, type RefCallback, type RefObject } from "react";

/**
 * Where the focus goes when a row's own button took the row away, so a
 * keyboard goes on from the same place and not from the top of the page: to
 * the row that came in its place, else the last one, else to `after`, such
 * as the list's Add. `count` is how many rows show. The focus moves only
 * when it fell to the page, as `useOutcomeFocus()` has it. The list's `ref`
 * goes to `also` as well, which is the list's press guard.
 */
export function useRowFocus(count: number, after?: RefObject<HTMLElement | null>, also?: RefCallback<HTMLElement>): { list: RefCallback<HTMLUListElement>; removes: (at: number) => void } {
  const drawn = useRef<HTMLUListElement>(null);
  const list = useCallback(
    (el: HTMLUListElement) => {
      drawn.current = el;
      const leave = also?.(el);
      return () => {
        drawn.current = null;
        leave?.();
      };
    },
    [also],
  );
  const removed = useRef<number | null>(null);
  useLayoutEffect(() => {
    const at = removed.current;
    removed.current = null;
    const active = document.activeElement;
    if (at === null || (active !== null && active !== document.body && active.isConnected)) return;
    const row = drawn.current?.children[Math.min(at, count - 1)];
    (row?.querySelector<HTMLElement>("button") ?? after?.current)?.focus();
  }, [count]);
  return {
    list,
    removes: (at) => {
      removed.current = at;
    },
  };
}
