// From raccoon-vtt 0a4ede20ec70 shared/protocol.ts. Paths in its comments are RaccoonVTT's.

import { z } from "zod";
import { imageRef } from "../image.ts";
import { line, name, notes } from "../text.ts";
import { CR_VALUES } from "./cr.ts";

/** Entries per stat block section. The longest SRD section has 9. */
export const MAX_STAT_BLOCK_ENTRIES = 40;

export const hpValue = z.number().int().min(0).max(100_000);

/** A stat block line the DM reads as text, such as the skills or the languages. */
export const statLine = line(500);
export const monsterSize = z.enum(["tiny", "small", "medium", "large", "huge", "gargantuan"]);
export const monsterAc = z.number().int().min(0).max(100);
export const monsterInitiative = z.number().int().min(-20).max(40);
export const monsterHp = z.strictObject({ average: hpValue, formula: line(40) });
export const abilityRow = z.strictObject({ score: z.number().int().min(0).max(99), save: z.number().int().min(-20).max(40) });
export const abilities = z.strictObject({ str: abilityRow, dex: abilityRow, con: abilityRow, int: abilityRow, wis: abilityRow, cha: abilityRow });
export const passive = z.number().int().min(0).max(60);
export const crValue = line(4).refine((v) => (CR_VALUES as readonly string[]).includes(v), { message: "not a challenge rating" });
export const xpValue = z.number().int().min(0).max(1_000_000);
export const statEntries = z.array(z.strictObject({ name: line(120), text: notes })).max(MAX_STAT_BLOCK_ENTRIES);

/**
 * A custom monster's stat block (design section 6). Every text field is
 * bounded on its own, and the whole monster by the room limits' size for
 * one monster, so a create op stays far under the 64 KiB frame.
 */
export const statBlockFields = {
  name,
  size: monsterSize,
  sizeAlt: monsterSize.optional(),
  type: line(120),
  alignment: line(120),
  ac: monsterAc,
  initiative: monsterInitiative,
  hp: monsterHp,
  speed: line(200),
  abilities,
  skills: statLine,
  vulnerabilities: statLine,
  resistances: statLine,
  immunities: statLine,
  gear: statLine,
  senses: statLine,
  passivePerception: passive,
  languages: statLine,
  cr: crValue,
  xp: xpValue,
  xpInLair: xpValue.optional(),
  traits: statEntries,
  actions: statEntries,
  bonusActions: statEntries,
  reactions: statEntries,
  legendaryActions: statEntries,
  defaultImage: imageRef.optional(),
};

/**
 * The version of this shape that a stat block file names. Core raises it
 * with any edit to the shape's five files, which core's
 * rules/dnd5e/schemaVersion.test.ts lists and checks.
 */
export const STAT_BLOCK_SCHEMA_VERSION = 1;
