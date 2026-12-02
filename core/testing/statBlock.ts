type Entry = { name: string; text: string };

/**
 * An invented stat block that every field check accepts, for tests that need
 * a whole block. It is not SRD text, so no notice comes with it.
 */
export function sampleStatBlock() {
  return {
    name: "Hedge Raccoon",
    size: "small",
    type: "Beast",
    alignment: "Unaligned",
    ac: 12,
    initiative: 2,
    hp: { average: 7, formula: "2d6" },
    speed: "30 ft., Climb 20 ft.",
    abilities: {
      str: { score: 8, save: -1 },
      dex: { score: 14, save: 2 },
      con: { score: 12, save: 1 },
      int: { score: 4, save: -3 },
      wis: { score: 12, save: 1 },
      cha: { score: 6, save: -2 },
    },
    skills: "Stealth +4",
    vulnerabilities: "",
    resistances: "",
    immunities: "",
    gear: "",
    senses: "Darkvision 60 ft.",
    passivePerception: 11,
    languages: "None",
    cr: "1/8",
    xp: 25,
    traits: [{ name: "Nimble Paws", text: "The raccoon opens a latch or a lid as a Bonus Action." }],
    actions: [{ name: "Bite", text: "Melee Attack Roll: +4, reach 5 ft.\nHit: 4 (1d4 + 2) Piercing damage." }],
    bonusActions: [] as Entry[],
    reactions: [] as Entry[],
    legendaryActions: [] as Entry[],
  };
}
