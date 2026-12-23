import { PageChangedAnswer } from "#shared/editor/save.ts";
import { ApiError } from "./api.ts";
import type { SaveOutcome } from "./autosave.ts";

/**
 * What a failed body save means for autosave (docs/design/m3-pages.md,
 * section 5.5). No answer, a network error, a `5xx` (`507 storage_full`
 * among them), an answer that is not JSON and a `429` are temporary, and
 * the save goes again. `409 page_changed` is a conflict, with the
 * revision the page has now and the IDs of the secrets stored at it
 * (docs/design/m4-audiences.md, section 5.9). One without them is no
 * answer the editor can build on, so it counts as a refusal. A session
 * that ended elsewhere signs this device out. Any other `4xx` is a
 * refusal, which autosave never sends again on its own.
 */
export function saveFailure(err: unknown): SaveOutcome {
  if (!(err instanceof ApiError)) return { kind: "temporary", why: "server", retryAfter: null };
  if (err.code === "network" || err.status === 0) return { kind: "temporary", why: "network", retryAfter: null };
  if (err.status === 507 || err.code === "storage_full") return { kind: "temporary", why: "storage", retryAfter: err.retryAfter };
  if (err.status >= 500) return { kind: "temporary", why: "server", retryAfter: err.retryAfter };
  if (err.status === 429) return { kind: "temporary", why: "busy", retryAfter: err.retryAfter };
  if (err.code === "page_changed") {
    const changed = PageChangedAnswer.safeParse(err.detail);
    if (changed.success && Number.isSafeInteger(changed.data.bodyRev)) return { kind: "conflict", bodyRev: changed.data.bodyRev, secrets: changed.data.secrets };
  }
  if (err.code === "no_session") return { kind: "signed_out" };
  return { kind: "refused", code: err.code ?? `status_${err.status}`, detail: err.detail };
}

/**
 * The refusals that prove a save was not stored, though a try of it whose
 * answer was lost may have gone first (docs/design/m4-audiences.md,
 * section 5.9). Each is decided from the request alone, which that try met
 * too, or after the save route read the page's revision as the save's base
 * under the page's lock, past its applied check, and a revision only rises
 * (server/pages/body.ts, `saveBody()`): the state's bounds, a link or an
 * image refused, the page's bytes, and the campaign's secrets at their cap.
 * Every code of `EDIT_FIXES` is one of these. A refusal of the write right, the
 * archive, the trash, the session or anything else the route meets before
 * that read can follow a try that was stored, so it proves nothing.
 */
export const NOT_STORED: ReadonlySet<string> = new Set(["page_too_big", "page_space", "secret_limit", "invalid_body", "bad_request", "link_refused", "image_refused"]);

/** Whether a save's outcome leaves open whether an earlier try of it was stored: a refusal outside `NOT_STORED`. */
export function provesNothing(outcome: SaveOutcome): boolean {
  return outcome.kind === "refused" && !NOT_STORED.has(outcome.code);
}
