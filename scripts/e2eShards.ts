import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Splits the browser tests between CI's e2e runners so that each takes
 * about as long: by the seconds each file's tests took in a CI run, the
 * longest file first, each to the shard with the fewest seconds so far.
 * Node's own `--test-shard`, which the integration job uses, deals the
 * files out in turn by name, and that left one half of these about three
 * minutes longer than the other.
 *
 * Every file under e2e/ whose name ends in .e2e.ts lands in exactly one
 * shard. A file SECONDS does not name counts NEW_FILE_SECONDS, so a new one
 * is never left out (scripts/e2eShards.test.ts). When the halves drift
 * apart, refresh SECONDS from a run's log, each file's tests' times summed.
 *
 * `node scripts/e2eShards.ts <shard> <count>` prints that shard's files,
 * one a line, and its expected seconds on stderr.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The seconds each file's tests took in CI run 51495316541 (2026-12-24), by its path under e2e/. Those of asks, feet, forcedColors, layout, middleLine and taps are from the run of the branch that brought them, the day before. */
export const SECONDS: Readonly<Record<string, number>> = {
  "account.e2e.ts": 30,
  "accounts.e2e.ts": 33,
  "asks.e2e.ts": 165,
  "breached.e2e.ts": 5,
  "campaignSettings.e2e.ts": 26,
  "campaigns.e2e.ts": 21,
  // From a run on a laptop, where the other files take about as long as in CI.
  "composing.e2e.ts": 80,
  "copies.e2e.ts": 106,
  "covers.e2e.ts": 115,
  "deleteAccount.e2e.ts": 9,
  "duplicate.e2e.ts": 21,
  "editor.e2e.ts": 333,
  "email.e2e.ts": 74,
  "emailInvites.e2e.ts": 58,
  "feet.e2e.ts": 13,
  "forcedColors.e2e.ts": 4,
  "images.e2e.ts": 118,
  "invites.e2e.ts": 29,
  "layout.e2e.ts": 1,
  "links.e2e.ts": 60,
  // From CI's run of this file at a3acd58c, whose tests took 119 seconds, and about 36 for the nine added since.
  "live.e2e.ts": 155,
  "look.e2e.ts": 157,
  "members.e2e.ts": 33,
  "middleLine.e2e.ts": 49,
  "pages.e2e.ts": 59,
  "preview.e2e.ts": 39,
  "reveals.e2e.ts": 128,
  "seats.e2e.ts": 22,
  "secrets.e2e.ts": 100,
  "sharing.e2e.ts": 63,
  "shell.e2e.ts": 27,
  "signUpInvites.e2e.ts": 31,
  "sso.e2e.ts": 103,
  "taps.e2e.ts": 128,
  "trash.e2e.ts": 25,
  "trueValues.e2e.ts": 127,
  "turnstile.e2e.ts": 50,
  "whoKnows.e2e.ts": 37,
};

/** About the median file's. */
export const NEW_FILE_SECONDS = 30;

/** Every browser test file, as `e2e/<path>` with forward slashes, sorted. */
export function e2eFiles(root = ROOT): string[] {
  return readdirSync(path.join(root, "e2e"), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".e2e.ts"))
    .map((f) => `e2e/${f.split(path.sep).join("/")}`)
    .sort();
}

export function secondsOf(file: string, seconds: Readonly<Record<string, number>> = SECONDS): number {
  return seconds[file.replace(/^e2e\//, "")] ?? NEW_FILE_SECONDS;
}

/** `files` in `count` shards, each sorted by name. */
export function shards(files: readonly string[], count: number, seconds: Readonly<Record<string, number>> = SECONDS): string[][] {
  const out = Array.from({ length: count }, () => ({ files: [] as string[], seconds: 0 }));
  const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  for (const file of [...files].sort((a, b) => secondsOf(b, seconds) - secondsOf(a, seconds) || byName(a, b))) {
    // The first of the lightest, so a tie always goes the same way.
    const lightest = out.reduce((min, s) => (s.seconds < min.seconds ? s : min));
    lightest.files.push(file);
    lightest.seconds += secondsOf(file, seconds);
  }
  return out.map((s) => s.files.sort(byName));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [shard, count] = process.argv.slice(2).map(Number);
  if (shard === undefined || count === undefined || !Number.isInteger(shard) || !Number.isInteger(count) || shard < 1 || shard > count) {
    console.error("usage: node scripts/e2eShards.ts <shard> <count>, with 1 <= shard <= count");
    process.exit(2);
  }
  const mine = shards(e2eFiles(), count)[shard - 1] ?? [];
  if (mine.length === 0) {
    console.error(`shard ${shard} of ${count} has no browser tests`);
    process.exit(1);
  }
  console.error(`shard ${shard} of ${count}: ${mine.length} files, about ${mine.reduce((sum, f) => sum + secondsOf(f), 0)} s of tests`);
  console.log(mine.join("\n"));
}
