/**
 * Makes the easy-read font in public/fonts/ from the font's own repository
 * (docs/design/m6-players.md, section 5.12). Run by hand when the pin
 * changes:
 *
 *   node scripts/easyReadFont.ts
 *
 * It needs Python 3.10 or later (`python3`, or the interpreter named by
 * PYTHON, which macOS's own 3.9 is too old for) and the network. Nothing is added to package.json: the subsetter, fonttools, runs
 * once from a throwaway virtual environment at a pinned version and is
 * deleted with it.
 *
 * Steps: download the two variable fonts and the license at the pinned
 * commit, each into an empty folder of their own, check each against its
 * pinned SHA-256, and subset each font to the characters Inter's files keep
 * (client/lib/interFont.ts) as WOFF2. For each file the subsetter runs as
 *
 *   python -I -m fontTools.subset "AtkinsonHyperlegibleNext[wght].ttf" \
 *     --unicodes=U+0020-007E,U+00A0-017F,U+2000-206F,U+2190-2199,U+2212 \
 *     --layout-features+=tnum --flavor=woff2 \
 *     --output-file=<a work folder>/AtkinsonHyperlegibleNext.woff2
 *
 * and the result is named for the first 8 hex digits of its SHA-256, since
 * the server lets browsers keep the files for good (server/http/static.ts).
 * The script prints the names, which EASY_READ_FILES, globals.css and
 * CREDITS.md then take, and easyReadFont.test.ts checks.
 *
 * The weight axis stays whole, and the license goes beside the fonts
 * unchanged, as the SIL Open Font License requires of a copy. That license
 * names no Reserved Font Name, so a subset keeps the font's name.
 *
 * The shape is RaccoonVTT's scripts/inter.ts at commit d2768be0, which made
 * Inter's files.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { EASY_READ_COMMIT, EASY_READ_LICENSE } from "../client/lib/easyReadFont.ts";
import { INTER_UNICODE_RANGE } from "../client/lib/interFont.ts";

const REPOSITORY = `https://raw.githubusercontent.com/googlefonts/atkinson-hyperlegible-next/${EASY_READ_COMMIT}`;

/** What every file's name in public/fonts/ starts with, so a run clears its own old files and never Inter's. */
const FAMILY = "AtkinsonHyperlegibleNext";

type Source = { path: string; sha256: string };

/** Each font, and the name it takes in public/fonts/ before its hash. */
const FONTS: ReadonlyArray<Source & { out: string }> = [
  { path: "fonts/variable/AtkinsonHyperlegibleNext[wght].ttf", sha256: "5a455d1cfa099b601ab70751bb9673e8fe1854dc4500c80e1a220d0d75e31745", out: FAMILY },
  { path: "fonts/variable/AtkinsonHyperlegibleNext-Italic[wght].ttf", sha256: "ce9cffed32742ad2d9238c561a93220385e5934cdc02b8eb4097a50efa957dc6", out: `${FAMILY}-Italic` },
];
const LICENSE: Source = { path: "OFL.txt", sha256: "aca6a428580965d2297d1b718042dd427c2a9443ece3b0d02d758e161e0c4030" };

/** Exact versions, at least two weeks old when pinned. brotli writes the WOFF2 compression. */
const PIP_PINS = ["fonttools==4.66.1", "brotli==1.2.0"];

const OUT_DIR = join(import.meta.dirname, "..", "public", "fonts");

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

async function download({ path, sha256: pinned }: Source): Promise<Buffer> {
  const url = `${REPOSITORY}/${path.split("/").map(encodeURIComponent).join("/")}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  const got = sha256(data);
  if (got !== pinned) throw new Error(`${url} is not the pinned file (sha256 ${got}). Check its license again before you pin it anew.`);
  return data;
}

if (import.meta.main) {
  const work = mkdtempSync(join(tmpdir(), "raccoon-easy-read-"));
  try {
    const source = join(work, "source");
    mkdirSync(source);
    const license = await download(LICENSE);
    for (const font of FONTS) writeFileSync(join(source, basename(font.path)), await download(font));

    const venv = join(work, "venv");
    execFileSync(process.env.PYTHON ?? "python3", ["-I", "-m", "venv", venv], { stdio: "inherit" });
    const python = join(venv, "bin", "python");
    execFileSync(python, ["-I", "-m", "pip", "install", "--quiet", "--disable-pip-version-check", "--only-binary=:all:", ...PIP_PINS], { stdio: "inherit" });

    const made = FONTS.map(({ path, out }) => {
      const subset = join(work, `${out}.woff2`);
      execFileSync(
        python,
        ["-I", "-m", "fontTools.subset", join(source, basename(path)), `--unicodes=${INTER_UNICODE_RANGE.join(",")}`, "--layout-features+=tnum", "--flavor=woff2", `--output-file=${subset}`],
        { stdio: "inherit" },
      );
      const data = readFileSync(subset);
      return { name: `${out}-${sha256(data).slice(0, 8)}.woff2`, data };
    });

    // public/fonts/ changes only once every step above has worked, so a failed download, venv or subset leaves the app its fonts.
    mkdirSync(OUT_DIR, { recursive: true });
    for (const { name, data } of made) writeFileSync(join(OUT_DIR, name), data);
    writeFileSync(join(OUT_DIR, basename(EASY_READ_LICENSE)), license);
    // The last run's files, whose names a new subset would not reuse.
    const kept = new Set(made.map((f) => f.name));
    for (const name of readdirSync(OUT_DIR)) if (name.startsWith(FAMILY) && name.endsWith(".woff2") && !kept.has(name)) rmSync(join(OUT_DIR, name));

    for (const { name, data } of made) console.log(`/fonts/${name}  ${data.length} bytes  sha256 ${sha256(data)}`);
    console.log(`${EASY_READ_LICENSE}  copied unchanged`);
    console.log("Give these names to EASY_READ_FILES (client/lib/easyReadFont.ts), the @font-face rules (client/globals.css) and the font's credit (CREDITS.md).");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
