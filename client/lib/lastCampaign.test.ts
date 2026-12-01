import assert from "node:assert/strict";
import { test } from "node:test";
import { forgetCampaign, lastCampaign, rememberCampaign } from "./lastCampaign.ts";

/** The campaign `/` opens again (docs/design/m2-campaigns.md, section 5.1, D-261201-22), over a storage of the test's own. */

function memory(): Storage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

const ONE = "0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b";
const TWO = "9b2c4d6e-8f01-4a23-b456-789abcdef012";

test("keeps only the ID of the campaign opened last", () => {
  const storage = memory();
  assert.equal(lastCampaign(storage), null);
  rememberCampaign(ONE, storage);
  assert.equal(lastCampaign(storage), ONE);
  rememberCampaign(TWO, storage);
  assert.equal(lastCampaign(storage), TWO);
  assert.deepEqual([...storage.data.values()], [TWO]);
});

test("forgets a campaign only when it is the one kept", () => {
  const storage = memory();
  rememberCampaign(ONE, storage);
  forgetCampaign(TWO, storage);
  assert.equal(lastCampaign(storage), ONE);
  forgetCampaign(ONE, storage);
  assert.equal(lastCampaign(storage), null);
});

test("reads nothing that is not an ID, and keeps nothing that is not one, since anything could have written there", () => {
  const storage = memory();
  for (const value of ["", "not-an-id", `${ONE} `, ONE.toUpperCase(), `/c/${ONE}`, "javascript:alert(1)"]) {
    storage.data.set("hoard.lastCampaign", value);
    assert.equal(lastCampaign(storage), null, value);
  }
  storage.data.clear();
  rememberCampaign("../account", storage);
  assert.equal(storage.data.size, 0);
});

test("a storage that is missing or refuses costs only the convenience", () => {
  const refusing = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("full"); }, removeItem: () => { throw new Error("blocked"); } };
  assert.equal(lastCampaign(refusing), null);
  assert.doesNotThrow(() => rememberCampaign(ONE, refusing));
  assert.doesNotThrow(() => forgetCampaign(ONE, refusing));
  assert.equal(lastCampaign(null), null);
  assert.doesNotThrow(() => rememberCampaign(ONE, null));
});
