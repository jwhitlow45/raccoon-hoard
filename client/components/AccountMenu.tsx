import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { Account } from "#shared/accounts.ts";
import { commonWords } from "../lib/accountWords.ts";
import { useCopies } from "../lib/device.ts";
import { navigate } from "../lib/navigation.ts";
import { inLayout, screenWidth } from "../lib/scale.ts";
import { signOutDevice } from "../lib/signOut.ts";
import { color, font, radius, space, touch, weight } from "../lib/theme.ts";
import { useNarrowest } from "../lib/useNarrow.ts";
import { DOING } from "../lib/working.ts";
import { Spinner } from "./Button.tsx";
import { breaksAnywhere } from "./Form.tsx";
import { FIRST_TO_SHRINK } from "./Header.tsx";
import { Link } from "./Link.tsx";
import { OpenButton } from "./OpenButton.tsx";
import { SignOutStep } from "./SignOutStep.tsx";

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
  const copies = useCopies(account.id);
  const [asking, setAsking] = useState(false);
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
    if (box) setPlace({ top: inLayout(box.bottom + window.scrollY) + space(1.5), right: Math.max(space(3), inLayout(document.documentElement.clientWidth - box.right)) });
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
    const elsewhere = (target: EventTarget | null) => !panel.current?.contains(target as Node) && !button.current?.contains(target as Node);
    // A tap elsewhere puts focus where it landed, so it closes without taking focus back.
    const outside = (e: PointerEvent) => {
      if (elsewhere(e.target)) setOpen(false);
    };
    const focusMoved = (e: FocusEvent) => {
      if (elsewhere(e.target)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") close(true);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", focusMoved);
    document.addEventListener("keydown", escape);
    window.addEventListener("resize", resized);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", focusMoved);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("resize", resized);
    };
  }, [open]);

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
      navigate("/signin", { replace: true });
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
      <OpenButton ref={button} open={open} controls={id} onClick={toggle} aria-label={`Account: ${account.displayName}`} style={{ flexShrink: narrowest ? 0 : FIRST_TO_SHRINK, minWidth: touch, maxWidth: "40%", gap: space(1.5) }}>
        {/* The name gives up its room to the path, and on the narrowest phones its first letter stands for it. */}
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{narrowest ? [...account.displayName][0] : account.displayName}</span>
      </OpenButton>
      {open &&
        place &&
        createPortal(
          <div
            ref={panel}
            id={id}
            onKeyDown={tabOut}
            style={{
              position: "absolute",
              top: place.top,
              right: place.right,
              zIndex: 10,
              width: `min(280px, calc(${screenWidth(100)} - ${space(6)}px))`,
              boxSizing: "border-box",
              padding: space(2),
              borderRadius: radius.md,
              border: `1px solid ${color.border}`,
              background: color.surfaceRaised,
              boxShadow: "0 8px 24px rgba(0, 0, 0, 0.4)",
              display: "flex",
              flexDirection: "column",
              gap: space(1),
            }}
          >
            <div style={{ padding: `${space(2)}px ${space(2.5)}px`, display: "flex", flexDirection: "column", gap: 2, ...breaksAnywhere }}>
              <span style={{ fontWeight: weight.strong }}>{account.displayName}</span>
              <span style={{ color: color.textMuted, fontSize: font.small }}>{account.email}</span>
            </div>
            <Link href="/campaigns" onClick={() => close(true)} style={menuItem}>
              Your campaigns
            </Link>
            <Link href="/account" onClick={() => close(true)} style={menuItem}>
              Account
            </Link>
            <button ref={signOut} type="button" onClick={() => void signOutNow(false)} aria-expanded={copies.length > 0 ? asking : undefined} aria-busy={busy || undefined} style={menuItem}>
              Sign out
              {busy && !asking && <Spinner size={16} doing={DOING.signOut} />}
            </button>
            {asking && (
              <div style={{ padding: `0 ${space(2.5)}px ${space(2)}px` }}>
                <SignOutStep inside titles={copies.map((c) => c.title)} busy={busy} opener={signOut} onAnyway={() => void signOutNow(true)} onStay={() => setAsking(false)} />
              </div>
            )}
            {failed && (
              <p role="status" style={{ margin: 0, padding: `0 ${space(2.5)}px ${space(2)}px`, color: color.dangerText }}>
                {failed}
              </p>
            )}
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

const menuItem: CSSProperties = {
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
  gap: space(2),
  minHeight: touch,
  padding: `0 ${space(2.5)}px`,
  borderRadius: radius.sm,
  border: 0,
  background: "transparent",
  color: color.text,
  fontSize: font.body14,
  fontWeight: weight.strong,
  textAlign: "left",
  textDecoration: "none",
  whiteSpace: "nowrap",
};
