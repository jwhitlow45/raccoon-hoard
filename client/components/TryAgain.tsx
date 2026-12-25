import { useEffect, useRef } from "react";
import { ApiError } from "../lib/api.ts";
import { onConnection } from "../lib/connection.ts";
import { Button } from "./Button.tsx";
import { guardDoubleTap } from "./doubleTap.ts";

/**
 * **Try again**, under why something couldn't be read. Where that was the
 * connection, it tries by itself too, once the browser is back online and
 * once the tab is shown again, so what was lost with the signal comes back
 * with it. What it brings takes its place, so for a moment after its press
 * a second one there does nothing: a list's row may stand there, or a
 * page's title.
 */
export function TryAgain({ error = null, again, kind }: { error?: unknown; again: () => void; kind?: "main" }) {
  const latest = useRef(again);
  useEffect(() => {
    latest.current = again;
  });
  const lost = error instanceof ApiError && error.code === "network";
  useEffect(() => {
    if (!lost) return;
    const back = () => {
      if (navigator.onLine && document.visibilityState === "visible") latest.current();
    };
    const stop = onConnection(back);
    document.addEventListener("visibilitychange", back);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", back);
    };
  }, [lost]);
  return (
    <Button
      {...(kind === undefined ? { style: { alignSelf: "flex-start" } } : { kind })}
      onClick={() => {
        guardDoubleTap();
        again();
      }}
    >
      Try again
    </Button>
  );
}
