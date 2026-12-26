import assert from "node:assert/strict";
import { test } from "node:test";
import { nameFinder } from "./nameInText.ts";

/** What of a real name a page's text may still say under an alias (docs/design/m4-audiences.md, section 5.10, D-261225-20). */

const said = (name: string, text: string, alias = "") => nameFinder(name, alias)?.(text).map(({ from, to }) => text.slice(from, to)) ?? null;

test("a name is said whole or by one of its words, which begins with a capital, has three letters or more and stands alone in the same case or in capitals", () => {
  assert.deepEqual(said("Maren", "Maren runs the docks. Ask maren, MAREN, Marens, MARENS or Maren's crew."), ["Maren", "MAREN", "Maren"]);
  assert.deepEqual(said("Maren Vosk", "MAREN VOSK pays VOSK."), ["MAREN VOSK", "VOSK"]);
  assert.deepEqual(said("the old man", "THE OLD MAN waits."), ["THE OLD MAN"]);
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
  assert.deepEqual(said("Maren Vosk", "VOSK pays MAREN.", "Captain Vosk"), ["MAREN"], "nor does it in capitals");
});

test("a letter with a mark counts whether it is written as one sign or as two", () => {
  const [one, two] = ["Éowyn".normalize("NFC"), "Éowyn".normalize("NFD")];
  assert.notEqual(one, two);
  for (const name of [one, two]) assert.deepEqual(said(name, `${one} rides. ${two} rests. ${two.toUpperCase()}`), [one, two, two.toUpperCase()]);
  const mixed = [`${"É".normalize("NFD")}lodié`, `${"É".normalize("NFC")}lodi${"é".normalize("NFD")}`];
  for (const name of ["Élodié", ...mixed]) assert.deepEqual(said(name, `${mixed.join(" and ")} ride.`), mixed, "a name whose letters are written each its own way (WORDS-08)");
  // "Thắng" as one sign, as Windows' Vietnamese keyboard writes it, with both marks apart, and with "ế" before it, which moves its place.
  const spelled = ["Th\u1eafng", "Th\u0103\u0301ng", "Tha\u0306\u0301ng"];
  for (const name of spelled) assert.deepEqual(said(name, `Mê\u0301n, ${spelled.join(", ")}.`), spelled, "a letter with two marks, of which one may be a part of it (WORDS-08)");
  const dots = ["\u1eb7n", "\u0103\u0323n", "\u1ea1\u0306n", "a\u0323\u0306n", "a\u0306\u0323n"].map((end) => `L${end}`);
  assert.deepEqual(said("L\u1eb7n", dots.join(" ")), dots, "the marks in either order");
  assert.deepEqual(said("\uac15\ub9bc", `\u1100\u1161\u11bc\u1105\u1175\u11b7 \uac15\ub9bc`), ["\u1100\u1161\u11bc\u1105\u1175\u11b7", "\uac15\ub9bc"], "Korean by its parts");
  assert.deepEqual(said("マレカ", `${"マレガ".normalize("NFD")} マレカ`), ["マレカ"], "a sign that makes it another letter");
  assert.deepEqual(said("Eowyn", `${two} rides.`), [], "another letter");
  assert.equal(said("Th\u1eafng", "Th\u1eafng rides.", "Old Th\u0103\u0301ng"), null, "the alias says it, however it is written");
  assert.deepEqual(said("Marine", `${"Mariné".normalize("NFD")} rides.`), [], "a mark on the last letter makes it another");
});

test("a name in a script that puts no spaces between words counts with letters right beside it, and one that does counts only alone", () => {
  assert.deepEqual(said("マレン", "私はマレンに会った。マレン、"), ["マレン", "マレン"]);
  assert.deepEqual(said("マレー", "マレーは港にいる。"), ["マレー"]);
  assert.deepEqual(said("林冲", "我见到林冲了。"), ["林冲"]);
  assert.deepEqual(said("มาเรน", "ฉันพบมาเรนที่ท่าเรือ"), ["มาเรน"]);
  assert.deepEqual(said("Agent 林", "Agent 林は来た。XAgent 林"), ["Agent 林"], "each end by its own letter");
});

test("a match is told by the way of saying the name it is, in the name's own letters", () => {
  const says = (name: string, text: string) => nameFinder(name, "")!(text).map((place) => place.says);
  const [one, two] = ["Éowyn".normalize("NFC"), "Éowyn".normalize("NFD")];
  assert.deepEqual(says(`${one} Vosk`, `${two} met VOSK. ${two.toUpperCase()} VOSK left.`), [one, "Vosk", `${one} Vosk`]);
  assert.deepEqual(says(two, `${one} rides.`), [two]);
});
