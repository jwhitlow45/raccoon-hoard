import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  campaignFolder,
  imageFolder,
  imagePath,
  instanceTmpDir,
  isTrashDay,
  readableImage,
  readImageFileName,
  storedImageFile,
  storedImagePaths,
  tempFile,
  trashDayFolder,
  trashedCampaignFolder,
  trashedImageFile,
  trashedImagePaths,
} from "./paths.ts";

/*
 * Every path under IMAGE_DIR (docs/design/m4b-images.md, sections 1 and
 * 5.11, section 12's Route catalog and sources row): each part checked
 * before it is joined, and three source tests. One fails any file of the
 * server but server/images/paths.ts that builds a path under `campaigns/`
 * or `trash/`, another any file but server/images/serve.ts that opens one
 * there for reading, so a new route cannot serve a file without a row read
 * under I, and the third any file but the five that place, sweep, move and
 * name the files that calls a function finding a stored file at all,
 * `storedImagePaths()`, `imageFolder()` and the trash's and the orphan
 * sweep's own, which no rule of reading need then follow (SEC-5). The
 * intake and the decoder child read their own `tmp/` files, which no rule
 * touches.
 */

const SERVER = fileURLToPath(new URL("..", import.meta.url));
const PATHS = path.join(SERVER, "images", "paths.ts");
const SERVE = path.join(SERVER, "images", "serve.ts");
const PROJECTION = path.join(SERVER, "pages", "project.ts");
/** The files that place, sweep, move and name an image's files, the only ones that may find a stored file without a row read under I. */
const PLACERS = ["paths.ts", "store.ts", "upload.ts", "cleanup.ts", "trash.ts"].map((name) => path.join(SERVER, "images", name));
/** Every function of paths.ts that finds a stored file or a folder of them without a row read under I. */
const FINDS = /\b(storedImagePaths|storedImageFile|imageFolder|campaignFolder|trashDayFolder|trashedImagePaths|trashedImageFile|trashedCampaignFolder)\s*\(/;
/** Sources that only the tests load: the twins' fixtures, the test helpers and the Linux probe. */
const TEST_ONLY = [path.join(SERVER, "fixtures") + path.sep, path.join(SERVER, "testing.ts"), path.join(SERVER, "itesting.ts"), path.join(SERVER, "images", "testing.ts"), path.join(SERVER, "images", "probe.ts")];
const testOnly = (file: string) => TEST_ONLY.some((p) => (p.endsWith(path.sep) ? file.startsWith(p) : file === p));

const C = "aaaaaaaa-1111-4111-8111-11111111111b";
const I = "22cccccc-2222-4222-8222-22222222222d";

describe("image paths", () => {
  test("an image's files sit under its campaign's folder by its ID, size and pipeline, the small one beside the others", () => {
    assert.deepEqual(storedImagePaths("/data/images", { campaignId: C, id: I, pipeline: 2, phone: true }), {
      full: `/data/images/campaigns/${C}/22/${I}-full-v2.webp`,
      phone: `/data/images/campaigns/${C}/22/${I}-phone-v2.webp`,
      small: `/data/images/campaigns/${C}/22/${I}-small-v2.webp`,
    });
    assert.deepEqual(storedImagePaths("/data/images", { campaignId: C, id: I, pipeline: 3, phone: false }), {
      full: `/data/images/campaigns/${C}/22/${I}-full-v3.webp`,
      phone: null,
      small: `/data/images/campaigns/${C}/22/${I}-small-v3.webp`,
    });
    const readable = readableImage({ campaignId: C, id: I, pipeline: 2, phone: false });
    assert.equal(imagePath("/data/images", readable, "phone"), `/data/images/campaigns/${C}/22/${I}-full-v2.webp`, "no phone file serves the full one");
    assert.equal(imagePath("/data/images", readable, "small"), `/data/images/campaigns/${C}/22/${I}-small-v2.webp`, "every image has a small file (docs/design/m4b-covers.md, section 1)");
    assert.equal(imagePath("/data/images", readableImage({ campaignId: C, id: I, pipeline: 2, phone: true }), "phone"), `/data/images/campaigns/${C}/22/${I}-phone-v2.webp`);
    assert.ok(Object.isFrozen(readable));
    assert.equal(instanceTmpDir("/d", I), `/d/tmp/${I}`);
    assert.match(tempFile(`/d/tmp/${I}`, "intake"), new RegExp(`^/d/tmp/${I}/intake-[0-9a-f-]{36}$`));
    assert.equal(imageFolder("/d", "trash"), "/d/trash");
  });

  test("the trash keeps each file at its own path below its UTC day, and a campaign's folder the same way", () => {
    const image = { campaignId: C, id: I, pipeline: 2, phone: true };
    assert.equal(campaignFolder("/d", C), `/d/campaigns/${C}`);
    assert.equal(trashDayFolder("/d", "2026-12-12"), "/d/trash/2026-12-12");
    assert.deepEqual(trashedImagePaths("/d", "2026-12-12", image), {
      full: `/d/trash/2026-12-12/campaigns/${C}/22/${I}-full-v2.webp`,
      phone: `/d/trash/2026-12-12/campaigns/${C}/22/${I}-phone-v2.webp`,
      small: `/d/trash/2026-12-12/campaigns/${C}/22/${I}-small-v2.webp`,
    });
    assert.equal(trashedImagePaths("/d", "2026-12-12", { ...image, phone: false }).phone, null);
    assert.equal(trashedCampaignFolder("/d", "2026-12-12", C), `/d/trash/2026-12-12/campaigns/${C}`);
    for (const size of ["full", "phone", "small"] as const) {
      assert.equal(storedImageFile("/d", image, size), storedImagePaths("/d", image)[size]);
      assert.equal(trashedImageFile("/d", "2026-12-12", image, size), trashedImagePaths("/d", "2026-12-12", image)[size]);
      assert.equal(trashedImageFile("/d", "2026-12-12", image, size).slice("/d/trash/2026-12-12".length), storedImageFile("/d", image, size).slice("/d".length), "the same path below the day");
    }
  });

  test("a name the orphan sweep reads is only one the server writes", () => {
    assert.deepEqual(readImageFileName(`${I}-full-v2.webp`), { id: I, size: "full", pipeline: 2 });
    assert.deepEqual(readImageFileName(`${I}-small-v999.webp`), { id: I, size: "small", pipeline: 999 });
    for (const name of [`${I}-full-v0.webp`, `${I}-full-v1000.webp`, `${I}-thumb-v2.webp`, `${I.toUpperCase()}-full-v2.webp`, `${I}-full-v2.webp.part`, `${I}-full-v2.png`, `x${I}-full-v2.webp`, "notes.txt", ""]) {
      assert.equal(readImageFileName(name), null, name);
    }
    for (const day of ["2026-12-12", "2024-02-29", "1999-01-01"]) assert.equal(isTrashDay(day), true, day);
    for (const day of ["2026-02-30", "2023-02-29", "2026-13-01", "2026-1-01", "20261212", "2026-12-12x", "../2026-12-12", ""]) assert.equal(isTrashDay(day), false, day);
  });

  test("every part is checked before it is joined", () => {
    for (const bad of ["../../etc", `${C.toUpperCase()}`, "", `${C}/x`, "not-a-uuid", `${C} `]) {
      assert.throws(() => storedImagePaths("/d", { campaignId: bad, id: I, pipeline: 1, phone: false }), /UUID/, bad);
      assert.throws(() => storedImagePaths("/d", { campaignId: C, id: bad, pipeline: 1, phone: false }), /UUID/, bad);
      assert.throws(() => readableImage({ campaignId: C, id: bad, pipeline: 1, phone: false }), /UUID/, bad);
      assert.throws(() => instanceTmpDir("/d", bad), /UUID/, bad);
    }
    for (const pipeline of [0, -1, 1.5, 1_000, Number.NaN]) assert.throws(() => storedImagePaths("/d", { campaignId: C, id: I, pipeline, phone: false }), /pipeline/, String(pipeline));
    const readable = readableImage({ campaignId: C, id: I, pipeline: 1, phone: true });
    for (const size of ["../../x", "thumb", "SMALL", "small ", "original", ""]) assert.throws(() => imagePath("/d", readable, size as "full"), /size/, size);
    assert.throws(() => imageFolder("/d", "../x" as "tmp"), /folder/);
    for (const bad of ["../../etc", C.toUpperCase(), "", `${C}/x`]) {
      assert.throws(() => campaignFolder("/d", bad), /UUID/, bad);
      assert.throws(() => trashedCampaignFolder("/d", "2026-12-12", bad), /UUID/, bad);
      assert.throws(() => trashedImagePaths("/d", "2026-12-12", { campaignId: C, id: bad, pipeline: 1, phone: false }), /UUID/, bad);
    }
    for (const day of ["../..", "2026-02-30", "", "2026-12-12/../x"]) {
      assert.throws(() => trashDayFolder("/d", day), /trash day/, day);
      assert.throws(() => trashedImageFile("/d", day, { campaignId: C, id: I, pipeline: 1 }, "full"), /trash day/, day);
    }
    assert.throws(() => storedImageFile("/d", { campaignId: C, id: I, pipeline: 1 }, "../x" as "full"), /size/);
  });
});

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return entry.name.endsWith(".ts") && !/\.(?:test|itest)\.ts$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [full] : [];
  });
}

