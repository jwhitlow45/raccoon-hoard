import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { randomToken } from "#core/server/tokens.ts";
import {
  accountExistsEmail,
  addressTakenEmail,
  campaignInviteEmail,
  confirmEmail,
  emailChangedEmail,
  emailChangeEmail,
  passwordChangedEmail,
  passwordResetEmail,
  resetEmail,
  signupEmail,
  ssoLinkedEmail,
  ssoUnlinkedEmail,
  testEmail,
  type EmailText,
} from "./texts.ts";

/** The emails of docs/design/m1-accounts.md, Appendix B, the campaign invite of docs/design/m2-campaigns.md, Appendix B, and those of docs/design/sso.md, section 3.2. */

const ORIGIN = "https://hoard.example.com";
const T = "A".repeat(43);

const every = (origin: string, token: string): EmailText[] => [
  signupEmail(origin, token),
  accountExistsEmail(origin, token),
  resetEmail(origin, token),
  confirmEmail(origin, token),
  emailChangeEmail(origin, token),
  addressTakenEmail(origin),
  passwordChangedEmail(origin, "forgot"),
  passwordResetEmail(origin, "forgot"),
  emailChangedEmail(origin),
  accountExistsEmail(origin, token, "Example ID"),
  ssoLinkedEmail(origin, "forgot", "Example ID"),
  ssoUnlinkedEmail(origin, "forgot", "Example ID"),
  passwordChangedEmail(origin, "owner"),
  passwordResetEmail(origin, "owner"),
  ssoLinkedEmail(origin, "owner", "Example ID"),
  testEmail(origin),
  campaignInviteEmail(origin, { inviter: "Bree", campaign: "Lanterns of Vel", role: "player", days: 7, token }),
];

describe("the email texts", () => {
  test("are Appendix B's words, each link on a line of its own and the server named at the end", () => {
    const sign = "\n\nRaccoon Hoard at hoard.example.com\n";
    assert.deepEqual(every(ORIGIN, T), [
      {
        subject: "Finish signing up for Raccoon Hoard",
        text: `Someone asked to sign up at hoard.example.com with this address. To finish, open this link within 24 hours:\n\nhttps://hoard.example.com/welcome#token=${T}\n\nIf it wasn't you, ignore this email. No account is made until the link is opened.${sign}`,
      },
      {
        subject: "You already have a Raccoon Hoard account",
        text: `Someone asked to sign up at hoard.example.com with this address, which already has an account. Sign in:\n\nhttps://hoard.example.com/signin\n\nForgot your password? This link sets a new one within 30 minutes:\n\nhttps://hoard.example.com/reset#token=${T}\n\nIf it wasn't you, ignore this email. Your account is unchanged.${sign}`,
      },
      {
        subject: "Reset your Raccoon Hoard password",
        text: `Open this link within 30 minutes to set a new password:\n\nhttps://hoard.example.com/reset#token=${T}\n\nEvery device is signed out when you do, and you then sign in with the new password. If you didn't ask, ignore this email.${sign}`,
      },
      {
        subject: "Confirm your email for Raccoon Hoard",
        text: `Open this link within 24 hours and tap Confirm to confirm this address:\n\nhttps://hoard.example.com/confirm#token=${T}${sign}`,
      },
      {
        subject: "Confirm your new email for Raccoon Hoard",
        text: `Someone asked to move a Raccoon Hoard account at hoard.example.com to this address. Open this link and tap Confirm:\n\nhttps://hoard.example.com/confirm#change=${T}\n\nIt works for 24 hours, while you stay signed in on the device that asked. If it wasn't you, ignore this email and nothing changes.${sign}`,
      },
      {
        subject: "This address already has a Raccoon Hoard account",
        text: `Someone asked to move another account at hoard.example.com to this address, but it already has one, so nothing changed.${sign}`,
      },
      {
        subject: "Your Raccoon Hoard password was changed",
        text: `Every other device was signed out. If this wasn't you, reset your password:\n\nhttps://hoard.example.com/forgot${sign}`,
      },
      {
        subject: "Your Raccoon Hoard password was reset",
        text: `Every device was signed out. If this wasn't you, reset it again:\n\nhttps://hoard.example.com/forgot${sign}`,
      },
      {
        subject: "Your Raccoon Hoard email was changed",
        text: `The account that used this address now uses another one, and every other device was signed out. If this wasn't you, contact the person who runs hoard.example.com.${sign}`,
      },
      {
        subject: "You already have a Raccoon Hoard account",
        text: `Someone asked to sign up at hoard.example.com with this address, which already has an account. Sign in:\n\nhttps://hoard.example.com/signin\n\nForgot your password, or never set one? This link sets one within 30 minutes, and unlinks Example ID:\n\nhttps://hoard.example.com/reset#token=${T}\n\nIf it wasn't you, ignore this email. Your account is unchanged.${sign}`,
      },
      {
        subject: "Your Raccoon Hoard account has a new way to sign in",
        text: `It was linked to Example ID, which can now open it. If this wasn't you, reset your password, which also unlinks Example ID:\n\nhttps://hoard.example.com/forgot${sign}`,
      },
      {
        subject: "Your Raccoon Hoard account lost a way to sign in",
        text: `Signing in with Example ID no longer opens it, and every other device was signed out. If this wasn't you, reset your password:\n\nhttps://hoard.example.com/forgot${sign}`,
      },
      {
        subject: "Your Raccoon Hoard password was changed",
        text: `Every other device was signed out. If this wasn't you, ask whoever runs hoard.example.com for a reset link.${sign}`,
      },
      {
        subject: "Your Raccoon Hoard password was reset",
        text: `Every device but the one that reset it was signed out. If this wasn't you, ask whoever runs hoard.example.com for a new reset link.${sign}`,
      },
      {
        subject: "Your Raccoon Hoard account has a new way to sign in",
        text: `It was linked to Example ID, which can now open it. If this wasn't you, ask whoever runs hoard.example.com for a reset link, which also unlinks Example ID.${sign}`,
      },
      { subject: "Test email from Raccoon Hoard", text: `The SMTP settings on hoard.example.com work.${sign}` },
      {
        subject: "You're invited to a campaign on Raccoon Hoard",
        text: `Bree invited you to join Lanterns of Vel as a player on Raccoon Hoard at hoard.example.com. Open this link within 7 days to see the campaign and join it:\n\nhttps://hoard.example.com/join#invite=${T}\n\nIf you weren't expecting this, ignore this email.${sign}`,
      },
    ]);
  });

  test("build every link from the origin they are given, a development one with its port included", () => {
    for (const origin of [ORIGIN, "http://localhost:5180", "https://notes.example.org:8443"]) {
      const host = new URL(origin).host;
      const token = randomToken();
      for (const { subject, text } of every(origin, token)) {
        const links = text.match(/https?:\/\/\S+/g) ?? [];
        for (const link of links) {
          assert.ok(link.startsWith(`${origin}/`), link);
          assert.match(link.slice(origin.length), new RegExp(`^/(signin|forgot|(welcome|reset|confirm)#token=${token}|confirm#change=${token}|join#invite=${token})$`), link);
        }
        assert.ok(text.endsWith(`\n\nRaccoon Hoard at ${host}\n`), subject);
        assert.ok(text.includes(host), subject);
      }
    }
  });

  test("are plain text with straight apostrophes, and every line with a link holds the link alone", () => {
    for (const { subject, text } of every(ORIGIN, T)) {
      assert.doesNotMatch(text, /[<>]/, subject);
      assert.doesNotMatch(`${subject}${text}`, /[\u2018\u2019\u201c\u201d]/, subject);
      for (const line of text.split("\n")) if (line.includes("://")) assert.match(line, /^https:\/\/\S+$/, line);
    }
  });

  test("take only a token from randomToken(), never other text, into a link", () => {
    for (const bad of ["", "short", `${T}x`, `${T.slice(1)} `, `${T.slice(2)}\n.`, `${"A".repeat(42)}=`]) {
      for (const make of [signupEmail, accountExistsEmail, resetEmail, confirmEmail, emailChangeEmail, (origin: string, token: string) => invite({ token })]) {
        assert.throws(() => make(ORIGIN, bad), /takes a token/, JSON.stringify(bad));
      }
    }
  });
});

