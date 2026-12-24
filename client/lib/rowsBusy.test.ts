import assert from "node:assert/strict";
import { test } from "node:test";
import { RowTurns } from "./rowsBusy.ts";

const always = () => true;

test("a row's request waits for the row's last, whatever came of that one, and for no other row's", async () => {
  const turns = new RowTurns();
  const went: string[] = [];
  let fail = (_: Error): void => undefined;
  const first = turns.next("a", always, () => new Promise((_, reject) => (fail = reject)));
  const second = turns.next("a", always, async () => void went.push("a"));
  await turns.next("b", always, async () => void went.push("b"));
  assert.deepEqual(went, ["b"]);
  fail(new Error("no answer"));
  await assert.rejects(first);
  await second;
  assert.deepEqual(went, ["b", "a"]);
});

test("a request that waited goes only while the sign-in that asked for it still stands", async () => {
  const turns = new RowTurns();
  let signIn = 1;
  let answer = (): void => undefined;
  const went: string[] = [];
  const asked = signIn;
  void turns.next("invite", always, () => new Promise((resolve) => (answer = resolve)));
  const revoke = turns.next(
    "invite",
    () => signIn === asked,
    async () => void went.push("revoke"),
  );
  await new Promise((sent) => setImmediate(sent));
  signIn = 2;
  answer();
  await revoke;
  assert.deepEqual(went, []);
});
