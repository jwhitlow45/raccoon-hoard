import type { AnchorHTMLAttributes } from "react";
import { navigate } from "../lib/navigation.ts";

/**
 * A link to one of the app's own paths. A plain click goes there without
 * loading the page again (lib/navigation.ts), and a click with a modifier
 * key, a middle click or a new tab works as any link does.
 */
export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return (
    <a
      href={href}
      {...rest}
      onClick={(e) => {
        onClick?.(e);
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        navigate(href);
        window.scrollTo(0, 0);
      }}
    />
  );
}
