import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sampleStatBlock } from "../../testing/statBlock.ts";
import {
  STAT_BLOCK_FILE_BYTES,
  STAT_BLOCK_FILE_FORMAT,
  STAT_BLOCK_FILE_VERSION,
  readStatBlockFile,
  statBlockFile,
  writeStatBlockFile,
  type StatBlockFile,
  type StatBlockFileRead,
} from "./statBlockFile.ts";
import { STAT_BLOCK_SCHEMA_VERSION } from "./statBlock.ts";

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).byteLength;

/** A whole file around the sample block, its keys in the order the writer writes them. */
function envelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { format: STAT_BLOCK_FILE_FORMAT, version: STAT_BLOCK_FILE_VERSION, system: "dnd5e", schemaVersion: STAT_BLOCK_SCHEMA_VERSION, statBlock: sampleStatBlock(), ...overrides };
}

/** The text the writer is pinned to: two spaces, a newline at the end. */
const pretty = (file: unknown) => `${JSON.stringify(file, null, 2)}\n`;

const read = (text: string) => readStatBlockFile(encoder.encode(text));
const code = (result: StatBlockFileRead | ReturnType<typeof writeStatBlockFile>) => (result.ok ? "ok" : result.problem);
const without = (key: string) => {
  const file = envelope();
  delete file[key];
  return file;
};

test("the format's constants", () => {
  assert.equal(STAT_BLOCK_FILE_FORMAT, "raccoon-stat-block");
  assert.equal(STAT_BLOCK_FILE_VERSION, 1);
  assert.equal(STAT_BLOCK_FILE_BYTES, 65_536);
});

