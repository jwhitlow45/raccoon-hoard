import { useEffect, useState, useSyncExternalStore } from "react";
import { ApiError, getSessionBinding } from "./api.ts";
import { loadedSessionId, onSignInMoved, sessionGeneration, sessionIdsFrom, sessionState, signedOut, useSession } from "./session.ts";

/*
 * The ID of the session this tab signed in under, which every request that
 * acts for the account carries so the server can refuse one sent under
 * another sign-in (docs/design/m3-pages.md, D-261202-34, and
 * docs/design/m6-players.md, D-261223-619). It is the session this tab
 * loaded under, as `GET /api/account` named it then, or, after a sign-in
 * in this tab, the cookie's at its first page screen. Each page screen
 * takes it once, as it starts (`screenSession()`), and names it on every
 * request it makes. Once the server refuses it, this tab's sign-in is taken
 * over, and every page screen, the campaign around them, Your campaigns, New
 * campaign, the Account page and Join stop until a reload (M3B-SEC-12).
 */

/**
 * How long the session lookup may wait for its answer. Every page screen
 * and the live socket share one lookup, so one that never answers would
 * hold them all until the browser gave it up. It is aborted then, and,
 * as any failure is, asked again at the next call (M5A1-ASTRA-13,
 * H-M5A1-08). Longer than the live socket's 8 seconds, so a screen on a
 * slow line still binds, and a socket that gave up on it meets a fresh
 * lookup within a few tries.
 */
export const SESSION_LOOKUP_MS = 20_000;

let kept: { generation: number; sessionId: string } | null = null;
let asking: { generation: number; answer: Promise<string> } | null = null;

/** The sign-in another sign-in took over, as `sessionGeneration()` numbers it. */
let takenOver: number | null = null;
const takenOverListeners = new Set<() => void>();

/**
 * Another sign-in took over the sign-in `generation`, which a screen begun
 * under it was told. Only the sign-in this tab is on now can be taken over:
 * a late refusal for an older one says nothing of this one, and must never
 * replace its mark and so lift its stop (M3B-ASTRA-20, M3B-SEC-14).
 */
function tookOver(generation: number): void {
  if (generation !== sessionGeneration() || takenOver === generation) return;
  takenOver = generation;
  for (const listener of takenOverListeners) listener();
}

/** Calls `listener` each time another sign-in takes this tab's over, whichever screen's request learned of it. Answers how to stop. */
export function onTakenOver(listener: () => void): () => void {
  takenOverListeners.add(listener);
  return () => takenOverListeners.delete(listener);
}

/** Whether another sign-in took over this tab's: a request named its session and the server refused it. */
export function signInTakenOver(): boolean {
  return takenOver === sessionGeneration();
}

/** `signInTakenOver()`, kept current for a component. A sign-in in this tab starts afresh. */
export function useSignInTakenOver(): boolean {
  useSession();
  return useSyncExternalStore((listener) => {
    takenOverListeners.add(listener);
    return () => takenOverListeners.delete(listener);
  }, signInTakenOver);
}

/** The session ID this sign-in already keeps, read at once, or null when it must be asked for or its sign-in was taken over. */
export function pageSessionNow(): string | null {
  return !signInTakenOver() && kept?.generation === sessionGeneration() ? kept.sessionId : null;
}

/**
 * The session ID for this tab's sign-in. It asks `GET /api/account` once per
 * sign-in, and refuses with `409 session_changed`, as the server would, when
 * the cookie's account is no longer the one on screen, as after a sign-in in
 * another tab. It refuses the same way when this tab signed in again while
 * it asked, and once its sign-in was taken over. The ID it answers is the
 * one this tab loaded under when there is one, never one another tab's
 * sign-in as the same account put in the cookie since (M3B-SEC-13).
 */
export function pageSession(): Promise<string> {
  const generation = sessionGeneration();
  if (signInTakenOver()) return Promise.reject(new ApiError(409, "session_changed", null));
  if (kept?.generation === generation) return Promise.resolve(kept.sessionId);
  if (asking?.generation === generation) return asking.answer;
  const ends = new AbortController();
  const bound = setTimeout(() => ends.abort(), SESSION_LOOKUP_MS);
  const lookup = getSessionBinding(ends.signal).finally(() => clearTimeout(bound));
  const answer = lookup.then(({ accountId, sessionId }) => {
    const shown = sessionState();
    if (sessionGeneration() !== generation || shown.status !== "ready" || shown.account?.id !== accountId) throw new ApiError(409, "session_changed", null);
    kept = { generation, sessionId: loadedSessionId() ?? sessionId };
    return kept.sessionId;
  });
  asking = { generation, answer };
  // A failure is asked again next time, as a lost connection may come back.
  answer.catch(() => {
    if (asking?.answer === answer) asking = null;
  });
  return answer;
}

