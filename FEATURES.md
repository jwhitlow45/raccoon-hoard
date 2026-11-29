# Raccoon Hoard features

Raccoon Hoard is a self-hosted campaign notebook for D&D groups, starting with the 2024 rules. It is made for phones first, and works on tablets and laptops too.

This page lists what Raccoon Hoard does today, grouped by area. [docs/design/build-plan.md](docs/design/build-plan.md) lists what comes next, and [docs/operations.md](docs/operations.md) is for the person who runs a server.

<!-- Keep this page current: update it in the same change that adds, changes or removes a feature. -->

## Accounts

- Everyone has an account: an email address, a display name and a password. The email address is shown only to its own account and to the person who runs the server. Other people see the display name.
- **Sign up** takes an invite link from the person who runs the server, made with the admin command ([operations.md](docs/operations.md#the-admin-command)), or, when they open sign-up, no invite at all.
  - On a server that sends email, **Sign up** asks for the email address alone, and **Send sign-up link** says "Check your email at bree@example.com for the next step." The email's link opens **Finish signing up**, which shows the address and asks for a display name and a password, and **Create account** makes the account, with its address confirmed, and signs the device in. The link works once, for 24 hours, and a newer link to the same address replaces it.
  - An address that already has an account gets the same answer on the page, and its email says so instead, with a **Sign in** link and a link that sets a new password within 30 minutes. No second account is made.
  - On a server that cannot send email, **Sign up** takes an invite only and asks for the address, a display name and a password in one form, and **Create account** makes the account and signs the device in. An address that already has an account answers "That email already has an account." with a **Sign in** link, since such a server has no other way to say so. Its addresses are never confirmed.
  - An invite works for as many sign-ups as it was made for, 1 by default, for 7 days unless made for longer. Once used up, expired or revoked, its link says "This invite no longer works. Ask the person who sent it for a new one."
  - **Sign up** without an invite says "You need an invite to sign up here.", or "This server isn't taking new accounts." when sign-up is closed.
  - Open sign-up makes at most 5 accounts a day from one network and 50 a day across the server, unless the server sets other limits, and then says "Too many sign-ups from your network today. Try again tomorrow." or "This server has taken all the sign-ups it can today. Try again tomorrow." Sign-ups from an invite never count.
  - A device that is already signed in is told who it is signed in as, with **Sign out**, to make another account.
- **Forgot password**, linked from **Sign in**, takes an email address, and **Send reset link** says "If an account uses that address, we sent a link. It works for 30 minutes." whether or not one does. Only an address with an account gets an email.
  - The link opens **Reset password**, which shows the address and takes a new password by the same rules as at sign-up. **Save password** signs out every device, this one included, then opens **Sign in** with the address filled in and "Password saved. Every device is signed out. Sign in with your new password." The account's address gets an email saying the password was reset.
  - A link works once, and stops working once a newer one is sent or the password changes. A link that no longer works says "This link no longer works. Links work once, for 30 minutes." with **Send a new link**.
  - A server that cannot send email says "This server can't send email. Ask the person who runs it to reset your password.", and the person who runs it can print a link that works for 24 hours with the admin command.
  - Changing the password on **Account** also sends an email saying so, when the server sends email.
- **Confirm your email**: an account made before the server could send email shows "Your email address isn't confirmed yet." at the top of every page, with **Send link**. The emailed link opens **Confirm email**, which shows the address, and **Confirm** confirms it. Each link works once, for 24 hours. An account made from a sign-up link is confirmed already.
- Email to one address is capped at 3 an hour from people who aren't signed in, and one network can ask for 20 sign-up or reset emails an hour, after which the page says "Too many emails from your network. Try again in an hour." **Send link** takes 5 an hour per account, then says "You've asked for a lot of links. Try again in an hour."
- **Passwords** have 15 to 128 characters, counted as characters a person types, so an accented letter counts once however the keyboard writes it. A password is refused when it is on the list of 10,000 common passwords, when it is the account's email address, the part before its `@`, its display name or "Raccoon Hoard" with spaces and punctuation left out, or when it is one character or a short group of up to 4 repeated. Each refusal says why, such as "Use at least 15 characters."
- **Use a suggested password** fills the password with five different words joined by hyphens, such as `otter-lantern-maple-harbor-kettle`, and shows them under the field so they can be read and saved, and a screen reader reads them out. Password managers can save and fill every password field.
- **Sign in** takes the email address and the password. A wrong password and an address with no account both say "That email and password don't match. Check both and try again."
  - Opening any page of the app while signed out shows **Sign in**, and once signed in the app returns to that page.
  - **Sign in** links to **Forgot password**, and to **Sign up** when sign-up is open.
  - A device stays signed in for 180 days after it was last used.
  - After 20 wrong passwords in 10 minutes from one network, each new try from that network waits a little longer, up to 15 minutes, and **Sign in** says "Too many tries from your network. Try again in 4 minutes." with the wait. The wait belongs to the network, not the account, so people on another network are never kept out, but everyone who shares the network shares the wait ([operations.md](docs/operations.md#sign-in-limits)).
- **Sign out** is in the account's menu, the button with the display name at the right of the header. It signs this device out and clears what the browser kept for the app.
- **Account**, also in that menu, shows the account's email address, with "Only you and the person who runs this server see this", and changes the rest:
  - **Display name**: **Save** changes it at once, everywhere it shows. Names have 1 to 40 characters.
  - **Password**: the current password, then a new one by the same rules as at sign-up, with **Use a suggested password**. **Change password** signs out every other device and says "Password changed. Every other device is signed out." This device stays signed in.
  - **Signed-in devices** lists each device signed in to the account, such as "Safari on iPhone", with when it was last used, and "This device" for the one in hand. **Sign out** beside a device signs it out, and **Sign out all other devices** signs out all but this one.
  - **Delete account** asks for the current password, then **Delete my account** deletes the account at once and signs out every device. It can't be undone. The person who runs the server can also delete an account, with the admin command.
  - A wrong current password says "That isn't your current password." Each account can have its current password checked 30 times an hour, after which the page says "Too many tries. If you don't recognize a device, sign it out from Signed-in devices, or ask the person who runs this server to reset your password." A server that sends email says "use Forgot password" instead.
  - A new password under 15 characters is refused at once, before the current password is checked, so it uses none of those 30.
- When the server can't be reached, a page says "Can't reach the server. Check your connection and try again." When it answers but refuses, the page says why instead: "The server is busy. Try again in a moment.", "Too many tries from your network. Try again in 4 minutes." with the wait, or "Something went wrong. Try again in a moment." A page that could not load has **Try again**.
- The header's menu works from the keyboard: Enter opens it on **Account**, Tab goes on to **Sign out** and out of the menu, and Escape closes it back on its button.
- When an action takes away the button it started from, such as **Send reset link** or **Try again**, focus moves to the words that took its place, or to the first field of the form that did, so the keyboard carries on from there.
- Layout: Sign in, Sign up, Finish signing up, Forgot password, Reset password, Confirm email and Account are one column that fills a phone and stays at most 400 px wide on a wider screen. A long address, display name or device name wraps rather than running off the screen, and on Signed-in devices each device's **Sign out** sits to the right of its name, with the last use on the line below.

## The campaign

- Until campaigns arrive, a signed-in account sees one new campaign, "New campaign", with its index of page types: Sessions, Quests, People, Places, Factions, Items, Bestiary, Maps and Handouts, each empty and saying what goes there.
- Home shows "Day one": three steps to the first session, and a card on who sees what. Its buttons do nothing yet.
- Layout: below 640 px the index moves into **Menu** in the header.
