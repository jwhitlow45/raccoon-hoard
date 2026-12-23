/**
 * The live connection's words (docs/design/m5-coediting.md, Appendix C).
 */
export const LIVE_WORDS = {
  /** The banner for someone who may change the campaign's pages, after 3 seconds without a connection. */
  lostWriter: "Reconnecting… Your changes are kept on this device and sent when the connection is back.",
  /** The banner for someone who only reads. */
  lostReader: "Reconnecting… This page may be behind until the connection is back.",
  /** In place of either, once the server said the session's or the account's cap refuses the tab's sockets. */
  tooManyTabs: "Hoard is open in too many tabs. Close one, and this page will keep up with changes again.",
  /** In place of either, once the server said the address's or the server's cap refuses them. */
  tooManyPeople: "Too many people are connected right now. This page will keep up with changes again when there's room.",
  /** After `4003`: the server stopped the socket for a message it could not take. */
  stopped: "Live editing stopped on this page. Reload to keep going.",
  /** After `4005`, with **Reload**. Nothing else on the page changes, and saves go on over HTTP. */
  updated: "Hoard was updated. Reload to see new changes.",
  /** After either, while the tab previews, since a reload ends the preview. */
  previewEnds: "This ends the preview.",
  /** After the banner's words while a press of **Reload** runs. */
  reloading: "Reloading…",
  /** After the banner's words once **Reload** was pressed while the index gave no answer a reload could go on from, so the page stays. */
  unreachable: "Can't reach Hoard right now. Try again in a moment.",
  /** **Reload** pressed while something on the page may not be saved yet, with **Keep editing** and **Reload**. */
  unsaved: "Some changes on this page may not be saved yet. Reload anyway?",
  /** Before the question's other words while Members or Day one shows an invite's link or code, which the server keeps only as hashes. */
  inviteShown: "The invite on this page can't be shown again after a reload. Copy it first.",
  /** The question's end when only such a sentence asks it. */
  reloadAnyway: "Reload anyway?",
} as const;
