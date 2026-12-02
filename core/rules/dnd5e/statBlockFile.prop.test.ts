import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "../../testing/property.ts";
import { CR_VALUES } from "./cr.ts";
import { STAT_BLOCK_SCHEMA_VERSION } from "./statBlock.ts";
import { STAT_BLOCK_FILE_BYTES, STAT_BLOCK_FILE_FORMAT, STAT_BLOCK_FILE_VERSION, readStatBlockFile, writeStatBlockFile, type StatBlockFile } from "./statBlockFile.ts";

/**
 * Property tests of the stat block file (statBlockFile.ts). Each generated
 * block passes the fields, with text of one to four UTF-8 bytes a unit,
 * escapes and astral characters included, so the writer's text and the
 * reader's decode meet every width. statBlockFile.test.ts pins the cases by
 * hand.
 */

/** Pieces of at most two UTF-16 units, so a text of n pieces is at most 2n units long. */
const ONE_LINE = ["a", "Z", "1", " ", "-", "'", '"', "\\", "/", "+", ",", "(", "é", "€", "中", "\u{1F600}", "\u{1F9DD}", "\u200d"];
const MANY_LINES = [...ONE_LINE, "\n", "\t", "\r\n"];

/** Text of at most `max` units built from `pieces`, with at least `least` pieces. */
const text = (pieces: string[], max: number, least = 0) =>
  fc.array(fc.constantFrom(...pieces), { minLength: least, maxLength: Math.floor(max / 2) }).map((parts) => parts.join(""));

const line = (max: number) => text(ONE_LINE, max);
/** Records with Object.prototype, as JSON.parse makes them, so a block read back is deeply equal to the one generated. */
const plain = { noNullPrototype: true };
const abilityRow = fc.record({ score: fc.integer({ min: 0, max: 99 }), save: fc.integer({ min: -20, max: 40 }) }, plain);
const size = fc.constantFrom("tiny", "small", "medium", "large", "huge", "gargantuan");
const xp = fc.integer({ min: 0, max: 1_000_000 });

/** A block's fields, its sections short enough that a file of one stays well under the cap. */
function block(entries: fc.Arbitrary<Array<{ name: string; text: string }>>) {
  return fc.record(
    {
      name: text(ONE_LINE, 80, 1),
      size,
      sizeAlt: size,
      type: line(120),
      alignment: line(120),
      ac: fc.integer({ min: 0, max: 100 }),
      initiative: fc.integer({ min: -20, max: 40 }),
      hp: fc.record({ average: fc.integer({ min: 0, max: 100_000 }), formula: line(40) }, plain),
      speed: line(200),
      abilities: fc.record({ str: abilityRow, dex: abilityRow, con: abilityRow, int: abilityRow, wis: abilityRow, cha: abilityRow }, plain),
      skills: line(500),
      vulnerabilities: line(500),
      resistances: line(500),
      immunities: line(500),
      gear: line(500),
      senses: line(500),
      passivePerception: fc.integer({ min: 0, max: 60 }),
      languages: line(500),
      cr: fc.constantFrom(...CR_VALUES),
      xp,
      xpInLair: xp,
      traits: entries,
      actions: entries,
      bonusActions: entries,
      reactions: entries,
      legendaryActions: entries,
    },
    { ...plain, requiredKeys: ["name", "size", "type", "alignment", "ac", "initiative", "hp", "speed", "abilities", "skills", "vulnerabilities", "resistances", "immunities", "gear", "senses", "passivePerception", "languages", "cr", "xp", "traits", "actions", "bonusActions", "reactions", "legendaryActions"] },
  );
}

const shortEntries = fc.array(fc.record({ name: line(120), text: text(MANY_LINES, 400) }, plain), { maxLength: 4 });
const slug = fc.array(fc.stringMatching(/^[a-z0-9]{1,8}$/), { minLength: 1, maxLength: 4 }).map((parts) => parts.join("-"));
const srd = fc.option(fc.record({ version: fc.constantFrom("5.1" as const, "5.2.1" as const), id: slug }, plain), { nil: undefined });

function file(statBlock: unknown, mark?: unknown): StatBlockFile {
  const envelope = { format: STAT_BLOCK_FILE_FORMAT, version: STAT_BLOCK_FILE_VERSION, system: "dnd5e", schemaVersion: STAT_BLOCK_SCHEMA_VERSION, statBlock };
  return (mark === undefined ? envelope : { ...envelope, srd: mark }) as StatBlockFile;
}

test("a block under the cap writes, and reads back equal", () => {
  holds(
    fc.property(block(shortEntries), srd, (statBlock, mark) => {
      const written = writeStatBlockFile(file(statBlock, mark));
      assert.ok(written.ok, JSON.stringify(written));
      assert.ok(new TextEncoder().encode(written.text).byteLength <= STAT_BLOCK_FILE_BYTES);
      const back = readStatBlockFile(new TextEncoder().encode(written.text));
      assert.ok(back.ok, JSON.stringify(back));
      assert.deepEqual(back.file, file(statBlock, mark));
      assert.deepEqual(writeStatBlockFile(back.file), written, "a block read back writes the same text");
    }),
    200,
  );
});

test("a block past the cap is tooBig", () => {
  // At least 22 entries of at least 3,000 bytes each: past 65,536 bytes whatever the rest holds.
  const longText = fc.tuple(fc.constantFrom(...MANY_LINES), fc.integer({ min: 3_000, max: 4_000 })).map(([piece, units]) => piece.repeat(Math.floor(units / piece.length)));
  const longEntries = fc.array(fc.record({ name: line(120), text: longText }, plain), { minLength: 22, maxLength: 40 });
  holds(
    fc.property(block(shortEntries), longEntries, srd, (statBlock, traits, mark) => {
      assert.deepEqual(writeStatBlockFile(file({ ...statBlock, traits }, mark)), { ok: false, problem: "tooBig" });
    }),
    30,
  );
});
