import type { Account, InviteSignUpInput, ServerConfig, SessionInfo, SignInInput } from "#shared/accounts.ts";
import { isApiErrorCode, type ApiErrorCode } from "#shared/apiErrors.ts";

/**
 * Typed calls to the HTTP routes of docs/design/m1-accounts.md, section 3.
 *
 * Every call is a same-origin fetch with the session cookie. The cookie is
 * SameSite=Strict and every route that changes anything requires
 * same-origin and JSON (section 3), so `mode` and `credentials` are pinned
 * to same-origin and a body always says `application/json`.
 *
 * The shape of raccoon-vtt's client/lib/api.ts at commit d2768be0258d:
 * `ApiError`, `toApiError` and `request`, cut down to JSON bodies.
 */

/** A code from the server's list, or "network" when no answer arrived. */
export type ApiErrorCodeOrNetwork = ApiErrorCode | "network";

export class ApiError extends Error {
  readonly status: number;
  /** The server's code when it sent one from its list, "network" when nothing arrived, else undefined. */
  readonly code: ApiErrorCodeOrNetwork | undefined;
  /** From a Retry-After header, in seconds. */
  readonly retryAfter: number | null;
  /** The answer's other fields, such as `field` on `invalid_body` and `reason` on `password_rejected`. */
  readonly detail: Readonly<Record<string, unknown>>;

  constructor(status: number, code: ApiErrorCodeOrNetwork | undefined, retryAfter: number | null, detail: Readonly<Record<string, unknown>> = {}) {
    super(code ?? `status ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.detail = detail;
  }
}

/** Seconds, or an HTTP date, per RFC 9110. Null when absent or unreadable. */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | null {
  if (value === null) return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - now) / 1000));
}

async function toApiError(res: Response): Promise<ApiError> {
  let code: ApiErrorCode | undefined;
  let detail: Record<string, unknown> = {};
  try {
    const body: unknown = await res.json();
    if (body && typeof body === "object") {
      detail = body as Record<string, unknown>;
      if (isApiErrorCode(detail.error)) code = detail.error;
    }
  } catch {
    // No JSON body. The status says enough.
  }
  return new ApiError(res.status, code, parseRetryAfter(res.headers.get("retry-after")), detail);
}

async function request<T>(method: string, path: string, json?: unknown): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (json !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json), mode: "same-origin", credentials: "same-origin" });
  } catch {
    throw new ApiError(0, "network", null);
  }
  if (!res.ok) throw await toApiError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export function getConfig(): Promise<ServerConfig> {
  return request("GET", "/api/config");
}

/** The signed-in account, or null when this device is signed out. */
export async function getAccount(): Promise<Account | null> {
  try {
    return (await request<{ account: Account }>("GET", "/api/account")).account;
  } catch (err) {
    if (err instanceof ApiError && err.code === "no_session") return null;
    throw err;
  }
}

export async function signIn(body: SignInInput): Promise<Account> {
  return (await request<{ account: Account }>("POST", "/api/sign-in", body)).account;
}

export function signOut(): Promise<void> {
  return request("DELETE", "/api/session");
}

/** Whether a sign-up invite still works, without spending it. */
export async function inviteWorks(invite: string): Promise<boolean> {
  try {
    await request("POST", "/api/sign-up-invites/check", { invite });
    return true;
  } catch (err) {
    if (err instanceof ApiError && err.code === "invite_gone") return false;
    throw err;
  }
}

export async function signUpWithInvite(body: InviteSignUpInput): Promise<Account> {
  return (await request<{ account: Account }>("POST", "/api/sign-up/invite", body)).account;
}

export async function changeName(displayName: string): Promise<Account> {
  return (await request<{ account: Account }>("POST", "/api/account/name", { displayName })).account;
}

/** A new password. This device gets a new session token with it, and every other device is signed out. */
export async function changePassword(password: string, newPassword: string): Promise<Account> {
  return (await request<{ account: Account }>("POST", "/api/account/password", { password, newPassword })).account;
}

export function deleteAccount(password: string): Promise<void> {
  return request("DELETE", "/api/account", { password });
}

export async function getSessions(): Promise<SessionInfo[]> {
  return (await request<{ sessions: SessionInfo[] }>("GET", "/api/sessions")).sessions;
}

/** Signs out one of this account's other devices. */
export function endSession(id: string): Promise<void> {
  return request("DELETE", `/api/sessions/${encodeURIComponent(id)}`);
}

export function signOutOthers(): Promise<void> {
  return request("POST", "/api/sessions/sign-out-others", {});
}
