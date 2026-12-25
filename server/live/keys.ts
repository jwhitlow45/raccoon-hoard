/**
 * The one spelling of an ID that keys the live maps: lower case, as the
 * socket's route and every route's edge write it (`actorOf()` and
 * `pageIdOf()` in server/http/pagePaths.ts). Postgres and the policies read
 * a UUID in any case, so an ID in capitals would reach the same rows under
 * another key: another executor beside the campaign's own, and a recheck
 * that finds no socket. Any other spelling here is the bug of a route that
 * forgot its edge, and fails loudly.
 */
export function liveKey(id: string): string {
  if (id !== id.toLowerCase()) throw new Error("a live key spelled other than in lower case");
  return id;
}
