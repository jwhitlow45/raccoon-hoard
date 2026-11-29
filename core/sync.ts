/**
 * Replaces an app's copy of core/ with raccoon-core's core/ folder at a tag,
 * and writes core/VERSION with the tag, its commit and a hash of the copy,
 * which integrity.test.ts checks in the app's CI.
 *
 *   node <clone>/core/sync.ts <clone> <tag> [<app>] [--force]
 *
 * `<clone>` is a local clone of raccoon-core and `<app>` the app's root, the
 * folder that holds its package.json, by default the current folder, so an
 * app's own `pnpm core:sync <clone> <tag>` runs the copy it already has. The
 * files come from git's objects at the tag, never from the clone's working
 * copy, so a sync cannot carry uncommitted work. Paths are arguments only,
 * and VERSION records none, since an app's history may be public.
 *
 * A run killed partway can leave a `.core-sync-*` or `.core-old-*` folder in
 * the app's root, which `git add -A` would commit. So every app's .gitignore
 * lists both as folder patterns: `.core-sync-*` and `.core-old-*`, each
 * followed by a `/`.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

/** The file a copy carries at its top, and the one file the hash leaves out, since it holds the hash. */
export const VERSION_FILE = "VERSION";

/** A file of core/, by its path inside core/ with `/` between folders. */
export type TreeFile = { path: string; content: Buffer };

export type Version = { tag: string; commit: string; sha256: string };

/**
 * Finder writes these into any folder it shows, and an app's .gitignore
 * keeps them out of its history, so counting one would fail a developer's
 * tests for nothing.
 */
