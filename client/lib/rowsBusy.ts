import { useState } from "react";

/**
 * Which rows of a list have a tap on its way, by a key of the caller's
 * own. Each row waits for itself, so the answer to one row's question is
 * never lost while another's is out.
 */
export function useRowsBusy(): { busy: ReadonlySet<string>; during: (key: string, work: () => Promise<void>) => Promise<void> } {
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  return {
    busy,
    during: async (key, work) => {
      setBusy((now) => new Set(now).add(key));
      try {
        await work();
      } finally {
        setBusy((now) => new Set([...now].filter((other) => other !== key)));
      }
    },
  };
}