describe("reading a file", () => {
  test("a whole file reads back as its envelope and block", () => {
    const result = read(JSON.stringify(envelope()));
    assert.equal(result.ok, true);
    assert.deepEqual(result.ok && result.file, envelope());
    const marked = read(JSON.stringify(envelope({ srd: { version: "5.2.1", id: "goblin-warrior" } })));
    assert.deepEqual(marked.ok && marked.file.srd, { version: "5.2.1", id: "goblin-warrior" });
  });

  test("each code, in order: a file with a later fault too gets the first one's code", () => {
    const cases: Array<[string, Uint8Array | string]> = [
      ["empty", new Uint8Array(0)],
      ["tooBig", new Uint8Array(STAT_BLOCK_FILE_BYTES + 1).fill(0xff)],
      ["notText", new Uint8Array([0x7b, 0xff, 0x7d])],
      ["notJson", '{"format": "raccoon-stat-block",'],
      ["notFile", JSON.stringify({ format: "other", version: 99, system: "pf2e" })],
      ["newerVersion", JSON.stringify(envelope({ version: 2, system: "pf2e", schemaVersion: 99, statBlock: null }))],
      ["otherSystem", JSON.stringify(envelope({ system: "pf2e", schemaVersion: 99, statBlock: null }))],
      ["newerSchema", JSON.stringify(envelope({ schemaVersion: 2, statBlock: null }))],
      ["notFile", JSON.stringify(envelope({ statBlock: [], srd: { version: "5.2.1", id: "\ud800" } }))],
      ["halfCharacter", JSON.stringify(envelope({ extra: 1, srd: { version: "4", id: "a\ud800" } }))],
      ["unknownKey", JSON.stringify(envelope({ extra: 1, srd: { version: "4", id: "x" }, statBlock: { ...sampleStatBlock(), name: "" } }))],
      ["badSrd", JSON.stringify(envelope({ srd: { version: "4", id: "x" }, statBlock: { ...sampleStatBlock(), name: "" } }))],
      ["fields", JSON.stringify(envelope({ statBlock: { ...sampleStatBlock(), name: "" } }))],
    ];
    for (const [expected, input] of cases) {
      const bytes = typeof input === "string" ? encoder.encode(input) : input;
      assert.equal(code(readStatBlockFile(bytes)), expected, typeof input === "string" ? input.slice(0, 120) : `${input.byteLength} bytes`);
    }
  });

  test("bytes that are not UTF-8, a surrogate written as UTF-8 included, are notText", () => {
    for (const bytes of [[0xff], [0xc0, 0xaf], [0xe2, 0x82], [0xed, 0xa0, 0x80]]) assert.equal(code(readStatBlockFile(new Uint8Array(bytes))), "notText", bytes.join(" "));
  });

  test("a leading BOM is dropped", () => {
    const text = JSON.stringify(envelope());
    assert.equal(code(readStatBlockFile(new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode(text)]))), "ok");
  });

  test("exactly 64 KiB is read, and one byte over is tooBig", () => {
    const text = JSON.stringify(envelope());
    const full = text + " ".repeat(STAT_BLOCK_FILE_BYTES - byteLength(text));
    assert.equal(byteLength(full), 65_536);
    assert.equal(code(read(full)), "ok");
    assert.equal(code(read(`${full} `)), "tooBig");
  });

  test("a root that is not an object, or names another format, is notFile, even one with a newer version", () => {
    for (const text of ["null", "7", '"raccoon-stat-block"', "[]", JSON.stringify([envelope()]), JSON.stringify(without("format"))]) assert.equal(code(read(text)), "notFile", text.slice(0, 80));
    assert.equal(code(read(JSON.stringify({ format: "other", version: 99 }))), "notFile");
    assert.equal(code(read(JSON.stringify(envelope({ format: "Raccoon-Stat-Block" })))), "notFile");
  });

  test("a newer whole-number version is newerVersion, and any other version notFile", () => {
    for (const version of [2, 99]) assert.equal(code(read(JSON.stringify(envelope({ version })))), "newerVersion", String(version));
    for (const version of [0, -1, 1.5, "1", "2", null]) assert.equal(code(read(JSON.stringify(envelope({ version })))), "notFile", String(version));
    assert.equal(code(read(JSON.stringify(without("version")))), "notFile");
  });

  test("a version too large for a number is notFile, and a large whole one newerVersion", () => {
    // Written as literals, since JSON.stringify writes Infinity as null.
    const withVersion = (literal: string) => {
      const text = JSON.stringify(envelope()).replace('"version":1,', `"version":${literal},`);
      assert.notEqual(text, JSON.stringify(envelope()));
      return text;
    };
    assert.equal(code(read(withVersion("1e400"))), "notFile");
    assert.equal(code(read(withVersion("1e300"))), "newerVersion");
  });

  test("system absent, 7, and another game's name: notFile, notFile, otherSystem", () => {
    assert.equal(code(read(JSON.stringify(without("system")))), "notFile");
    assert.equal(code(read(JSON.stringify(envelope({ system: 7 })))), "notFile");
    assert.equal(code(read(JSON.stringify(envelope({ system: "pf2e" })))), "otherSystem");
    assert.equal(code(read(JSON.stringify(envelope({ system: "" })))), "otherSystem");
  });

  test("a newer whole-number schema version is newerSchema, and any other notFile", () => {
    assert.equal(code(read(JSON.stringify(envelope({ schemaVersion: STAT_BLOCK_SCHEMA_VERSION + 1 })))), "newerSchema");
    for (const schemaVersion of [0, 1.5, "1", null]) assert.equal(code(read(JSON.stringify(envelope({ schemaVersion })))), "notFile", String(schemaVersion));
    assert.equal(code(read(JSON.stringify(without("schemaVersion")))), "notFile");
  });

  test("statBlock absent, null, or an array is notFile", () => {
    assert.equal(code(read(JSON.stringify(without("statBlock")))), "notFile");
    assert.equal(code(read(JSON.stringify(envelope({ statBlock: null })))), "notFile");
    assert.equal(code(read(JSON.stringify(envelope({ statBlock: [sampleStatBlock()] })))), "notFile");
    assert.equal(code(read(JSON.stringify(envelope({ statBlock: "Goblin" })))), "notFile");
  });

  test("a lone surrogate in a value or in a key, anywhere, is halfCharacter", () => {
    assert.equal(code(read(JSON.stringify(envelope({ statBlock: { ...sampleStatBlock(), name: "a\ud800" } })))), "halfCharacter");
    const entry = { name: "Bite", text: "\udc00" };
    assert.equal(code(read(JSON.stringify(envelope({ statBlock: { ...sampleStatBlock(), actions: [entry] } })))), "halfCharacter");
    assert.equal(code(read(JSON.stringify(envelope({ statBlock: { ...sampleStatBlock(), ["k\ud800"]: 1 } })))), "halfCharacter");
    assert.equal(code(read(JSON.stringify(envelope({ ["\udfff"]: 1 })))), "halfCharacter");
    assert.equal(code(read(JSON.stringify(envelope({ srd: { version: "5.1", id: "\ud800" } })))), "halfCharacter");
    assert.equal(code(read(JSON.stringify(envelope({ statBlock: { ...sampleStatBlock(), name: "a😀" } })))), "ok");
  });

  test("the walk answers before the strict parse runs", (t) => {
    const parse = t.mock.method(statBlockFile, "safeParse");
    assert.equal(code(read(JSON.stringify(envelope({ statBlock: { ...sampleStatBlock(), name: "a\ud800" } })))), "halfCharacter");
    assert.equal(code(writeStatBlockFile(envelope({ statBlock: { ...sampleStatBlock(), name: "a\ud800" } }) as StatBlockFile)), "halfCharacter");
    assert.equal(parse.mock.callCount(), 0);
    assert.equal(code(read(JSON.stringify(envelope()))), "ok");
    assert.equal(parse.mock.callCount(), 1, "the spy sees the reader's parse");
  });

  test("an own __proto__ key, at the top and inside statBlock, is unknownKey and never assigned", () => {
    const text = JSON.stringify(envelope());
    const top = text.replace('{"format"', '{"__proto__":{"polluted":true},"format"');
    const inside = text.replace('"statBlock":{', '"statBlock":{"__proto__":{"polluted":true},');
    for (const t of [top, inside]) {
      assert.notEqual(t, text);
      const result = read(t);
      assert.equal(code(result), "unknownKey");
      assert.deepEqual(!result.ok && result.issues?.flatMap((issue) => (issue.code === "unrecognized_keys" ? issue.keys : [])), ["__proto__"]);
    }
    assert.equal((Object.prototype as Record<string, unknown>).polluted, undefined);
  });

  test("defaultImage in statBlock is unknownKey, since a file holds no image", () => {
    const image = { icon: "lorc/goblin-head", color: "#336699" };
    assert.equal(code(read(JSON.stringify(envelope({ statBlock: { ...sampleStatBlock(), defaultImage: image } })))), "unknownKey");
  });

  test("an unknown key at any level is unknownKey", () => {
    const block = sampleStatBlock();
    assert.equal(code(read(JSON.stringify(envelope({ extra: 1 })))), "unknownKey");
    assert.equal(code(read(JSON.stringify(envelope({ statBlock: { ...block, extra: 1 } })))), "unknownKey");
    assert.equal(code(read(JSON.stringify(envelope({ statBlock: { ...block, hp: { ...block.hp, extra: 1 } } })))), "unknownKey");
    assert.equal(code(read(JSON.stringify(envelope({ statBlock: { ...block, traits: [{ name: "a", text: "b", extra: 1 }] } })))), "unknownKey");
    assert.equal(code(read(JSON.stringify(envelope({ srd: { version: "5.1", id: "goblin", extra: 1 } })))), "unknownKey");
  });

  test("a bad SRD mark is badSrd", () => {
    for (const srd of [{ version: "5.0", id: "goblin" }, { version: "5.1", id: "Goblin" }, { version: "5.1", id: "" }, { version: "5.1", id: "a".repeat(81) }, { version: "5.1", id: "a--b" }, { version: "5.1" }, "5.1", null]) {
      const result = read(JSON.stringify(envelope({ srd })));
      assert.equal(code(result), "badSrd", JSON.stringify(srd));
      assert.ok(!result.ok && result.issues?.every((issue) => issue.path[0] === "srd"));
    }
    assert.equal(code(read(JSON.stringify(envelope({ srd: { version: "5.1", id: "a".repeat(80) } })))), "ok");
  });

  test("a field's issue carries the value it refused, so a missing name and a name of the wrong kind differ", () => {
    const block: Record<string, unknown> = sampleStatBlock();
    delete block.name;
    const missing = read(JSON.stringify(envelope({ statBlock: block })));
    const wrong = read(JSON.stringify(envelope({ statBlock: { ...sampleStatBlock(), name: 7 } })));
    assert.equal(code(missing), "fields");
    assert.equal(code(wrong), "fields");
    const [lost] = !missing.ok ? missing.issues ?? [] : [];
    const [bad] = !wrong.ok ? wrong.issues ?? [] : [];
    assert.deepEqual(lost?.path, ["statBlock", "name"]);
    assert.deepEqual(bad?.path, ["statBlock", "name"]);
    assert.ok(lost && "input" in lost && lost.input === undefined, "a missing value is reported as undefined");
    assert.equal(bad?.input, 7);
  });

  test("a root of 32,768 nested empty arrays, exactly the cap, is notFile, and the walk never runs", () => {
    const text = "[".repeat(32_768) + "]".repeat(32_768);
    assert.equal(byteLength(text), 65_536);
    assert.equal(code(read(text)), "notFile");
  });

  test("the walk reaches a half character under the deepest nesting a file within the cap can hold", (t) => {
    const base = JSON.stringify(envelope());
    const e = byteLength(base);
    // 13 bytes: `,"x":` and the escaped surrogate with its quotes.
    const d = Math.floor((65_536 - e - 13) / 2);
    const text = `${base.slice(0, -1)},"x":${"[".repeat(d)}"\\ud800"${"]".repeat(d)}}`;
    t.diagnostic(`E = ${e} bytes, D = ${d} levels, ${byteLength(text)} bytes in all`);
    assert.ok(byteLength(text) === 65_535 || byteLength(text) === 65_536, String(byteLength(text)));
    assert.ok(d >= 32_000, `D is ${d}`);
    assert.equal(code(read(text)), "halfCharacter");
  });

  test("the same depth with whole text under it passes the walk and is unknownKey", (t) => {
    const base = JSON.stringify(envelope());
    const e = byteLength(base);
    // 8 bytes: `,"x":` and `"a"`.
    const d = Math.floor((65_536 - e - 8) / 2);
    const text = `${base.slice(0, -1)},"x":${"[".repeat(d)}"a"${"]".repeat(d)}}`;
    t.diagnostic(`E = ${e} bytes, D = ${d} levels, ${byteLength(text)} bytes in all`);
    assert.ok(byteLength(text) === 65_535 || byteLength(text) === 65_536, String(byteLength(text)));
    assert.ok(d >= 32_000, `D is ${d}`);
    assert.equal(code(read(text)), "unknownKey");
  });
});

