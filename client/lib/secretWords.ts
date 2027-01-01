import { DOCUMENT_MAX_BYTES, SECRET_MAX_BYTES, SECRETS_MAX } from "#shared/editor/check.ts";
import type { PageAudience, PageSecret } from "#shared/pages.ts";
import { onlyDmsLabel, playersWords } from "./audienceWords.ts";
import { kib } from "./pageSize.ts";
import type { Audience as Look } from "./theme.ts";

/*
 * The words of a page's secrets (docs/design/m4-audiences.md, sections
 * 5.7, 5.9 and 8, Appendix C): each secret's label in words with its color
 * and its icon, **Add a secret**, `/secret`, **Make secret**, **Delete
 * secret** with its step and **Undo**, the bounds, and a former DM's copy.
 * Every audience shows in words, never in color alone (ux-pass.md, rule 1).
 */

const tooMany = `This page holds ${SECRETS_MAX} secrets, the most a page may hold.`;

export const SECRET_WORDS = {
  secret: "Secret",
  addSecret: "Add a secret",
  makeSecret: "Make secret",
  /** What **Make secret** is missing while it is off, after its name in its tooltip. */
  makeSecretOff: { unselected: "Select some text first.", inside: "This text is in a secret already.", full: tooMany },
  deleteSecret: "Delete secret",
  deleteStep: "Delete this secret? Its reveal history goes with it.",
  deleted: "Secret deleted.",
  undo: "Undo",
  cancel: "Cancel",
  partySees: "The party sees this",
  sharedWithYou: "Shared with you",
  tooMany,
  /** A change that would take text away from both sides of a secret's edge (D-261225-55). */
  acrossEdge: "Nothing changed. Text inside a secret and text outside it can't be deleted, replaced or joined in one step.",
  formerDm: "You're not a DM here any more, so your unsaved changes to this page were deleted from this device.",
  /** A save kept stored secrets the editor did not show, which it shows again (M4C2-SEC-06). */
  keptBack: (count: number) =>
    count === 1 ? "A secret this page holds wasn't on your screen, so it's back in place. Check it before you share anything." : `${count} secrets this page holds weren't on your screen, so they're back in place. Check them before you share anything.`,
} as const;

/** A secret's label: its look and its words, or null where it reads as ordinary text, as one the party reads does for a reader (D-261206-21). */
export type SecretLabel = { look: Look; words: string };

/**
 * A secret's label as its reader receives it (Appendix C). A DM's answer
 * names its audience: **Only you**, or **Only the DMs** with more than
 * one, **The party sees this** or **Shared with Bree**. A chosen Player's says `you`: **Shared with you**, with the
 * blue dashed border. Any other reader reads it as the party does, as
 * ordinary text with no border and no label. A secret the answer does not
 * carry yet, as one the DM just made, is only you, which every new secret
 * is until it is revealed.
 */
export function secretLabel(secret: PageSecret | undefined, dmCount: number): SecretLabel | null {
  if (secret === undefined) return { look: "only", words: onlyDmsLabel(dmCount) };
  if (secret.you === true) return { look: "chosen", words: SECRET_WORDS.sharedWithYou };
  switch (secret.audience) {
    case undefined:
      return null;
    case "dms":
      return { look: "only", words: onlyDmsLabel(dmCount) };
    case "party":
      return { look: "party", words: SECRET_WORDS.partySees };
    case "chosen": {
      const names = (secret.readers ?? []).map((r) => r.displayName);
      return { look: "chosen", words: names.length > 0 ? `Shared with ${playersWords(names)}` : "Shared with chosen players" };
    }
  }
}

/**
 * Who a secret, or a value only some read, reaches past its page, for a
 * DM: the readers of its own audience who cannot read the page yet
 * (Appendix C). "Bree sees this once
 * Bree can read the page." for chosen Players, one or more, and for the
 * party past a page only some of it reads, "The party sees this once the
 * party can read the page." Null when every reader of it reads the
 * page, and for a reader, whose answer names no audience.
 */
export function pastPageWords(page: PageAudience, item: Pick<PageSecret, "audience" | "readers"> | undefined): string | null {
  if (item?.audience === undefined || item.audience === "dms") return null;
  if (item.audience === "party") return page.kind === "party" ? null : "The party sees this once the party can read the page.";
  if (page.kind === "party") return null;
  const reads = new Set(page.kind === "chosen" ? (page.readers ?? []).map((r) => r.id) : []);
  const past = (item.readers ?? []).filter((r) => !reads.has(r.id)).map((r) => r.displayName);
  if (past.length === 0) return null;
  const names = playersWords(past);
  return past.length === 1 ? `${names} sees this once ${names} can read the page.` : `${names} see this once they can read the page.`;
}

/** "This secret is 70.2 KiB, over the 64 KiB a secret may hold." (Appendix C). */
export function secretTooBig(bytes: number): string {
  return `This secret is ${kib(bytes, "up")} KiB, over the ${SECRET_MAX_BYTES / 1024} KiB a secret may hold.`;
}

/** The DM's whole document past its 512 KiB, its public body and every secret together (section 7), which Appendix C leaves unworded. */
export function documentTooBig(bytes: number): string {
  return `This page and its secrets are ${kib(bytes, "up")} KiB, over the ${DOCUMENT_MAX_BYTES / 1024} KiB they may hold together. Move some of it to a page of its own.`;
}
