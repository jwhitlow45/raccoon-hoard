import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { z } from "zod";
import { sampleStatBlock } from "../../testing/statBlock.ts";
import { CR_VALUES } from "./cr.ts";
import { MAX_STAT_BLOCK_ENTRIES, STAT_BLOCK_SCHEMA_VERSION, hpValue, statBlockFields } from "./statBlock.ts";

const block = z.strictObject(statBlockFields);
type Edit = (b: ReturnType<typeof sampleStatBlock>) => void;

/** Whether the sample block, changed by `edit`, passes the fields. */
function takes(edit: Edit): boolean {
  const b = sampleStatBlock();
  edit(b);
  return block.safeParse(b).success;
}
const ok = (what: string, edit: Edit) => assert.equal(takes(edit), true, `takes ${what}`);
const refused = (what: string, edit: Edit) => assert.equal(takes(edit), false, `refuses ${what}`);

const STAT_LINES = ["skills", "vulnerabilities", "resistances", "immunities", "gear", "senses", "languages"] as const;
const SECTIONS = ["traits", "actions", "bonusActions", "reactions", "legendaryActions"] as const;
const ABILITIES = ["str", "dex", "con", "int", "wis", "cha"] as const;

describe("statBlockFields", () => {
  test("take the sample block", () => assert.equal(block.safeParse(sampleStatBlock()).success, true));

  test("keep RaccoonVTT's key order, which a parsed block keeps", () => {
    assert.deepEqual(Object.keys(statBlockFields), [
      "name", "size", "sizeAlt", "type", "alignment", "ac", "initiative", "hp", "speed", "abilities",
      ...STAT_LINES.slice(0, 6), "passivePerception", "languages", "cr", "xp", "xpInLair", ...SECTIONS, "defaultImage",
    ]);
  });

  test("hold defaultImage, an optional image", () => {
    ok("no image", (b) => Object.assign(b, { defaultImage: undefined }));
    ok("an icon", (b) => Object.assign(b, { defaultImage: { icon: "lorc/goblin-head", color: "#336699" } }));
    refused("an image of neither kind", (b) => Object.assign(b, { defaultImage: { color: "#336699" } }));
  });

  test("refuse an unknown key at every level", () => {
    refused("an extra top key", (b) => Object.assign(b, { extra: 1 }));
    refused("an extra hp key", (b) => Object.assign(b.hp, { extra: 1 }));
    refused("an extra abilities key", (b) => Object.assign(b.abilities, { extra: { score: 1, save: 0 } }));
    refused("an extra ability row key", (b) => Object.assign(b.abilities.str, { extra: 1 }));
    refused("an extra entry key", (b) => Object.assign(b.traits[0]!, { extra: 1 }));
  });
});

