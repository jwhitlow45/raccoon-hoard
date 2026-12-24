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

/**
 * The requests of each row in turn, by the row's key: one waits for the
 * row's last, so a **Revoke** answered while a new code is on its way goes
 * after it.
 */
export class RowTurns {
  readonly #out = new Map<string, Promise<void>>();

  /**
   * Does `work` once the row's last is done, whatever came of it. `stands`
   * is asked then and not as it was tapped: a request takes the cookie of
   * the moment it goes, and another account may have signed in meanwhile.
   * This tab may not have heard of that yet, so `work` also names the
   * session its screen began under, and the server refuses it.
   */
  next(row: string, stands: () => boolean, work: () => Promise<void>): Promise<void> {
    const go = async () => {
      if (stands()) await work();
    };
    const now = (this.#out.get(row) ?? Promise.resolve()).then(go, go);
    this.#out.set(row, now);
    return now;
  }
}
