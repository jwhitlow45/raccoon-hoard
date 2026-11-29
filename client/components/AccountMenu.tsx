import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { Account } from "#shared/accounts.ts";
import { commonWords, WORDS } from "../lib/accountWords.ts";
import { ApiError, signOut } from "../lib/api.ts";
import { navigate } from "../lib/navigation.ts";
import { setAccount } from "../lib/session.ts";
import { color, font, radius, space, touch, weight } from "../lib/theme.ts";
import { breaksAnywhere } from "./Form.tsx";
import { Link } from "./Link.tsx";

/**
 * The header's menu for the signed-in account: who is signed in,
 * **Account** and **Sign out** (docs/design/m1-accounts.md, section 7). It opens below its
 * button, kept inside the window on a phone, and closes on Escape, on a
 * tap outside it, and when the window's width changes. It hangs from the
 * page itself rather than the header, so it scrolls with the page and is
 * never cut off by the header's box.
 */
export function AccountMenu({ account }: { account: Account }) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; right: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const width = window.innerWidth;
    // A phone resizes the window when its keyboard or address bar moves, which leaves the button where it was.
    const resized = () => {
      if (window.innerWidth !== width) close();
    };
    const outside = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!panel.current?.contains(target) && !button.current?.contains(target)) close();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      close();
      button.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    window.addEventListener("resize", resized);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("resize", resized);
    };
  }, [open]);

  function toggle() {
    const box = button.current?.getBoundingClientRect();
    if (!open && box) setPlace({ top: box.bottom + window.scrollY + space(1.5), right: Math.max(space(3), document.documentElement.clientWidth - box.right) });
    setFailed(null);
    setOpen(!open);
  }

  async function signOutNow() {
    if (busy) return;
    setBusy(true);
    try {
      await signOut();
      setOpen(false);
      setAccount(null);
      navigate("/signin", { replace: true });
    } catch (err) {
      setFailed(err instanceof ApiError ? commonWords(err) : WORDS.network);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        ref={button}
        type="button"
        onClick={toggle}
        aria-expanded={open}
        aria-controls={id}
        aria-label={`Account: ${account.displayName}`}
        style={{
          cursor: "pointer",
          flex: "0 1 auto",
          minWidth: touch,
          maxWidth: "40%",
          minHeight: touch,
          padding: `0 ${space(3)}px`,
          borderRadius: radius.md,
          border: `1px solid ${color.border}`,
          background: color.bg,
          color: color.text,
          fontSize: font.body14,
          fontWeight: weight.strong,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {account.displayName}
      </button>
      {open &&
        place &&
        createPortal(
          <div
            ref={panel}
            id={id}
            style={{
              position: "absolute",
              top: place.top,
              right: place.right,
              zIndex: 10,
              width: `min(280px, calc(100vw - ${space(6)}px))`,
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
            <Link href="/account" onClick={() => setOpen(false)} style={menuItem}>
              Account
            </Link>
            <button type="button" onClick={signOutNow} aria-busy={busy || undefined} style={menuItem}>
              Sign out
            </button>
            {failed && (
              <p role="status" style={{ margin: 0, padding: `0 ${space(2.5)}px ${space(2)}px`, color: color.dangerText }}>
                {failed}
              </p>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

const menuItem: CSSProperties = {
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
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