describe("each bound at its edge", () => {
  test("name, 1 to 80", () => {
    ok("80", (b) => (b.name = "a".repeat(80)));
    refused("81", (b) => (b.name = "a".repeat(81)));
    refused("empty", (b) => (b.name = ""));
  });

  test("type and alignment, 120", () => {
    for (const key of ["type", "alignment"] as const) {
      ok(`${key} of 120`, (b) => (b[key] = "a".repeat(120)));
      refused(`${key} of 121`, (b) => (b[key] = "a".repeat(121)));
    }
  });

  test("speed, 200", () => {
    ok("200", (b) => (b.speed = "a".repeat(200)));
    refused("201", (b) => (b.speed = "a".repeat(201)));
  });

  test("each stat line, 500", () => {
    for (const key of STAT_LINES) {
      ok(`${key} of 500`, (b) => (b[key] = "a".repeat(500)));
      refused(`${key} of 501`, (b) => (b[key] = "a".repeat(501)));
    }
  });

  test("hit points, 0 to 100,000 whole, with a formula of 40", () => {
    for (const hp of [0, 100_000]) assert.equal(hpValue.safeParse(hp).success, true, String(hp));
    for (const hp of [-1, 100_001, 1.5]) assert.equal(hpValue.safeParse(hp).success, false, String(hp));
    ok("average 100,000", (b) => (b.hp.average = 100_000));
    refused("average 100,001", (b) => (b.hp.average = 100_001));
    ok("formula of 40", (b) => (b.hp.formula = "a".repeat(40)));
    refused("formula of 41", (b) => (b.hp.formula = "a".repeat(41)));
  });

  test("armor class 0 to 100, initiative -20 to 40", () => {
    for (const ac of [0, 100]) ok(`ac ${ac}`, (b) => (b.ac = ac));
    for (const ac of [-1, 101, 12.5]) refused(`ac ${ac}`, (b) => (b.ac = ac));
    for (const initiative of [-20, 40]) ok(`initiative ${initiative}`, (b) => (b.initiative = initiative));
    for (const initiative of [-21, 41]) refused(`initiative ${initiative}`, (b) => (b.initiative = initiative));
  });

  test("each ability's score 0 to 99 and save -20 to 40", () => {
    for (const key of ABILITIES) {
      for (const score of [0, 99]) ok(`${key} ${score}`, (b) => (b.abilities[key].score = score));
      for (const score of [-1, 100]) refused(`${key} ${score}`, (b) => (b.abilities[key].score = score));
      for (const save of [-20, 40]) ok(`${key} save ${save}`, (b) => (b.abilities[key].save = save));
      for (const save of [-21, 41]) refused(`${key} save ${save}`, (b) => (b.abilities[key].save = save));
    }
    refused("a missing ability", (b) => delete (b.abilities as Partial<typeof b.abilities>).cha);
  });

  test("passive Perception 0 to 60, and XP 0 to 1,000,000, in a lair too", () => {
    for (const p of [0, 60]) ok(`passive ${p}`, (b) => (b.passivePerception = p));
    for (const p of [-1, 61]) refused(`passive ${p}`, (b) => (b.passivePerception = p));
    for (const xp of [0, 1_000_000]) {
      ok(`xp ${xp}`, (b) => (b.xp = xp));
      ok(`lair xp ${xp}`, (b) => Object.assign(b, { xpInLair: xp }));
    }
    for (const xp of [-1, 1_000_001]) {
      refused(`xp ${xp}`, (b) => (b.xp = xp));
      refused(`lair xp ${xp}`, (b) => Object.assign(b, { xpInLair: xp }));
    }
  });

  test("each section holds up to MAX_STAT_BLOCK_ENTRIES entries", () => {
    assert.equal(MAX_STAT_BLOCK_ENTRIES, 40);
    const entry = { name: "Bite", text: "" };
    for (const key of SECTIONS) {
      ok(`${key} of 40`, (b) => (b[key] = Array.from({ length: 40 }, () => entry)));
      refused(`${key} of 41`, (b) => (b[key] = Array.from({ length: 41 }, () => entry)));
    }
  });

  test("an entry's name 120 and its text 4,000, line breaks kept", () => {
    ok("name of 120", (b) => (b.traits[0]!.name = "a".repeat(120)));
    refused("name of 121", (b) => (b.traits[0]!.name = "a".repeat(121)));
    ok("text of 4,000", (b) => (b.traits[0]!.text = `${"a".repeat(3_999)}\n`));
    refused("text of 4,001", (b) => (b.traits[0]!.text = "a".repeat(4_001)));
    refused("a line break in an entry's name", (b) => (b.traits[0]!.name = "a\nb"));
  });

  test("the six sizes, and no custom size", () => {
    for (const size of ["tiny", "small", "medium", "large", "huge", "gargantuan"]) {
      ok(size, (b) => (b.size = size));
      ok(`sizeAlt ${size}`, (b) => Object.assign(b, { sizeAlt: size }));
    }
    refused("custom", (b) => (b.size = "custom"));
    refused("sizeAlt custom", (b) => Object.assign(b, { sizeAlt: "custom" }));
  });

  test("a challenge rating from the printed list only", () => {
    assert.deepEqual(CR_VALUES, ["0", "1/8", "1/4", "1/2", ...Array.from({ length: 30 }, (_, i) => String(i + 1))]);
    for (const cr of CR_VALUES) ok(`cr ${cr}`, (b) => (b.cr = cr));
    for (const cr of ["", "1/3", "1/16", "0.5", "31", "-1", " 1"]) refused(`cr ${JSON.stringify(cr)}`, (b) => (b.cr = cr));
  });
});

describe("half characters and U+0000 in every kind of text", () => {
  const FIELDS: Array<[string, (b: ReturnType<typeof sampleStatBlock>, s: string) => void]> = [
    ["name", (b, s) => (b.name = s)],
    ["type", (b, s) => (b.type = s)],
    ["speed", (b, s) => (b.speed = s)],
    ["a stat line", (b, s) => (b.languages = s)],
    ["the hit point formula", (b, s) => (b.hp.formula = s)],
    ["an entry's name", (b, s) => (b.actions[0]!.name = s)],
    ["an entry's text", (b, s) => (b.actions[0]!.text = s)],
  ];
  for (const [where, put] of FIELDS) {
    test(`${where} refuses them and takes a whole pair`, () => {
      for (const s of ["a\ud800", "\udc00b", "a\u0000b"]) refused(`${JSON.stringify(s)} in ${where}`, (b) => put(b, s));
      ok(`an emoji in ${where}`, (b) => put(b, "a😀"));
    });
  }
});

test("the schema version starts at 1", () => assert.equal(STAT_BLOCK_SCHEMA_VERSION, 1));
