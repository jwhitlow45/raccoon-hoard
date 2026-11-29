import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { readCutFile } from "../scripts/wordCut.ts";
import { WORDS } from "./words.ts";

const cutText = readFileSync(new URL("./words-cut.txt", import.meta.url), "utf8");
const cutList = readCutFile(cutText);

describe("word list", () => {
  test("has 1,201 different words of 3 to 8 letters a to z", () => {
    assert.equal(WORDS.length, 1201);
    assert.equal(new Set(WORDS).size, WORDS.length, "duplicates in the list");
    for (const w of WORDS) assert.match(w, /^[a-z]{3,8}$/);
  });

  test("holds no word the cut list cuts", () => {
    const cut = new Set([...cutList.inSrd, ...cutList.notInDictionary]);
    assert.deepEqual(WORDS.filter((w) => cut.has(w)), []);
  });

  test("stays in alphabetical order, as RaccoonVTT's is", () => {
    assert.deepEqual([...WORDS].sort(), WORDS);
  });
});

describe("cut list", () => {
  test("cuts 362 words in the SRD files and 32 missing from the dictionary, none twice", () => {
    assert.equal(cutList.inSrd.length, 362);
    assert.equal(cutList.notInDictionary.length, 32);
    const all = [...cutList.inSrd, ...cutList.notInDictionary];
    assert.equal(new Set(all).size, all.length);
    for (const w of all) assert.match(w, /^[a-z]{3,8}$/);
    assert.equal(WORDS.length + all.length, 1595, "RaccoonVTT's list had 1,595 words");
  });

  test("its header states the counts its sections hold", () => {
    assert.match(cutText, /362 words are in shared\/srd\/ and\n# 32 more are not in the dictionary, which cuts 394 and leaves 1,201\./);
  });

  test("names the SRD words D-261129-18 is about", () => {
    for (const w of ["owlbear", "druid", "wand", "tiefling"]) assert.ok(cutList.inSrd.includes(w) || cutList.notInDictionary.includes(w), w);
  });
});
