import assert from "node:assert/strict";
import { describe, test } from "node:test";
import Fastify from "fastify";
import { shutDown } from "./shutdown.ts";

describe("shutDown", () => {
  test("closes the server, then the pool, then exits 0", async () => {
    const app = Fastify();
    const order: string[] = [];
    app.addHook("onClose", async () => void order.push("server"));
    const codes: number[] = [];
    await shutDown(app, async () => void order.push("pool"), { exit: (code) => codes.push(code) });
    assert.deepEqual(order, ["server", "pool"]);
    assert.deepEqual(codes, [0]);
  });

  test("a failed step still runs the next, and the exit is 1", async () => {
    const app = Fastify();
    app.addHook("onClose", async () => {
      throw new Error("hook failed");
    });
    let poolEnded = false;
    const codes: number[] = [];
    await shutDown(app, async () => void (poolEnded = true), { exit: (code) => codes.push(code) });
    assert.equal(poolEnded, true);
    assert.deepEqual(codes, [1]);
  });

  test("a stop that hangs past the deadline exits 1", async () => {
    const app = Fastify();
    const codes: number[] = [];
    let release = () => {};
    const stopping = shutDown(app, () => new Promise<void>((resolve) => (release = resolve)), { deadlineMs: 50, exit: (code) => codes.push(code) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(codes, [1]);
    release();
    await stopping;
  });
});
