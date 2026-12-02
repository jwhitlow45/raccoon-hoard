/**
 * A stat block file (`<name>.statblock.json`): one stat block in an envelope
 * that names its format, its version, its game and the version of the
 * block's shape, so a program can hand a block to another that reads the
 * same format. The reader and the writer never throw. They answer codes,
 * and each app gives the codes its own words.
 *
 * A file is untrusted. The reader checks its size before it decodes, decodes
 * strict UTF-8 (a leading BOM is dropped), and only then parses JSON. Every
 * object in it is strict, so an own `__proto__` key from JSON.parse is an
 * unknown key, never assigned. Text that holds half of a surrogate pair
 * alone is refused with a code of its own, by a walk with an explicit stack,
 * so the deepest nesting a file within the cap can hold cannot overflow the
 * call stack.
 */

import { z } from "zod";
import { whole } from "../text.ts";
import { STAT_BLOCK_SCHEMA_VERSION, statBlockFields } from "./statBlock.ts";

export const STAT_BLOCK_FILE_FORMAT = "raccoon-stat-block";
export const STAT_BLOCK_FILE_VERSION = 1;
/** The format's cap on a file, for the writer and every reader. Each app's stored budgets stay its own. */
export const STAT_BLOCK_FILE_BYTES = 64 * 1024;
/** The end of the name the writer's caller gives a file. The reader never looks at a file's name. */
export const STAT_BLOCK_FILE_SUFFIX = ".statblock.json";

/** A file's block holds no image: an image is an asset of the program that wrote it, so a file with one is refused as an unknown key. */
const { defaultImage: _, ...fileFields } = statBlockFields;

/**
 * Which SRD monster a block came from, if any. Two SRDs share many monster
 * names, so the version tells them apart. The id is RaccoonVTT's stored SRD
 * id rule.
 */
const srdMark = z.strictObject({ version: z.enum(["5.1", "5.2.1"]), id: z.string().min(1).max(80).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/) });

export const statBlockFile = z.strictObject({
  format: z.literal(STAT_BLOCK_FILE_FORMAT),
  version: z.literal(STAT_BLOCK_FILE_VERSION),
  system: z.literal("dnd5e"),
  schemaVersion: z.literal(STAT_BLOCK_SCHEMA_VERSION),
  statBlock: z.strictObject(fileFields),
  srd: srdMark.optional(),
});

export type StatBlockFile = z.output<typeof statBlockFile>;

/** Why a file was not read, in the order the reader checks. */
export type StatBlockFileProblem =
  | "empty"
  | "tooBig"
  | "notText"
  | "notJson"
  | "notFile"
  | "newerVersion"
  | "otherSystem"
  | "newerSchema"
  | "halfCharacter"
  | "unknownKey"
  | "badSrd"
  | "fields";

/** `issues` come with `unknownKey`, `badSrd` and `fields`, each holding the value it refused. */
export type StatBlockFileRead = { ok: true; file: StatBlockFile } | { ok: false; problem: StatBlockFileProblem; issues?: z.core.$ZodIssue[] };

/** `issues` come with `invalid` when the parse refused the file, each holding the value it refused. */
export type StatBlockFileWrite = { ok: true; text: string } | { ok: false; problem: "invalid" | "halfCharacter" | "tooBig"; issues?: z.core.$ZodIssue[] };

type Plain = Record<string, unknown>;

function isPlain(value: unknown): value is Plain {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A key the object holds itself, never an inherited one, so a polluted Object.prototype cannot fill in a key a file lacks. */
function own(object: Plain, key: string): unknown {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

/**
 * Whether any string in `value`, an object's keys included, holds half of a
 * surrogate pair alone. The text rules refuse these too, but with the field
 * words, and a file gets words of its own for them. A stack, not recursion,
 * since a file within the cap can nest some 32,000 levels deep. Each object
 * is visited once, so a writer's caller that passes a cycle still gets an
 * answer.
 */
function holdsHalfCharacter(value: unknown): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === "string") {
      if (!whole(v)) return true;
    } else if (v !== null && typeof v === "object") {
      if (seen.has(v)) continue;
      seen.add(v);
      if (Array.isArray(v)) {
        for (const item of v) stack.push(item);
      } else {
        for (const [key, item] of Object.entries(v)) {
          if (!whole(key)) return true;
          stack.push(item);
        }
      }
    }
  }
  return false;
}

