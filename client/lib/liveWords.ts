/**
 * The live connection's words (docs/design/m5-coediting.md, Appendix C).
 */
export const LIVE_WORDS = {
  /** The banner for someone who may change the campaign's pages, after 3 seconds without a connection. */
  lostWriter: "Reconnecting… Your changes are kept on this device and sent when the connection is back.",
  /** The banner for someone who only reads. */
  lostReader: "Reconnecting… This page may be behind until the connection is back.",
  /** After `4003`: the server stopped the socket for a message it could not take. */
  stopped: "Live editing stopped on this page. Reload to keep going.",
  /** After `4005`, while this device still has changes to send. */
  updating: "Hoard was updated. Your changes are being saved, then this page reloads.",
} as const;
