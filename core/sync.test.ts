import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { readTree, readVersion, sync, treeHash, type TreeFile } from "./sync.ts";

const file = (p: string, content: string): TreeFile => ({ path: p, content: Buffer.from(content, "utf8") });

describe("the tree hash", () => {
  const files = [file("a.txt", "a\n"), file("B/c.txt", "c\n"), file("é.txt", "")];

  test("keeps its format, which every app's VERSION depends on: the sha256 of shasum's lines in byte order", () => {
    // `find . -type f ! -path ./VERSION | sed 's|^\./||' | LC_ALL=C sort | tr '\n' '\0' | xargs -0 shasum -a 256 | shasum -a 256` in a folder of these files.
    assert.equal(treeHash(files), "a02ed33b54bb2b54424a729d2c6f68507ac8bed6660c56cd892eda72e20f3a1a");
  });

  test("covers every path and its contents, in whatever order they come", () => {
    const base = treeHash(files);
    assert.equal(treeHash([...files].reverse()), base);
    assert.notEqual(treeHash([file("a.txt", "a\r\n"), ...files.slice(1)]), base, "a changed line end");
    assert.notEqual(treeHash([file("A.txt", "a\n"), ...files.slice(1)]), base, "a renamed file");
    assert.notEqual(treeHash([...files, file("empty", "")]), base, "an added empty file");
    assert.notEqual(treeHash(files.slice(1)), base, "a removed file");
  });

  test("refuses VERSION at the top, a path twice, and a path that leaves core/", () => {
    assert.throws(() => treeHash([file("VERSION", "{}")]), /holds the hash/);
    assert.doesNotThrow(() => treeHash([file("rules/VERSION", "")]));
    assert.throws(() => treeHash([file("a", "1"), file("a", "2")]), /appears twice/);
    for (const bad of ["", "/a", "a//b", "../a", "a/./b", "a\nb"]) assert.throws(() => treeHash([file(bad, "")]), /is not a path inside core/, JSON.stringify(bad));
  });
});

describe("reading a copy from disk", () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(path.join(tmpdir(), "core-tree-"));
    mkdirSync(path.join(dir, "server"));
    writeFileSync(path.join(dir, "a.ts"), "a");
    writeFileSync(path.join(dir, "server", "b.ts"), "b");
    writeFileSync(path.join(dir, "server", "VERSION"), "nested");
    writeFileSync(path.join(dir, "VERSION"), "{}");
    writeFileSync(path.join(dir, ".DS_Store"), "finder");
    writeFileSync(path.join(dir, ".gitattributes"), "* -text\n");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("takes every file with / paths, but the top VERSION and Finder's .DS_Store", () => {
    assert.deepEqual(
      readTree(dir).map((f) => [f.path, f.content.toString("utf8")]),
      [
        [".gitattributes", "* -text\n"],
        ["a.ts", "a"],
        ["server/VERSION", "nested"],
        ["server/b.ts", "b"],
      ],
    );
  });

  // Windows makes links only with a privilege its runners may lack.
  test("refuses a link", { skip: process.platform === "win32" ? "links need a privilege on Windows" : false }, () => {
    const linked = mkdtempSync(path.join(tmpdir(), "core-link-"));
    try {
      symlinkSync(path.join(dir, "a.ts"), path.join(linked, "a.ts"));
      assert.throws(() => readTree(linked), /is not a plain file or folder/);
    } finally {
      rmSync(linked, { recursive: true, force: true });
    }
  });
});

