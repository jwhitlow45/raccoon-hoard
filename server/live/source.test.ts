import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { MESSAGE_CLASSES } from "./deliver.ts";

/**
 * Only server/live/deliver.ts writes to a socket (docs/design/m5-coediting.md,
 * section 5.15, D-261222-153): any other `send(`, `.write(`, `.ping(` or `.pong(` on a
 * socket under server/ fails here, so no message can skip its class's
 * check. Tests and their fixtures are left out, since they play the
 * client's side.
 */

const SERVER = fileURLToPath(new URL("..", import.meta.url));
const DELIVER = path.join(SERVER, "live", "deliver.ts");

/** A send, write, ping or pong on anything named as a socket. */
const WRITE = /\b(?:ws|socket|sockets?\[[^\]]*\]|websocket|client\.ws|o\.ws|s\.ws)\s*\??\.\s*(?:send|write|ping|pong)\s*\(/gi;

function writes(text: string): string[] {
  return [...text.matchAll(WRITE)].map((m) => m[0]);
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "fixtures" ? [] : sources(full);
    return /\.(?:test|itest)\.ts$/.test(entry.name) || !entry.name.endsWith(".ts") ? [] : [full];
  });
}

describe("the socket's one way out", () => {
  test("no file under server/ but deliver.ts sends, writes, pings or pongs on a socket", () => {
    const files = sources(SERVER);
    assert.ok(files.includes(DELIVER), "the scan reaches deliver.ts");
    assert.ok(writes(readFileSync(DELIVER, "utf8")).length >= 2, "and finds its own sends there");
    for (const file of files) {
      if (file === DELIVER) continue;
      assert.deepEqual(writes(readFileSync(file, "utf8")), [], path.relative(SERVER, file));
    }
  });

  test("the scan catches each way of writing to a socket, and not a reply or a file", () => {
    for (const text of ["ws.send(x)", "s.ws.send(x)", "socket.write(chunk)", "socket?.write(b)", "websocket.ping()", "o.ws.ping()", "ws.pong(data)", "sockets[0].send('x')"]) assert.notDeepEqual(writes(text), [], text);
    for (const text of ["reply.send(x)", "reply.code(403).send({ error })", "file.write(line)", "process.stdout.write(line)", "child.send(request)"]) assert.deepEqual(writes(text), [], text);
  });

  test("every server message has its class", () => {
    for (const [type, cls] of Object.entries(MESSAGE_CLASSES)) assert.ok(["socket", "subscription", "member"].includes(cls), type);
    assert.deepEqual(Object.keys(MESSAGE_CLASSES).sort(), ["accepted", "closed", "mode", "opened", "pong", "refused", "reset", "stored", "unstored", "update", "welcome"]);
    assert.deepEqual(
      Object.entries(MESSAGE_CLASSES)
        .filter(([, cls]) => cls === "socket")
        .map(([type]) => type)
        .sort(),
      ["pong", "welcome"],
      "every message about a page goes through the access table",
    );
  });

  test("the edit's wiring holds no Yjs document or type: it reaches a room's documents through the edit door alone", () => {
    const wiring = readFileSync(path.join(SERVER, "live", "edits.ts"), "utf8");
    assert.doesNotMatch(wiring, /from "yjs"/);
    assert.doesNotMatch(wiring, /\.ydoc\b/);
  });

  test("the socket compresses nothing, so no frame's size tells what a reader's own text sits beside", () => {
    const socket = readFileSync(path.join(SERVER, "live", "socket.ts"), "utf8");
    assert.match(socket, /perMessageDeflate: false/);
  });
});
