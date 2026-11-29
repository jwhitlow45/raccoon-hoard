# Raccoon Hoard features

Raccoon Hoard is a self-hosted campaign notebook for D&D groups, starting with the 2024 rules. It is made for phones first, and works on tablets and laptops too.

This page lists what Raccoon Hoard does today, grouped by area. [docs/design/build-plan.md](docs/design/build-plan.md) lists what comes next, and [docs/operations.md](docs/operations.md) is for the person who runs a server.

<!-- Keep this page current: update it in the same change that adds, changes or removes a feature. -->

## Accounts

- Everyone has an account: an email address, a display name and a password. The email address is shown only to its own account and to the person who runs the server. Other people see the display name.
- **Sign up** takes an invite link from the person who runs the server, made with the admin command ([operations.md](docs/operations.md#the-admin-command)). The link opens **Sign up**, which asks for an email address, a display name and a password, and **Create account** makes the account and signs the device in.
  - An invite works for as many sign-ups as it was made for, 1 by default, for 7 days unless made for longer. Once used up, expired or revoked, its link says "This invite no longer works. Ask the person who sent it for a new one."
  - **Sign up** without an invite says "You need an invite to sign up here.", or "This server isn't taking new accounts." when sign-up is closed.
  - An address that already has an account answers "That email already has an account." with a **Sign in** link. A server that cannot send email has no other way to tell someone their address is taken.
  - A device that is already signed in is told who it is signed in as, with **Sign out**, to make another account.
  - Until the server sends email, no address is confirmed.
- **Passwords** have 15 to 128 characters, counted as characters a person types, so an accented letter counts once however the keyboard writes it. A password is refused when it is on the list of 10,000 common passwords, when it is the account's email address, the part before its `@`, its display name or "Raccoon Hoard" with spaces and punctuation left out, or when it is one character or a short group of up to 4 repeated. Each refusal says why, such as "Use at least 15 characters."
- **Use a suggested password** fills the password with five different words joined by hyphens, such as `otter-lantern-maple-harbor-kettle`, and shows them under the field so they can be read and saved. Password managers can save and fill every password field.
- **Sign in** takes the email address and the password. A wrong password and an address with no account both say "That email and password don't match. Check both and try again."
  - Opening any page of the app while signed out shows **Sign in**, and once signed in the app returns to that page.
  - A device stays signed in for 180 days after it was last used.
  - After 20 wrong passwords in 10 minutes from one network, each new try waits a little longer, up to 15 minutes, and **Sign in** says "Too many tries from your network. Try again in 4 minutes." with the wait. Wrong passwords never lock an account, so nobody can keep its owner out by guessing.
- **Sign out** is in the account's menu, the button with the display name at the right of the header. It signs this device out and clears what the browser kept for the app.
- **Account**, also in that menu, shows the account's email address, with "Only you and the person who runs this server see this", and changes the rest:
  - **Display name**: **Save** changes it at once, everywhere it shows. Names have 1 to 40 characters.
  - **Password**: the current password, then a new one by the same rules as at sign-up, with **Use a suggested password**. **Change password** signs out every other device and says "Password changed. Every other device is signed out." This device stays signed in.
  - **Signed-in devices** lists each device signed in to the account, such as "Safari on iPhone", with when it was last used, and "This device" for the one in hand. **Sign out** beside a device signs it out, and **Sign out all other devices** signs out all but this one.
  - **Delete account** asks for the current password, then **Delete my account** deletes the account at once and signs out every device. It can't be undone. The person who runs the server can also delete an account, with the admin command.
  - A wrong current password says "That isn't your current password." Each account can have its current password checked 30 times an hour, after which the page says "Too many tries. If you don't recognize a device, sign it out from Signed-in devices, or use Forgot password."
- Layout: Sign in, Sign up and Account are one column that fills a phone and stays at most 400 px wide on a wider screen. A long address, display name or device name wraps rather than running off the screen, and on Signed-in devices each device's **Sign out** sits to the right of its name, with the last use on the line below.

## The campaign

- Until campaigns arrive, a signed-in account sees one new campaign, "New campaign", with its index of page types: Sessions, Quests, People, Places, Factions, Items, Bestiary, Maps and Handouts, each empty and saying what goes there.
- Home shows "Day one": three steps to the first session, and a card on who sees what. Its buttons do nothing yet.
- Layout: below 640 px the index moves into **Menu** in the header.
