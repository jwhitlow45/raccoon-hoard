import { z } from "zod";

/**
 * The live socket's messages (docs/design/m5-coediting.md, section 4 and
 * Appendix A): JSON text frames, each checked against a closed union of
 * strict objects with explicit bounds. Milestone 5a's first commit holds
 * the socket's own messages, `hello` and `ping` from the client and
 * `welcome` and `pong` from the server, and each later commit adds the
 * types it builds. A type outside the union closes the socket `4003`.
 */

/** A lowercase version 4 UUID, as every ID on the socket is written. */
export const LiveId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

/** The first message, once, within 10 seconds: the protocol's version, the session the tab holds and the tab's own ID. */
export const HelloMessage = z.strictObject({ t: z.literal("hello"), v: z.number().int().min(1).max(1_000_000), session: LiveId, tab: LiveId });

export const PingMessage = z.strictObject({ t: z.literal("ping") });

export const ClientMessage = z.discriminatedUnion("t", [HelloMessage, PingMessage]);
export type ClientMessage = z.infer<typeof ClientMessage>;

/** The socket's answer to `hello`: the version, the member's account ID, display name and color, one of 8 by account ID. */
export type WelcomeMessage = { t: "welcome"; v: number; member: string; name: string; color: number };
export type PongMessage = { t: "pong" };

export type ServerMessage = WelcomeMessage | PongMessage;

/**
 * How the client reads a server message: the types it knows, loosely,
 * since a newer server's extra field is no reason to drop the socket.
 */
export const ServerMessageIn = z.discriminatedUnion("t", [
  z.object({ t: z.literal("welcome"), v: z.number().int(), member: z.string(), name: z.string(), color: z.number().int() }),
  z.object({ t: z.literal("pong") }),
]);
