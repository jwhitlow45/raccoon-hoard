import { textFieldProblem } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { pageRefusal, textProblemWords } from "./pageWords.ts";
import { REVEAL_WORDS } from "./revealWords.ts";
import { valueWords } from "./valueWords.ts";

/**
 * A refused write of a value only some read, in words: a server too busy
 * to save it, another hide in the campaign among the causes
 * (WAITING-OPUS-7), one that the page moved on under, a removal the
 * free-disk floor stopped, a text the server refused, in the words the
 * page-wide field's own check gives it with the field's limit, and the
 * page's own words for the rest, milestone 3's for too many in an hour
 * among them. `value` is what the write was to store.
 */
export function valueRefusal(err: unknown, value: unknown): string {
  if (err instanceof ApiError && err.code === "busy") return valueWords.hideBusy;
  if (err instanceof ApiError && err.code === "audience_changed") return REVEAL_WORDS.staleValue;
  if (err instanceof ApiError && err.code === "storage_full" && value === null) return valueWords.notRemovedShortOfSpace;
  // A value's field checks its text first, so this is for what the server counts another way.
  if (err instanceof ApiError && err.code === "invalid_body" && String(err.detail.field).startsWith("trueValues.") && typeof value === "string") {
    const problem = textFieldProblem(value);
    if (problem === "long" || problem === "characters") return textProblemWords(problem);
  }
  return pageRefusal(err, { change: true });
}
