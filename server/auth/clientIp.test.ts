import assert from "node:assert/strict";
import { test } from "node:test";
import type { FastifyRequest } from "fastify";
import { clientIp } from "./clientIp.ts";

function request(remoteAddress: string | undefined, header?: string | string[]): FastifyRequest {
  return { socket: { remoteAddress }, headers: header === undefined ? {} : { "cf-connecting-ip": header } } as unknown as FastifyRequest;
}

test("the socket's address, whatever the header says, unless the header is trusted", () => {
  assert.equal(clientIp(request("10.0.0.2", "198.51.100.7"), false), "10.0.0.2");
  assert.equal(clientIp(request("10.0.0.2", "198.51.100.7"), true), "198.51.100.7");
});

test("a trusted header that is missing or empty leaves the socket's address", () => {
  assert.equal(clientIp(request("10.0.0.2"), true), "10.0.0.2");
  assert.equal(clientIp(request("10.0.0.2", ""), true), "10.0.0.2");
  assert.equal(clientIp(request("10.0.0.2", ["198.51.100.8", "198.51.100.9"]), true), "198.51.100.8");
});

test("a forged header is trimmed and cut to the longest address, so it cannot make long keys", () => {
  assert.equal(clientIp(request("10.0.0.2", " 198.51.100.7 "), true), "198.51.100.7");
  assert.equal(clientIp(request("10.0.0.2", "x".repeat(10_000)), true), "x".repeat(45));
});

test("no address at all is one key, not an empty one", () => {
  assert.equal(clientIp(request(undefined), false), "unknown");
  assert.equal(clientIp(request(undefined, "   "), true), "unknown");
});
