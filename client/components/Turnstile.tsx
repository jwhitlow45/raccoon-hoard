import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { TURNSTILE_POLICY, TURNSTILE_WIDGET_PAGE } from "#shared/turnstile.ts";
import { layoutBox } from "../lib/scale.ts";
import { COMPACT_WIDTH, loadTurnstile, readFrameMessage, SCRIPT_URL, START_MS, WIDGET_HEIGHT, widgetSize, type TrustedScriptUrl, type TrustedTypePolicyFactory, type WidgetSize } from "../lib/turnstile.ts";
import { Button } from "./Button.tsx";

/**
 * Cloudflare Turnstile on open sign-up without an invite, and on sign-in
 * once the typed address has seen many failures (docs/design/m1-accounts.md,
 * sections 4.2, 4.3 and 6), shown only when `GET /api/config` gives a site
 * key. Without one, nothing here loads and the forms are unchanged.
 *
 * The script loads from Cloudflare's own URL, and only once a key is set,
 * because the CSP lets challenges.cloudflare.com in only then
 * (server/http/security.ts). The app's pages require Trusted Types, so the
 * script's URL is set through the `hoard-turnstile` policy, which makes
 * that one URL and refuses every other. Cloudflare's script runs under
 * Trusted Types with its test keys, passing, interactive and refused. If
 * it ever fails here (it does not load, does not start, throws as it
 * renders, or breaks the page's policy), the widget moves to the widget
 * page in a same-origin iframe, whose own policy runs the script without
 * Trusted Types, and every later widget on the page goes there too
 * (D-261129-26). The page posts its token to this origin alone, and a
 * message counts only from this origin and from that iframe's window.
 *
 * Loading the script and starting the widget page each have 10 seconds,
 * so a request that never answers ends in the unavailable words rather
 * than a wait. A check that could not load offers **Try again** in its
 * place, which draws a fresh widget, so the form recovers without a
 * reload. The widget's size follows its container, so a phone turned or a
 * window narrowed past 300 px gets the other size.
 *
 * Copied from raccoon-vtt's client/components/Turnstile.tsx at commit
 * d2768be0258d. Beside the policy and the widget page, it takes the site
 * key from the config the app already holds, renders `compact` in a
 * container under 300 px wide and `flexible` otherwise, and leaves the
 * words around it to the forms, from Appendix F.
 */

const CLOUDFLARE = new URL(SCRIPT_URL).origin;

let policy: ReturnType<TrustedTypePolicyFactory["createPolicy"]> | undefined;

/** The script's URL as the page's Trusted Types let it be set, or the string where the browser has none. */
function scriptUrl(): string | TrustedScriptUrl {
  const factory = window.trustedTypes;
  if (!factory) return SCRIPT_URL;
  policy ??= factory.createPolicy(TURNSTILE_POLICY, {
    createScriptURL: (url: string) => {
      if (url !== SCRIPT_URL) throw new TypeError("The hoard-turnstile policy makes Cloudflare's Turnstile script URL only.");
      return url;
    },
  });
  return policy.createScriptURL(SCRIPT_URL);
}

/** Set once Cloudflare's script fails on this page, so every later widget goes straight to the widget page. */
let framed = false;

export type Turnstile = {
  /** Turnstile is on, so a challenged form must send `token`. */
  required: boolean;
  token: string | null;
  /** The widget could not load at all, here or in the widget page. */
  failed: boolean;
  /** A token works once. Call after every submit that sent one, whatever the outcome, for a fresh one. */
  reset(): void;
  /** Where the form shows the check, or **Try again** once it could not load. Null when Turnstile is off. */
  widget: ReactNode;
};

