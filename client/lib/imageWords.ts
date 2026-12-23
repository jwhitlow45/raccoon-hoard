import { IMAGE_ALT_MAX } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { haltWords } from "./editorWords.ts";
import { bytesWords, pageRefusal } from "./pageWords.ts";

/*
 * Images' words in the editor (docs/design/m4b-images.md, Appendix C), in
 * Hoard's voice, from RaccoonVTT's client/features/images/errors.ts at
 * commit 282963d130ec (Appendix G): a picture, never an asset or a file,
 * a description, never alt text, and an address, never a URL or a link.
 * A refusal milestone 3 and 4 already name, an archived campaign, the
 * trash, a role that no longer writes and a server short of space, keeps
 * their words.
 */

export const IMAGE_WORDS = {
  image: "Image",
  offline: "You can add images once you're back online.",
  addTitle: "Add an image",
  choose: "Choose a picture",
  kinds: "JPEG, PNG, WebP or GIF, up to 10 MB.",
  cancel: "Cancel",
  notImage: "That file isn't an image.",
  svg: "SVG images aren't supported. Use a JPEG, PNG, WebP or GIF image.",
  uploading: "Uploading…",
  description: "Description",
  remove: "Remove image",
  addDescription: "Add a description",
  animated: "An animated image keeps its first frame.",
  describe: "Describe this image for someone who can't see it",
  placeholder: "A rusted key on a velvet cushion",
  save: "Save",
  unavailable: "This image isn't available.",
  firstTen: "Only the first 10 images were added.",
  tooMany: "A page holds up to 100 images.",
  someDropped: "Some pasted images couldn't be added. Upload them instead.",
  offlinePaste: "You're offline, so the image wasn't added.",
  busyRetrying: "The server is busy. Trying again…",
  busy: "The server is busy. Try again in a minute.",
  interrupted: "The upload was interrupted. Try again.",
  addressLabel: "Paste a picture's address",
  addressPlaceholder: "https://…",
  add: "Add",
  fetching: "Fetching the image…",
  addressWhole: "Paste a whole address that starts with https://",
  addressLong: "That address is too long.",
  badUrl: "That address can't be used. Paste a public https:// address of an image.",
  fetchFailed: "That address didn't give an image the server could fetch. Download the image and upload it instead.",
  fetchOff: "Adding images by address is turned off on this server. Download the image and upload it instead.",
} as const;

/** The description's count, "280 of 300", shown once it reaches 250 code points, else null. */
export function descriptionCount(text: string): string | null {
  const n = [...text].length;
  return n >= 250 ? `${n} of ${IMAGE_ALT_MAX}` : null;
}

/** A refusal's `max` in bytes, or the setting's default when an answer carries none. */
function maxOf(err: ApiError, fallback: number): number {
  const max = err.detail.max;
  return typeof max === "number" && Number.isSafeInteger(max) && max > 0 ? max : fallback;
}

/** A size of a budget as its words say it, "336 MB" or "2 MB": a mebibyte is the MB people read. */
function megabytes(bytes: number): string {
  return bytesWords(bytes).replace(/ MiB$/, " MB").replace(/ GiB$/, " GB");
}

/**
 * What the editor's status line says of an image that could not be added
 * (Appendix C), by the refusal's code. `fetched` says whether the server
 * fetched it from an address, whose AVIF and WebP words differ. A request that
 * ended with no answer, as when the connection dropped, was interrupted.
 */
export function imageRefusalWords(err: unknown, fetched = false): string {
  if (!(err instanceof ApiError)) return IMAGE_WORDS.interrupted;
  switch (err.code) {
    case "unsupported_type":
      return "That file type isn't supported. Use a JPEG, PNG, WebP or GIF image.";
    case "too_large":
      return "That image is over 10 MB. Try a smaller one.";
    case "image_too_big":
      return "That image is too big to use. Make it smaller, then try again.";
    case "unsupported_avif":
      return fetched ? "That address gives an AVIF or HEIC image, which the server can't read. Download it, then upload it from your device." : "That image is AVIF or HEIC, which the server can't read. Save it as a JPEG or PNG, then try again.";
    case "unsupported_webp":
      return fetched ? "That address gives a lossless or transparent WebP image, which the server can't read. Download it, then upload it from your device." : "That WebP image is lossless or transparent, which the server can't read. Save it as a JPEG or PNG, then try again.";
    case "bad_image":
      return "That file couldn't be read as an image.";
    case "image_space":
      return err.detail.cap === "player"
        ? `Your images in this campaign use all of your ${megabytes(maxOf(err, 2_097_152))}. Remove images you don't need: their space comes back 2 days after they leave every page.`
        : `Images on DM pages here use all of their ${megabytes(maxOf(err, 352_321_536))}. Remove images you don't need: their space comes back 2 days after they leave every page.`;
    case "rate_limited":
      return "That's a lot of images in an hour. Wait a little, then try again.";
    case "busy":
      return IMAGE_WORDS.busy;
    case "too_slow":
      return "The upload was too slow and stopped. Try again on a better connection.";
    case "upload_aborted":
    case "network":
      return IMAGE_WORDS.interrupted;
    case "bad_url":
      return IMAGE_WORDS.badUrl;
    case "fetch_failed":
      return IMAGE_WORDS.fetchFailed;
    case "fetch_off":
      return IMAGE_WORDS.fetchOff;
    case "campaign_archived":
    case "page_in_trash":
    case "read_only":
      return haltWords({ kind: "refused", code: err.code, detail: err.detail }, false);
    default:
      return pageRefusal(err, { change: true });
  }
}
