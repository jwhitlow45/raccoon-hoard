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
  /** After `4005`, while this device still has changes to send. */
  updating: "Hoard was updated. Your changes are being saved, then this page reloads.",
  /** After `4005`, while a form holds text that is kept nowhere, as New page's name before it is sent. */
  typing: "Hoard was updated. Send or clear what you're typing, then this page reloads.",
  /** After `4005`, for changes that can be neither saved nor kept on this device, with **Reload**. */
  lost: (titles: readonly string[]) => `Hoard was updated, but your last changes to ${titles.map((t) => `"${t}"`).join(", ")} can't be saved or kept on this device. Copy your text, then reload.`,
  /** After a second `4005` that a reload did not cure, or in a tab that can keep no mark of the first, with **Reload**. */
  again: "Hoard was updated. Reload this page to keep going.",
} as const;
