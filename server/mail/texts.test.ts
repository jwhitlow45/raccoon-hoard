import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { randomToken } from "#core/server/tokens.ts";
import {
  accountExistsEmail,
  addressTakenEmail,
  confirmEmail,
  emailChangedEmail,
  emailChangeEmail,
  passwordChangedEmail,
  passwordResetEmail,
  resetEmail,
  signupEmail,
  testEmail,
  type EmailText,
} from "./texts.ts";

/** The emails of docs/design/m1-accounts.md, Appendix B. */

const ORIGIN = "https://hoard.example.com";
const T = "A".repeat(43);

const every = (origin: string, token: string): EmailText[] => [
  signupEmail(origin, token),
  accountExistsEmail(origin, token),
  resetEmail(origin, token),
  confirmEmail(origin, token),
  emailChangeEmail(origin, token),
  addressTakenEmail(origin),
  passwordChangedEmail(origin),
  passwordResetEmail(origin),
  emailChangedEmail(origin),
  testEmail(origin),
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
      { subject: "Test email from Raccoon Hoard", text: `The SMTP settings on hoard.example.com work.${sign}` },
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
          assert.match(link.slice(origin.length), new RegExp(`^/(signin|forgot|(welcome|reset|confirm)#token=${token}|confirm#change=${token})$`), link);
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
      for (const make of [signupEmail, accountExistsEmail, resetEmail, confirmEmail, emailChangeEmail]) {
        assert.throws(() => make(ORIGIN, bad), /takes a token/, JSON.stringify(bad));
      }
    }
  });
});
