import { useEffect, useState, type RefObject } from "react";

/** Whether any of the element is in the window now. True until the browser has looked. */
export function useInView(element: RefObject<Element | null>, drawn: boolean): boolean {
  const [inView, setInView] = useState(true);
  useEffect(() => {
    const el = element.current;
    if (!drawn || el === null) return;
    const watch = new IntersectionObserver((seen) => setInView(seen.at(-1)?.isIntersecting ?? true));
    watch.observe(el);
    return () => {
      watch.disconnect();
      setInView(true);
    };
  }, [element, drawn]);
  return inView;
}
