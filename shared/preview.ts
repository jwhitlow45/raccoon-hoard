/*
 * **Preview as** (docs/design/m4-audiences.md, section 5.4): the header a
 * DM's tab puts on its reads of page content while it previews a Player
 * or the party. Only the client's read helpers send it, and the server
 * answers it on the routes that read page content alone, with `400
 * previewing` anywhere else (OPUS-13).
 */

/** The header's name, as Node and the Fetch API both read it, in lower case. */
export const PREVIEW_HEADER = "x-hoard-preview";

/** The header's value for what a Viewer reads, the party's pages. Any other value names a Player by account ID. */
export const PREVIEW_PARTY = "party";