/** Source text without its comments, so a comment naming `campaigns/` is no path. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** A literal that names a folder under IMAGE_DIR as a path's segment: at its start, after a slash or after an interpolation. */
const FOLDER_SEGMENT = /(?:^|\/|\})(?:campaigns|trash)(?:\/|$)/;

const LITERALS = /`([^`]*)`|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g;

/** Why a file builds a path under `campaigns/` or `trash/`, or null when it does not. */
export function buildsImagePath(text: string): string | null {
  const body = code(text);
  for (const m of body.matchAll(LITERALS)) {
    const literal = m[1] ?? m[2] ?? m[3] ?? "";
    // An API path names its campaign in the URL, and a module's path names a folder of the source, neither a file of IMAGE_DIR.
    if (literal.includes("/api/") || literal.startsWith("./") || literal.startsWith("../")) continue;
    if (literal.includes("/") && FOLDER_SEGMENT.test(literal)) return `names a folder of IMAGE_DIR: ${literal}`;
  }
  // A bare folder name is a path only as a part a call joins, since the word alone also names a command or a table.
  for (const call of body.matchAll(/\b(?:join|resolve)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)) {
    for (const m of (call[1] ?? "").matchAll(LITERALS)) {
      const literal = m[1] ?? m[2] ?? m[3] ?? "";
      if (literal === "campaigns" || literal === "trash") return `joins a folder of IMAGE_DIR: ${literal}`;
    }
  }
  return null;
}

/** Why a file opens an image's file for reading, or null when it does not. */
export function readsImageFile(text: string): string | null {
  const body = code(text);
  if (/\bimagePath\s*\(/.test(body)) return "builds a read's path";
  // fs's open called as a function, not a method of the same name, and sharp, which reads the file it is given.
  const reads = /\b(createReadStream|readFile|readFileSync|openSync|copyFile|copyFileSync)\b|\bsharp\s*\(|(?:\bawait\s+|=\s*|\bfs\.|\bpromises\.)open\s*\(/.test(body);
  if (reads && FINDS.test(body)) return "opens a file it found under IMAGE_DIR";
  return null;
}

describe("the image paths' sources", () => {
  test("no file of the server but paths.ts builds a path under campaigns/ or trash/", () => {
    const files = sources(SERVER);
    assert.ok(files.includes(PATHS) && files.includes(SERVE), "the scan reaches server/images/");
    assert.notEqual(buildsImagePath(readFileSync(PATHS, "utf8")), null, "paths.ts's own folders are what the rule catches");
    for (const file of files) {
      if (file === PATHS) continue;
      assert.equal(buildsImagePath(readFileSync(file, "utf8")), null, path.relative(SERVER, file));
    }
  });

  test("no file of the server but serve.ts opens a file under campaigns/ or trash/ for reading, and only project.ts makes a readable image", () => {
    for (const file of sources(SERVER)) {
      const text = readFileSync(file, "utf8");
      if (file !== SERVE && file !== PATHS) assert.equal(readsImageFile(text), null, path.relative(SERVER, file));
      if (file !== PROJECTION && file !== PATHS) assert.ok(!/\breadableImage\s*\(/.test(code(text)), `${path.relative(SERVER, file)} makes a readable image`);
    }
    assert.notEqual(readsImageFile(readFileSync(SERVE, "utf8")), null, "serve.ts's own read is what the rule catches");
  });

  test("no file of the server but paths.ts, store.ts, upload.ts, cleanup.ts and trash.ts finds a stored file, whatever it then does with it", () => {
    const files = sources(SERVER);
    for (const file of PLACERS) assert.ok(files.includes(file), path.relative(SERVER, file));
    const finders = files.filter((file) => !testOnly(file) && FINDS.test(code(readFileSync(file, "utf8"))));
    assert.deepEqual(finders.sort(), [...PLACERS].sort());
  });

  test("the rules catch what they must and leave the rest", () => {
    for (const text of [
      'join(dir, "campaigns", id)',
      "join(dir, 'trash', day)",
      "const p = `${dir}/campaigns/${c}/${id}.webp`",
      "const p = dir + '/trash/' + day",
      'const where = "campaigns/" + c',
      "path.resolve(root, `trash`)",
    ]) {
      assert.notEqual(buildsImagePath(text), null, text);
    }
    for (const text of [
      'import { x } from "../campaigns/scope.ts";',
      'r.get("/api/campaigns/:id/trash", h)',
      "run.call(`/api/campaigns/${id}/trash`)",
      'const known = ["campaigns", "accounts"];',
      "// a comment about campaigns/ and trash/",
      'select 1 from campaigns c join pages p on p.trashed_at is null',
    ]) {
      assert.equal(buildsImagePath(text), null, text);
    }
    assert.notEqual(readsImageFile("const s = createReadStream(imagePath(dir, image, 'full'))"), null);
    assert.notEqual(readsImageFile("const { full } = storedImagePaths(dir, row); await readFile(full)"), null);
    assert.notEqual(readsImageFile("const h = await open(storedImagePaths(dir, row).full, 'r')"), null);
    assert.notEqual(readsImageFile("const meta = await sharp(storedImagePaths(dir, row).full).metadata()"), null);
    assert.notEqual(readsImageFile("const { full } = storedImagePaths(dir, row); await copyFile(full, out)"), null);
    assert.notEqual(readsImageFile("copyFileSync(join(imageFolder(dir, 'trash'), name), out)"), null);
    assert.notEqual(readsImageFile("const s = createReadStream(trashedImageFile(dir, day, row, 'full'))"), null);
    assert.notEqual(readsImageFile("await readFile(join(campaignFolder(dir, c), name))"), null);
    assert.equal(readsImageFile("await rename(storedImageFile(dir, row, 'full'), trashedImageFile(dir, day, row, 'full'))"), null);
    assert.equal(readsImageFile("const { full } = storedImagePaths(dir, row); await rename(tmp, full)"), null);
    assert.equal(readsImageFile("const file = await open(job.input, 'r')"), null);
    assert.equal(readsImageFile("const images = await Images.open(opts); await mkdir(imageFolder(dir, 'trash'))"), null);
  });
});
