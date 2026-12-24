/**
 * What Reset password hands Sign in (D-261129-24): the address to fill in
 * and the words to show, "Password saved. ...". It stays in memory, so no
 * address reaches the address bar or the history, and a reload of Sign in
 * shows the plain page.
 */
/** `line` is the line of the Account page that `notice` sends them to, which stands open there after the sign-in. */
export type SignInHint = { email: string; notice: string; line?: string };

let hint: SignInHint | null = null;

export function leaveSignInHint(next: SignInHint): void {
  hint = next;
}

/** The hint, if one waits. Reading it twice gives the same, so a component may read it in its first render. */
export function signInHint(): SignInHint | null {
  return hint;
}

export function clearSignInHint(): void {
  hint = null;
}
