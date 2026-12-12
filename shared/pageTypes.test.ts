import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { COVER_SHAPES, fieldOf, isPageType, OTHER_NAMES, PAGE_TYPE_KEYS, PAGE_TYPES, statusMark, type Field } from "./pageTypes.ts";

/** The page types and their fields (docs/design/m3-pages.md, Appendix B). */

/** A field in Appendix B's words: its key, label and kind, a marked choice in asterisks. */
function written(f: Field): string {
  switch (f.kind) {
    case "text":
      return `${f.key} ${f.label}: text`;
    case "number":
      return `${f.key} ${f.label}: ${f.min} to ${f.max}`;
    case "date":
      return `${f.key} ${f.label}: date`;
    case "names":
      return `${f.key} ${f.label}: up to ${f.max} names`;
    case "choice":
      return `${f.key} ${f.label}: ${f.choices.map((c) => (c.mark ? `*${c.label}*` : c.label)).join(", ")}`;
    case "pages":
      return `${f.key} ${f.label}: ${f.max} of ${f.types.join(" or ")}`;
  }
}

describe("page types", () => {
  test("are Appendix B's eleven, field for field, with Other names on every one", () => {
    const table = Object.fromEntries(PAGE_TYPE_KEYS.map((t) => [t, [`${PAGE_TYPES[t].label}, ${PAGE_TYPES[t].section}, ${PAGE_TYPES[t].slug}`, ...PAGE_TYPES[t].fields.map(written)]]));
    const names = "other_names Other names: up to 10 names";
    assert.deepEqual(table, {
      person: ["Person, People, people", "status Status: Alive, *Dead*, *Missing*", "location Location: 1 of place", "factions Factions: 5 of faction", names],
      character: [
        "Character, Characters, characters",
        "status Status: Alive, *Dead*, *Missing*",
        "class Class and level: text",
        "played_by Played by: text",
        "location Location: 1 of place",
        "factions Factions: 5 of faction",
        names,
      ],
      creature: ["Creature, Bestiary, bestiary", "status Status: Alive, *Dead*, *Missing*", "found_in Found in: 5 of place", names],
      place: ["Place, Places, places", "status Status: Standing, *Destroyed*", "part_of Part of: 1 of place", names],
      faction: ["Faction, Factions, factions", "status Status: Active, Disbanded, *Destroyed*", "leaders Leaders: 5 of person or character", "based_in Based in: 1 of place", names],
      item: [
        "Item, Items, items",
        "status Status: Intact, *Missing*, *Destroyed*",
        "rarity Rarity: Common, Uncommon, Rare, Very rare, Legendary, Artifact",
        "held_by Held by: 1 of person or character",
        "location Location: 1 of place",
        names,
      ],
      quest: ["Quest, Quests, quests", "status Status: Rumor, Active, Done, Failed, Abandoned", "giver Quest giver: 1 of person or character", "location Location: 1 of place", names],
      session: ["Session, Sessions, sessions", "number Number: 0 to 10000", "date Date: date", names],
      lore: ["Lore, Lore, lore", names],
      handout: ["Handout, Handouts, handouts", "from From: 1 of person or character or faction", names],
      map: ["Map, Maps, maps", "shows Shows: 1 of place", names],
    });
    for (const t of PAGE_TYPE_KEYS) {
      assert.equal(PAGE_TYPES[t].type, t);
      assert.equal(PAGE_TYPES[t].fields.at(-1)?.key, OTHER_NAMES, t);
    }
  });

  test("are the types pages.type's check in db/schema.sql allows, in its order", () => {
    const schema = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
    const check = /create table if not exists pages \([\s\S]*?type text not null check \(type in \(([^)]*)\)\)/.exec(schema)?.[1];
    assert.ok(check, "the check on pages.type");
    assert.deepEqual(
      check.split(",").map((s) => s.trim().replace(/^'|'$/g, "")),
      [...PAGE_TYPE_KEYS],
    );
  });

  test("give each field a key page_fields.key's check takes, once a type, and keep within section 7's bounds", () => {
    const slugs = new Set<string>();
    for (const t of PAGE_TYPE_KEYS) {
      const { fields, slug } = PAGE_TYPES[t];
      assert.ok(!slugs.has(slug), slug);
      slugs.add(slug);
      const keys = fields.map((f) => f.key);
      assert.equal(new Set(keys).size, keys.length, t);
      for (const key of keys) assert.match(key, /^[a-z_]{1,32}$/, `${t}.${key}`);
      assert.ok(fields.length <= 20, `${t} has at most 20 fields`);
      // A page's pages fields add at most 6 links beside the body's 500 (section 5.7).
      const links = fields.reduce((n, f) => n + (f.kind === "pages" ? f.max : 0), 0);
      assert.ok(links <= 6, `${t}'s pages fields hold ${links} links`);
      for (const f of fields) {
        if (f.kind === "pages") {
          assert.ok(f.max === 1 || f.max === 5, `${t}.${f.key}`);
          for (const target of f.types) assert.ok(isPageType(target), `${t}.${f.key} names ${target}`);
        }
        if (f.kind === "choice") {
          const choices = f.choices.map((c) => c.key);
          assert.equal(new Set(choices).size, choices.length, `${t}.${f.key}`);
          for (const c of f.choices) {
            assert.match(c.key, /^[a-z_]{1,32}$/, `${t}.${f.key}.${c.key}`);
            if (c.mark) assert.equal(c.mark, c.key, "a marked value's key names its mark");
          }
          if (f.key !== "status") assert.ok(f.choices.every((c) => !c.mark), "only Status marks a name");
        }
      }
    }
  });
});

describe("lookups", () => {
  test("isPageType() takes the eleven keys alone", () => {
    for (const t of PAGE_TYPE_KEYS) assert.equal(isPageType(t), true, t);
    for (const text of ["", "Person", "people", "npc", " person", "person ", "toString", "__proto__", "constructor"]) assert.equal(isPageType(text), false, JSON.stringify(text));
  });

  test("fieldOf() finds a field of the type and nothing for a key it lacks", () => {
    assert.equal(fieldOf("place", "part_of")?.label, "Part of");
    assert.equal(fieldOf("place", "factions"), undefined, "Change type's dropped field");
    assert.equal(fieldOf("lore", "status"), undefined);
    assert.equal(fieldOf("person", OTHER_NAMES)?.kind, "names");
  });

  test("statusMark() marks Dead, Missing and Destroyed where the type lists them, and nothing else", () => {
    assert.equal(statusMark("person", "dead"), "dead");
    assert.equal(statusMark("creature", "missing"), "missing");
    assert.equal(statusMark("faction", "destroyed"), "destroyed");
    assert.equal(statusMark("person", "alive"), null);
    assert.equal(statusMark("quest", "failed"), null);
    assert.equal(statusMark("place", "dead"), null, "a value the type does not list");
    assert.equal(statusMark("lore", "dead"), null, "a type without Status");
    assert.equal(statusMark("item", "rare"), null);
  });
});

describe("cover shapes (docs/design/m4b-covers.md, section 5.3, D-261211-107)", () => {
  test("pin each of the 11 types to D-261211-5's shape", () => {
    assert.deepEqual(COVER_SHAPES, {
      person: "portrait",
      character: "portrait",
      creature: "portrait",
      place: "banner",
      faction: "banner",
      item: "square",
      quest: "banner",
      session: "banner",
      lore: "banner",
      handout: "whole",
      map: "whole",
    });
    assert.deepEqual(Object.keys(COVER_SHAPES).sort(), [...PAGE_TYPE_KEYS].sort());
  });
});
