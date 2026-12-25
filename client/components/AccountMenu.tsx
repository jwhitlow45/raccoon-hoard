import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { Account } from "#shared/accounts.ts";
import { commonWords } from "../lib/accountWords.ts";
import { useUnsavedPages } from "../lib/keptTyped.ts";
import { inLayout } from "../lib/scale.ts";
import { signOutDevice } from "../lib/signOut.ts";
import { color, font, space, touch, weight } from "../lib/theme.ts";
import { useNarrowest } from "../lib/useNarrow.ts";
import { DOING } from "../lib/working.ts";
import { breaksAnywhere } from "./Form.tsx";
import { FIRST_TO_SHRINK } from "./Header.tsx";
import { MENU_WORDS_EDGE, menuBox, MenuLine, MenuLink, MenuWords, UNDER_BUTTON, useClosesOutside } from "./Menu.tsx";
import { openAfterPress } from "./openAfterPress.ts";
import { OpenButton } from "./OpenButton.tsx";
import { useMenuGuard, usePressGuard } from "./rowsInPlace.ts";
import { SignOutStep, useAsks } from "./SignOutStep.tsx";

/**
 * The header's menu for the signed-in account: who is signed in, **Your
 * campaigns**, **Account** and **Sign out** (docs/design/m1-accounts.md,
 * section 7, and docs/design/m2-campaigns.md, section 8). It
 * opens below its button, kept inside the window on a phone. It hangs from
 * the page itself rather than the header, so it scrolls with the page and
 * is never cut off by the header's box.
 *
 * Hanging from the page puts it last in the page's tab order, so the menu
 * keeps the keyboard where a menu should: opening it moves focus to its
 * first item, and Tab and Shift+Tab leave it as if it sat right after its
 * button. It closes on Escape, on a tap outside it and when focus moves
 * outside it, and closing it from inside returns focus to the button. A
 * new window width moves it with its button rather than closing it, so a
 * screenshot that resizes the page leaves it open.
 *
 * **Sign out** deletes the copies of unsaved edits this device keeps
 * (docs/design/m3-pages.md, section 5.6), so it asks first when any exist:
 * "Changes to 2 pages aren't saved yet. Signing out deletes them from this
 * device." with **Sign out anyway** and **Stay**.
 */
export function AccountMenu({ account }: { account: Account }) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; right: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const copies = useUnsavedPages(account.id);
  const [asking, setAsking] = useAsks(copies.length, busy);
  const narrowest = useNarrowest();
  const button = useRef<HTMLButtonElement>(null);
  const signOut = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();

  /** Closes the menu. Focus inside it would drop to the page as it goes, so it returns to the button, as it does when asked. */
  function close(returnFocus = false) {
    const inside = panel.current?.contains(document.activeElement) ?? false;
    setOpen(false);
    if (returnFocus || inside) button.current?.focus();
  }

  /** Below the button, its right edge on the button's, at least 12 px inside the window. */
  function placeUnderButton() {
    const box = button.current?.getBoundingClientRect();
    if (box) setPlace({ top: inLayout(box.bottom + window.scrollY) + UNDER_BUTTON, right: Math.max(space(3), inLayout(document.documentElement.clientWidth - box.right)) });
  }

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>("a, button")?.focus();
    let width = window.innerWidth;
    // A phone resizes the window when its keyboard or address bar moves,
    // which leaves the button where it was, so only a new width moves it.
    const resized = () => {
      if (window.innerWidth === width) return;
      width = window.innerWidth;
      placeUnderButton();
    };
    window.addEventListener("resize", resized);
    return () => window.removeEventListener("resize", resized);
  }, [open]);
  // A tap elsewhere puts focus where it landed, so it closes without taking focus back.
  useClosesOutside(open, panel, button, () => setOpen(false));
  const guard = useMenuGuard(open, panel);
  // The second press of a double one would shut the menu again that the first opened.
  const { onClickCapture } = usePressGuard([open ? "open" : ""]);

  function toggle() {
    if (open) {
      close(true);
      return;
    }
    placeUnderButton();
    setFailed(null);
    setAsking(false);
    setOpen(true);
  }

  /** Tab past either end of the menu goes on from its button, where the menu would sit in the page's own order. */
  function tabOut(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Tab" || !panel.current || !button.current) return;
    const items = [...panel.current.querySelectorAll<HTMLElement>("a, button")];
    const first = items[0];
    const last = items.at(-1);
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      close(true);
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      const next = focusableAfter(button.current, panel.current);
      setOpen(false);
      (next ?? button.current).focus();
    }
  }

  async function signOutNow(anyway: boolean) {
    if (busy) return;
    if (!anyway && copies.length > 0) {
      setAsking(!asking);
      return;
    }
    setBusy(true);
    try {
      await signOutDevice();
      setOpen(false);
      openAfterPress("/signin", { replace: true });
    } catch (err) {
      setAsking(false);
      setFailed(commonWords(err));
      // The step goes, and the focus with it.
      signOut.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <OpenButton ref={button} open={open} controls={id} onClickCapture={onClickCapture} onClick={toggle} aria-label={`Account: ${account.displayName}`} style={{ flexShrink: narrowest ? 0 : FIRST_TO_SHRINK, minWidth: touch, maxWidth: "40%", gap: space(1.5) }}>
        {/* The name gives up its room to the path, and on the narrowest phones its first letter stands for it. */}
        {narrowest ? [...account.displayName][0] : account.displayName}
      </OpenButton>
      {open &&
        place &&
        createPortal(
          <div
            ref={panel}
            {...guard}
            id={id}
            onKeyDown={tabOut}
            style={{
              ...menuBox,
              top: place.top,
              right: place.right,
            }}
          >
            <div style={{ padding: `${space(2)}px ${space(2.5)}px ${space(2)}px ${MENU_WORDS_EDGE}px`, display: "flex", flexDirection: "column", gap: 2, ...breaksAnywhere }}>
              <span style={{ fontWeight: weight.strong }}>{account.displayName}</span>
              <span style={{ color: color.textMuted, fontSize: font.small }}>{account.email}</span>
            </div>
            <MenuLink sign="book-open" href="/campaigns" onClick={() => close(true)}>
              Your campaigns
            </MenuLink>
            <MenuLink sign="id-card" href="/account" onClick={() => close(true)}>
              Account
            </MenuLink>
            <MenuLine ref={signOut} sign="log-out" onClick={() => void signOutNow(false)} aria-expanded={copies.length > 0 ? asking : undefined} aria-busy={(busy && !asking) || undefined} doing={DOING.signOut}>
              Sign out
            </MenuLine>
            {asking && (
              <div style={{ padding: `0 ${space(2.5)}px ${space(2)}px` }}>
                <SignOutStep inside titles={copies.map((c) => c.title)} busy={busy} opener={signOut} onAnyway={() => void signOutNow(true)} onStay={() => setAsking(false)} />
              </div>
            )}
            {failed && <MenuWords tone="refused">{failed}</MenuWords>}
          </div>,
          // Last in the app's root, which gives it the interface's size.
          document.getElementById("root") ?? document.body,
        )}
    </>
  );
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** The first element after `from` in the page's tab order, leaving out `skip` and what it holds. */
function focusableAfter(from: HTMLElement, skip: HTMLElement): HTMLElement | undefined {
  const all = [...document.querySelectorAll<HTMLElement>(FOCUSABLE)];
  return all.slice(all.indexOf(from) + 1).find((el) => !skip.contains(el) && el.tabIndex >= 0);
}
