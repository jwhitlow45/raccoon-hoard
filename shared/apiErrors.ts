/**
 * Every code the HTTP API answers in `{error: code}`. The server's error
 * handlers take their code from this list, so a client that checks for a
 * code the server never sends fails the typecheck instead of quietly never
 * matching. Each milestone adds the codes its routes answer.
 */
export const API_ERROR_CODES = ["alias_changed", "audience_changed", "bad_image", "bad_request", "bad_url", "busy", "campaign_archived", "campaign_full", "campaign_limit", "cannot_remove_self", "cross_origin", "dm_only", "email_taken", "email_unconfirmed", "fetch_failed", "fetch_off", "image_refused", "image_space", "image_too_big", "internal", "invalid_body", "invalid_hand_to", "invite_gone", "last_dm", "link_gone", "link_refused", "name_mismatch", "names_changed", "no_code", "no_session", "not_a_player", "not_found", "not_in_trash", "only_dm", "page_changed", "page_in_trash", "page_limit", "page_space", "page_too_big", "password_login_off", "password_rejected", "previewing", "rate_limited", "read_only", "readers_changed", "secret_limit", "session_changed", "signup_closed", "sso_cancelled", "sso_confirm_needed", "sso_email_taken", "sso_expired", "sso_failed", "sso_linked", "sso_no_email", "sso_not_fresh", "sso_not_linked", "sso_only_way_in", "sso_taken", "sso_unavailable", "sso_use_password", "sso_wrong_person", "storage_full", "title_changed", "too_large", "too_many_invites", "too_many_sockets", "too_slow", "turnstile_failed", "turnstile_required", "turnstile_unavailable", "unsupported_avif", "unsupported_type", "unsupported_webp", "upload_aborted", "wrong_password", "wrong_sign_in"] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

const KNOWN: ReadonlySet<string> = new Set(API_ERROR_CODES);

/** Whether a value is a code from the list, as the client reads an answer's `error`. */
export function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === "string" && KNOWN.has(value);
}
