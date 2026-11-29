/**
 * Every code the HTTP API answers in `{error: code}`. The server's error
 * handlers take their code from this list, so a client that checks for a
 * code the server never sends fails the typecheck instead of quietly never
 * matching. Each milestone adds the codes its routes answer.
 */
export const API_ERROR_CODES = ["bad_request", "cross_origin", "internal", "invalid_body", "no_session", "not_found", "password_rejected", "rate_limited"] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];