const invite = (over: Partial<Parameters<typeof campaignInviteEmail>[1]> = {}) =>
  campaignInviteEmail(ORIGIN, { inviter: "Bree", campaign: "Lanterns of Vel", role: "player", days: 7, token: T, ...over });

describe("the campaign invite email (docs/design/m2-campaigns.md, section 6, D-261201-14)", () => {
  test("says the role in lowercase with its article", () => {
    assert.match(invite({ role: "player" }).text, / as a player on /);
    assert.match(invite({ role: "viewer" }).text, / as a viewer on /);
    assert.match(invite({ role: "dm" }).text, / as a DM on /);
  });

  test("leaves out a name mailSafeName() refuses, each on its own, and keeps one it passes", () => {
    assert.match(invite({ campaign: "Campaign 2026" }).text, /^Bree invited you to join Campaign 2026 as a player/);
    assert.match(invite({ inviter: "(555) 555-0100" }).text, /^Someone invited you to join Lanterns of Vel as a player/);
    assert.match(invite({ campaign: "(555) 555-0100" }).text, /^Bree invited you to join a campaign as a player/);
    assert.match(invite({ inviter: "bree.example.com", campaign: "https://evil.example/x" }).text, /^Someone invited you to join a campaign as a player on Raccoon Hoard at hoard\.example\.com\./);
    assert.match(invite({ inviter: "Corin O\u2019Hara-Vel", campaign: "Tomb & Tide, Part (II)!" }).text, /^Corin O\u2019Hara-Vel invited you to join Tomb & Tide, Part \(II\)! as a player/);
    for (const name of ["Bree <b@x.io>", "Line\nbreak", "Tab\there", "@bree", "Pay $5", "#raid", "12345 Elm"]) {
      const { text } = invite({ inviter: name, campaign: name });
      assert.ok(!text.includes(name), name);
      assert.match(text, /^Someone invited you to join a campaign as/, name);
    }
  });

  test("names no name in its subject, and the link alone carries the token", () => {
    for (const over of [{}, { inviter: "Someone Else", campaign: "Another Campaign" }]) {
      const { subject, text } = invite(over);
      assert.equal(subject, "You're invited to a campaign on Raccoon Hoard");
      assert.equal(text.split(T).length, 2);
      assert.ok(text.includes(`\n\nhttps://hoard.example.com/join#invite=${T}\n\n`));
    }
  });

  test("gives the invite's own lifetime", () => {
    assert.match(invite({ days: 7 }).text, /within 7 days to see the campaign/);
  });
});
