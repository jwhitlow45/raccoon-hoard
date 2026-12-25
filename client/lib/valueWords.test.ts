import assert from "node:assert/strict";
import { test } from "node:test";
import { PAGE_TYPES } from "#shared/pageTypes.ts";
import { valueWords } from "./valueWords.ts";

test("the Add of a value only you see names a thing for every field of every type, and not who holds what", () => {
  const fields = Object.values(PAGE_TYPES).flatMap((type) => type.fields.filter((f) => f.kind !== "names"));
  const words = Object.fromEntries(fields.map((f) => [f.label, valueWords.addValue(f, 1)]));
  assert.deepEqual(words, {
    Status: "Status only you see",
    Location: "Location only you see",
    Factions: "Factions only you see",
    "Class and level": "Class and level only you see",
    "Played by": "Player's name only you see",
    "Found in": "Place only you see",
    "Part of": "Place only you see",
    Leaders: "Leaders only you see",
    "Based in": "Place only you see",
    Rarity: "Rarity only you see",
    "Held by": "Holder only you see",
    "Quest giver": "Quest giver only you see",
    Number: "Number only you see",
    Date: "Date only you see",
    From: "Sender only you see",
    Shows: "Place only you see",
  });
  const [status] = fields;
  assert.deepEqual([valueWords.addValue(status!, 2), valueWords.onlyDmsSee(1), valueWords.onlyDmsSee(2)], ["Status only the DMs see", "Only you see", "Only the DMs see"]);
});
