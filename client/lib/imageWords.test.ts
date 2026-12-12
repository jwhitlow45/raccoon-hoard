import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "./api.ts";
import { descriptionCount, imageRefusalWords } from "./imageWords.ts";

/** The editor's words for a refused image, as Appendix C of docs/design/m4b-images.md writes them. */
test("each refusal says Appendix C's words, an upload's and a fetch's apart where they differ", () => {
  const said = (code: ConstructorParameters<typeof ApiError>[1], detail: Record<string, unknown> = {}, fetched = false) => imageRefusalWords(new ApiError(422, code, null, detail), fetched);
  assert.equal(said("unsupported_type"), "That file type isn't supported. Use a JPEG, PNG, WebP or GIF image.");
  assert.equal(said("too_large"), "That image is over 10 MB. Try a smaller one.");
  assert.equal(said("image_too_big"), "That image is too big to use. Make it smaller, then try again.");
  assert.equal(said("unsupported_avif"), "That image is AVIF or HEIC, which the server can't read. Save it as a JPEG or PNG, then try again.");
  assert.equal(said("unsupported_avif", {}, true), "That address gives an AVIF or HEIC image, which the server can't read. Download it, then upload it from your device.");
  assert.equal(said("unsupported_webp"), "That WebP image is lossless or transparent, which the server can't read. Save it as a JPEG or PNG, then try again.");
  assert.equal(said("unsupported_webp", {}, true), "That address gives a lossless or transparent WebP image, which the server can't read. Download it, then upload it from your device.");
  assert.equal(said("bad_image"), "That file couldn't be read as an image.");
  assert.equal(said("image_space", { cap: "dms", max: 352_321_536 }), "Images on DM pages here use all of their 336 MB. Remove images you don't need: their space comes back 2 days after they leave every page.");
  assert.equal(said("image_space", { cap: "player", max: 2_097_152 }), "Your images in this campaign use all of your 2 MB. Remove images you don't need: their space comes back 2 days after they leave every page.");
  assert.equal(said("rate_limited"), "That's a lot of images in an hour. Wait a little, then try again.");
  assert.equal(said("busy"), "The server is busy. Try again in a minute.");
  assert.equal(said("too_slow"), "The upload was too slow and stopped. Try again on a better connection.");
  assert.equal(said("upload_aborted"), "The upload was interrupted. Try again.");
  assert.equal(said("bad_url", {}, true), "That address can't be used. Paste a public https:// address of an image.");
  assert.equal(said("fetch_failed", {}, true), "That address didn't give an image the server could fetch. Download the image and upload it instead.");
  assert.equal(said("fetch_off", {}, true), "Adding images by address is turned off on this server. Download the image and upload it instead.");
  assert.equal(imageRefusalWords(new TypeError("Failed to fetch")), "The upload was interrupted. Try again.", "no answer at all");
});

test("the description's count shows from 250 code points, an emoji counted once", () => {
  assert.equal(descriptionCount("a".repeat(249)), null);
  assert.equal(descriptionCount("a".repeat(250)), "250 of 300");
  assert.equal(descriptionCount(`${"a".repeat(279)}🦝`), "280 of 300");
});
