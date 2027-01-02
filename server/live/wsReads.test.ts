import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import * as ws from "ws";

/**
 * What ws keeps of a network read, which the row for received bytes in
 * docs/design/m5-coediting.md, Appendix F, charges each socket for. The
 * memory run fills that row, but holds only what the kernel's reads happen
 * to leave it, so a ws that stopped keeping the read, or began to keep it
 * for a message's fragments again, would pass there. This gives ws one read
 * as the socket does and looks at what it holds of it.
 */

/** The part of ws's receiver this test reads. ws exports the class, and its types leave it out. */
type Receiver = { write(chunk: Buffer): boolean; on(event: string, listener: () => void): void; _buffers: Buffer[]; _fragments: Buffer[] };
const { Receiver } = ws as unknown as { Receiver: new (options: Record<string, unknown>) => Receiver };

/** A text frame as a client sends it, masked, of 126 bytes or more. */
function textFrame(payload: Buffer, fin = true): Buffer {
  const mask = randomBytes(4);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] = body[i]! ^ mask[i % 4]!;
  return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | 0x1, 0x80 | 126, payload.length >> 8, payload.length & 0xff]), mask, body]);
}

/** One network read of about 60 KiB that holds whole messages and then `tail`, and the receiver that read it. */
function readWith(tail: Buffer): { read: Buffer; receiver: Receiver } {
  const messages = Array.from({ length: 15 }, () => textFrame(Buffer.alloc(4_000, 0x20)));
  const bytes = Buffer.concat([...messages, tail]);
  // Outside Node's pool, so the read has a buffer of its own, as one off a socket has.
  const read = Buffer.allocUnsafeSlow(bytes.length);
  bytes.copy(read);
  const receiver = new Receiver({ isServer: true, maxPayload: 4_096, maxFragments: 1, maxBufferedChunks: 64, allowSynchronousEvents: true });
  let heard = 0;
  receiver.on("message", () => heard++);
  receiver.write(read);
  assert.equal(heard, messages.length, "the whole messages are read");
  return { read, receiver };
}

test("an unfinished frame keeps the whole network read its first bytes came in", () => {
  const { read, receiver } = readWith(textFrame(Buffer.alloc(4_000, 0x20)).subarray(0, 16));
  assert.equal(receiver._buffers.length, 1);
  assert.equal(receiver._buffers[0]!.buffer, read.buffer, "ws holds the frame's first bytes as a view into the read");
});

test("a message's first fragment keeps nothing of the network read it came in", () => {
  const { read, receiver } = readWith(textFrame(Buffer.alloc(200, 0x20), false));
  assert.equal(receiver._fragments.length, 1);
  assert.notEqual(receiver._fragments[0]!.buffer, read.buffer, "ws holds the fragment in a buffer of its own");
  assert.equal(receiver._buffers.length, 0, "and no part of the read beside it");
});
