// From raccoon-vtt 0a4ede20ec70 shared/storable.ts and shared/protocol.ts. Paths in its comments are RaccoonVTT's.

import { z } from "zod";

/** Half of a surrogate pair alone: a high half with no low half after it, or a low half with no high half before it. */
export const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** The words for text that holds half a character. A person meets them only from a page that missed wellFormed. */
export const BROKEN_CHARACTER = "the text holds a broken character, such as half an emoji. Type it again";

/** Whether `text` holds no half of a surrogate pair alone. */
export function whole(text: string): boolean {
  return !LONE_SURROGATE.test(text);
}

/** Whether jsonb can store `text`: whole, with no U+0000. */
export function storable(text: string): boolean {
  return !text.includes("\u0000") && whole(text);
}

export const MAX_NAME = 80;
export const MAX_NOTES = 4_000;

/**
 * Text rules. Single-line text refuses control characters and line or
 * paragraph separators: a room name reaches the admin CLI's terminal, where
 * an escape sequence would run, and a log line must stay one line. Names
 * also refuse bidi controls, which could make one roster name pass for
 * another, and need at least one character. Notes, chat and drawing text keep
 * tabs and line breaks and refuse every other control character. Every
 * text rule also refuses half of a surrogate pair alone, which jsonb cannot
 * store (shared/storable.ts), so the room's commits keep working.
 */
export const SINGLE_LINE = /^[^\p{Cc}\u2028\u2029]*$/u;
export const NAME_CHARS = /^[^\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]*$/u;
export const MULTI_LINE = /^[^\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]*$/u;

export const wholeText = { message: BROKEN_CHARACTER };
export const line = (max: number) => z.string().max(max).regex(SINGLE_LINE, "control characters are not allowed").refine(whole, wholeText);

export const name = z.string().min(1).max(MAX_NAME).regex(NAME_CHARS, "names cannot hold control or text direction characters").refine(whole, wholeText);
export const notes = z.string().max(MAX_NOTES).regex(MULTI_LINE, "control characters are not allowed").refine(whole, wholeText);