/** Whether zod gave `issue` for a key a strict object does not have. */
const isUnknownKey = (issue: z.core.$ZodIssue) => issue.code === "unrecognized_keys";

/**
 * Reads a stat block file's bytes. Each step answers before the next runs,
 * so a file with several faults gets the first one's code: the size, the
 * text, the JSON, the envelope (format, version, system, schema version, a
 * block), half characters, unknown keys, the SRD mark, then the block's fields.
 */
export function readStatBlockFile(bytes: Uint8Array): StatBlockFileRead {
  if (bytes.byteLength === 0) return { ok: false, problem: "empty" };
  if (bytes.byteLength > STAT_BLOCK_FILE_BYTES) return { ok: false, problem: "tooBig" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, problem: "notText" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Any error at all, a RangeError from deep nesting included, is a file that is not JSON this reader can take.
    return { ok: false, problem: "notJson" };
  }
  if (!isPlain(value) || own(value, "format") !== STAT_BLOCK_FILE_FORMAT) return { ok: false, problem: "notFile" };
  const version = own(value, "version");
  if (version !== STAT_BLOCK_FILE_VERSION) return { ok: false, problem: Number.isInteger(version) && (version as number) > STAT_BLOCK_FILE_VERSION ? "newerVersion" : "notFile" };
  const system = own(value, "system");
  if (system !== "dnd5e") return { ok: false, problem: typeof system === "string" ? "otherSystem" : "notFile" };
  const schemaVersion = own(value, "schemaVersion");
  if (schemaVersion !== STAT_BLOCK_SCHEMA_VERSION) {
    return { ok: false, problem: Number.isInteger(schemaVersion) && (schemaVersion as number) > STAT_BLOCK_SCHEMA_VERSION ? "newerSchema" : "notFile" };
  }
  if (!isPlain(own(value, "statBlock"))) return { ok: false, problem: "notFile" };
  if (holdsHalfCharacter(value)) return { ok: false, problem: "halfCharacter" };
  // The input rides on each issue, so an app can tell a missing value from one of the wrong kind.
  const parsed = statBlockFile.safeParse(value, { reportInput: true });
  if (parsed.success) return { ok: true, file: parsed.data };
  const issues = parsed.error.issues;
  const unknown = issues.filter(isUnknownKey);
  if (unknown.length > 0) return { ok: false, problem: "unknownKey", issues: unknown };
  const srd = issues.filter((issue) => issue.path[0] === "srd");
  if (srd.length > 0) return { ok: false, problem: "badSrd", issues: srd };
  return { ok: false, problem: "fields", issues };
}

/**
 * Writes a stat block file's text: `JSON.stringify` with two spaces and a
 * newline at the end, the envelope's keys in the order statBlockFile names
 * them and the block's in statBlockFields' order, so one block always
 * writes the same bytes.
 * The half-character walk runs before the parse, since the text rules refuse
 * the same text and would answer `invalid` for it. The size is UTF-8 bytes,
 * as a reader measures it.
 */
export function writeStatBlockFile(file: StatBlockFile): StatBlockFileWrite {
  try {
    if (holdsHalfCharacter(file)) return { ok: false, problem: "halfCharacter" };
    const parsed = statBlockFile.safeParse(file, { reportInput: true });
    if (!parsed.success) return { ok: false, problem: "invalid", issues: parsed.error.issues };
    // zod builds its output in the schema's key order, whatever the input's order. Only schema version 1 exists, so it is the lowest
    // that holds any block. The change that raises it keeps version 1's file schema here, so a block that still parses under it is written as 1.
    const text = `${JSON.stringify(parsed.data, null, 2)}\n`;
    if (new TextEncoder().encode(text).byteLength > STAT_BLOCK_FILE_BYTES) return { ok: false, problem: "tooBig" };
    return { ok: true, text };
  } catch {
    // A caller's value can be anything at run time, such as an object whose getter throws. It is not a block this writer can take.
    return { ok: false, problem: "invalid" };
  }
}
