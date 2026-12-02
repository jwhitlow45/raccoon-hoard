import { ApiError } from "./api.ts";
import type { SaveOutcome } from "./autosave.ts";

/**
 * What a failed body save means for autosave (docs/design/m3-pages.md,
 * section 5.5). No answer, a network error, a `5xx` (`507 storage_full`
 * among them), an answer that is not JSON and a `429` are temporary, and
 * the save goes again. `409 page_changed` is a conflict. A session that
 * ended elsewhere signs this device out. Any other `4xx` is a refusal,
 * which autosave never sends again on its own.
 */
export function saveFailure(err: unknown): SaveOutcome {
  if (!(err instanceof ApiError)) return { kind: "temporary", why: "server", retryAfter: null };
  if (err.code === "network" || err.status === 0) return { kind: "temporary", why: "network", retryAfter: null };
  if (err.status === 507 || err.code === "storage_full") return { kind: "temporary", why: "storage", retryAfter: err.retryAfter };
  if (err.status >= 500) return { kind: "temporary", why: "server", retryAfter: err.retryAfter };
  if (err.status === 429) return { kind: "temporary", why: "busy", retryAfter: err.retryAfter };
  if (err.code === "page_changed") {
    const rev = err.detail.bodyRev;
    if (typeof rev === "number" && Number.isSafeInteger(rev) && rev >= 0) return { kind: "conflict", bodyRev: rev };
  }
  if (err.code === "no_session") return { kind: "signed_out" };
  return { kind: "refused", code: err.code ?? `status_${err.status}`, detail: err.detail };
}
