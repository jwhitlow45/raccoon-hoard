import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { WORDS } from "../shared/words.ts";
import { CUT_FILE, cut, cutFile, DEFAULT_DICTIONARY, dictionaryWords, makeCutFile, readCutFile, VTT_COMMIT } from "./wordCut.ts";

/*
 * The committed cut list must be exactly what scripts/wordCut.ts makes. The
 * full check needs the dictionary, which macOS and BSD ship and most Linux
 * systems lack, and a RaccoonVTT checkout that holds the pinned commit: the
 * one RACCOON_VTT_DIR names, or one beside this repository. Without the
 * checkout, the dictionary alone still checks the half of the cut it decides.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const committed = readFileSync(CUT_FILE, "utf8");

function vttCheckout(): string | undefined {
  const dir = process.env.RACCOON_VTT_DIR || path.join(ROOT, "..", "raccoon-vtt");
  try {
    execFileSync("git", ["-C", dir, "cat-file", "-e", `${VTT_COMMIT}^{commit}`], { stdio: "ignore" });
    return dir;
  } catch {
    return undefined;
  }
}

const hasDictionary = existsSync(DEFAULT_DICTIONARY);
const vttDir = hasDictionary ? vttCheckout() : undefined;

describe("cut", () => {
  test("cuts SRD words first, then words missing from the dictionary, and keeps the order of the rest", () => {
    const result = cut(["owlbear", "otter", "snowman", "lantern", "wand"], new Set(["owlbear", "wand", "lantern"]), new Set(["otter", "wand", "lantern", "owlbear"]));
    assert.deepEqual(result, { kept: ["otter"], inSrd: ["lantern", "owlbear", "wand"], notInDictionary: ["snowman"] });
  });

  test("reads back the file it writes", () => {
    const result = { kept: ["otter"], inSrd: ["owlbear", "wand"], notInDictionary: ["snowman"] };
    assert.deepEqual(readCutFile(cutFile(result, 31)), { inSrd: ["owlbear", "wand"], notInDictionary: ["snowman"] });
  });

  test("compares the dictionary in lowercase, since it capitalizes proper nouns", () => {
    const dictionary = dictionaryWords("Zinnia\r\notter\nLantern\n");
    assert.deepEqual(cut(["zinnia", "otter", "lantern"], new Set(), dictionary).kept, ["zinnia", "otter", "lantern"]);
  });
});

describe("the committed cut list", () => {
  test("matches the script's output", { skip: vttDir === undefined && "needs the dictionary and a RaccoonVTT checkout" }, () => {
    const { text, result } = makeCutFile(vttDir!);
    assert.equal(committed, text, "run node scripts/wordCut.ts <raccoon-vtt checkout> and commit the result");
    assert.deepEqual(result.kept, WORDS, "shared/words.ts is RaccoonVTT's list less the cut, in its order");
  });

  test("agrees with the dictionary", { skip: !hasDictionary && `needs ${DEFAULT_DICTIONARY}` }, () => {
    const dictionary = dictionaryWords(readFileSync(DEFAULT_DICTIONARY, "utf8"));
    assert.deepEqual(WORDS.filter((w) => !dictionary.has(w)), [], "every kept word is in the dictionary");
    const { notInDictionary } = readCutFile(committed);
    assert.deepEqual(notInDictionary.filter((w) => dictionary.has(w)), [], "every word cut for the dictionary is missing from it");
  });
});
