/**
 * What the Turnstile widget (components/Turnstile.tsx) and the widget page
 * (turnstileFrame.ts) share, without React, so the widget page's script
 * stays small: Cloudflare's script URL and loader, the widget's size, and
 * the messages the widget page posts to the page that frames it
 * (docs/design/m1-accounts.md, section 6, D-261129-26).
 */

/**
 * Cloudflare's own URL, which Turnstile requires (a copy breaks when
 * Cloudflare updates it). It renders explicitly into the form, so it never
 * scans the page.
 */
export const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

/** The part of Cloudflare's `window.turnstile` the app calls. */
export type TurnstileApi = {
  render(container: HTMLElement, options: Record<string, unknown>): string | undefined;
  remove(widgetId: string): void;
};

/** A Trusted Types script URL: the value a browser that enforces them takes where it refuses a string. */
export type TrustedScriptUrl = object;

/** The little of the Trusted Types API the loader uses, which the DOM's types leave out. */
export type TrustedTypePolicyFactory = {
  createPolicy(name: string, rules: { createScriptURL(url: string): string }): { createScriptURL(url: string): TrustedScriptUrl };
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
    /** Absent in a browser without Trusted Types. */
    trustedTypes?: TrustedTypePolicyFactory;
  }
}

export type WidgetSize = "compact" | "flexible";

/**
 * `compact` (150 by 140 px) in a container under 300 px wide, as on a
 * 320 px screen inside the page's gutters, where `flexible`'s 300 px
 * minimum would overflow, and `flexible` otherwise, which fills the form's
 * width (section 6).
 */
export function widgetSize(containerWidth: number): WidgetSize {
  return containerWidth < 300 ? "compact" : "flexible";
}

/** The widget's own height at each size, so the form does not jump when it appears. */
export const WIDGET_HEIGHT: Record<WidgetSize, number> = { compact: 140, flexible: 65 };
/** The compact widget's width. A flexible one fills its container. */
export const COMPACT_WIDTH = 150;

/**
 * How long Cloudflare's script may take to load, and the widget page to
 * draw the widget, before the check counts as unavailable. The person's
 * own time on the challenge comes after and has no limit.
 */
export const START_MS = 10_000;

/**
 * Loads Cloudflare's script once per page. `src` is the URL as the page's
 * policy lets it be set: a Trusted Types script URL on the app's pages, the
 * plain string on the widget page. A request that neither loads nor fails
 * counts as failed after `timeoutMs`, so the form never waits on it for
 * good. A failed load can be tried again.
 */
let script: Promise<TurnstileApi> | undefined;

export function loadTurnstile(src: () => string | TrustedScriptUrl, timeoutMs: number = START_MS): Promise<TurnstileApi> {
  script ??= new Promise<TurnstileApi>((resolve, reject) => {
    const el = document.createElement("script");
    const fail = (why: string) => {
      clearTimeout(deadline);
      el.remove();
      reject(new Error(why));
    };
    const deadline = setTimeout(() => fail("turnstile did not load in time"), timeoutMs);
    // The DOM's types take a string here, where a browser with Trusted Types takes the policy's value.
    el.src = src() as string;
    el.async = true;
    el.onload = () => {
      clearTimeout(deadline);
      if (window.turnstile) resolve(window.turnstile);
      else reject(new Error("turnstile did not start"));
    };
    el.onerror = () => fail("turnstile did not load");
    document.head.appendChild(el);
  }).catch((err: unknown) => {
    script = undefined;
    throw err;
  });
  return script;
}

/** Tells the posts of the widget page apart from any other message a window receives. */
const SOURCE = "hoard-turnstile";
/** A token's longest length, as the server takes it (shared/accounts.ts). */
const TOKEN_MAX = 2_048;

/**
 * What the widget page tells the page that frames it: the widget drawn, a
 * solved check's token, a token that expired or a widget that errored (no
 * token now), and a widget that could not load at all.
 */
export type FrameMessage = { kind: "ready" } | { kind: "token"; token: string } | { kind: "expired" } | { kind: "error" } | { kind: "failed" };

export function frameMessage(message: FrameMessage): Record<string, unknown> {
  return { source: SOURCE, ...message };
}

/** A widget page's message, or null for anything else, a token too long for the server included. */
export function readFrameMessage(data: unknown): FrameMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const { source, kind, token } = data as { source?: unknown; kind?: unknown; token?: unknown };
  if (source !== SOURCE) return null;
  if (kind === "token") return typeof token === "string" && token.length > 0 && token.length <= TOKEN_MAX ? { kind, token } : null;
  if (kind === "ready" || kind === "expired" || kind === "error" || kind === "failed") return { kind };
  return null;
}
