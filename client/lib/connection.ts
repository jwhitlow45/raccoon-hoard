import { useSyncExternalStore } from "react";

/** Tells `change` each time the browser's connection comes or goes. */
export function onConnection(change: () => void): () => void {
  addEventListener("online", change);
  addEventListener("offline", change);
  return () => {
    removeEventListener("online", change);
    removeEventListener("offline", change);
  };
}

/** Whether the browser is online, which a control that only works online follows. */
export function useOnline(): boolean {
  return useSyncExternalStore(onConnection, () => navigator.onLine);
}