/** `words` is the form's own words for the check, which take focus when **Try again** gives way to a fresh widget. */
export function useTurnstile(siteKey: string | null, words?: RefObject<HTMLElement | null>): Turnstile {
  const [token, setToken] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  // A new widget for each round, which gives a fresh token.
  const [round, setRound] = useState(0);
  const reset = () => {
    setToken(null);
    setFailed(false);
    setRound((r) => r + 1);
  };
  return {
    required: siteKey !== null,
    token,
    failed,
    reset,
    widget:
      siteKey === null ? null : failed ? (
        <Button
          onClick={() => {
            reset();
            words?.current?.focus();
          }}
          style={{ alignSelf: "flex-start" }}
        >
          Try again
        </Button>
      ) : (
        <TurnstileWidget key={round} siteKey={siteKey} onToken={setToken} onFailed={setFailed} />
      ),
  };
}

function TurnstileWidget(props: { siteKey: string; onToken(token: string | null): void; onFailed(failed: boolean): void }) {
  const { siteKey, onToken, onFailed } = props;
  const box = useRef<HTMLDivElement>(null);
  const target = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  // Measured before the widget draws, from the form's own width, and
  // again whenever that width changes. A new size draws a new widget.
  const [size, setSize] = useState<WidgetSize | null>(null);
  const [inFrame, setInFrame] = useState(framed);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setSize(widgetSize(layoutBox(el.getBoundingClientRect()).width));
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  // A widget drawn at another size gives way, and with it its token.
  useEffect(() => () => onToken(null), [size, onToken]);

  useEffect(() => {
    if (size === null || inFrame) return;
    let live = true;
    let widgetId: string | undefined;
    const fallBack = () => {
      if (!live) return;
      live = false;
      framed = true;
      onToken(null);
      setInFrame(true);
    };
    // A refusal by the page's policy of anything Cloudflare's script does,
    // which it may catch itself and carry on half working.
    const refused = (e: SecurityPolicyViolationEvent) => {
      if (e.sourceFile.startsWith(CLOUDFLARE) || e.blockedURI.startsWith(CLOUDFLARE)) fallBack();
    };
    document.addEventListener("securitypolicyviolation", refused);
    loadTurnstile(scriptUrl).then(
      (turnstile) => {
        if (!live || !target.current) return;
        try {
          widgetId = turnstile.render(target.current, {
            sitekey: siteKey,
            theme: "dark",
            size,
            callback: (token: string) => onToken(token),
            "expired-callback": () => onToken(null),
            "error-callback": () => onToken(null),
          });
        } catch {
          fallBack();
        }
      },
      fallBack,
    );
    return () => {
      live = false;
      document.removeEventListener("securitypolicyviolation", refused);
      if (widgetId !== undefined) window.turnstile?.remove(widgetId);
    };
  }, [size, inFrame, siteKey, onToken]);

  useEffect(() => {
    if (!inFrame || size === null) return;
    // The widget page has this long to draw the widget, or say it could
    // not. Its first word ends the wait, since the person's own time on the
    // challenge has no limit.
    const deadline = setTimeout(() => onFailed(true), START_MS);
    const heard = (e: MessageEvent) => {
      // Only the widget page this widget framed, at this origin, speaks for it.
      if (e.origin !== location.origin || e.source === null || e.source !== frame.current?.contentWindow) return;
      const message = readFrameMessage(e.data);
      if (message === null) return;
      clearTimeout(deadline);
      if (message.kind === "ready") return;
      if (message.kind === "token") onToken(message.token);
      else onToken(null);
      if (message.kind === "failed") onFailed(true);
    };
    window.addEventListener("message", heard);
    return () => {
      clearTimeout(deadline);
      window.removeEventListener("message", heard);
    };
  }, [inFrame, size, onToken, onFailed]);

  const height = WIDGET_HEIGHT[size ?? "flexible"];
  return (
    <div ref={box} style={{ minWidth: 0, minHeight: height }}>
      {size === null ? null : inFrame ? (
        <iframe
          // A new size is a new widget page, which draws at its frame's width.
          key={size}
          ref={frame}
          src={TURNSTILE_WIDGET_PAGE}
          title="Cloudflare's check that you're a person"
          style={{ display: "block", border: 0, width: size === "compact" ? COMPACT_WIDTH : "100%", height, colorScheme: "dark" }}
        />
      ) : (
        <div ref={target} style={{ minHeight: height }} />
      )}
    </div>
  );
}
