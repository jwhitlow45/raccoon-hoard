import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { runSettings } from "#core/testing/property.ts";
import { OidcProvider, type Lies, type SigningAlg } from "../fixtures/oidcProvider.ts";
import { OidcClient, OidcRefused, type ProviderReturn, type TripSecrets } from "./oidc.ts";

/**
 * One part of a good answer changed at random (docs/design/sso.md, section
 * 10). The invariant: a trip with any part changed that a check reads ends
 * in an OidcRefused, never in a person and never in another error, which a
 * route would answer as its own fault.
 */

const ISSUER = "https://auth.example.com";
const START = Date.UTC(2026, 11, 23, 12);
const NOW = START / 1_000;
const secrets = fc.stringMatching(/^[A-Za-z0-9_-]{43}$/);
const alg = fc.constantFrom<SigningAlg>("RS256", "PS384", "ES256", "ES512", "EdDSA");
/** Any JSON a claim could hold. */
const anything = fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null), fc.array(fc.string(), { maxLength: 3 }), fc.dictionary(fc.string(), fc.string(), { maxKeys: 2 }), fc.constant(undefined));

/** One character of the token changed, wherever it falls, unless both decode to the same bytes, as the unused bits of a part's last character can. */
const tornToken = fc.tuple(fc.nat(), fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.=~ ")).map(([at, c]): Lies => ({
  token: (jwt) => {
    const i = at % jwt.length;
    const torn = `${jwt.slice(0, i)}${c}${jwt.slice(i + 1)}`;
    const bytes = (text: string) => text.split(".").map((part) => Buffer.from(part, "base64url").toString("hex")).join(".");
    return bytes(torn) === bytes(jwt) && /^[\w.-]+$/.test(torn) ? `${jwt}x.` : torn;
  },
}));

const wrongClaim = fc.oneof(
  anything.filter((v) => v !== ISSUER).map((iss) => ({ iss })),
  anything.filter((v) => v !== "hoard" && !(Array.isArray(v) && v.length === 1 && v[0] === "hoard")).map((aud) => ({ aud })),
  anything.filter((v) => v !== "hoard" && v !== undefined).map((azp) => ({ azp })),
  anything.filter((v) => typeof v !== "number" || v <= NOW - 60).map((exp) => ({ exp })),
  fc.oneof(anything.filter((v) => typeof v !== "number"), fc.integer({ min: NOW + 61 })).map((iat) => ({ iat })),
  anything.map((nonce) => ({ nonce })),
  anything.filter((v) => typeof v !== "string" || v.length === 0 || /\p{Cc}/u.test(v)).map((sub) => ({ sub })),
).map((claims): Lies => ({ claims }));

const wrongReturn = fc.oneof(
  fc.string().filter((iss) => iss !== ISSUER).map((iss) => ({ iss })),
  fc.string({ minLength: 1 }).map((error) => ({ error })),
  fc.string().map((code) => ({ code })),
).map((returned): Lies => ({ returned }));

const wrongHeader = fc.oneof(anything.map((value) => ({ alg: value })), anything.filter((v) => v !== undefined).map((value) => ({ kid: value })), anything.filter((v) => v !== undefined).map((crit) => ({ crit }))).map((header): Lies => ({ header }));

test("any one part changed refuses the whole trip, with a reason of its own list", async () => {
  await holds(
    fc.asyncProperty(alg, secrets, secrets, secrets, fc.oneof(tornToken, wrongClaim, wrongReturn, wrongHeader), async (signing, state, nonce, verifier, lies) => {
      const trip: TripSecrets = { state, nonce, verifier };
      const provider = new OidcProvider(ISSUER, () => START);
      provider.alg = signing;
      const client = new OidcClient({ issuer: ISSUER, clientId: "hoard", clientSecret: provider.clientSecret, redirectUri: "https://hoard.example.com/api/sso/callback" }, (url, request) => provider.fetch(url, request), () => START);
      const once = async (): Promise<string> => {
        const back = new URL(provider.authorize(await client.authorizationUrl(trip))).searchParams;
        const answer: ProviderReturn = { code: back.get("code") ?? undefined, iss: back.get("iss") ?? undefined, error: back.get("error") ?? undefined };
        return (await client.finish(answer, trip)).subject;
      };
      assert.equal(await once(), "person-1", "the same trip with nothing changed");
      provider.lies = lies;
      await assert.rejects(once(), OidcRefused);
    }),
  );
});

/** core's `holds()` awaits nothing, so an asynchronous property is checked by fast-check itself, on the same settings. */
async function holds<Ts>(property: fc.IAsyncProperty<Ts>): Promise<void> {
  const { seed, runs } = runSettings(process.env);
  await fc.assert(property, { seed, numRuns: runs ?? 400 });
}
