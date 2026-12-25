import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ClientMessage } from "#shared/live/messages.ts";

/**
 * The `open` and `close` messages' bounds (docs/design/m5-coediting.md,
 * section 4 and Appendix A): strict objects of lowercase version 4 UUIDs,
 * and a preview that is the party or one Player's account ID. Anything
 * else fails the union, which closes the socket `4003`.
 * server/live/messages.itest.ts sends them over a real socket.
 */

const PAGE = "3f2b8c1e-5a4d-4e6f-9a7b-1c2d3e4f5a6b";
const PLAYER = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

const parses = (msg: unknown) => ClientMessage.safeParse(msg).success;

describe("open and close", () => {
  test("an open names its page, as the socket's own viewer or as a preview of the party or one Player", () => {
    for (const msg of [{ t: "open", page: PAGE }, { t: "open", page: PAGE, preview: "party" }, { t: "open", page: PAGE, preview: PLAYER }]) {
      const parsed = ClientMessage.safeParse(msg);
      assert.ok(parsed.success, JSON.stringify(msg));
      assert.deepEqual(parsed.data, msg);
    }
  });

  test("a close names its page", () => {
    assert.deepEqual(ClientMessage.safeParse({ t: "close", page: PAGE }).data, { t: "close", page: PAGE });
  });

  test("an extra field, a missing page or an ID that is not a lowercase version 4 UUID is refused", () => {
    const refused: unknown[] = [
      { t: "open", page: PAGE, extra: 1 },
      { t: "open", page: PAGE, preview: "party", tab: PLAYER },
      { t: "close", page: PAGE, preview: "party" },
      { t: "close", page: PAGE, extra: true },
      { t: "open" },
      { t: "close" },
      { t: "open", page: PAGE.toUpperCase() },
      { t: "close", page: PAGE.toUpperCase() },
      { t: "open", page: "3f2b8c1e-5a4d-1e6f-9a7b-1c2d3e4f5a6b" },
      { t: "open", page: "3f2b8c1e-5a4d-4e6f-7a7b-1c2d3e4f5a6b" },
      { t: "open", page: `${PAGE}0` },
      { t: "open", page: ` ${PAGE}` },
      { t: "open", page: 42 },
      { t: "close", page: null },
    ];
    for (const msg of refused) assert.equal(parses(msg), false, JSON.stringify(msg));
  });

  test("a preview that is not the party or a lowercase version 4 UUID is refused", () => {
    for (const preview of ["Party", "PARTY", "dm", "", " party", PLAYER.toUpperCase(), "0a1b2c3d-4e5f-1a6b-8c7d-9e0f1a2b3c4d", null, 1, true, ["party"], { id: PLAYER }]) {
      assert.equal(parses({ t: "open", page: PAGE, preview }), false, JSON.stringify(preview));
    }
  });
});
