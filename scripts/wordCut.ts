import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Makes shared/words-cut.txt: the words cut from RaccoonVTT's passphrase
 * list so that Hoard's holds no name from the System Reference Document and
 * milestone 1 ships no CC BY work (docs/design/m1-accounts.md, Appendix A,
 * and D-261129-18). The cut is made by this script, never by hand, so the
 * committed file can be checked against it.
 *
 *   node scripts/wordCut.ts <raccoon-vtt checkout> [dictionary]
 *
 * It reads RaccoonVTT's files with `git show` at the pinned commit, so the
 * checkout's own state does not matter, and writes nothing there.
 */

export const VTT_COMMIT = "d2768be0258d";
export const DEFAULT_DICTIONARY = "/usr/share/dict/web2";
export const CUT_FILE = fileURLToPath(new URL("../shared/words-cut.txt", import.meta.url));

/** The split the header names. LC_ALL=C makes tr read bytes, so BSD and GNU tr give the same words. */
const LOWERCASE = ["A-Z", "a-z"];
const SPLIT = ["-cs", "a-z", "\\n"];

function git(vttDir: string, args: string[]): Buffer {
  return execFileSync("git", ["-C", vttDir, ...args], { maxBuffer: 256 * 1024 * 1024 });
}

function tr(input: Buffer, args: string[]): Buffer {
  return execFileSync("tr", args, { input, env: { ...process.env, LC_ALL: "C" }, maxBuffer: 256 * 1024 * 1024 });
}

/** The words of RaccoonVTT's `WORDS`, in its order. */
export function vttWords(vttDir: string): string[] {
  const source = git(vttDir, ["show", `${VTT_COMMIT}:shared/words.ts`]).toString("utf8");
  const list = /Object\.freeze\(\s*`([^`]*)`/.exec(source)?.[1];
  if (list === undefined) throw new Error("RaccoonVTT's shared/words.ts has no WORDS template");
  return list.trim().split(/\s+/);
}

/** Every word of every file in RaccoonVTT's shared/srd/, split as the header says. */
export function srdWords(vttDir: string): { files: number; words: Set<string> } {
  const files = git(vttDir, ["ls-tree", "-r", "--name-only", VTT_COMMIT, "shared/srd/"]).toString("utf8").split("\n").filter(Boolean);
  const words = new Set<string>();
  for (const file of files) {
    const split = tr(tr(git(vttDir, ["show", `${VTT_COMMIT}:${file}`]), LOWERCASE), SPLIT).toString("utf8");
    for (const word of split.split("\n")) if (word !== "") words.add(word);
  }
  return { files: files.length, words };
}

/** A dictionary file's words, lowercased, since web2 spells proper nouns with a capital. */
export function dictionaryWords(text: string): Set<string> {
  return new Set(text.split(/\r?\n/).filter(Boolean).map((w) => w.toLowerCase()));
}

export type Cut = { kept: string[]; inSrd: string[]; notInDictionary: string[] };

export function cut(words: readonly string[], srd: ReadonlySet<string>, dictionary: ReadonlySet<string>): Cut {
  const kept: string[] = [];
  const inSrd: string[] = [];
  const notInDictionary: string[] = [];
  for (const word of words) {
    if (srd.has(word)) inSrd.push(word);
    else if (!dictionary.has(word)) notInDictionary.push(word);
    else kept.push(word);
  }
  return { kept, inSrd: inSrd.sort(), notInDictionary: notInDictionary.sort() };
}

const count = (n: number) => n.toLocaleString("en-US");

/** The cut file's text: the rule, the command and the counts, then each test's words. */
export function cutFile(result: Cut, srdFiles: number): string {
  const total = result.kept.length + result.inSrd.length + result.notInDictionary.length;
  const header = [
    `The words cut from RaccoonVTT's passphrase list (shared/words.ts at raccoon-vtt`,
    `${VTT_COMMIT}) to make Raccoon Hoard's, so the suggested password holds no name`,
    `from the System Reference Document (docs/design/m1-accounts.md, Appendix A).`,
    ``,
    `The rule: a word of RaccoonVTT's ${count(total)} stays only if it is in no file of`,
    `RaccoonVTT's shared/srd/ at ${VTT_COMMIT} (all ${srdFiles}, tests included) and is in`,
    `Webster's Second International (${DEFAULT_DICTIONARY} on macOS and BSD, public`,
    `domain), whose words are compared in lowercase. Each file of shared/srd/ is`,
    `lowercased and split at every character that is not a to z, so underscores`,
    `and digits split words too, with LC_ALL=C and this command:`,
    ``,
    `  git show ${VTT_COMMIT}:<file> | tr 'A-Z' 'a-z' | tr -cs 'a-z' '\\n'`,
    ``,
    `Made by scripts/wordCut.ts, never by hand. ${count(result.inSrd.length)} words are in shared/srd/ and`,
    `${count(result.notInDictionary.length)} more are not in the dictionary, which cuts ${count(result.inSrd.length + result.notInDictionary.length)} and leaves ${count(result.kept.length)}.`,
  ];
  return [
    ...header.map((line) => (line === "" ? "#" : `# ${line}`)),
    "",
    `# In shared/srd/ (${count(result.inSrd.length)})`,
    ...result.inSrd,
    "",
    `# Not in the dictionary (${count(result.notInDictionary.length)})`,
    ...result.notInDictionary,
    "",
  ].join("\n");
}

/** The cut words of a cut file, in its two sections. */
export function readCutFile(text: string): { inSrd: string[]; notInDictionary: string[] } {
  const sections: string[][] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("# In shared/srd/") || line.startsWith("# Not in the dictionary")) sections.push([]);
    else if (line !== "" && !line.startsWith("#")) {
      const section = sections.at(-1);
      if (section === undefined) throw new Error(`a word before the first section: ${line}`);
      section.push(line);
    }
  }
  const [inSrd, notInDictionary] = sections;
  if (sections.length !== 2 || inSrd === undefined || notInDictionary === undefined) throw new Error("a cut file has two sections");
  return { inSrd, notInDictionary };
}

/** The cut file this script writes from a RaccoonVTT checkout and a dictionary. */
export function makeCutFile(vttDir: string, dictionary = DEFAULT_DICTIONARY): { text: string; result: Cut } {
  const srd = srdWords(vttDir);
  const result = cut(vttWords(vttDir), srd.words, dictionaryWords(readFileSync(dictionary, "utf8")));
  return { text: cutFile(result, srd.files), result };
}

if (import.meta.main) {
  const [vttDir, dictionary] = process.argv.slice(2);
  if (vttDir === undefined) {
    console.error("usage: node scripts/wordCut.ts <raccoon-vtt checkout> [dictionary]");
    process.exit(2);
  }
  const { text, result } = makeCutFile(vttDir, dictionary);
  writeFileSync(CUT_FILE, text);
  console.log(`cut ${result.inSrd.length} in shared/srd/ and ${result.notInDictionary.length} not in the dictionary, kept ${result.kept.length}`);
}