// A sign-in in this tab adopts its epoch under the session this binding asks for, so the two never differ (docs/design/m3-pages.md, section 5.6).
sessionIdsFrom(pageSession);

// Another tab's sign-in replaced this tab's epoch: this tab's sign-in is taken over, as a refused request would say (D-261202-34).
onSignInMoved(() => tookOver(sessionGeneration()));

function isSessionChanged(err: unknown): boolean {
  return err instanceof ApiError && err.code === "session_changed";
}

/** A page screen's session, which it takes as it starts and names on each of its requests. */
export type ScreenSession = {
  /** The sign-in the screen began under, as `sessionGeneration()` numbers it. */
  readonly since: number;
  /** Whether the screen was bound as it began, from a kept ID, so a form need not say it is loading (OPUS-24). */
  readonly startedBound: boolean;
  /** The screen's session ID once it is bound, asking again when the last ask bound nothing. */
  bind(): Promise<string>;
  /** Runs `call` with the screen's session ID. A `session_changed`, the server's or the ask's, takes the sign-in over. */
  run<T>(call: (sessionId: string) => Promise<T>): Promise<T>;
};

/**
 * The session of a screen that starts now: a page, a list, New page, Day
 * one's steps (M3B-ASTRA-19), or any other that sends a change. It asks at
 * once, so a sign-in in another tab before the screen's first request still
 * stops it. A failure that bound nothing, such as a lost connection, is
 * asked again at the next request, or at `bind()`, which New page and Day
 * one wait on before they take any typing. A `session_changed` stops the
 * screen for good and takes this tab's sign-in over (M3B-SEC-12).
 */
export function screenSession(): ScreenSession {
  const generation = sessionGeneration();
  const startedBound = pageSessionNow() !== null;
  let asked: Promise<string> | null = null;
  const ask = (): Promise<string> => {
    // A screen begun under an older sign-in asks for no newer one's session, which it never began under.
    const answer = generation === sessionGeneration() ? pageSession() : Promise.reject(new ApiError(409, "session_changed", null));
    asked = answer;
    answer.catch((err: unknown) => {
      if (isSessionChanged(err)) tookOver(generation);
      else if (asked === answer) asked = null;
    });
    return answer;
  };
  ask();
  const bind = () => asked ?? ask();
  return {
    since: generation,
    startedBound,
    bind,
    async run(call) {
      const sessionId = await bind();
      try {
        return await call(sessionId);
      } catch (err) {
        if (isSessionChanged(err)) tookOver(generation);
        throw err;
      }
    },
  };
}

/** Where a form's session stands: being asked, bound, failed with `error`, or taken over. */
export type Binding = { status: "asking" } | { status: "bound" } | { status: "failed"; error: unknown } | { status: "stopped" };

/**
 * Binds a form's `session`, telling `shown` where it stands, until the
 * answer cancels. An ask answered `401 no_session` signs out the sign-in
 * the screen began under, as `makePage()` would, rather than offer a **Try
 * again** that cannot help, and never a newer one (M3B-ASTRA-21).
 */
export function bindForm(session: ScreenSession, shown: (binding: Binding) => void): () => void {
  let live = true;
  session.bind().then(
    () => {
      if (live) shown({ status: "bound" });
    },
    (error: unknown) => {
      if (error instanceof ApiError && error.code === "no_session") signedOut(session.since);
      if (live) shown(isSessionChanged(error) ? { status: "stopped" } : { status: "failed", error });
    },
  );
  return () => {
    live = false;
  };
}

/**
 * A form's screen session and whether it is bound yet. New page and Day
 * one's **Add page** take no typing until it is, so nothing typed under one
 * session can go out under another (M3B-SEC-13). `again` asks once more
 * after a failure, before the form opens, and keeps the words of that failure
 * meanwhile where nobody pressed for it. `began` is the session of the
 * screen that holds the form, where the form itself opens later.
 */
export function useBoundScreen(began?: ScreenSession): { session: ScreenSession; binding: Binding; again: (byItself: boolean) => void } {
  const [session] = useState(() => began ?? screenSession());
  const [binding, setBinding] = useState<Binding>(() => (session.startedBound ? { status: "bound" } : { status: "asking" }));
  const [attempt, setAttempt] = useState(0);
  useEffect(() => bindForm(session, setBinding), [session, attempt]);
  const again = (byItself: boolean) => {
    if (!byItself) setBinding({ status: "asking" });
    setAttempt((n) => n + 1);
  };
  return { session, binding, again };
}
