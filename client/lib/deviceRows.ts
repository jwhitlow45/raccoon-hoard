import type { SessionInfo } from "#shared/accounts.ts";

/** A device in Account's list, `ended` once it is signed out. */
export type DeviceRow = SessionInfo & { ended: boolean };

/**
 * The rows of Signed-in devices after a fresh read. A device that is gone
 * keeps its row and its place until the page is opened again, so the next
 * device never moves under a second quick tap. One that signed in since
 * comes last.
 */
export function deviceRows(shown: readonly DeviceRow[], fresh: readonly SessionInfo[]): DeviceRow[] {
  const still = new Map(fresh.map((d) => [d.id, d]));
  const rows = shown.map((row): DeviceRow => {
    const now = still.get(row.id);
    return now === undefined ? { ...row, ended: true } : { ...now, ended: false };
  });
  const known = new Set(shown.map((row) => row.id));
  return [...rows, ...fresh.filter((d) => !known.has(d.id)).map((d) => ({ ...d, ended: false }))];
}