describe("sync from a clone into an app", () => {
  let root: string;
  let clone: string;
  let app: string;
  const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8").trim();
  const write = (dir: string, rel: string, content: string) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), content);
  };
  const read = (rel: string) => readFileSync(path.join(app, rel), "utf8");

  before(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "core-sync-test-")));
    // A git of its own, so the developer's global settings, such as signed
    // commits, cannot reach these repositories, and a temporary folder inside
    // some repository cannot pass for one.
    writeFileSync(path.join(root, "gitconfig"), "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n");
    process.env.GIT_CONFIG_GLOBAL = path.join(root, "gitconfig");
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(root);
    clone = path.join(root, "clone");
    app = path.join(root, "app");
    mkdirSync(clone);
    run(clone, "init", "-q");
    write(clone, "core/a.ts", "export const a = 1;\n");
    write(clone, "core/server/b.ts", "export const b = 2;\n");
    write(clone, "README.md", "outside the copy\n");
    run(clone, "add", "-A");
    run(clone, "commit", "-q", "-m", "first");
    run(clone, "tag", "v0.1.0");
    // Uncommitted work in the clone, which a sync must never carry.
    write(clone, "core/a.ts", "export const a = 'not committed';\n");
    write(clone, "core/untracked.ts", "export {};\n");
    write(app, "package.json", "{}\n");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  test("copies core/ as committed at the tag, and writes its tag, commit and hash", () => {
    const version = sync({ clone, tag: "v0.1.0", app });
    assert.equal(read("core/a.ts"), "export const a = 1;\n");
    assert.equal(read("core/server/b.ts"), "export const b = 2;\n");
    assert.ok(!existsSync(path.join(app, "core", "untracked.ts")));
    assert.ok(!existsSync(path.join(app, "core", "README.md")) && !existsSync(path.join(app, "README.md")));
    assert.deepEqual(version, { tag: "v0.1.0", commit: run(clone, "rev-parse", "v0.1.0^{commit}"), sha256: treeHash(readTree(path.join(app, "core"))) });
    assert.deepEqual(readVersion(path.join(app, "core")), version);
    assert.deepEqual(Object.keys(JSON.parse(read("core/VERSION"))), ["tag", "commit", "sha256"]);
    assert.ok(!read("core/VERSION").includes(root), "VERSION names no local path");
  });

  test("a later tag replaces the whole copy, so a file it dropped goes too", () => {
    run(clone, "checkout", "-q", "--", "core/a.ts");
    run(clone, "rm", "-q", "core/server/b.ts");
    write(clone, "core/c.ts", "export const c = 3;\n");
    run(clone, "add", "core/c.ts");
    run(clone, "commit", "-q", "-m", "second");
    run(clone, "tag", "v0.2.0");
    const version = sync({ clone, tag: "v0.2.0", app });
    assert.equal(version.tag, "v0.2.0");
    assert.ok(!existsSync(path.join(app, "core", "server", "b.ts")));
    assert.equal(read("core/c.ts"), "export const c = 3;\n");
    assert.deepEqual(readVersion(path.join(app, "core")), version);
  });

  test("refuses to discard an edit made in the copy, unless forced", () => {
    write(app, "core/c.ts", "export const c = 'edited in the app';\n");
    assert.throws(() => sync({ clone, tag: "v0.2.0", app }), /was edited after its sync to v0\.2\.0/);
    assert.equal(read("core/c.ts"), "export const c = 'edited in the app';\n");
    sync({ clone, tag: "v0.2.0", app, force: true });
    assert.equal(read("core/c.ts"), "export const c = 3;\n");
  });

  test("refuses to replace a core/ that no sync made, raccoon-core's own source included", () => {
    write(clone, "package.json", "{}\n");
    assert.throws(() => sync({ clone, tag: "v0.2.0", app: clone }), /has no VERSION, so it is not a copy this script made/);
    assert.equal(readFileSync(path.join(clone, "core", "untracked.ts"), "utf8"), "export {};\n");
  });

  test("takes only a tag, never a branch, and only an app's root", () => {
    assert.throws(() => sync({ clone, tag: "main", app }), /has no tag main/);
    assert.throws(() => sync({ clone, tag: "v9.9.9", app }), /has no tag v9\.9\.9/);
    assert.throws(() => sync({ clone, tag: "v0.2.0", app: root }), /has no package\.json/);
    assert.throws(() => sync({ clone: root, tag: "v0.2.0", app }), /not a git repository/);
  });

  test("the copy's own integrity test passes, and fails on an edit with what to do instead", () => {
    const real = (name: string) => readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8");
    const source = path.join(root, "source");
    const synced = path.join(root, "synced");
    mkdirSync(source);
    run(source, "init", "-q");
    write(source, "core/sync.ts", real("./sync.ts"));
    write(source, "core/integrity.test.ts", real("./integrity.test.ts"));
    write(source, "core/rules/x.ts", "export const x = 1;\n");
    run(source, "add", "-A");
    run(source, "commit", "-q", "-m", "real scripts");
    run(source, "tag", "v1.0.0");
    write(synced, "package.json", '{ "type": "module" }\n');
    sync({ clone: source, tag: "v1.0.0", app: synced });
    // Without the parent's test context, the child reports as a run of its own.
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    const check = () => spawnSync(process.execPath, ["--test", "--test-reporter=spec", path.join(synced, "core", "integrity.test.ts")], { encoding: "utf8", env });
    const clean = check();
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    assert.match(clean.stdout, /ℹ pass 1\n/);
    write(synced, "core/rules/x.ts", "export const x = 2;\n");
    const edited = check();
    assert.equal(edited.status, 1);
    assert.match(edited.stdout, /core\/ no longer matches raccoon-core v1\.0\.0/);
    assert.match(edited.stdout, /make the change in raccoon-core, tag it, and run `pnpm core:sync <path-to-raccoon-core> <tag>`/);
  });

  test("runs from the command line, by default into the current folder", () => {
    const script = fileURLToPath(new URL("./sync.ts", import.meta.url));
    const ok = spawnSync(process.execPath, [script, clone, "v0.1.0"], { cwd: app, encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /^core\/ is now raccoon-core v0\.1\.0 \([0-9a-f]{12}\), sha256 [0-9a-f]{64}\n$/);
    assert.equal(read("core/server/b.ts"), "export const b = 2;\n");
    const usage = spawnSync(process.execPath, [script, clone], { cwd: app, encoding: "utf8" });
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /^usage: node core\/sync\.ts/);
    const missing = spawnSync(process.execPath, [script, clone, "v9.9.9", app], { encoding: "utf8" });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /has no tag v9\.9\.9/);
  });
});