/** The sample block with as many entries and characters as it takes for its file to be exactly `target` bytes. */
function blockWriting(target: number): ReturnType<typeof sampleStatBlock> {
  const block = sampleStatBlock();
  block.traits = [];
  const size = () => byteLength(pretty(envelope({ statBlock: block })));
  const room = () => block.traits.reduce((sum, entry) => sum + 4_000 - entry.text.length, 0);
  while (size() + room() < target) block.traits.push({ name: "Trait", text: "" });
  for (const entry of block.traits) entry.text += "a".repeat(Math.max(0, Math.min(target - size(), 4_000 - entry.text.length)));
  assert.equal(size(), target);
  return block;
}

describe("writing a file", () => {
  test("is the pinned text: two spaces, a newline at the end, keys in a fixed order", () => {
    const result = writeStatBlockFile(envelope() as StatBlockFile);
    assert.equal(result.ok, true);
    assert.equal(result.ok && result.text, pretty(envelope()));
    assert.ok(result.ok && result.text.startsWith('{\n  "format": "raccoon-stat-block",\n  "version": 1,\n  "system": "dnd5e",\n  "schemaVersion": 1,\n  "statBlock": {\n    "name": "Hedge Raccoon",\n'));
    assert.ok(result.ok && result.text.endsWith("\n  }\n}\n"));
  });

  test("keeps that order whatever order its input's keys are in, with the SRD mark last", () => {
    const srd = { id: "goblin-warrior", version: "5.2.1" };
    const shuffled = (file: Record<string, unknown>) => Object.fromEntries(Object.entries(file).reverse());
    const input = shuffled({ ...envelope({ srd }), statBlock: shuffled(sampleStatBlock()) });
    const result = writeStatBlockFile(input as StatBlockFile);
    assert.equal(result.ok && result.text, pretty({ ...envelope(), srd: { version: "5.2.1", id: "goblin-warrior" } }));
  });

  test("reads back as what it wrote", () => {
    const file = envelope({ srd: { version: "5.1", id: "goblin" } }) as StatBlockFile;
    const written = writeStatBlockFile(file);
    assert.ok(written.ok);
    const back = read(written.text);
    assert.ok(back.ok);
    assert.deepEqual(back.file, statBlockFile.parse(file));
  });

  test("an invalid file is invalid, with the issues", () => {
    for (const file of [envelope({ statBlock: { ...sampleStatBlock(), name: "" } }), envelope({ version: 2 }), envelope({ extra: 1 }), envelope({ srd: { version: "4", id: "x" } })]) {
      const result = writeStatBlockFile(file as StatBlockFile);
      assert.equal(code(result), "invalid");
      assert.ok(!result.ok && (result.issues?.length ?? 0) > 0);
    }
    const image = { icon: "lorc/goblin-head", color: "#336699" };
    assert.equal(code(writeStatBlockFile(envelope({ statBlock: { ...sampleStatBlock(), defaultImage: image } }) as StatBlockFile)), "invalid");
    const wrong = writeStatBlockFile(envelope({ statBlock: { ...sampleStatBlock(), name: 7 } }) as StatBlockFile);
    assert.equal(!wrong.ok && wrong.issues?.[0]?.input, 7);
  });

  test("a lone surrogate in the name, an entry's text or a key is halfCharacter, never invalid", () => {
    const entry = { name: "Bite", text: "a\udc00" };
    for (const statBlock of [{ ...sampleStatBlock(), name: "a\ud800" }, { ...sampleStatBlock(), actions: [entry] }, { ...sampleStatBlock(), ["\ud800"]: 1 }]) {
      assert.equal(code(writeStatBlockFile(envelope({ statBlock }) as StatBlockFile)), "halfCharacter");
    }
  });

  test("exactly 64 KiB is written, and one byte more is tooBig", () => {
    const full = writeStatBlockFile(envelope({ statBlock: blockWriting(65_536) }) as StatBlockFile);
    assert.equal(full.ok && byteLength(full.text), 65_536);
    assert.equal(code(writeStatBlockFile(envelope({ statBlock: blockWriting(65_537) }) as StatBlockFile)), "tooBig");
  });

  test("the cap counts UTF-8 bytes, not UTF-16 units", () => {
    const block = sampleStatBlock();
    block.traits = Array.from({ length: 22 }, () => ({ name: "Trait", text: "€".repeat(1_000) }));
    const text = pretty(envelope({ statBlock: block }));
    assert.ok(text.length < STAT_BLOCK_FILE_BYTES && byteLength(text) > STAT_BLOCK_FILE_BYTES, `${text.length} units, ${byteLength(text)} bytes`);
    assert.equal(code(writeStatBlockFile(envelope({ statBlock: block }) as StatBlockFile)), "tooBig");
  });

  test("never throws, even for a value no JSON could hold", () => {
    const cycle: Record<string, unknown> = envelope();
    cycle.self = cycle;
    const looped = writeStatBlockFile(cycle as StatBlockFile);
    assert.equal(code(looped), "invalid");
    // The walk visits the cycle once and the parse names the key, rather than a walk that never ends.
    assert.deepEqual(!looped.ok && looped.issues?.map((issue) => issue.code === "unrecognized_keys" && issue.keys), [["self"]]);
    const trap = { ...envelope(), get statBlock(): never { throw new Error("no") } };
    assert.equal(code(writeStatBlockFile(trap as unknown as StatBlockFile)), "invalid");
  });
});
