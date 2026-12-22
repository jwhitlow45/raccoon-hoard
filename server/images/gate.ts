import { readFile } from "node:fs/promises";
import { ImageError } from "./errors.ts";

/**
 * The decode gate's memory read (docs/design/m5-coediting.md, section 7,
 * Image decodes, D-261222-181, D-261222-43, D-261222-44): a decode starts
 * only while the container's memory the kernel cannot reclaim leaves the
 * decoder's 450 MiB peak, at most 574 MiB, and otherwise answers
 * `503 busy` with a retry, a named load answer.
 *
 * What the kernel cannot reclaim is `memory.current` less `active_file`,
 * `inactive_file` and `slab_reclaimable` from `memory.stat`, so the page
 * cache that image traffic fills never closes the gate. The files are the
 * container's own cgroup, the root of its cgroup namespace under cgroup
 * v2. Outside a container, or under cgroup v1, there is no such file, and
 * the gate reads nothing and lets the decode start, as milestone 4b's
 * decodes did. The counted budgets, read before this, come with the rooms
 * they count (milestone 5a's fourth commit).
 */

const MIB = 1024 * 1024;

/** The most unreclaimable memory a decode may start under: the 1,024 MiB container less the decoder's 450 MiB peak. */
export const DECODE_RESIDENT_MAX = 574 * MIB;

/** How long a client is asked to wait after the gate refused. */
export const GATE_RETRY_SECONDS = 5;

export const CGROUP_DIR = "/sys/fs/cgroup";

export type ReadText = (path: string) => Promise<string>;

/** `memory.current` less the reclaimable page cache and slab, in bytes, or null when the cgroup's files cannot be read. */
export async function unreclaimable(read: ReadText = (p) => readFile(p, "utf8"), dir: string = CGROUP_DIR): Promise<number | null> {
  let current: string;
  let stat: string;
  try {
    [current, stat] = await Promise.all([read(`${dir}/memory.current`), read(`${dir}/memory.stat`)]);
  } catch {
    return null;
  }
  const total = Number(current.trim());
  if (!Number.isSafeInteger(total) || total < 0) return null;
  const fields = new Map<string, number>();
  for (const line of stat.split("\n")) {
    const [name, value] = line.trim().split(/\s+/);
    if (name && value !== undefined && /^\d+$/.test(value)) fields.set(name, Number(value));
  }
  const reclaimable = ["active_file", "inactive_file", "slab_reclaimable"].reduce((sum, name) => sum + (fields.get(name) ?? 0), 0);
  return Math.max(0, total - reclaimable);
}

/** The gate a decode passes before it starts. */
export type DecodeGate = () => Promise<void>;

/** The gate on the container's own cgroup, refusing past `max`. */
export function residentGate(opts: { read?: ReadText; dir?: string; max?: number } = {}): DecodeGate {
  const max = opts.max ?? DECODE_RESIDENT_MAX;
  return async () => {
    const used = await unreclaimable(opts.read, opts.dir);
    if (used !== null && used > max) throw new ImageError(503, "busy", { retryAfter: GATE_RETRY_SECONDS });
  };
}
