import assert from "node:assert/strict";
import { test } from "node:test";
import { namePattern } from "./nameInText.ts";

/** What of a real name a page's text may still say under an alias (docs/design/m4-audiences.md, section 5.10, D-261225-20). */

const said = (name: string, text: string, alias = "") => {
  const says = namePattern(name, alias);
  return says === null ? null : [...text.matchAll(says)].map((match) => match[0]);
};

test("a name is said whole or by one of its words, which begins with a capital, has three letters or more and stands alone in the same case", () => {
  assert.deepEqual(said("Maren", "Maren runs the docks. Ask maren, MAREN, Marens or Maren's crew."), ["Maren", "Maren"]);
  assert.deepEqual(said("Maren Vosk", "Maren Vosk pays Vosk, and Maren smiles."), ["Maren Vosk", "Vosk", "Maren"], "the whole name in one place counts once");
  assert.deepEqual(said("The Harbor of the North", "The lamp of the harbor went out. North of the Harbor, the tide turned."), ["North", "Harbor"]);
  assert.deepEqual(said("The Harbor of the North", "We met at The Harbor of the North."), ["The Harbor of the North"]);
  assert.deepEqual(said("Jo of Ur", "Jo went to Ur. Ask Jo of Ur."), ["Jo of Ur"], "words of two letters say too little");
  assert.deepEqual(said("the old man", "An old man sat there. He is the old man."), ["the old man"]);
});

test("letters of every script count, and what a pattern reads as a sign is a sign", () => {
  assert.deepEqual(said("Éowyn Ødegård", "Éowyn met Ødegård, not Ødegårds."), ["Éowyn", "Ødegård"]);
  assert.deepEqual(said("O'Dell-Marsh", "O'Dell left. Marsh stayed."), ["Dell", "Marsh"]);
  assert.deepEqual(said("Vault (B+) [3]", "The Vault (B+) [3] is shut. B stays."), ["Vault (B+) [3]"]);
  assert.deepEqual(said("Agent 47", "Agent 47 and Agent 471"), ["Agent 47", "Agent"]);
});

test("a word that the alias says too gives nothing away", () => {
  assert.deepEqual(said("Maren Vosk", "Maren Vosk pays Vosk, and Maren smiles.", "Captain Vosk"), ["Maren Vosk", "Maren"]);
  assert.equal(said("Maren", "Maren smiles.", "Maren the Grey"), null);
  assert.deepEqual(said("Maren", "Maren smiles.", "Marenka"), ["Maren"]);
});