const OS_LITTER = new Set([".DS_Store"]);

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Refuses a path that could land outside the copy, or as something other
 * than a file of it, on any system an app builds on. Windows reads `\` as a
 * folder break and `:` as a drive or a stream, so path.join would let
 * `..\..\x` leave the folder it writes in. A .git part would plant a
 * repository in the app, and its case cannot matter, since Windows and macOS
 * fold case.
 */
function assertCorePath(file: string): void {
  if (file === "" || file.includes("\n") || file.startsWith("/") || /[\\:]/.test(file) || file.split("/").some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    throw new Error(`${JSON.stringify(file)} is not a path inside core/`);
  }
}

/**
 * The hash of a copy: SHA-256 over one line per file, its contents' SHA-256,
 * two spaces and its path, sorted by path in byte order. Those lines are what
 * `shasum -a 256` prints for the sorted files, so the hash can be checked by
 * hand from inside core/.
 */
export function treeHash(files: readonly TreeFile[]): string {
  const bytes = (file: TreeFile) => Buffer.from(file.path, "utf8");
  const sorted = [...files].sort((a, b) => Buffer.compare(bytes(a), bytes(b)));
  for (let i = 0; i < sorted.length; i++) {
    const file = sorted[i]!;
    assertCorePath(file.path);
    if (file.path === VERSION_FILE) throw new Error(`core/${VERSION_FILE} holds the hash, so it cannot be part of it`);
    if (i > 0 && sorted[i - 1]!.path === file.path) throw new Error(`core/${file.path} appears twice`);
  }
  return sha256(sorted.map((file) => `${sha256(file.content)}  ${file.path}\n`).join(""));
}

/** Every file under `dir` but a VERSION at its top. A link or any other special file is refused, since no app's build copies one. */
export function readTree(dir: string): TreeFile[] {
  const files: TreeFile[] = [];
  const walk = (relative: string) => {
    for (const name of readdirSync(path.join(dir, relative)).sort()) {
      const rel = relative === "" ? name : `${relative}/${name}`;
      const full = path.join(dir, rel);
      const stat = lstatSync(full);
      if (stat.isDirectory()) walk(rel);
      else if (stat.isFile()) {
        if (rel !== VERSION_FILE && !OS_LITTER.has(name)) files.push({ path: rel, content: readFileSync(full) });
      } else {
        throw new Error(`${full} is not a plain file or folder`);
      }
    }
  };
  walk("");
  return files;
}

/** A VERSION that is there but not what sync.ts writes, told apart so a sync can count it as an edit to the copy. */
class CorruptVersionError extends Error {}

/** The VERSION in `coreDir`, or null when there is none, as inside raccoon-core itself. */
export function readVersion(coreDir: string): Version | null {
  const file = path.join(coreDir, VERSION_FILE);
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  let value: unknown = null;
  try {
    value = JSON.parse(text);
  } catch {
    // Left null, so text that is not JSON fails the check below and names the file, as JSON of another shape does.
  }
  const v = value as Partial<Record<keyof Version, unknown>> | null;
  if (
    typeof v !== "object" ||
    v === null ||
    typeof v.tag !== "string" ||
    v.tag === "" ||
    typeof v.commit !== "string" ||
    !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(v.commit) ||
    typeof v.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(v.sha256)
  ) {
    throw new CorruptVersionError(`${file} is not the tag, commit and sha256 that sync.ts writes`);
  }
  return { tag: v.tag, commit: v.commit, sha256: v.sha256 };
}

function git(repo: string, args: string[]): Buffer {
  try {
    // Node's default limit, 1 MiB, is only twice the SRD's monster data, the largest file planned for core.
    return execFileSync("git", ["-C", repo, ...args], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 });
  } catch (error) {
    const stderr = (error as { stderr?: Buffer }).stderr?.toString("utf8").trim();
    throw new Error(`git ${args.join(" ")} failed${stderr ? `: ${stderr}` : ""}`);
  }
}

/** The commit a tag names. Only a tag, since a branch moves and VERSION must name a fixed version. */
export function tagCommit(clone: string, tag: string): string {
  // Revision syntax such as `v0.1.0~1` names another commit, which VERSION would then record under this name as the tag.
  if (!/^[A-Za-z0-9._-]+$/.test(tag)) throw new Error(`${JSON.stringify(tag)} is not a plain tag name, which holds only letters, digits, ".", "_" and "-"`);
  // Fails with git's own words when `clone` is no repository, so the error below means only a missing tag.
  git(clone, ["rev-parse", "--git-dir"]);
  try {
    // rev-parse alone also finds refs/heads/refs/tags/<tag>, a branch, so the exact ref must exist first.
    git(clone, ["show-ref", "--verify", "--quiet", `refs/tags/${tag}`]);
    return git(clone, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]).toString("utf8").trim();
  } catch {
    throw new Error(`${clone} has no tag ${tag}`);
  }
}

/** core/ as committed at `commit`, read from git's objects. */
export function gitTree(clone: string, commit: string): TreeFile[] {
  const listing = git(clone, ["ls-tree", "-r", "-z", "--full-tree", commit, "--", "core"]).toString("utf8");
  const files: TreeFile[] = [];
  for (const entry of listing.split("\0")) {
    if (entry === "") continue;
    const tab = entry.indexOf("\t");
    const [mode, type, oid] = entry.slice(0, tab).split(" ");
    const full = entry.slice(tab + 1);
    if (!full.startsWith("core/")) continue;
    // A link or a submodule would reach outside the copy, and the apps' builds refuse links.
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) throw new Error(`${full} at ${commit} is not a plain file`);
    files.push({ path: full.slice("core/".length), content: git(clone, ["cat-file", "blob", oid!]) });
  }
  if (files.length === 0) throw new Error(`${commit} has no core/ folder`);
  return files;
}

export type SyncOptions = {
  clone: string;
  tag: string;
  app: string;
  /** Replace a copy even when its files no longer match its VERSION, or its VERSION is not one sync.ts wrote, discarding the edits. */
  force?: boolean;
};

export function sync(options: SyncOptions): Version {
  const app = path.resolve(options.app);
  const target = path.join(app, "core");
  if (!existsSync(path.join(app, "package.json"))) throw new Error(`${app} has no package.json, so it is not an app's root`);
  if (existsSync(target)) {
    let current: Version | null | CorruptVersionError;
    try {
      current = readVersion(target);
    } catch (error) {
      if (!(error instanceof CorruptVersionError)) throw error;
      current = error;
    }
    // A core/ without VERSION is raccoon-core's own source, or a folder no sync made. Either is someone's work.
    if (current === null) throw new Error(`${target} has no ${VERSION_FILE}, so it is not a copy this script made. Move it away first if it should be replaced.`);
    if (current instanceof CorruptVersionError) {
      // With no hash to check the files against, the copy counts as edited, which only --force discards.
      if (options.force !== true) throw new Error(`${current.message}, so the copy cannot be checked for edits. Delete ${target}, or pass --force to replace it and discard any edits.`);
    } else if (treeHash(readTree(target)) !== current.sha256 && options.force !== true) {
      throw new Error(`${target} was edited after its sync to ${current.tag}. Make those changes in raccoon-core instead, or pass --force to discard them.`);
    }
  }

  const commit = tagCommit(options.clone, options.tag);
  const files = gitTree(options.clone, commit);
  const version: Version = { tag: options.tag, commit, sha256: treeHash(files) };

  const suffix = randomBytes(6).toString("hex");
  const staging = path.join(app, `.core-sync-${suffix}`);
  const old = path.join(app, `.core-old-${suffix}`);
  try {
    for (const file of files) {
      // Checked again where it counts, so the write never rests on the hash above having run first.
      assertCorePath(file.path);
      const out = path.join(staging, ...file.path.split("/"));
      mkdirSync(path.dirname(out), { recursive: true });
      writeFileSync(out, file.content, { flag: "wx" });
    }
    writeFileSync(path.join(staging, VERSION_FILE), `${JSON.stringify(version, null, 2)}\n`);
    // Read back what landed, so a file system that folds case or alters names cannot pass off a different copy.
    if (treeHash(readTree(staging)) !== version.sha256) throw new Error(`the files written to ${staging} do not hash as ${options.tag} does`);
    if (existsSync(target)) renameSync(target, old);
    try {
      renameSync(staging, target);
    } catch (error) {
      if (existsSync(old)) renameSync(old, target);
      throw error;
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
    // The old copy goes only once a copy stands in its place, so a failed swap never leaves the app with none.
    if (existsSync(target)) rmSync(old, { recursive: true, force: true });
  }
  return version;
}

const USAGE = "usage: node core/sync.ts <path-to-raccoon-core> <tag> [<app-root>] [--force]";

function parse(args: string[]) {
  return parseArgs({ args, allowPositionals: true, options: { force: { type: "boolean" } } });
}

export function main(args: string[]): number {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(args);
  } catch (error) {
    console.error(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const [clone, tag, app = process.cwd()] = parsed.positionals;
  if (clone === undefined || tag === undefined || parsed.positionals.length > 3) {
    console.error(USAGE);
    return 2;
  }
  try {
    const version = sync({ clone, tag, app, force: parsed.values.force === true });
    console.log(`core/ is now raccoon-core ${version.tag} (${version.commit.slice(0, 12)}), sha256 ${version.sha256}`);
    return 0;
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
