# Milestone 4b: images

Status: draft for its design review, with rounds 1 and 2's fixes, 2026-12-07. It builds on milestone 4 as main merged it at `007312d6`, with the three commits above it that mark milestone 4 built, to `a797efdc`, whose per-viewer projection, viewer functions, **Preview as**, **Duplicate**, twin tests and route catalog it extends, and on milestone 3's pages, editor, saves and device copies. The owner decisions it relies on, D-261208-101 to D-261208-138, are in section 15. The image pipeline's time and memory were probed on 2026-12-07 ([Appendix A](#appendix-a-measured-numbers)), and the probes changed the plan three times: one image of 1,794 bytes took a decoder past 2 GiB, progressive and interlaced files within a format's limit took it past 1 GiB, so each limit now follows what the header says of the encoding, and a grid or cropped AVIF hid its decoded size from the header, so an AVIF must now be one plain coded image. Appendix B's SQL ran on Postgres 17 as the app's role (Appendix A).

[build-plan.md](build-plan.md) gives the milestone as "Upload, paste and fetch by address through the egress proxy, re-encoding, storage, quotas, and serving each image only to readers of a page that uses it, and from milestone 4c of a secret that uses it". The features come from [mvp.md](mvp.md) sections 4 ("Images come from an upload, a paste, or an image's address, which the server fetches and re-encodes. Each image takes alt text, and shows only to readers of a page or block that uses it."), 19 and 21, and from [exploration.md section 4](exploration.md#4-the-visibility-model)'s rule 5, "Images follow their page". The rules that bind them are the [assurance case](../assurance-case.md)'s What you can expect items 1 and 6 to 9, its threat model's hostile file, its trust boundary from the app to the internet, its sections Authorization on every row, The projection and its side channels (Images), Rich text and links, Browser protections, Outbound requests and Uploads and quotas, its OWASP rows for server-side request forgery (CWE-918), unrestricted upload (CWE-434) and resource exhaustion (CWE-400), and [development.md](../development.md)'s property tests for the projection and the editor schema. [Appendix H](#appendix-h-the-assurance-cases-requirements) maps every requirement that names images, uploads, hostile files, the public-image port, quotas or serving to the part of this note that builds it, or the milestone that does. Milestones 3 and 4 hold unless this note says otherwise, and their Appendix H rows for images ([m3-pages.md](m3-pages.md#appendix-h-hooks-for-later-milestones), [m4-audiences.md](m4-audiences.md#appendix-h-hooks-for-later-milestones)) are each met here. RaccoonVTT at `282963d130ec` is the model for the pipeline (`server/assets/`, `server/http/assets.ts`, `client/features/images/`), [Appendix G](#appendix-g-files-copied) lists what is copied and [Appendix F](#appendix-f-departures-from-raccoonvtt) where Hoard departs.

## Scope

- **In:** an image block in the editor with a description (alt text), added by **Image** in the formatting bar or `/`, from a file, a paste of an image or of HTML that holds one, a drop, or an image's address, which the server fetches through the egress proxy's public-image port. The server recognizes each image by its bytes, refuses SVG and every type but five, decodes it in a child process under limits set by what its header says of its encoding and measured, keeps its first frame, and stores two WebP sizes without metadata, a full one and a phone one. Images belong to a budget by who writes the page they are added for, the DMs' or a member's own only-me pages, each budget with its own byte limit, and the same bytes added twice in one budget make one image. Uses are rows the server writes from each saved body, read under the page's policies, so an image serves only to someone who writes its budget or reads a page that uses it, through `project.ts`, with the same `404` for every other request, a previewed one included. **Duplicate** copies a page's uses. Upload limits, intake slots, a bounded queue, the free-disk stop, the hourly cleanup that deletes images no page has used for 48 hours, the image trash that keeps deleted files 48 hours more for backups, a script that backs up and restores the image files with the database and deletes again at a restore every account deleted since its dump, and the projection's twin, canary and property tests grown to images.
- **Out**, each with its hook in [section 11](#11-hooks-for-later-milestones): an image inside a secret (milestone 4c adds a secret as a use), images in co-edited documents (milestone 5), a Player's images on pages other members read, party pages players write, and players' budgets revisited with notes and the Journal (milestone 6), images in session logs (milestone 7), alt text in search (milestone 8), a creature's portrait (milestone 9), images in exports and imports, the backup service that runs the script nightly, and the self-hosting guide (milestone 10), and in v1 Map pages with pan and zoom, handouts drawn from PDFs, an image as its own secret, pins, a campaign's image library, animated images, share links' images and demo mode's switches.
- **Fixed by J** (mvp.md sections 4, 10, 19, 21 to 23, exploration.md sections 4, 7 and 12, the assurance case and the owner's words in [exploration.md](exploration.md#what-was-asked)): "The same baseline rules regarding content should be followed as raccooon vtt. No ai art is a big one." No image generation of any kind, and every image the project ships is openly licensed and credited. Images come from an upload, a paste or an image's address, which the server fetches and re-encodes, never links. Each takes alt text and shows only to readers of a page or block that uses it, and a hidden page's images do not exist for a player. Uploaded images are recognized by their bytes, decoded only by a short list of loaders, re-encoded to WebP without metadata, and SVG is refused. The egress proxy is the app's only way out, its public-image port refuses private addresses, and a fetch is `https:` on port 443 with no userinfo, a URL of at most 2 KB, at most 3 redirects, 10 seconds and 10 MiB. Uploads take a few server-wide intake slots and a bounded queue, and stop when the disk has under 2 GiB free. Images come in phone sizes, and the phone is the main device. 1 GiB of storage per campaign by default. A refusal never depends on what its asker cannot read (D-261202-29). The server filters and the device never hides, and property tests check that no projection carries an image outside the viewer's audience. One stated exception to exploration.md's rule 5, "Images follow their page": an image also serves to the writers of its budget when no page uses it, so an upload shows before a save uses it and an undo's image comes back. No reader gains by it, since a budget's writers read every page that could use its images (D-261208-109).

## 1. Data model

These go into `db/schema.sql` after milestone 4's tables, in the same run, with the policies, functions and triggers of section 2 ([Appendix B](#appendix-b-the-schemas-security-sql)). Every table is new, so the database format stays 1.

```sql
-- An image of a campaign, counted in one budget: the DMs' (owner_id null) or one member's own.
create table if not exists assets (
  campaign_id uuid not null references campaigns on delete cascade,
  id uuid primary key,                     -- random, made by the server: the ID in bodies and in the image's address
  owner_id uuid references users on delete cascade,  -- whose budget: null for the DMs', else the only-me pages' owner
  sha256 bytea not null check (octet_length(sha256) = 32),  -- of the bytes received, for reuse inside its budget only
  pipeline int not null check (pipeline between 1 and 999), -- the recipe that made its files, part of their names
  width int not null check (width between 1 and 2048),      -- the full file's, after orientation
  height int not null check (height between 1 and 2048),
  phone boolean not null,                  -- a 1,024 px file beside the full one, made when the full one is larger
  still boolean not null,                  -- the source had more than one frame, so its first frame was kept
  bytes int not null check (bytes > 0),    -- counted: each file rounded up to 4 KiB, and 1 KiB for the row
  uses int not null default 0 check (uses >= 0),       -- its rows in asset_uses, kept by their trigger
  unused_since timestamptz default now(),  -- since when no page has used it, null while one does
  created_by uuid references users on delete set null,
  created_at timestamptz not null default now(),
  unique (campaign_id, id),
  unique nulls not distinct (campaign_id, owner_id, sha256),
  check ((uses = 0) = (unused_since is not null))
);
create index if not exists assets_unused on assets (unused_since) where unused_since is not null;
create index if not exists assets_owner on assets (owner_id) where owner_id is not null;
create index if not exists assets_created_by on assets (created_by) where created_by is not null;

-- Which page's body uses which image, written by the server from the body at every save (section 5.7).
create table if not exists asset_uses (
  campaign_id uuid not null,
  page_id uuid not null,
  asset_id uuid not null,
  primary key (page_id, asset_id),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  foreign key (campaign_id, asset_id) references assets (campaign_id, id) on delete cascade
);
create index if not exists asset_uses_asset on asset_uses (asset_id);

-- The bytes each budget's images count (section 7), moved only by the trigger on assets.
create table if not exists image_bytes (
  campaign_id uuid not null references campaigns on delete cascade,
  owner_id uuid references users on delete cascade,
  bytes bigint not null default 0,
  unique nulls not distinct (campaign_id, owner_id)
);
create index if not exists image_bytes_owner on image_bytes (owner_id) where owner_id is not null;

-- Files whose rows are gone, for the mover to take to the trash (section 5.10). Only the delete triggers write it, in
-- the deleting transaction, so only a deletion that committed is ever moved. A null id stands for a campaign's folder.
create table if not exists image_files_gone (
  campaign_id uuid not null,
  id uuid,
  pipeline int,
  phone boolean,
  gone_at timestamptz not null default now(),
  unique nulls not distinct (campaign_id, id),
  check ((id is null) = (pipeline is null) and (id is null) = (phone is null))
);

-- Accounts deleted, by ID alone, so a restore of an older dump deletes them again (section 5.10, D-261208-137).
create table if not exists deleted_accounts (
  id uuid primary key,
  deleted_at timestamptz not null default now()
);
```

**Budgets (D-261208-104, D-261208-105).** An image belongs to the budget of the page it is added for, as a page's text does (D-261206-8): `owner_id` null for a DM's page, whatever its audience, so the DMs' budget, and the owner's account for an only-me page, so that member's own. A DM adds images to DM pages, a Player and a promoted DM to their own only-me pages, and a Viewer adds none. Every DM reads every image of the DMs' budget, and a member every image of their own, so a refusal by a budget, its hourly limit or its reuse depends only on images its asker reads.

**Reuse (D-261208-104).** `sha256` is the digest of the bytes the server received. The same bytes added again in the same budget of the same campaign, by any of its writers, answer the stored image, whose 48 hours restart (section 5.10), and add nothing, so a retry after a lost answer makes no second image, and a reuse passes even when its budget is full. Reuse never crosses budgets or campaigns: a Player's upload of a picture a DM page holds makes the Player's own image, so no upload's answer, time or refusal says what another budget holds.

**Files (D-261208-103).** Each image row has its own files, named by its random ID, never by its hash or a name the client sent, on the image volume (`IMAGE_DIR`): `campaigns/<campaign id>/<first two characters of the image ID>/<image ID>-full-v<pipeline>.webp`, and `-phone-` beside it when the row says so. `tmp/<instance>/`, a folder for each running server named at its start, holds uploads and the decoder's output while they are made. At each start a server deletes the files under `tmp/` older than 24 hours one at a time and removes a folder only when it is empty, and the intake makes its own folder again before each write, so a start never deletes another instance's upload in flight. `trash/<UTC day>/` holds deleted files, under the same path below the day, for 48 hours after their day ends, so a backup that copies the files a database dump names still finds them (section 5.10). One module, `server/images/paths.ts`, builds every path, `tmp/` ones included through its adapted `tempFile()`, and checks every part before it is joined: the IDs as lower-case UUIDs, the size as `full` or `phone`, the pipeline as a whole number (section 5.11). No two rows share a file, so placing, serving and deleting a file need no lock across rows.

**Counted bytes (D-261208-107).** An image counts each of its files rounded up to the next 4 KiB, the disk's block, and 1 KiB for its row and indexes, so a flood of tiny images still meets its budget. The probe's 12 MP photo counts 685,056 bytes, about 670 KiB ([Appendix A](#appendix-a-measured-numbers)). A use counts 128 bytes for its row and index entries in its page's `text_bytes`, against the page's own text budget, as a link row counts its 256: `hoard_page_bytes()` adds them, and the save's growth check and free-disk check count them with the rest, so uses are bounded with page text.

**Uses (D-261208-108).** A use is a row per image a page's body holds, written by the server from the stored body at each save, never from the client's word, read under its page's policies. An image node holds the image's ID and its alt text, with no handle: the ID names a picture every reader of the page receives anyway, so a handle per page would hide nothing and would make the browser fetch one picture once per page. `uses` and `unused_since` are kept by a trigger on `asset_uses`, which counts under the image's row lock, so two saves that drop the last two uses of one image at once leave it counted unused. Milestone 4c adds `source_secret` to the uses and its secret's audience to their read policy, as it does to links.

**The image node.** `shared/editor/extensions.ts` gains `image`, a block node in the block group, so it may stand wherever a paragraph may, in a list item, a quote or a table cell, an atom with no content, draggable, with two attributes: `asset`, a UUID version 4 in lower case, required, and `alt`, 0 to 300 code points refusing what mention text refuses (`\p{Cc}`) and U+2028 and U+2029, so it holds one line while a ZWJ emoji, a ZWNJ and a stray U+200B pass, `""` by default (D-261208-123, D-261208-124). m3's Appendix C gains its row, the schema test pins it, and `checkBody()` counts at most 100 image nodes a body beside its other bounds. Bodies stored before this milestone hold no image, so nothing is rewritten.

## 2. Row-level security

Each table follows m2-campaigns.md section 2's template and milestone 4's viewer functions ([Appendix B](#appendix-b-the-schemas-security-sql)).

| Table | Read | Insert | Update | Delete |
| --- | --- | --- | --- | --- |
| `assets` | I, below | a writer of its budget, `created_by` the actor: a DM for the DMs', or the actor's own while they own an only-me page there (`hoard_owns_only_me()`) | none: the use trigger and `hoard_keep_image()` | none: the sweep, the purge and the cascades of a campaign's or an account's deletion |
| `asset_uses` | its page's R | its page's W, of an image of the page's own budget (`hoard_image_in_budget()`) | none | its page's W |
| `image_bytes` | a writer of that budget, as `page_bytes` | none | none | none: only its trigger, the sweep and the purge write it |
| `image_files_gone` | none: `hoard_files_gone()` | none: the delete triggers | none | none: `hoard_files_moved()` |
| `deleted_accounts` | none: the restore reads it as the owner | none: `hoard_account_gone()` | none | none |

**I, who reads an image (D-261208-109):** `campaign_id = (select hoard_campaign_id()) and ((owner_id is null and (select hoard_viewer_role()) = 'dm') or (owner_id = (select hoard_account_id()) and (select hoard_preview()) = '' and (select hoard_role(hoard_campaign_id())) is not null) or exists (select 1 from asset_uses u where u.campaign_id = assets.campaign_id and u.asset_id = assets.id))`. The first two clauses are its budget's writers, as O reads them, so the uploader sees a new image before any save uses it and an undo's image comes back. The third reads `asset_uses` under its own policy, its page's R, so a use on a page the viewer cannot read, in the trash for a reader, of a departed owner or hidden again, counts for nothing. Every clause reads the viewer functions or the preview as R does, so **Preview as** reads images as the previewed Player or the party.

**Uses stay in their budget (D-261208-110).** `uses_make` requires the page's W and asks `hoard_image_in_budget(image, page owner)` whether the image is of the page's own budget, so the database refuses an image of another budget in a body whatever the route checked. The policy cannot read `assets` itself: I, the read policy on `assets`, reads `asset_uses` back, so Postgres refuses the insert as infinite recursion, the class milestone 4 met (OPUS-25, D-261206-45), as round 1 confirmed on Postgres 17 (Appendix A). Since the app's role may call the definer directly, it answers true only to a caller who writes that budget in the scope's open campaign with no preview, for an image of that campaign in that budget, and false for everything else, so it tells no one more than reading their own budgets' images does. A DM page never uses a member's own image, and an only-me page never a DM's, so an image is counted where its writers read it whole and kept alive only by pages they write.

**Definers.** Triggers: `hoard_image_bytes_moved()` adds and subtracts an image's counted bytes in its budget's `image_bytes` row after each insert and delete on `assets`, only while the campaign and the owner exist, as `hoard_page_bytes_moved()` does. `hoard_image_gone()`, after each delete on `assets`, queues the image's files in `image_files_gone` while its campaign exists, and `hoard_campaign_images_gone()`, after a campaign's delete, replaces its rows there with one for its folder. `hoard_image_use_counted()`, after each insert and delete on `asset_uses`, updates its image's `uses`, and `unused_since` to null at the first use or to now when the last goes. `hoard_lock_page_images()`, before a page's delete, locks the images its uses name in ID order (section 6). `hoard_account_gone()`, after each delete on `users`, records the account's ID in `deleted_accounts`, so self-service and the admin command alike leave the record a restore needs (section 5.10). Called by the app: `hoard_image_in_budget()` above. `hoard_lock_images(ids)` locks, in ID order, those of the given images in budgets the caller writes, for a save and **Duplicate**, since the app's role may not lock `assets` rows itself. `hoard_keep_image(id)` sets an unused image's `unused_since` to now for a writer of its budget in an open campaign with no preview, which a reuse calls (section 5.2). `hoard_sweep_images(c)` deletes, with no scope and under the campaign's lock taken exclusively, at most 1,000 images of the campaign unused for 48 hours, and the `image_bytes` rows of departed owners left at 0, and answers each deleted ID with its pipeline, phone flag and counted bytes, which the line `images swept` adds up. `hoard_files_gone(c)` answers, with no scope, at most 1,000 queued files of a campaign, its folder first, and `hoard_files_moved(c, ids)` deletes the queue's rows the mover moved. `hoard_image_rows(c, ids)` and `hoard_campaign_rows(ids)` answer which of a folder's IDs still have rows, for the orphan sweep. Grown: `hoard_purge_due()` adds the campaigns with an image unused for 48 hours or files queued, `hoard_purge_campaign()` deletes at once the images of an owner who is neither a member nor departed any more, `hoard_join_campaign()` deletes a freed joiner's images with their pages, and `hoard_named_campaigns()` adds the campaigns whose images name the account as owner or maker. Each trigger function refuses any table but its own and takes no grant, as milestone 4's do. The catalog, no-scope and policy-text tests take every new table and function.

## 3. Settings

| Setting | Default | Bounds | What it does |
| --- | --- | --- | --- |
| `IMAGE_DIR` | `/data/images` in the image, `data/images` under the app's folder in development, which `.gitignore` gains | a folder the server can write | Where images live. The server makes `campaigns/`, `tmp/` and `trash/` there and refuses to start when it cannot write it, as `DATABASE_DISK_DIR`'s check stops a start |
| `IMAGE_BYTES_DMS` | 336 MiB (`352321536`) | 1 MiB to 64 GiB | The counted bytes a campaign's DM pages' images hold |
| `IMAGE_BYTES_PER_PLAYER` | 2 MiB (`2097152`) | 1 MiB to 1 GiB | The counted bytes each member's own only-me pages' images hold in one campaign |

So at the defaults a campaign counts at most `PAGE_BYTES_DMS` + `IMAGE_BYTES_DMS` + 2 × `MEMBERS_PER_CAMPAIGN` × (`PAGE_BYTES_PER_PLAYER` + `IMAGE_BYTES_PER_PLAYER`) + 32 MiB of history: 256 + 336 + 100 × 4 + 32 = 1,024 MiB, the 1 GiB (D-261208-106). A departed owner's images go with their departure's row (section 5.9), so the join's bound of members and departures bounds image budgets as it bounds page text. A campaign whose page text sits past a budget, as milestone 4c's recount can leave one (M4D-ASTRA-18), keeps its image budgets whole, so its total can pass 1 GiB until its pages shrink. `.env.example`, the `hoard` service's environment in `docker-compose.server.yml` and docs/operations.md gain all three. `EGRESS_PUBLIC_PROXY`, which production already requires, comes into use.

## 4. Routes

Under `/api/campaigns/:id/`, with milestone 3's session check, CSRF hook and request limiter. Every refusal is JSON `{error}` with `cache-control: no-store`.

| Route | Who | Body, then answer | Slow limits |
| --- | --- | --- | --- |
| `POST .../pages/:pageId/images` | a writer of the page | the image's bytes as `image/*`, at most 10 MiB, then `200 {image: {id, width, height, phone, still}}` | `images:new`, an intake slot |
| `POST .../pages/:pageId/images/fetch` | a writer of the page | `{url}`, then the same | `images:new`, `images:fetch`, a fetch slot |
| `GET .../images/:imageId/:size` | a member who reads it (I), previewable by its `preview` query | the WebP, `full` or `phone`, or `404 not_found` | `images:read`, 3,000 a minute a session |
| `GET .../pages/:pageId` (milestone 3's) | reader | gains `images: [{id, width, height, phone}]`, the facts of the images its body uses | |
| `POST .../pages/:pageId/body` (milestone 3's) | writer | the body may hold image nodes, and an image the page cannot use answers `400 image_refused` with `ids` | |
| `POST .../pages/:pageId/duplicate` (milestone 4's) | writer | the copy gains its source's uses | |

The upload route lives in a scope of its own with every body parser removed but a pass-through for `image/*`, so the handler reads the raw stream itself once it holds a slot and Fastify buffers nothing, as RaccoonVTT's does. `image/svg+xml` is refused with `415 unsupported_type` before a byte is read. Its content type is not one a cross-site form can send without a preflight, and the CSRF hook checks `Sec-Fetch-Site` on it as on every write. The image route reads its preview from the `preview` query rather than `x-hoard-preview`, since an `<img>` sends no header of its own: the global hook takes the query on that route alone, through the same `withViewer()` checks, and refuses it anywhere else with `400 previewing` (D-261208-117). On the image route, `x-hoard-preview`, or a `preview` query that is repeated, empty or not one string, answers `400 previewing` before `withViewer()`, so a malformed preview is never served as an ordinary request. Image GET and HEAD count against a per-session key of their own, `images:read`, 3,000 a minute as RaccoonVTT's `IMAGE_READS_PER_MINUTE`, and not against the everyday 600, so a few pages of images never spend what an autosave needs. `shared/apiErrors.ts` gains the codes of [Appendix D](#appendix-d-error-codes).

## 5. Flows

### 5.1 Who reads an image

I is the whole rule. A DM reads every image of the DMs' budget, and a member every image of their own, while they are a member. Anyone else reads an image while they read a page that uses it, in milestone 4's terms: a Player and a Viewer through a party page, a chosen Player through a page shared with them, never through a page in the trash, of a departed owner or hidden again. A change of membership, role or audience takes effect at the next request, so **Hide again** stops an image of that page from serving at once unless another page the reader still reads uses it. What a browser already fetched stays in its private cache for up to a year, until it is cleared, after **Hide again**, a removal, a role change, a session's expiry, **Sign out all other devices** and a password reset alike, since none of those reaches that device. Sign-out clears it with `Clear-Site-Data: "cache", "storage"`, and two narrowings shorten the rest: the image's answer says `Vary: Cookie`, so another account signed in on that browser asks again, and a `401` to a request whose cookie names no live session also sends `Clear-Site-Data: "cache"`, so a device whose session ended elsewhere clears its images at its next request. The words of a narrowing already say "anyone who read it may remember it" (D-261208-116, D-261208-133).

### 5.2 Adding an image: upload

The route takes these steps, in this order, each refusal before any cost the next would add:

1. The path's IDs as UUIDs, the type `image/*` and not SVG, and a `Content-Length` past 10 MiB refused with `413 too_large`.
2. In one short transaction: `writerRole()`, the campaign's lock in shared mode and the role and archive read again (`lockWriterRole()`), the page read under R with O, so a reader who does not write it meets `403 read_only` and anyone else `404 not_found`, then `409 campaign_archived` and `409 page_in_trash`. A full budget is not refused here, since a reuse adds nothing: step 6 refuses only growth. The transaction ends before a byte of the body is read.
3. The free-disk stop on `IMAGE_DIR`'s disk, `507 storage_full` under 2 GiB, read once in 10 seconds through milestone 3's `FreeDisk`.
4. The hourly limit, `429 rate_limited` with `limit: "images:new"`, then an intake slot, `503 busy` with `Retry-After: 2`, then the hour counted, as RaccoonVTT orders them, so a busy server spends no budget.
5. The body streamed to `tmp/<instance>/intake-<random>`, counted and hashed as it comes (`receiveToFile()`), cut off past 10 MiB, after 60 seconds, or under 32 KiB a second once 10 seconds have passed, and the connection closed on any refusal so Node never drains the rest.
6. Reuse: an image of the same budget with the same digest, read under I. Found, it skips steps 7 and 8. Not found, a budget whose `image_bytes` row is already at its limit answers `409 image_space` with `max`, before any decode.
7. Recognition by the first bytes (`file-type`): JPEG, PNG and APNG, WebP, GIF and AVIF, anything else `415 unsupported_type`. A file's name or its sent type decides nothing.
8. The decoder (section 5.4), which answers the full file, the phone file when the image is larger than 1,024 px, their sizes, and whether it had more than one frame.
9. A new image's files renamed from `tmp/` to their places, then one transaction: the campaign's lock shared, the page under W again (a miss reads why through `refusedWrite()`), the archive and the trash again, and the row read again by digest under that lock, which the sweep takes exclusively. Present, it is kept with `hoard_keep_image()` and answered, and any files this upload placed go: a reuse, or a twin upload that won. Gone, a reuse the sweep deleted after step 6, the transaction ends and the upload goes on to steps 7 to 9 as a new image, its temporary file still held. Otherwise the row is inserted `on conflict (campaign_id, owner_id, sha256) do nothing`, a conflict taken as a twin, and the budget's row read after the trigger moved the bytes: past its limit, the transaction rolls back with `409 image_space`.
10. `200 {image: {id, width, height, phone, still}}`, built from the row for a new image, a reuse and a twin alike, and the log line. The slot, the queue's place and every temporary file are given back in `finally`. Placed files are deleted only when the transaction is known to have rolled back. When its commit's answer was lost (`CommitOutcomeUnknown`), they stay whatever happened, and the orphan sweep takes them after 24 hours if no row committed.

Concurrent uploads near a budget's limit all pass step 6 and meet the row lock at step 9, where the first to commit wins, so a budget is never passed and no reservation is kept in memory (D-261208-115). A reuse adds nothing, so it passes at or above the limit, a lowered one included, and a retry after a lost answer gets the same image.

### 5.3 Serving

An `<img>` on the app's own pages sends the session cookie, which `SameSite=Strict` keeps off every other site's request, and a request with no session answers milestone 1's `401`. `GET .../images/:imageId/:size` runs `requireMember()` in `withViewer()`, so a preview reads as its viewer, then `projectImage()` in `project.ts`, one row under I. No row, a `size` other than `full` or `phone`, an ID that is no UUID, another campaign's image, a missing file and an image the viewer cannot read each answer the same `404 not_found`, status, headers and body, and nothing about which. `phone` for an image with no phone file serves the full one, which is at most 1,024 px. The file is opened from a path built from that row alone: `imagePath()` in `paths.ts` takes only the `ReadableImage` `projectImage()` returns (section 5.11). The answer carries RaccoonVTT's headers: `content-type: image/webp`, `x-content-type-options: nosniff`, `cross-origin-resource-policy: same-origin`, `content-security-policy: default-src 'none'; sandbox`, `content-length`, and `cache-control: private, max-age=31536000, immutable`, since an ID's bytes never change and no shared cache may keep an image that is checked per viewer, with `vary: Cookie` (section 5.1). A previewed answer is `no-store`, so the next preview asks again as its viewer. HEAD answers the same headers. Both count against `images:read` (section 4).

The page answer carries `images`, the ID, size and phone flag of each image its body uses, read through the uses under R, so the client sets `width`, `height` and `srcset` before the bytes come. The page's `<img>` lists both files in `srcset` with their widths, and `sizes` gives the column's width, so a narrow screen of ordinary density takes the phone file, lazily, and its `alt` is the node's. The browser chooses, so a phone with a sharp screen may take the full file: the phone file is a saving the browser may use, not a rule, and no `media` condition forces it (D-261208-114). The CSP's `img-src 'self' blob: data:` already admits it, and no image is ever loaded from another host.

### 5.4 The pipeline

**Where it runs (D-261208-111).** Decoding runs in a child process, `server/images/decoder.ts`, started by `child_process.fork()` at the first image and ended after 5 minutes idle, with an empty environment, so it holds no setting or secret of its own. It takes one job at a time over IPC, a path in `tmp/` and the format the parent recognized, and answers the files it wrote in `tmp/`. On Linux it writes 1000 to its own `oom_score_adj` first, so when the container nears its memory limit the kernel ends the decoder rather than the server. The parent keeps RaccoonVTT's queue in front of it, which holds 8 jobs counting the running one, so one runs and at most 7 wait, live uploads first, and gives each job 30 seconds: past them, or when the child exits, the parent kills it, answers the job and starts a new child for the next. A job past its time answers `503 busy` with `Retry-After: 5`, since the server may be the one that is slow, and a child that ends otherwise answers `422 bad_image` and logs `image decoder ended`. The child is no sandbox against code a decoder flaw might run, since it is the same user in the same container: it contains a crash, a runaway decode's memory and its time, and sharp no longer shares the server's thread pool with argon2. The child shares the container's one CPU, and whether it should also run at a lower priority is measured in commit 2, an option and not a rule.

**What it does.** As RaccoonVTT's `processImage()`: `sharp.block()` every loader and `unblock()` only `VipsForeignLoadJpegFile`, `PngFile`, `WebpFile`, `NsgifFile` and `HeifFile`, so a file read from disk is the only input and no other parser runs, `concurrency(1)` and `cache(false)`. An AVIF must be one plain coded image (D-261208-138), since `metadata()` gives its size after a `clap` crop and a grid's canvas while libheif decodes every coded frame whole. So for an AVIF the child first reads the file's own boxes, bounded: the first 16 top-level boxes, one `meta` box of at most 64 KiB, and at most 64 items and associations. It refuses with `422 unsupported_avif` a file whose primary item is not one coded `av01` image, a file holding any item other than that image, one alpha image of its size, and Exif or XMP metadata, which takes in a grid, an overlay (`iovl`) and a thumbnail, and a file with a `clap` crop. Then `metadata()` reads every image's header, and the child refuses an AVIF whose `ispe` disagrees with the size libheif reports. With the header read, it holds the image to the limit of its encoding as libvips reads it, whatever `file-type` said, from the format, `isProgressive`, `chromaSubsampling`, `channels`, `depth` and `hasAlpha`. Past it, `422 image_too_big`, before a pixel is decoded (D-261208-112, D-261208-136):

- JPEG: 100,000,000 pixels. A progressive JPEG, whose decoder keeps every coefficient, also at most 200 MiB of them: width × height × 2 bytes × its samples a pixel, 1 for grey, 1.5 for 4:2:0, 2 for 4:2:2 and 4:4:0, 2.5 for YCCK at 4:2:0, 3 for 4:4:4, and 4 for CMYK or any sampling the header does not name. So about 69.9 million pixels at 4:2:0, 34.9 million at 4:4:4 and 26.2 million for CMYK.
- PNG and APNG: 100,000,000. An interlaced PNG, which the decoder holds whole, also at most 200 MiB for that copy: width × height × its channels × 1 byte a sample, or 2 at 16 bits, a palette counted as the 3 or 4 channels it opens to. So about 69.9 million pixels for 8-bit RGB, 52.4 million for 8-bit RGBA and 26.2 million for 16-bit RGBA.
- GIF 50,000,000 and WebP 32,000,000, counted on the canvas, so an animated one with small frames counts the same.
- AVIF: 12,600,000 at 8 bits without alpha, so a phone's 12 MP photo of 4,032 × 3,024 passes, and 6,000,000 with alpha or more than 8 bits, counted on the one coded image the rule above allows.

Then `failOn: 'warning'`, so a damaged file is refused rather than half read (`422 bad_image`), `limitInputPixels` at the same limit, `timeout({seconds: 25})`, `autoOrient()`, a resize to fit 2,048 px with no enlargement, and `webp({quality: 82})`, then the phone file from the original to fit 1,024 px when the full one is larger. Only the first frame is read, so an animated image becomes its first frame and the answer says `still: true` (D-261208-113). sharp writes no metadata unless asked, so EXIF with GPS, XMP, ICC profiles, comments and any bytes after the image are gone, and the output holds only decoded pixels, which also undoes a polyglot.

**Why those limits.** Round 1 measured each encoding the review named at its limit, in a fresh process with the steps above ([Appendix A](#appendix-a-measured-numbers)). A baseline JPEG shrinks as it loads, so a 100 MP one, CMYK included, peaked at 118 MiB, about 60 over the process's start. A plain PNG reads in strips, at most 310 MiB at 100 MP and 16-bit RGBA. A progressive JPEG and an interlaced PNG hold one whole copy, and at their limits peaked at 201 to 412 MiB. GIF, WebP and AVIF hold a whole frame too, and AVIF costs about 20 to 55 bytes a pixel by its bits, alpha and sampling, more as a grid of large tiles. Round 2 found that a grid or cropped AVIF under 1 KB passed the limit by its header and reached 693 to 1,044 MiB, and the box rule above refuses each in under a millisecond. So every image that passes peaked under 450 MiB, the highest an interlaced 16-bit RGBA PNG at 412 MiB, and the `hoard` container's memory limit rises from 768 MiB to 1,024 MiB to hold that beside the server (D-261208-126). At RaccoonVTT's one limit of 100 million, a 1,794-byte AVIF took the process to 2,171 MiB, and the review measured 1,004 MiB for a 4.3 MB interlaced 16-bit PNG. A phone's photo passes as it is: a 48 MP JPEG took 407 ms and 108 MiB, and a 12 MP AVIF 638 ms and 345 MiB.

**What the client does first.** As RaccoonVTT's `prepareImageUpload()`, a picked or pasted picture larger than 2,048 px is drawn down to it in the browser, upright, and encoded as JPEG, or PNG when it has transparency, and the smaller of that and the original is sent. A phone's HEIC photo reaches the server as the JPEG its browser draws. Hoard's copy changes one thing (D-261208-138): every AVIF the browser can decode is drawn, whatever its size, and the drawing is sent even when the original is smaller, so a phone's grid, cropped or 10-bit AVIF arrives as one plain image. An AVIF the browser cannot decode goes as it is, and a refusal of it asks for a JPEG or PNG (Appendix C). This spares a phone's data and the server's slots and is never a trust boundary: the server checks and re-encodes everything.

### 5.5 Fetch by address

`POST .../pages/:pageId/images/fetch` takes `{url}` and runs section 5.2's steps 1 to 4, with a fetch slot, 4 on the server and 1 an account, in place of the intake slot, and `images:fetch` beside `images:new`. Then RaccoonVTT's `validateImageUrl()` and `fetchPublicImage()`, copied, with one change: each hop goes to an address the app checked (D-261208-118). The URL is parsed, at most 2,048 characters, `https:` on the default port, no userinfo, a DNS name with a dot and no IP literal, else `400 bad_url`. For each hop the app looks the name up itself, A and AAAA, by DNS over HTTPS at `cloudflare-dns.com`, the resolver squid already uses, through the strict port, refuses the name when any address it answers is in the reserved list below or it answers no IPv4 address, and sends squid's public port (3129) a `CONNECT` to one of its IPv4 addresses, with the name as the request's `Host` and as the TLS server name, so the certificate is checked for the name. Squid never resolves on that port, so no answer can change between the check and the connect. The lookup asks `https://cloudflare-dns.com/dns-query` for the name's `A` and then its `AAAA` records with `accept: application/dns-json`, so it needs no parser of DNS's wire format. Each answer is read to at most 64 KiB, must come with status 200 and parse as JSON with `Status` 0 and an `Answer` list, and only its records of the asked type are read, at most 32, each parsed as an address. Any other status, an ill-formed or oversized answer, more records, a timeout or an error fails closed as `fetch_failed`. Each hop's `CONNECT` goes through a fresh connection, closed after it and never reused for another name, so the certificate is always checked for the name the hop asked for. Each request goes out with an explicit undici dispatcher, never an environment variable, asks for image types with `accept-encoding: identity` and the user agent `raccoon-hoard image fetch`, and follows at most 3 redirects by hand, each looked up and checked as the first, within 10 seconds for every hop, its lookup and the whole body, and at most 10 MiB by `Content-Length` and again as it streams. Every failure after the URL's own check, a name that answers a reserved address or none, a failed lookup, squid's refusal, a timeout, a status other than 200, a compressed answer, a bad redirect, is the same `422 fetch_failed`, so the asker learns nothing of the network behind the proxy, while a body past the cap is `413 too_large` and bytes that are no image `415 unsupported_type`. The body then takes steps 6 to 10. Nothing of the address is stored or logged, and the image never links to its host, since a hotlinked image would tell that host who reads the page.

**The proxy (D-261208-118).** `docker/squid.conf` opens the public port for a `CONNECT` to an IPv4 literal on 443 alone, four decimal parts of 0 to 255 with no leading zero: `http_access deny public_port !public_literal` comes first, so squid never looks up a name sent to that port, and `http_access allow public_port` comes after its reserved-range denies and its `deny CONNECT !SSL_ports`. `docker/egress-entrypoint.sh` always adds `cloudflare-dns.com` to the strict port's names. Squid reads a numeric host such as `127.1`, `2130706433` or `012.0.0.1` as the dotted address it names before any rule, `012` as octal 10, so each meets the reserved lists as that address, and the literal check refuses one such as `1.2.3.4.5` (Appendix A). The app sends only the dotted address it checked. The reserved list is every entry of the IANA IPv4 and IPv6 special-purpose address registries that is not globally reachable, with multicast, the deprecated site-local `fec0::/10`, 6to4's `2002::/16` and NAT64's `64:ff9b::/96`, which can carry a private IPv4 address, beside them ([Appendix B](#appendix-b-the-schemas-security-sql)). `2001::/23` is denied whole and `192.0.0.0/24` too, deliberately overblocking the few globally reachable allocations inside them (AMT, AS112, ORCHIDv2 and a few anycast addresses), which no image host uses. The app's check of each answer reads the same list, `isPublicAddress()` in `server/egress.ts`, and so does development's lookup: without squid, the public dispatcher is the guarded direct agent milestone 1 built, which connects to the address its lookup checked. `server/egress.ts` grows to RaccoonVTT's `createEgress()` with both dispatchers and `untilAborted()`.

**Why the app resolves.** The app's networks are internal, so Docker's embedded DNS answers it service names alone: on a throwaway internal network with an isolated gateway, an outside name answered `EAI_AGAIN` and `1.1.1.1` could not be reached (Appendix A). A lookup by DNS over HTTPS through the strict port needs no host setup and no new network, and it pins the address the app checked, which closes the gap docker/squid.conf notes, where squid checks one answer and could connect to another at a record's expiry edge. It is the strongest of the three ways round 1 weighed, so the weaker two are not needed: rules shipped with the proxy's container would need it to hold `NET_ADMIN` and an image with a firewall tool, and a pinned `negative_dns_ttl` with RaccoonVTT's host firewall rules leaves an expiry edge and a step outside the compose file. Those two host rules on `br-hoard-egress` stay a recommended extra in milestone 10's self-hosting guide. The lookup tells Cloudflare's resolver the name, as squid's own lookups did.

### 5.6 The editor

**Adding an image.** **Image** in the formatting bar, after **Table** with Lucide's `image` icon and its words in the tooltip, and "Image" in the `/` menu, open **Add an image**: **Choose a picture**, which opens the device's picker (`accept` lists the five types), and **Or paste its address** with **Add**. The image goes in as a block after the block holding the cursor, or in place of an empty paragraph. A paste of image files puts each at the cursor, a drop at the drop point, at most 10 a paste or drop, with "Only the first 10 images were added." for the rest, and the editor sends their uploads one at a time, since an account holds one intake slot.

**Pasted HTML (D-261208-119, D-261208-134).** A paste keeps pictures and drops decorations. An outside `img` whose declared width or height is at most 48 px, or that carries one of the emoji markers Appendix C lists, becomes its `alt` text in place, cleaned as a description is. Every other `img` becomes an image block, placed after the paragraph it sat in. Then the paste allowlist keeps `img` with `alt`, `src` and Hoard's own `data-hoard-image`, `data-hoard-campaign` and `data-hoard-owner`, and drops every other attribute, `srcset` among them. An image copied in Hoard carries its ID, its campaign, as `data-hoard-page` carries a page's, and its budget, `dms` or the copier's own account, and no address, so pasted into another app it shows nothing. Pasted into a page of the same campaign and budget, the image node keeps its ID. Anywhere else, another budget or another campaign, the editor reads the picture from the image's address in its own campaign, which the device may already hold and which answers only while this account reads it, and uploads it as a new image of this page's budget, so a Player can copy a party page's picture into their own notes, counted against their own budget. A read that fails drops the image with the words below. An `https:` `src` from anywhere else is fetched by address, a `data:` image of one of the five types is uploaded from its bytes, and any other `src` is dropped with "Some pasted images couldn't be added. Upload them instead." Each image to add keeps its place, and `handlePaste` owns the one transaction that puts it there. The paste's parse rule reads each such image as a transient marker. `handlePaste` takes every marker out of the slice, noting where each stood and its source, fits what is left with `pasteFits()`, maps each marker's place into the document as it will be, checks that document with `checkBody()`, and dispatches once, with the adding states' decorations at those places, so no document ever holds a marker. Uploads and fetches start only after that dispatch, so a refused paste sends nothing. `transformPasted` cannot do this, since it takes and returns only a slice, before any transaction exists. Should a marker ever reach a save, `checkBody()` refuses a node without a version 4 ID on the client and the server alike, so the worst case is a held save. ProseMirror still parses pasted HTML in its detached document, where nothing loads, so no address in a paste is requested before the server's fetch.

**The adding state.** Until the server answers, the image is a widget decoration, not a node: the picture the device has, through a `blob:` address revoked when the state ends, dimmed, with "Uploading…" or "Fetching the image…" and **Cancel**, which aborts the request. The answer puts the image node at the decoration's mapped place as one step of the undo history. A refusal takes the decoration away and shows its words in the editor's status line (Appendix C). Since a decoration is no part of the document, an autosave, a device copy or another tab never sees an image without its ID.

**Alt text (D-261208-123).** An image added from a file asks at once, under it, "Describe this image for someone who can't see it", with a fetched or pasted image's own `alt` filled in. Tapping a writer's image shows its bar: **Description** and **Remove image**. An image without a description shows writers a chip **Add a description**, words with an icon, and readers an empty `alt`, read as decorative. Typed, pasted and fetched descriptions are cleaned as `cleanTitle()` in `shared/pages.ts` cleans a title, control characters and line breaks made spaces and direction marks removed, and cut to 300 code points, so a pasted `alt` never refuses a save. The description saves with the body.

### 5.7 Saves and uses

The body save keeps milestone 3's steps and adds one plan and one sync. After the link plan, `planImages()` reads the image IDs the canonical body holds, the page's stored uses, and each new ID among the images of the page's own budget readable under I. Any other, missing, deleted, of another budget or another campaign, answers `400 image_refused` with those IDs, the same for each, and nothing is written. After the update and the link sync, `hoard_lock_images()` locks every image the sync will count, the dropped and the added together, in ID order, before any use changes, and the sync deletes the uses the body no longer holds and inserts the new ones, whose trigger counts each image's uses, and then the page's bytes are stored as before, each use counting 128 bytes. The growth check before the update counts the uses the plan leaves, so a save that only adds images meets the free-disk stop and the page's budget as added text does. A save applied before answers from `applied()` with nothing planned. The editor and a device copy never turn a refused image into something else: the editor holds the save with "An image here isn't available to this page, so your changes aren't saved. Remove the image to save them." and **Remove image**, and a copy waits, marked, until the page opens, as D-261206-46 has a refused mention wait (D-261208-121). Since a paste across budgets or campaigns uploads a copy (section 5.6), this meets an image deleted by the sweep, or a body forged or written by an older build.

**Duplicate** locks the source's images the same way, then writes a use of the copy for each image the source's body holds, in the copy's transaction, read under W from the source, and adds no image: a copy is always of its source's budget (D-261206-17). Moving a page to the trash keeps its uses, so its images stay counted and serve to its writers, and **Restore** brings them back to its readers. **Delete now** takes the campaign's lock exclusively before any page, link or image lock, as the purge and every delete of many pages already do, so no save runs beside it. Without that, a save holds a link row from `applyLinks()` before it locks its images, while a page's delete locks its images in its before-delete trigger and then waits on that link through `on delete set null`, a cycle sorted image IDs cannot break. **Delete now**, the purge and a campaign's deletion take the uses with the page, after that trigger locks its images in ID order, which marks images left with none unused.

### 5.8 Device copies, offline and previews

A device copy holds the body as JSON, so an image in it is its ID and description, never its bytes, and no image's bytes are kept in `localStorage`, IndexedDB or a cache the app writes (D-261208-120). While the browser is offline, **Image** is off with "You can add images once you're back online.", and a paste or drop of an image says "You're offline, so the image wasn't added." An upload in flight when the connection drops is answered by its own refusal, `upload_aborted` or a network error, with "The upload was interrupted. Try again." A copy sent after its images were swept meets `image_refused` and waits as section 5.7 says. A tab in **Preview as** never edits, and its image addresses carry `preview`, so the preview shows only what the previewed device would load. The read generation of milestone 4 needs nothing new: an image is a fresh request, and its `404` deletes no copy.

### 5.9 Members, roles and the trash

A DM made a Player or a Viewer stops reading the DMs' images, but those on pages they still read. A Player made a DM reads the DMs' and keeps their own. A member who leaves or is removed reads nothing at their next request, and their only-me pages, with their images' uses, wait 30 days for the purge as milestone 3 has them, so a member who returns within them finds their images. When the purge has taken a departure's last page and its row, after the 30 days or at once for a freed seat, the same transaction deletes that owner's images, with no 48 hours, and their files wait in the trash for backups, so a departure's images leave the bound when its row does (section 3). A freed owner who rejoins before the purge runs has their pages and images deleted by the join itself, so a rejoined owner reads none of them. Deleting an account deletes its own images with its only-me pages, through the owner's cascade, and deleting a campaign deletes its images with it, and in both the delete triggers queue the files for the trash (section 5.10), from the app or the admin command alike. An archived campaign serves its images and takes no new one (`409 campaign_archived`).

### 5.10 Cleanup

**The sweep (D-261208-122).** An image with no use, since its upload or since its last use went, is deleted 48 hours later. The hourly cleanup of milestone 3, one minute after each start and then hourly, asks `hoard_purge_due()`, which now also names campaigns with such images, and for each runs `hoard_sweep_images()` in a transaction of its own after the page purge, under the campaign's lock taken exclusively, at most 1,000 images a call, calling again while a call is full. Its delete triggers take each image's bytes from its budget and queue its files, and the line `images swept` names the campaign, the count and the bytes. The 48 hours let an undo, a device copy or a page left open bring an image back, and a reuse of the same bytes restarts them, so an upload's answer is always followed by 48 hours in which a save can use it.

**Moving files.** No file moves on a deletion's word alone. The mover runs after each sweep, purge, account deletion and campaign deletion, and in each hourly cleanup, and reads the queue itself in a transaction of its own: `hoard_files_gone()` answers the files a committed deletion left, a campaign's folder first, the mover moves each to `trash/<today>/` under its own path, and `hoard_files_moved()` deletes those rows. Only a deletion that committed leaves a queue row, so a deletion whose commit's answer was lost moves nothing until the queue says it committed, and a file is never moved while its row lives. A move merges into a trash day that already holds the campaign's folder, and it is safe to repeat: a file already in the trash and gone from its place counts as moved, so a mover cut off midway finishes on its next run. The line `image files moved` gives the count.

**The trash and backups (D-261208-127).** The hourly cleanup also deletes each trash day whose last moment is more than 48 hours past, as RaccoonVTT's `purgeTrash()` does, so a file goes at least 48 hours after its row. `docker/backup-images.sh`, copied from RaccoonVTT's `docker/backup.sh`, backs up the database and the image files together, one run at a time: it dumps the database, lists the files the dump's image rows name, copies each from its place or, when it was deleted since the dump, from the trash, and writes the backup's completion record last, only when every listed file was copied. Its restore checks that the backup holds every listed file, restores the dump, and puts each file where its restored row expects it, never in the trash, so an image deleted after the dump comes back with its row. It runs as a `backup` service under a compose profile, so it starts only when asked, with the assurance case's containment: the database's network alone, so no route out, a read-only root, no capabilities, and never the app's key, since `SECRET_KEY` is not in its environment.

**Deleted accounts at a restore (D-261208-137).** A restore must not bring back an account its owner deleted, so account deletion now records the account's ID, and nothing else, in `deleted_accounts`, through a trigger on `users` that the app's role cannot read or write. Each backup copies those IDs to a list beside its backups. A restore, with the app stopped, reads that list and the current database's record, restores the dump, writes every ID back into the record, and deletes again each account still present, its email links by address and the account by its cascade, before it reports done. A campaign whose only DMs are such accounts came back because its deletion or hand-over came after the dump, and a campaign keeps at least one DM, so the restore deletes it first, its files queued for the trash, and names it for the operator. That loses its other members' pages from the dump, which the restore was already rolling back, rather than bring back a deleted account or make another member its DM. One residual stays: an account deleted after the newest backup comes back when the database itself is lost, since its record went with it. docs/operations.md gives the backup and restore commands, says that a copy that leaves the server is encrypted first, with `gpg --symmetric --cipher-algo AES256` and a passphrase kept apart from the copy, and says the image volume holds up to about 3 times its live images under steady churn, the live ones and two days of deleted ones, an estimate for budgets that stay the same size. Milestone 10's backup service runs the script nightly.

**Orphans.** A file whose row never committed or was deleted while the server stopped is found by the orphan sweep, which once a week, and at boot after an hour, lists each campaign folder, asks `hoard_image_rows()` and `hoard_campaign_rows()` which IDs still have rows, and moves to the trash the files and folders without one that are older than 24 hours, so an upload whose files are placed but whose row is still to commit, or whose commit's answer was lost, is never touched. A line `image files cleaned` gives the count.

### 5.11 The projection and how a route that skips it is caught

`project.ts` stays the one module that reads image facts for an answer: `projectImage()` for the image route, `projectImages()` for a page's `images`, and `copySource()`'s uses for **Duplicate**. `server/images/` may read what a write decides on, its budget's rows for reuse, its `image_bytes` row and the IDs a save checks, and nothing else, and milestone 3's source test grows to `assets`, `asset_uses` and `image_bytes` with that allowlist. `server/images/paths.ts` builds every path under `IMAGE_DIR`: `imagePath()` for a read, from the branded `ReadableImage` that `projectImage()` returns and nothing else, and `storedImagePaths()` for the writers, from an image's campaign, ID, pipeline and phone flag, which the upload's placing, the mover, the trash and the orphan sweep use. It also builds the `tmp/<instance>/` paths, which the intake, recognition and the decoder child read. Two source tests cover `campaigns/` and `trash/`: one fails any file but `paths.ts` that builds a path under them, and the other any file but `server/images/serve.ts` that opens one there for reading, so a new route cannot serve a file without a row read under I. The route catalog test fails until each new route is in the twin catalog or on the no-content list, and the twins compare every image route for every viewer (section 12).

**Same answers.** For a Player or a Viewer, the image route answers an image of a hidden page exactly as a made-up ID. An upload's answer, time, hourly spend and refusals depend only on the asker's own budget and the server's load, never on what other budgets hold, so a Player's upload of a picture only a DM page holds is a new image of the Player's, refused or not by the Player's own limit. Hourly limits and budgets never depend on another member. The intake slots, 2 a campaign and 4 on the server, the queue and the decoder are shared load: a Player's upload may meet `503 busy` while another member uploads, a residual that tells them uploads are in flight and nothing about images, counts or budgets (D-261208-135). A save's `image_refused` names only IDs its writer sent. The page answer's `images` lists only the images its readable body holds.

## 6. Locks and races

1. Every write keeps milestone 3's order and adds images after the page's row: budget locks, the campaign's lock in shared mode, the page's row, then image rows, then the page's budget row. A save and **Duplicate** lock every image they will count, the dropped and the added together, in ID order through `hoard_lock_images()`, before any use changes, and **Delete now**, the purge and the cascades lock a page's images in ID order through its before-delete trigger, under the campaign's lock taken exclusively, so no save holding a link row runs beside them (section 5.7). So two writes that touch the same images always take them in one order and never deadlock. An upload's commit takes the campaign's lock shared, then its one image row, then its budget's `image_bytes` row. The sweep holds the campaign's lock exclusively, so no save, upload or **Duplicate** of that campaign runs while it deletes, and a save that checked an image before the sweep began inserts its use before the sweep can start.
2. A use's insert and delete update its image's `uses` under that image's row lock, so concurrent saves count exactly, and the table's check holds `uses = 0` exactly when `unused_since` is set.
3. Two uploads of the same bytes to one budget meet at the unique key: one inserts, the other finds the conflict, keeps the winner and deletes its own files. Two uploads to one budget near its limit serialize on the `image_bytes` row their triggers update, and the later reads the earlier's bytes before it commits.
4. Files are placed before their row commits and moved to the trash only from the queue a committed deletion leaves. A crash or a lost commit answer between leaves a file without a row, which the orphan sweep takes after 24 hours, and never a row without its files, except by an operator's hand, which the image route answers as `404` and logs.
5. The decoder takes one job at a time, and the parent's queue, slots and temporary files are released however a job ends: answered, refused, timed out, crashed or abandoned by a client that went away.
6. Deleting a page for good cascades into its uses after milestone 4's history lock, so it takes image rows after `history_bytes` and before `page_bytes`, the order a save keeps. Account deletion locks every campaign `hoard_named_campaigns()` names, which now includes those whose images name the account, before its cascade.

A deterministic test holds two connections at the lock: page P drops image A and adds B while page Q drops B and adds A, and both commit. Milestone 3's randomized saves test grows to images over two app instances: uploads and reuses to each budget, saves that add and remove images, **Duplicate**, trash and restore, **Delete now**, purges and sweeps with the clock moved, role changes, departures, freed seats and rejoins. After every commit it checks that each budget's `image_bytes` equals the sum of its images' counted bytes, that each image's `uses` equals its rows and `unused_since` is set exactly when they are none, that each body's image IDs equal its page's uses, that no use joins two budgets, that no image in use was deleted, that every row's files exist, that each campaign's budgets stay within the 1 GiB sum however many members join, leave and are freed, and that each member's image route answers 200 for exactly the images the model gives them. The decoder's parent has one randomized test of its own over jobs, answers, crashes, timeouts, aborts and idle exits, whose invariants are that each job is answered once, that no temporary file outlives its job, and that slots, queue and child return to rest.

## 7. Limits

| Bound | Value | When reached |
| --- | --- | --- |
| An upload's body | 10 MiB, 60 seconds, 32 KiB a second after the first 10 | `413 too_large`, `408 too_slow`, `400 upload_aborted` |
| Types | JPEG, PNG and APNG, WebP, GIF, AVIF, by their bytes, SVG refused before reading | `415 unsupported_type` |
| Pixels | An AVIF only as one plain coded image, read from its boxes (`422 unsupported_avif`). By the header, before decoding: 100 million for JPEG and PNG, with at most 200 MiB of coefficients for a progressive JPEG and of the whole copy for an interlaced PNG, 50 million for GIF, 32 million for WebP, and for AVIF 12.6 million at 8 bits without alpha and 6 million with alpha or more bits (section 5.4), so every image that passes peaked under 450 MiB | `422 image_too_big` |
| A decode | 30 seconds, one at a time, 7 waiting | `503 busy` with `Retry-After` |
| Stored sizes | the full file at most 2,048 px on its longer side, the phone file 1,024 px, WebP quality 82, the first frame | |
| Budgets | `IMAGE_BYTES_DMS` 336 MiB for a campaign's DM pages, `IMAGE_BYTES_PER_PLAYER` 2 MiB for each member's own pages, counted as section 1 says | `409 image_space` with `max` and `cap`, at step 6 or at the commit, never for a reuse |
| New images | 120 an hour per account (`images:new:<account>`), and 240 an hour for a campaign's DM pages together (`images:new:dms:<campaign>`), in memory, as RaccoonVTT's hourly limits are, reuses and refusals after the slot included | `429 rate_limited` with `limit: "images:new"` |
| Fetches | 30 an hour per account (`images:fetch:<account>`), within `images:new`, and 4 at once on the server, 1 an account | `429`, `503 busy` |
| Intake slots | 4 on the server, 2 a campaign, 1 an account | `503 busy` with `Retry-After: 2` |
| Image reads | 3,000 a minute a session (`images:read`), apart from the everyday 600 | `429 rate_limited` |
| A fetch | `https:` on 443, a DNS name whose every address is public, at most 2,048 characters, 3 redirects, 10 seconds, 10 MiB | `400 bad_url`, `422 fetch_failed`, `413 too_large` |
| Free disk | 2 GiB on `IMAGE_DIR`'s disk | `507 storage_full` before the body is read |
| A body | 100 image nodes, a description of 300 code points | `400 invalid_body` |
| A paste or drop | 10 images | the rest dropped with words |
| Unused images | 48 hours, then deleted, and their files 48 hours more in the trash | |

**Counting (D-261208-106, D-261208-107).** Each budget is counted in `image_bytes` by its trigger and checked at the upload's commit under that row's lock, so it holds at every commit. Lowering a budget deletes nothing: a budget at or past its limit refuses only new images, never a reuse, and removing images frees their bytes 48 hours after they leave every page. The probe's 12 MP photo counts about 670 KiB, so the DMs' 336 MiB holds about 500 of them, more of real photos, which hold less noise than the probe's, and a member's 2 MiB about 3, which milestone 6 revisits with notes and the Journal (D-261208-132). Images per budget are bounded by the budget through the 5 KiB each counts at least, about 69,000 for the DMs at the default, and uses by the page budgets through the 128 bytes each counts.

**Slots per account, not per address (D-261208-115).** RaccoonVTT counts an upload's slot and hour per address because anyone with a room's password can make sessions. Hoard's uploads come from accounts, and a table's phones often share an address, so a count per address would make a Player's refusal depend on the DM's uploads. The DMs' hourly count per campaign covers only DM pages, which every DM reads.

## 8. Screens

They follow ux-pass.md section 2 and milestones 3 and 4: phones first, 44 px targets and 16 px fields, labels that never wrap, one crest-yellow action per area, words with every icon, and color never alone. [Appendix C](#appendix-c-screen-states-and-words) gives each state's words.

- **The formatting bar and `/`:** **Image** after **Table**, and "Image" in the menu, hidden where the editor is read only.
- **Add an image** (a sheet on a phone, a popover under the bar from 1,024 px): **Choose a picture**, the primary action, the address field with **Add**, and the line "JPEG, PNG, WebP, GIF or AVIF, up to 10 MB."
- **The adding state:** the picture dimmed at its place with "Uploading…" or "Fetching the image…" and **Cancel**.
- **An image in the body:** as wide as the text column at most and never wider than its full file, its height kept from its facts before it loads. For a writer, a tap selects it and shows **Description** and **Remove image**, and **Add a description** when it has none. For a reader, the picture alone, with its description as `alt`.
- **The description field:** "Describe this image for someone who can't see it", placeholder "A rusted key on a velvet cushion", **Save** and **Cancel**, 300 code points with a count from 250.
- **Refusals** show in the editor's status line, and a held save above the body with **Remove image**, as milestone 3's refusals do.

The browser tests take each state at 320, 360, 390 and 768 px and at 1,280 px, with a portrait and a panoramic image, a 300-character description and a 40-character display name, and fail on sideways overflow, a wrapped label or a target under 44 px.

## 9. Logs

Every event is one info line with IDs only ([Appendix E](#appendix-e-log-lines)): an image added, with its counted bytes and whether it was fetched or reused, a refusal by the pipeline or a fetch, with its code, an ended decoder at warn, each campaign's sweep, the orphan sweep and the trash days emptied. No line holds an image's address or any part of it, its file name, its digest, its description, a page's title or a body. Squid's own log names each address an image was fetched from and the lookups' resolver, which docs/operations.md says beside the public port. The log canaries add a description, an address and a file name through every new flow.

## 10. Where the code comes from

**From RaccoonVTT at `282963d130ec`, copied (D-261208-102):** each file's header names that commit and its source path, and [Appendix G](#appendix-g-files-copied) lists what changes. `receiveToFile()` and `tempFile()` from `server/assets/upload.ts`, `validateImageUrl()` and `fetchPublicImage()` from `fetchPublic.ts`, `createEgress()`, `untilAborted()` and the rest of `egress.ts` into Hoard's `server/egress.ts`, `ProcessingQueue`, `configureSharp()`, the loader list and `processImage()`'s steps from `process.ts`, `IntakeSlots` and `Semaphore` from `slots.ts`, `WindowLimiter` from `limits.ts`, `AssetError` from `errors.ts`, `ASSET_HEADERS` and `sendVariant()` from `serve.ts`, `trashDay()` and `purgeTrash()` from `store.ts`, `docker/backup.sh` as `docker/backup-images.sh`, and on the client `checkImageFile()`, `prepareImageUpload()`, `checkImageUrl()` and the sizing and orientation helpers from `client/features/images/`, with the words of its `errors.ts` rewritten in Hoard's voice. RaccoonVTT's content-addressed store, its file locks, `RoomQuota`, `AssetService`, its library cleanup and its kinds are not copied: Hoard stores a row's own files and counts budgets in Postgres.

**Into core later.** Core holds no image pipeline code (`core/rules/image.ts` holds the image reference a stat block carries, which `statBlockFields.defaultImage` reads), and moving these modules first would need a core tag reviewed on its own, which RaccoonVTT, whose tests pin core's shared files, would take too, before Hoard's milestone could start. The pure parts, the URL check and fetch, the body intake, the slots, the queue, the window limiter, the guarded and checked lookups and the encoding limits, are proposed for one core tag after milestone 10, reviewed with RaccoonVTT, starting with the encoding limits, since the probes' findings reach RaccoonVTT's pipeline too (section 14, Appendix F).

**New in Hoard:** the tables, policies, triggers and definers, `server/images/` (the decoder child and its parent, the encoding limits, the intake, the budget, the routes' steps, `paths.ts`, serving, the sweep, the mover, the trash and the orphan sweep), the lookup by DNS over HTTPS and the checked `CONNECT`, `projectImage()` and `projectImages()`, the image node, `planImages()` and the uses sync, the editor's image block, bar button, adding state, description field and paste and drop handling, and the tests of section 12.

**Dependencies.** `sharp` 0.35.5 and `file-type` 22.3.0, RaccoonVTT's pins, each exact, installed with pnpm under `minimumReleaseAge`, with RaccoonVTT's `pnpm-workspace.yaml` overrides for `file-type`'s dependencies where the lockfile needs them. sharp ships libvips in its `@img/sharp-linux-*` packages, which the Dockerfile's `prod-deps` stage installs for the image's own platform on its glibc base, so the image installs no system libvips. The runtime stage makes `/data/images` owned by `node` before `USER node`, so a new named volume starts writable, and sets `IMAGE_DIR` there. `docker-compose.server.yml` mounts the volume `hoard-images` at `/data/images` and raises `hoard`'s memory limit to 1,024 MiB.

## 11. Hooks for later milestones

[Appendix I](#appendix-i-hooks-for-later-milestones) says where secrets, co-editing, players' pages, sessions, search, stat blocks, export and import, backups and the v1 features hook into this note.

## 12. Tests

Milestones 3 and 4's suites and file names, and RaccoonVTT's image fixtures made by script, never shipped art.

| Requirement | Test | Suite |
| --- | --- | --- |
| Schema | Applies twice to a fresh database and once to milestone 4's (`server/fixtures/schema-m4.sql`), the format stays 1, and the checks refuse a digest that is not 32 bytes, sizes past 2,048, negative uses, `uses = 0` without `unused_since` and the reverse, a missing `still`, two rows of one budget with one digest while two budgets may hold it, a use or an image naming another campaign's row, and a queue row with an ID but no pipeline, and `hoard_page_bytes()` counts 128 bytes a use | integration |
| Catalog and no scope | `assets`, `asset_uses`, `image_bytes` and `image_files_gone` in `rls.itest.ts`, every new definer checked as every definer is, `hoard_image_in_budget()`, `hoard_lock_images()` and `hoard_keep_image()` answering nothing for a Viewer, a reader who does not write the budget, a preview, an archived campaign, another campaign and another budget, each trigger function attached to a temporary copy of its table refused, the app's role refused any update or delete on `assets`, any write on `image_bytes`, any read or write on `image_files_gone` and any column grant beyond Appendix B's, the purge definers answering nothing in a scope, no scope reading any new row, and the policy-text test finding W in every write policy and the viewer functions in I alone | integration |
| Image access | Random campaigns, roles, role changes, departures, rejoins, account deletions, pages of every audience in and out of the trash, previews and images of both budgets with random uses, against a model: I for every member and every preview, a DM's and a Player's use of their own budget's image inserted as the app's role, as Appendix A's run did, writes of uses across budgets refused by the policy, and a Viewer and a non-writer refused every insert | property, integration |
| Projection | From commit 1, grown in each commit: `projectImage()`, `projectImages()` and the page answer's `images` for every viewer, each Player previewed and the party, equal an independent model's, and a change confined to images, uses and pages a viewer cannot read changes none of that viewer's outputs | property, integration |
| Twins | The upload, fetch and image routes and their HEADs join `TWIN_ROUTES`. The twins differ in every image, use, file and budget row the viewer cannot read, bytes, sizes, descriptions and IDs among them, and the image route is called for every image ID either twin holds, a made-up one and one of the other campaign, for every viewer and preview, with the same status, headers but `Date`, body bytes and rate-limit spend. A Player uploads the bytes of an image only a hidden DM page holds, and the answers match | property, integration |
| Route catalog and sources | Every new route placed, the source test for `assets`, `asset_uses` and `image_bytes`, and the path tests failing a file other than `paths.ts` that builds a path under `campaigns/` or `trash/` and a file other than `serve.ts` that opens one there for reading, while the intake and the child read their `tmp/` files | integration, unit |
| Canaries | Hidden images' descriptions, IDs, sizes and counted bytes, and fetched addresses, found in no answer to a viewer who cannot read them and in no log line | integration |
| Same answers | The image route's `404` for an unreadable image byte for byte equal to a made-up ID's, a bad size's, another campaign's and a row with its file removed. A Player's upload, fetch, reuse, refusals and hourly spend equal whatever the DMs' images and budget hold. `image_refused` naming only what was sent | integration, property |
| Recognition and decoding | Each allowed type passes. SVG by type and by bytes, HTML, PDF, TIFF, BMP, HEIC, a JPEG named `.png` with an SVG type, and a polyglot refused or re-encoded. Every input of Appendix A's tables, made by script, at its encoding's limit passes under 450 MiB and one row past it is refused before decoding, a 4,032 × 3,024 AVIF passing, a plain AVIF with alpha passing, and a grid AVIF, an overlay, a crop, a tile and a plain image whose `ispe` understates its frame, a one-tile grid whose tile is larger than its canvas and a file whose `meta` box passes its bounds each refused before decoding, with round 2's inputs among them, a header claiming 60,000 by 60,000 refused in milliseconds, a truncated file refused, EXIF orientation applied, and the output read back holding no EXIF, GPS, XMP, ICC profile, comment or trailing bytes. An animated GIF keeps its first frame with `still`. The full and phone sizes, the phone file only past 1,024 px | unit, integration |
| The decoder | A child killed mid-job, one that hangs past 30 seconds, one that exits at start and one that ends idle, each answered with the right code while the next job runs, an empty environment in the child, and on Linux the child's `oom_score_adj` at 1000. The randomized test of section 6 | unit, property |
| Intake | Past 10 MiB by header and by stream, too slow after the grace, aborted, SVG refused before a byte is read, the connection closed on every refusal, no parser buffering the body, slots per account, campaign and server, the queue's 7 waiting, the hourly limits spent only after a slot, a paste's uploads sent one at a time, and the free-disk stop | integration |
| Budgets | Each budget apart, the counted bytes rounded to 4 KiB with the row's 1 KiB, `409 image_space` at step 6 and at the commit, two uploads racing at the limit on two connections making one image, a reuse costing nothing and answered at the limit, above a lowered limit and after a lost answer, a reuse at a full budget while the sweep runs never inserted past the budget or answered for a deleted image, a budget lowered refusing only growth, a Player's limit untouched by the DMs' images, and the mutant that reads the DMs' row for a Player killed | integration |
| Reuse | The same bytes in one budget making one row, by two writers and by a retry, in two budgets or two campaigns making two, a reuse restarting the 48 hours, a reuse the sweep deleted after step 6 made again as new, and its answer equal to a new image's, `still` included, for an animated image's reuse, retry after a lost answer and twin | integration |
| Saves and uses | Uses following the body at every save, `image_refused` for a missing ID, another budget's, another campaign's and a swept one alike with nothing written, a save applied before answering without a plan, **Duplicate** copying uses, the trash keeping them, **Delete now** and the purge dropping them, the two-connection swap of section 6, a save of page P that changes its link to trashed page Q and drops image A racing **Delete now** of Q, which also uses A, on two connections, both answered, and section 6's randomized test | integration, property |
| Serving | The headers of section 5.3 with `vary: Cookie`, `no-store` on refusals and previews, `Clear-Site-Data: "cache"` on a `401` whose cookie names no live session and not on one with no cookie, `images:read` at 3,000 a minute apart from the everyday 600, HEAD, the phone file's fallback, **Hide again** stopping an image at the next request, a page in the trash hiding its images from readers alone, a departure, each role change, an archived campaign serving, no session `401`, and the preview's `preview` query: a Player previewed equal to the Player's own answers, a non-DM `403 dm_only`, `x-hoard-preview` and a repeated, empty or non-string `preview` query on the image route `400 previewing`, and the query refused on every other route with `400 previewing` | integration |
| Fetch by address | Each URL rule refused as `bad_url` before any request, squid's public port through the pinned image refusing a `CONNECT` by name and one to a representative address of every reserved range of Appendix B, `127.1`, `2130706433`, `012.0.0.1` and `1.2.3.4.5` refused with no lookup, the app refusing a name whose lookup answers one such address among public ones, no IPv4 address or nothing, an oversized, a malformed and a slow answer each failing closed, and connecting to the checked address through a fresh connection with the certificate checked for the name, a redirect to a reserved address, a fourth redirect, 10 seconds, 10 MiB by header and by stream, a compressed answer and a non-image each refused with its code, every network failure the same `fetch_failed`, and `isPublicAddress()` and the development dispatcher refusing the same representative addresses | integration, unit |
| Cleanup | An image swept 48 hours after its last use and not a minute before, an upload never used swept 48 hours on, a page in the trash keeping its images, **Restore**, an undo bringing an image back inside the 48 hours and a save after the sweep meeting `image_refused`, the sweep deleting an image between a reuse's lookup and its commit, after which the upload makes it again as new, a departed member's images kept for a rejoin within 30 days and deleted at once with their departure's row, a freed seat's images deleted at its purge and at a rejoin before it, repeated join, leave and free cycles never passing the 1 GiB sum, an account's and a campaign's deletion moving their files, a lost commit answer for an upload, a sweep and an account's deletion each moving and deleting no file in both outcomes, a trash move into a day that holds the campaign's folder and a mover cut off and run again, a start racing another instance's first upload after a long idle and leaving it whole, the sweep and a save on two connections, files in the trash and the trash's days emptied after 48 hours, and the orphan sweep leaving a file under 24 hours old | integration |
| Backups | A backup during a sweep that moves one of its files still good, a backup missing a listed file never counted good, a restore that puts a file from the trash back at its row's place, a restore that deletes again an account deleted after its dump, through self-service and the admin command alike, deleting first and naming a campaign whose only DM it was, `deleted_accounts` written only by its trigger and refused to the app's role, and the `backup` service's compose entry holding only the database's network, a read-only root, no capabilities and no `SECRET_KEY` | integration |
| Editor schema | The image node pinned attribute by attribute, random documents with images round-tripping and passing `checkBody()` again, and a description with a ZWJ emoji, a ZWNJ and a U+200B passing, and mutations past 100 images, a description past 300 code points or with a control character, U+2028 or U+2029, an ID that is not a version 4 UUID and an extra attribute refused without a throw | unit, property |
| Paste and drop | Files pasted and dropped at their places, 10 at most, uploaded one at a time, HTML with outside images fetched in place, a Discord or Slack emoji and a small wiki icon becoming their `alt` and a photo inside text becoming a block after its paragraph, a pasted `alt` with U+200B kept and one with a line break cleaned, Hoard's own copy keeping its ID in its campaign and budget and uploaded again into another budget, and from DM page to DM page and own page to own page across two campaigns, a `data:` image uploaded, a marker never reaching a save, a paste the bounds refuse sending no request, a paste into a list item and a table cell placing each image at its mapped place, an AVIF the browser can decode sent as its drawing even when the original is smaller, and one it cannot decode sent as it is and refused with words that ask for a JPEG or PNG, hostile HTML with `srcset`, `javascript:`, `blob:` of another origin and SVG loading nothing, and the browser test finding no request leave the page but to the app's own routes | unit, browser |
| Device copies and offline | A copy holding IDs and descriptions only, nothing of an image in any storage the app writes, **Image** off offline with its words, an upload cut by the connection, a decoration never reaching a save, a copy or another tab, and a copy whose image was swept waiting with **Remove image** | unit, browser |
| Browser protections | No `securitypolicyviolation` or Trusted Types error through adding, describing, copying, pasting, dropping, previewing and reading images, and every `blob:` address revoked | browser |
| Every route, every role | Each new route as DM, Player, Viewer, another campaign's member, signed out, with a made-up ID and previewing | integration |
| Logs, CSRF | The canaries of section 9 through every new flow, and the upload and fetch routes refusing a cross-site request, `text/plain` and a form's types | integration |
| Flows end to end | A DM adds an image from a file, a paste, a drop and an address, describes it, shares the page with Bree, who sees it, hides it again, after which Bree's image answers `404`, previews as Bree and as a Viewer, and duplicates the page. Bree adds a picture to her own page and copies the party's picture into it | browser |
| Narrow screens | Every state of Appendix C at the four widths and 1,280 px | browser |

## 13. Build plan

One commit per creation point, each with its tests, FEATURES.md, docs/operations.md, `.env.example` and the compose file where it changes, and the assurance case's claims it makes true, from "must" to "does", with links. Six commits, on one bookmark, so no split is needed (D-261208-101).

1. `feat(db): images and their uses under row-level security`, with the four tables, I and the policies, the triggers and definers of section 2, **Delete now**'s exclusive lock, `hoard_page_bytes()` counting each use, `hoard_purge_due()`, `hoard_purge_campaign()`, `hoard_join_campaign()`, `hoard_named_campaigns()` and the grants grown, `server/fixtures/schema-m4.sql`, and the Schema, Catalog and no scope, and Image access rows, with the Projection row's model for images seeded as the owner.
2. `feat(images): upload an image for a page and serve it to the page's readers`, with the dependencies, the Dockerfile's folder, the compose volume and memory, the three settings, `server/images/` with the decoder child, the AVIF box rule, the encoding limits, intake, slots, limits, budgets, `paths.ts` and serving, the upload and image routes, the preview's query, `images:read`, the `401`'s `Clear-Site-Data`, `projectImage()` and `projectImages()`, the page answer's `images`, both source tests, each route in the twin catalog, and the Recognition and decoding, Decoder, Intake, Budgets, Reuse, Serving, Same answers, Twins and Canaries rows for uploads.
3. `feat(editor): add images to a page with a description`, with the image node, `checkBody()`'s bounds, `handlePaste`'s one transaction, the client's AVIF redraw, `planImages()` and the uses sync with `image_refused`, **Duplicate**'s uses, **Image** in the bar and `/`, **Add an image**, files from the picker, paste and drop, the client's drawing down, the adding state, the description field, the image bar, copies within Hoard and across budgets, `data:` images, offline words, held saves and waiting copies, and the Saves and uses, Editor schema, Paste and drop, Device copies and offline, Browser protections and Flows rows for those.
4. `feat(images): add an image from its address through the egress proxy`, with `server/egress.ts`'s public dispatcher, the lookup by DNS over HTTPS and the checked `CONNECT`, squid's public port for address literals, `cloudflare-dns.com` on the strict port and the IANA ranges, the fetch route, **Or paste its address**, outside images in pasted HTML, the egress integration test against the pinned squid image, and the Fetch by address row.
5. `feat(images): delete images no page uses after 48 hours`, with `hoard_sweep_images()` in the hourly cleanup, the mover and its queue, the trash and its purge, the orphan sweep, docs/operations.md's Images section with the disk's estimate, and the Cleanup row.
6. `feat(ops): back up and restore the database with its image files`, with `docker/backup-images.sh`, the `backup` service under its compose profile and its containment, `deleted_accounts` and its trigger, the restore's deletions, docs/operations.md's backup, encryption and restore steps, and the Backups row.

## 14. Choices the sources leave open

Where the sources leave room and no owner decision was needed, the design chooses in these places, each explained where it is made: the folder layout (1), 4 KiB blocks and 1 KiB a row (1), the 100 images a body (1), 2,048 and 1,024 px and quality 82 (5.4), the 30-second decode and 5-minute idle (5.4), the 200 MiB whole copy, the AVIF limits and the 450 MiB peak they keep (5.4), the client drawing down to 2,048 px (5.4), the AVIF box reader's bounds (5.4), the user agent's words, the lookup's resolver and its bounds (5.5), the 10 images a paste (5.6), 300 code points of description (5.6), the 24 hours before an orphan moves and the queue's 1,000 a call (5.10), the hourly, read and slot numbers (7), and the words (Appendix C). The probes found that RaccoonVTT's single 100-million-pixel limit lets an AVIF of under 2 KB take 2 GiB, and a progressive JPEG or an interlaced PNG of a few MB take 0.7 to 1 GiB, which reaches RaccoonVTT's own pipeline, so the reports pass it on as a follow-up for RaccoonVTT.

## 15. Decisions

Decided as the owner would, from the sources and earlier decisions. Each names what it rejected and why.

- **D-261208-101. Images are one milestone of six commits.** Rejected: a split, which the size does not need, since six commits sit inside the nine one review carries well. Why: each commit lands a whole step, and milestone 4c follows as planned. Amended in round 2 from five: the backup and restore are a creation point of their own (FABLE-28).
- **D-261208-102. The pipeline's modules are copied from RaccoonVTT into Hoard now, each with a header naming the commit, and the pure parts are proposed for core after milestone 10.** Rejected: moving them into core first, which needs a core tag reviewed on its own and taken by RaccoonVTT too, holding this milestone up, for modules Hoard changes (encoding limits, per-row files, a child process, a checked lookup). Why: earlier milestones copied this way, and the parts that stay the same are clear only once both apps run them. mvp.md's and build-plan.md's rule that shared code arrives through core records this as its one exception until then, linked here.
- **D-261208-103. Images are files on a volume, one set for each row, named by the row's random ID under its campaign's folder, and Postgres holds their facts.** Rejected: bytes in Postgres, which hold a pool connection and the whole image in the server's memory for every request, swell every dump, and depart from RaccoonVTT's served files. Also rejected: RaccoonVTT's content-addressed files shared across rooms, which need a lock per file and a reference check across every campaign that row-level security hides from the app's role, and would share one campaign's files with another. Why: no file is ever shared, so placing, serving and deleting need no lock across rows, and a campaign's deletion moves one folder.
- **D-261208-104. An image belongs to the budget of the page it is added for, and the same bytes make one image only within one budget of one campaign.** Rejected: reuse across a campaign, under which a Player's upload of a picture a hidden DM page holds would answer faster, with that image's ID, and without spending space, telling the Player what the DMs hold. Also rejected: reuse across campaigns. Why: every writer of a budget reads all of it, so no reuse tells anyone anything, and D-261202-29 holds for images.
- **D-261208-105. In this milestone a Player, and a promoted DM, add images to their own only-me pages against their own budget, and a Viewer adds none.** Rejected: DMs only until milestone 6, which leaves players' pages without the editor's images and a player's Character page without its portrait. Why: a member's own pages already have the whole editor, the budget keeps a Player's refusals their own, and milestone 6's audiences on those pages need no change to the serving rule.
- **D-261208-106. Images have budgets of their own, `IMAGE_BYTES_DMS` 336 MiB and `IMAGE_BYTES_PER_PLAYER` 2 MiB, which fill the 1 GiB with page text and history at the defaults, and no campaign-wide total is enforced.** Rejected: counting images in `page_bytes`, where a DM's pictures would stop text from saving, and one total for the campaign, under which a Player's upload would be refused for what the DMs hold. Why: each budget is read whole by its writers, and the operator's sum stays the 1 GiB.
- **D-261208-107. An image counts each file rounded up to 4 KiB and 1 KiB for its row, and a use 128 bytes of its page's text.** Rejected: the files' sizes alone, under which tiny images grow rows and files with almost no count, and uncounted uses, about 225 MiB of rows at the page caps with 100 in every page. Why: the count follows the disk, every image costs at least 5 KiB, which bounds the rows, and every collection has a bound counted where its writers read it.
- **D-261208-108. An image node holds the image's ID and description, and uses are rows per page the server writes from each saved body, with no handles.** Rejected: handles per page as `page_links` keeps them, which hide nothing from a reader who receives the picture anyway, add a map to every save and fetch one picture again for each page. Why: m3's Appendix H and the assurance case name an asset ID in the document, and the rows give the policies what to read.
- **D-261208-109. An image serves to a writer of its budget and to a member who reads a page that uses it, through the policies, with one `404` for everyone else.** Rejected: RaccoonVTT's visible set computed in the app, which Hoard's policies already are. Why: the rule is exploration.md's rule 5, and the policies also hold it for a route that forgets to.
- **D-261208-110. A body holds only images of its page's own budget, and a copy into another budget uploads the picture again.** Rejected: uses across budgets, under which one budget's image is counted while another's page shows it and keeps it alive with pages its owner cannot see. Why: counts stay with the readers who see them whole, and a Player still copies a party page's picture into their notes.
- **D-261208-111. Decoding runs in a child process, one image at a time, ended past 30 seconds and started again after a crash, which raises its own `oom_score_adj`.** Rejected: decoding in the server's process as RaccoonVTT does, where the probe's 1,794-byte AVIF took 2,171 MiB and a decoder crash would end every request, and worker threads, which share the process's native memory and crash with it. Why: a hostile file is the threat model's own row, and the child contains its crash, its memory and its time.
- **D-261208-112. Each image has a pixel limit set by what its header says of its encoding, read before decoding: 100 million for a baseline JPEG and a plain PNG, at most 200 MiB of the whole copy a progressive JPEG or an interlaced PNG needs, 50 million for GIF, 32 million for WebP, and for AVIF 12.6 million at 8 bits without alpha and 6 million with alpha or more bits.** Rejected: one limit of 100 million, which the probe measured at 2,171 MiB for AVIF, 660 MiB for WebP and 558 MiB for GIF, and round 0's one limit per format, under which the review measured 681 MiB for a progressive JPEG and 1,004 MiB for an interlaced 16-bit PNG that passed. Why: every image that passes peaked under 450 MiB (Appendix A), while a phone's 48 MP JPEG and 12 MP AVIF still pass. An AVIF is counted on its one plain coded image, since D-261208-138 refuses the shapes whose decoded size the header hides.
- **D-261208-113. An animated image keeps its first frame, and the answer says so.** Rejected: keeping animation, whose frames multiply the decode's time and the stored bytes, 6.8 MB for the probe's 100-frame GIF. Why: a page's pictures are portraits, maps and handouts, and v1 may add moving images on purpose.
- **D-261208-114. Two sizes, the full one at 2,048 px and a phone one at 1,024 px, WebP at quality 82, chosen by `srcset`.** Rejected: RaccoonVTT's map sizes up to 8,192 px, which Map pages bring later with pan and zoom. Why: a page's column is under 800 px, 2,048 covers its sharpest screen, and mvp.md asks for phone sizes.
- **D-261208-115. Uploads are limited per account and, for DM pages, per campaign, with slots per account, campaign and server, and the budget is checked at the commit under its row's lock.** Rejected: RaccoonVTT's counts per address, under which a Player's upload at a table would wait on the DM's, and its in-memory reservations, which the row lock makes unneeded. Why: D-261202-29, and the database holds the bound at every commit.
- **D-261208-116. An image is cached privately for a year, as its bytes never change, refusals and previews are not cached, and the browser's cache is the stated residual of Hide again, a removal, a role change, a session's expiry, Sign out all other devices and a password reset, narrowed by `Vary: Cookie` and by `Clear-Site-Data: "cache"` on a `401` to a dead cookie (D-261208-133).** Rejected: revalidating every view, a request and a query for each image each time a page opens on a phone. Why: a reader's device asks only for images in bodies it receives, sign-out clears the cache, a device whose session ended elsewhere clears it at its next request, and the narrowing's words already say readers may remember.
- **D-261208-117. The image route takes a preview from its `preview` query, through the same checks as the header.** Rejected: serving a preview's images as the DM, which shows the same pixels today but is not the previewed path. Why: **Preview as** is the viewer's own path, and an `<img>` sends no custom header.
- **D-261208-118. Fetch by address follows RaccoonVTT's rules, except that the app looks each name up itself by DNS over HTTPS through the strict port, checks every address, and has squid's public port connect only to the address it checked, every failure after the URL's own check is one `fetch_failed`, and the reserved ranges are the IANA special-purpose registries' entries that are not globally reachable, with `2001::/23` denied whole.** Rejected: fetching on the client and uploading, which a page's CSP forbids and which hands the outside host the reader's address. Also rejected: squid resolving names on the public port, which leaves the gap between its check and its connect (M4B-SEC-02), rules in the proxy's container, which need `NET_ADMIN` and a firewall tool there, and a pinned `negative_dns_ttl` with host firewall rules, which leaves an expiry edge and a step outside the compose file. Why: the app's internal networks resolve no outside name (Appendix A), so a lookup through the strict port is the one way to pin the address without host setup, and the port must not open with a known path to private addresses.
- **D-261208-119. A paste keeps each image in its place: Hoard's own within its campaign and budget by ID, others uploaded or fetched, at most 10, and decorations become text (D-261208-134).** Rejected: putting pasted images at the paste's end, which loses where the writer had them, and dropping them as milestone 3 did. Why: mvp.md's "from a paste".
- **D-261208-120. No image is added offline, and a device keeps only IDs and descriptions.** Rejected: keeping picked files in IndexedDB until the connection returns, private bytes on the device whose bound and clearing at sign-out would need a design of their own. Why: the brief's rule, and uploads need the server anyway.
- **D-261208-121. A save with an image its page cannot use is refused with `image_refused`, and the editor holds it until the image is removed.** Rejected: dropping the image without a word, or turning it into text. Why: D-261206-46 holds a refused mention the same way, and nothing the writer put in goes without their choice.
- **D-261208-122. An image with no use is deleted 48 hours after its last use went, by the hourly cleanup under the campaign's lock, and an orphan sweep runs weekly.** Rejected: mvp.md's weekly cadence for the deletion itself, which returns a budget's space up to 9 days late, and deleting at once, which an undo, a device copy or a backup would meet. Why: the 48 hours are mvp.md's, the hourly cleanup already runs, and mvp.md's v1 cleanup is needed now, since the budgets would otherwise fill with removed images. A departed owner's images go at once with their departure's row, since nobody can use them then and the join's bound counts departures only while their rows exist.
- **D-261208-123. A description is 0 to 300 code points on one line, asked for after each image, and writers see "Add a description" on an image without one.** Rejected: a required description, which stops a paste of many images and refuses decorative ones. Why: mvp.md's alt text, with the asking that makes it likely.
- **D-261208-124. An image is a block, wherever a block may stand, 100 to a body.** Rejected: images inside a line of text. Why: a block is what a page's pictures are, and it keeps the schema and the phone's layout plain.
- **D-261208-125. No image library in this milestone.** Rejected: a list of a campaign's images to pick from, which needs its own projection, delete flow and words. Why: copy and paste reuse an image within a budget, and v1 can add a library.
- **D-261208-126. The `hoard` container's memory limit rises to 1,024 MiB.** Rejected: 768 MiB, which leaves the server about 320 MiB beside the decoder's 450 MiB peak. Why: the probes' numbers leave the server about 570 MiB under load, and the kernel ends the decoder first (D-261208-136).
- **D-261208-127. Deleted files wait 48 hours in the image trash, and `docker/backup-images.sh`, from RaccoonVTT's `docker/backup.sh`, copies the files a dump names from their place or the trash, counts the backup only when it holds every one, and restores each where its restored row expects it.** Rejected: unlinking at once, which a backup taken across a deletion would miss, and copying the volume after the dump, which can miss a file moved between its two folders' scans and restores deleted files into the trash, where the image route cannot find them and the trash's purge deletes them. Why: RaccoonVTT's rule and script, and milestone 10's backup service runs the same script nightly.
- **D-261208-128. mvp.md's "stored under their hash" reads as reused by their hash within a budget and stored under the server's own name, and its v1 cleanup moves into the MVP.** Rejected: hash-named files, which need D-261208-103's rejected locks. Why: the point of both is that no name a user sends reaches the disk and the same bytes are kept once, which this keeps. exploration.md's "Content-addressed WebP variants" and policies.md's "names from hashes" read the same way, each with a note linked here.
- **D-261208-129. No log line holds an image's address, file name, digest or description.** Rejected: logging the fetched host, which squid's own log already names for the operator. Why: an address can carry a token or say what a group reads.
- **D-261208-130. Demo mode's switch for fetches and large uploads is v1's, with demo mode.** Rejected: a setting now. Why: exploration.md section 14 places demo mode in v1.
- **D-261208-131. The probe's AVIF finding goes to RaccoonVTT as a follow-up, and Hoard ships its own limits now.** Rejected: waiting for a shared fix in core. Why: Hoard may not ship a known 2 GiB decode, and RaccoonVTT's pipeline is its own lanes' to change.
- **D-261208-132. 2 MiB of images a member stays for milestone 4b, and milestone 6 revisits it with notes and the Journal.** Rejected: a larger default now, which would pass the 1 GiB sum. Why: the 1 GiB sum is J's, an operator can raise the setting, and Players' pages are only-me until milestone 6.
- **D-261208-133. Images may stay in a device's private cache for a year, with the full residual stated and FABLE-5's two narrowings.** Rejected: revalidating every view (D-261208-116). Why: whoever already saw an image keeps what they saw however it is cached, and revalidating every view costs a phone a request per image.
- **D-261208-134. A paste keeps pictures and drops decorations: an outside image of at most 48 px or marked as an emoji becomes its `alt` text, and every other image becomes a block and a fetch.** Rejected: Fable's rule (every inline image becomes text), which astra and sol showed loses real pictures, and fetching everything. Why: emoji and icons from chat apps and wikis would otherwise split paragraphs and spend the hour's fetches, while a picture inside pasted text is still a picture J's mvp asks to keep.
- **D-261208-135. The two upload slots a campaign stay, and the claim is corrected.** Rejected: dropping the campaign's slots, which lets one campaign hold all four of the server's. Why: fairness between campaigns on one server matters more than one member's wait, and the wait tells no one anything about images.
- **D-261208-136. Images past the new per-encoding limits are refused with `image_too_big`, and the container stays at 1,024 MiB if the measured peaks allow.** Rejected: a larger container, which every server would pay for. Why: a hostile or unusual encoding must not take the container, and phone photos still pass. The measured peaks allow it: every image that passes peaked under 450 MiB (Appendix A), once D-261208-138 refuses the grid and cropped AVIFs that took a decoder past 1 GiB.
- **D-261208-137. Milestone 4b's restore ships with the record of deleted accounts it needs: account deletion records the account's ID, and a restore deletes those accounts again before the app serves anything.** Why: the assurance case says a restore never brings back an account its owner deleted. A restore that returns deleted email addresses, password hashes and notes is a privacy failure, not a gap to document. Rejected: shipping the restore with a manual step (Fable's recommendation), since `delete-account <email>` cannot find a restored account by ID and refuses a sole DM (astra), leaving the restore to milestone 10, since the image trash's 48 hours rest on a backup that can be restored, and a restore tested but kept out of docs/operations.md until milestone 10 (Fable's second option), for the same reason: the image trash's 48 hours promise a restore that works.
- **D-261208-138. An AVIF must be one plain coded image: the server refuses a grid, an overlay or a cropped AVIF with words, and the client redraws every AVIF it can decode before upload, so a phone's photo still arrives.** Why: counting coded pixels needs box arithmetic the server would have to trust, while refusing is a rule that cannot be fooled, and the redraw keeps phone photos working (M4B-ASTRA-14). Rejected: counting coded pixels across tiles, and assuming the browser always redraws, which the copied `prepareImageUpload()` does not.

## Appendix A. Measured numbers

**The pipeline, round 0**, measured on 2026-12-07 on the design machine (Apple silicon, macOS) with Node 26.14.0, `sharp` 0.35.5 (libvips 8.18.7) and `file-type` 22.3.0, installed in an empty folder outside the repository. Each input went through the steps of section 5.4 in a fresh process with RaccoonVTT's `configureSharp()`, its five loaders and one limit of 100 million pixels: `file-type`'s sniff, then the full file and the phone file, each `autoOrient()`, a resize to fit 2,048 and 1,024 px and `webp({quality: 82})`. Time is the whole job, and peak memory the process's largest resident size (`process.resourceUsage().maxRSS`), the median of 3 runs, 2 for the largest. A process with sharp loaded and nothing decoded peaked at 64 MiB, and every sniff took 1.2 to 1.8 ms. The photos are made by script, blurred Gaussian noise, which compresses worse than a real photo, so their WebP sizes are a ceiling. The probe's scripts and their output are kept outside the repository.

| Input | File | Result | Time | Peak |
| --- | --- | --- | --- | --- |
| 12 MP JPEG photo, 4,032 × 3,024 | 2.9 MB | full 2,048 × 1,536 in 577 KB, phone 106 KB | 293 ms | 104 MiB |
| 48 MP JPEG photo, 8,064 × 6,048 | 11.7 MB | 416 KB, 25 KB | 370 ms | 112 MiB |
| The same with EXIF orientation 6 | 11.6 MB | 1,536 × 2,048, upright | 445 ms | 121 MiB |
| 3 MP PNG photo | 6.4 MB | 450 KB, 153 KB | 265 ms | 96 MiB |
| 12 MP AVIF photo, 4,032 × 3,024, 4:4:4 | 1.5 MB | 587 KB, 114 KB | 589 ms | 349 MiB, under round 0's one limit of 100 million: round 0's AVIF limit of 12 million refused it, and round 1's passes it at 345 MiB |
| 48 MP AVIF photo | 4.6 MB | 398 KB, 29 KB | 2,078 ms | 1,122 MiB |
| 48 MP WebP photo | 6.0 MB | 341 KB, 21 KB | 639 ms | 330 MiB |
| 100 MP PNG of one color, 10,000 × 10,000 | 311 KB | 7.5 KB, 1.9 KB | 294 ms | 149 MiB |
| The same with EXIF orientation 6 | 312 KB | upright | 833 ms | 161 MiB |
| 100 MP PNG of one color with transparency | 406 KB | | 619 ms | 211 MiB |
| 100 MP GIF of one color | 68 KB | | 986 ms | 558 MiB |
| 100 MP WebP of one color with transparency | 182 KB | | 506 ms | 660 MiB |
| 100 MP AVIF of one color | 1,794 bytes | | 1,065 ms | 2,171 MiB |
| 16.8 MP AVIF of one color, 4,096 × 4,096 | 587 bytes | | 287 ms | 444 MiB |
| 36 MP WebP of one color with transparency | 65.5 KB | | 286 ms | 365 MiB |
| PNG one row past 100 MP | 311 KB | refused, "Input image exceeds pixel limit" | 2.3 ms | 65 MiB |
| PNG whose header claims 60,000 × 60,000 | 74 bytes | refused the same way | 2.3 ms | 65 MiB |
| The 12 MP JPEG cut in half | 1.5 MB | refused, "premature end of JPEG image" | 26 ms | 90 MiB |
| GIF of 100 frames, 400 × 400 | 21.8 MB | the first frame, 74 KB | 32 ms | 92 MiB |
| The same with `animated: true` | | a strip of 400 × 40,000, 6.8 MB | 2,565 ms | 126 MiB |

**What round 0 shows.** Over the 64 MiB a process starts with, a baseline JPEG costs under 60 MiB whatever its size, since it shrinks as it loads to no more than about twice the size asked for, a plain PNG about 0.9 to 1.5 bytes a pixel at 8 bits, since it reads in strips, GIF about 5 and WebP 6 to 8, which hold a whole frame, and AVIF 21 to 23. So under one limit of 100 million, any member could take a decoder past 2 GiB with a file of under 2 KB. Round 0 then set one limit per format, which the review showed was not enough: a progressive JPEG and an interlaced PNG within it are held whole and reached 681 and 1,004 MiB, so round 1 measured every encoding below. A refusal by the limit costs about 2 ms, before any pixel is decoded, and a damaged file under 30 ms. The 12 MP photo's two files count 577,536 and 106,496 bytes rounded to 4 KiB, and 1,024 for the row, 685,056 in all.

**The pipeline, round 1**, on 2026-12-07 on the same machine, install and pipeline, one process at a time: each input's header read first and held to section 5.4's limit for its encoding, then the full and the phone file. Inputs are flat colors made by script, since these decoders' memory follows the header's sizes and not the content, the grid AVIFs written by a script of their own around tiles sharp encoded, since no grid encoder was installed, and sharp's AVIF encoder writes 4:4:4 unless asked for 4:2:0. Peak is the median of 3 runs, with the highest of the 3 beside it.

| Input at its limit | File | Peak, median and highest |
| --- | --- | --- |
| Baseline JPEG 4:2:0, 100 MP | 586 KB | 109, 110 MiB |
| Baseline JPEG 4:4:4, 100 MP | 1.17 MB | 110, 110 MiB |
| Baseline CMYK JPEG, 100 MP | 1.56 MB | 118, 118 MiB |
| Progressive JPEG 4:2:0, 69.9 MP (8,360 × 8,360) | 411 KB | 306, 308 MiB |
| Progressive JPEG 4:4:4, 34.9 MP (5,912 × 5,912) | 410 KB | 311, 312 MiB |
| Progressive grey JPEG, 100 MP | 391 KB | 285, 287 MiB |
| Progressive CMYK JPEG, 26.2 MP (5,120 × 5,120) | 616 KB | 316, 317 MiB |
| PNG, 8-bit RGB and RGBA, 100 MP | 1.35, 1.97 MB | 147, 151 and 228, 244 MiB |
| PNG, 16-bit RGB and RGBA, 100 MP | 2.66, 4.30 MB | 236, 250 and 303, 310 MiB |
| Interlaced PNG, 8-bit grey, 100 MP | 139 KB | 201, 201 MiB |
| Interlaced PNG, 8-bit RGB, 69.9 MP | 978 KB | 324, 341 MiB |
| Interlaced PNG, palette, 69.9 MP | 68 KB | 329, 340 MiB |
| Interlaced PNG, 8-bit RGBA, 52.4 MP (7,240 × 7,240) | 1.05 MB | 393, 393 MiB |
| Interlaced PNG, 16-bit RGB, 34.9 MP | 949 KB | 332, 342 MiB |
| Interlaced PNG, 16-bit RGBA, 26.2 MP | 1.15 MB | 395, 412 MiB |
| GIF, 50 MP (10,000 × 5,000) | 34 KB | 361, 367 MiB |
| Animated GIF, 3 frames on a 50 MP canvas | 102 KB | 354, 372 MiB |
| WebP lossy, 32 MP (8,000 × 4,000) | 57 KB | 230, 232 MiB |
| WebP lossy with alpha, 32 MP | 58 KB | 291, 291 MiB |
| WebP lossless with alpha, 32 MP | 1.3 KB | 261, 261 MiB |
| Animated WebP, 3 frames on a 32 MP canvas | 175 KB | 289, 290 MiB |
| AVIF, 8-bit 4:2:0, 4,032 × 3,024 | 589 bytes | 308, 313 MiB |
| AVIF, 8-bit 4:2:0, 12.6 MP (4,100 × 3,073) | 675 bytes | 323, 324 MiB |
| AVIF, 8-bit 4:4:4, 12.6 MP | 673 bytes | 361, 363 MiB |
| Grid AVIF, 8-bit 4:2:0, 2 × 2 tiles, 4,032 × 3,024 | 789 bytes | 318, 321 MiB |
| Grid AVIF, 8-bit 4:4:4, 2 × 2 tiles, 12.6 MP | 819 bytes | 415, 422 MiB |
| Grid AVIF, 8-bit 4:4:4, 6 × 8 tiles of 512 px, 12.6 MP | 2.6 KB | 245, 249 MiB |
| AVIF with alpha, 4:4:4, 8, 10 and 12 bits, 6 MP (2,828 × 2,121) | 905 to 987 bytes | 268, 272 and 343, 344 and 342, 346 MiB |
| Grid AVIF with alpha, 4:4:4, 8 and 12 bits, 2 × 2 tiles, 6 MP | 1.3, 1.4 KB | 297, 297 and 385, 398 MiB |
| Round 0's 12 MP AVIF photo, 48 MP JPEG photo and 3 MP PNG photo | 1.5, 11.7 and 6.4 MB | 345, 349 and 108, 110 and 91, 92 MiB |

**What round 1 shows.** Every input that passed in round 1 peaked under 450 MiB, the highest a 12.6 MP grid AVIF of two by two 4:4:4 tiles at 422 MiB, with the process's start at 58 to 59 MiB. Round 2 refuses every grid AVIF (D-261208-138), so the grid rows above no longer pass, and the highest that passes is the interlaced 16-bit RGBA PNG at 412 MiB. A baseline JPEG costs about 60 MiB over the start at 100 MP, CMYK included. A progressive JPEG and an interlaced PNG cost 1.2 to 1.7 MiB of memory for each MiB of their whole copy, and the 200 MiB bound kept them at 412 MiB or under. AVIF's cost rises with bits, alpha and 4:4:4, and a grid of large tiles adds a copy: at 8 MP, AVIF with alpha or more bits peaked at 250 to 424 MiB alone and up to 467 MiB as a 12-bit grid with alpha, so its limit fell to 6 million. Past its limit each of these was refused from the header in 1 to 2 ms at 60 MiB: those 8 MP AVIFs, a 16.8 MP grid of 8 × 8 tiles, and round 0's 100 MP AVIF, GIF and WebP, 16.8 MP AVIF, 36 MP WebP and 48 MP AVIF and WebP. Round 0's truncated JPEG was refused in 32 ms and its 100-frame GIF kept its first frame at 86 MiB.

**The pipeline, round 2**, on 2026-12-07 on the same machine and install, one process at a time, 3 runs each, with round 1's limits and the AVIF box rule of section 5.4 read before `metadata()`. The crafted AVIFs are the review's own files, reused as they are. Their peaks under round 1's limits, which the review measured with one run each, are beside them.

| Input | File | Round 1's limits | Round 2 |
| --- | --- | --- | --- |
| Plain AVIF with a `clap` crop, 6,000 × 6,000 coded, 1,000 × 1,000 by its header | 789 bytes | passed, 693 MiB | refused by the box rule, 0.4 ms, 60 MiB |
| Grid of 1 tile of 6,000 × 6,000, a 2,000 × 2,000 canvas, the shape of the review's cropped photo grid | 852 bytes | passed, 726 MiB | refused, 0.3 ms, 60 MiB |
| Grid of 2 × 2 tiles each 4,100 × 3,073, a 12.6 MP canvas | 910 bytes | passed, 1,044 MiB | refused, 0.3 ms, 60 MiB |
| Well-formed grids of 1 × 1 and 1 × 2 tiles, 12.6 MP | 775, 767 bytes | passed, 358 and 412 MiB | refused, 0.3 ms, 60 MiB |
| Plain AVIF whose `ispe` says 2,000 × 2,000 over a 6,000 × 6,000 frame | 750 bytes | refused at decode, 61 MiB | refused at decode, 3 ms, 63 MiB |
| Round 1's grid AVIFs, and a 16.8 MP grid of 65 items | 0.8 to 3.4 KB | passed at 245 to 422 MiB, the last refused by size | refused by the box rule, 0.3 to 0.6 ms, 60 to 61 MiB |
| Plain AVIF, 8-bit 4:4:4, 12.6 MP | 673 bytes | 361, 363 MiB | 367, 372 MiB |
| Plain AVIF, 8-bit 4:2:0, 4,032 × 3,024 and 12.6 MP | 589, 675 bytes | 308, 313 and 323, 324 MiB | 314, 315 and 330, 334 MiB |
| Plain AVIF with alpha, 4:4:4, 8, 10 and 12 bits, 6 MP | 905 to 987 bytes | 268 to 346 MiB | 276, 281 and 348, 353 and 351, 351 MiB |
| Round 0's 12 MP AVIF photo | 1.5 MB | 345, 349 MiB | 359, 364 MiB |

A grid tile whose `ispe` understates its frame is a grid, so the rule refuses it before libheif reads a tile, and commit 2 makes one for its Linux list. The review's GIF whose logical screen understates its frame was read at the frame's size and refused by the 50 million limit in 2 ms, and its WebP with a rewritten canvas was refused as a corrupt header in 1 ms. The same plain AVIFs peaked 5 to 15 MiB higher than in round 1, the spread of this shared machine, and all stayed under 450 MiB.

**Postgres.** On 2026-12-07, Postgres 17 in a database of its own: milestone 4's `db/schema.sql`, then round 0's image SQL, then round 1's, every statement of section 1 and Appendix B with the grown functions and the grants, which applied in one transaction with no error, and once more cut from this note's text by script, with the same results below. Then as the app's role, with a DM, a Player, a campaign, a DM page and the Player's only-me page:

- Round 0's `uses_make` refused the DM's first use with "infinite recursion detected in policy for relation "asset_uses"", as the review read from Postgres's source.
- With round 1's definer, the DM's use of a DMs' image on the DM page and the Player's use of her own image on her own page were inserted, each image counting 1 use, and the DM page's counted bytes grew by 128.
- The Player's use of the DMs' image on her own page and the DM's use of the Player's image on the DM page were refused by row-level security, and so was the DM's insert of an image into the Player's budget.
- Called by the Player, `hoard_image_in_budget()` answered true for her own image in her own budget and false for the DMs' image as the DMs', hers as the DMs' and the DMs' as a member's. `hoard_lock_images()` locked only the image of the caller's own budget, for the Player and for the DM.
- The Player read only her own image until the DM page was shared with the party, then both, and only her own budget's row.
- **Delete now** of the DM page, through its before-delete lock, left its image unused. With its clock moved 49 hours on, `hoard_purge_due()` named the campaign, the sweep, with no scope, deleted the image and answered its pipeline and phone flag, the queue named its files, and `hoard_files_moved()` emptied it.
- When the Player left and her seat was freed, one purge took her page and her image at once and queued its files, and a deleted campaign left one row for its folder.
- In a scope, `hoard_files_gone()`, `hoard_files_moved()` and the sweep answered nothing, and the app's role could not read the queue.
- Round 2's SQL, cut from this note again: the sweep answered the deleted image's counted bytes, 685,056. Deleting the Player's account recorded her ID in `deleted_accounts`, which the app's role could neither read nor write. With her row brought back as a restore of an older dump would, and a second campaign whose only DM she was, the restore's deletions of Appendix B deleted that campaign and named it, then took her account, kept the first campaign and its DM, and left the record whole. Deleting her account alone first was refused with "a campaign keeps at least one DM", which is why the restore deletes such a campaign first.

**The app's network.** On 2026-12-07, Docker Engine 29.5.2: a container on a throwaway network made `--internal` with `gateway_mode_ipv4` isolated, as `hoard-proxy` is, resolved its own alias through Docker's embedded DNS, but an outside name answered `EAI_AGAIN` and `SERVFAIL` and `1.1.1.1` could not be reached at all, while the same container on an ordinary bridge resolved both. Then the compose file's pinned squid image, with Appendix B's lists and public port, answered a `CONNECT` to `1.1.1.1:443` with 200 and refused with 403 one to `example.com`, `localhost`, `1.1.1.1:80`, `10.0.0.1`, `127.0.0.1` and `0x7f.1`, `169.254.169.254`, `192.0.0.9`, `192.88.99.1`, `198.51.100.7`, `224.0.0.1`, `[2001:db8::1]` and `[::ffff:10.0.0.1]`, and its DNS log showed no lookup. Round 2's check of four decimal parts refused `1.2.3.4.5`, while squid read `127.1` and `2130706433` as `127.0.0.1` and `012.0.0.1` as `10.0.0.1` before any rule, so the reserved lists refused them, and `01.1.1.1` as `1.1.1.1`, which passed. No lookup was logged. Both networks and the containers were removed after.

**For the build to measure**, recorded in each commit's As built: commit 2 runs every input of the three pipeline tables, round 2's crafted AVIFs and a grid tile with an understated `ispe` among them, and one row past each limit, through the decoder child on Linux in the image, on its glibc build of libvips, and a case past 450 MiB at its limit lowers that limit before the commit lands. It also measures whether a lower priority for the child helps, times an upload of 10 MiB at 32 KiB a second, a page of 50 images read on a phone's width as the app's role (the image route's query under I, with the plan using `asset_uses_asset`), and a decode answered while 7 wait. Commit 3 times a save that adds 100 images against milestone 3's save. Commit 4 times a fetch's lookup through the strict port. Commit 5 times a sweep of 1,000 images, the mover's 1,000 files and an orphan sweep of a campaign folder of 69,000 images. Commit 6 times a backup and a restore of a campaign at its 1 GiB.

## Appendix B. The schema's security SQL

The policies follow milestone 4's Appendix B, with R and W as section 2 of that note writes them. Round 1 ran all of it on Postgres 17 after `db/schema.sql`, and checked it as the app's role (Appendix A).

```sql
alter table assets enable row level security;
-- I: an image's budget writers, as O reads them, or a member who reads a page that uses it. The use is read under
-- asset_uses' own policy, its page's R, so a use on a page the viewer cannot read counts for nothing.
drop policy if exists assets_read on assets;
create policy assets_read on assets for select using (
  campaign_id = (select hoard_campaign_id())
  and ((owner_id is null and (select hoard_viewer_role()) = 'dm')
    or (owner_id = (select hoard_account_id()) and (select hoard_preview()) = ''
        and (select hoard_role(hoard_campaign_id())) is not null)
    or exists (select 1 from asset_uses u where u.campaign_id = assets.campaign_id and u.asset_id = assets.id)));
-- A writer of its budget, as themselves: a DM for the DMs', or the actor for their own while they own an only-me
-- page here, so a Player and a promoted DM add to their own pages and a Viewer to none.
drop policy if exists assets_make on assets;
create policy assets_make on assets for insert with check (
  campaign_id = (select hoard_campaign_id()) and (select hoard_can_write()) and created_by = (select hoard_account_id())
  and ((owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
    or (owner_id = (select hoard_account_id()) and (select hoard_owns_only_me()))));

-- Whether an image is of a page's own budget, for uses_make, which cannot read assets under I: I reads asset_uses,
-- and Postgres refuses that as infinite recursion. The app's role may call it directly, so it answers true only to a
-- writer of that budget in the scope's open campaign with no preview, and false for everything else.
create or replace function hoard_image_in_budget(image uuid, page_owner uuid) returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select coalesce(public.hoard_can_write() and public.hoard_preview() = ''
           and ((page_owner is null and public.hoard_role(public.hoard_campaign_id()) = 'dm')
             or page_owner = public.hoard_account_id())
           and exists (select 1 from public.assets a where a.id = image and a.campaign_id = public.hoard_campaign_id()
                         and a.owner_id is not distinct from page_owner), false) $$;

alter table asset_uses enable row level security;
drop policy if exists uses_read on asset_uses;
create policy uses_read on asset_uses for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = asset_uses.campaign_id and p.id = asset_uses.page_id));
-- Its page's W, and an image of the page's own budget (D-261208-110).
drop policy if exists uses_make on asset_uses;
create policy uses_make on asset_uses for insert with check (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = asset_uses.campaign_id and p.id = asset_uses.page_id
                and (select hoard_can_write())
                and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                  or p.owner_id = (select hoard_account_id()))
                and hoard_image_in_budget(asset_uses.asset_id, p.owner_id)));
drop policy if exists uses_delete on asset_uses;
create policy uses_delete on asset_uses for delete using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = asset_uses.campaign_id and p.id = asset_uses.page_id
                and (select hoard_can_write())
                and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                  or p.owner_id = (select hoard_account_id()))));

alter table image_bytes enable row level security;
drop policy if exists image_bytes_read on image_bytes;
create policy image_bytes_read on image_bytes for select using (
  campaign_id = (select hoard_campaign_id())
  and ((owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
    or (owner_id = (select hoard_account_id()) and (select hoard_role(hoard_campaign_id())) is not null)));

-- No policy and no grant: only the delete triggers write it and the purge definers read it.
alter table image_files_gone enable row level security;

-- Moves an image's counted bytes into its budget's row, in the writer's transaction, except in the cascade of an
-- account's or a campaign's deletion, which deletes that row. It refuses any table but assets.
create or replace function hoard_image_bytes_moved() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  a public.assets;
  delta bigint;
begin
  if tg_relid is distinct from 'public.assets'::regclass then
    raise exception 'hoard_image_bytes_moved() runs only as the trigger on assets' using errcode = 'insufficient_privilege';
  end if;
  if tg_op = 'DELETE' then
    a := old;
    delta := -old.bytes;
  else
    a := new;
    delta := new.bytes;
  end if;
  if exists (select 1 from public.campaigns where id = a.campaign_id)
     and (a.owner_id is null or exists (select 1 from public.users where id = a.owner_id)) then
    insert into public.image_bytes as b (campaign_id, owner_id, bytes) values (a.campaign_id, a.owner_id, delta)
      on conflict (campaign_id, owner_id) do update set bytes = b.bytes + excluded.bytes;
  end if;
  return null;
end $$;
drop trigger if exists assets_bytes_moved on assets;
create trigger assets_bytes_moved after insert or delete on assets
  for each row execute function hoard_image_bytes_moved();

-- Queues a deleted image's files for the mover (section 5.10), in the deleting transaction, so only a deletion that
-- committed is ever moved. In a campaign's deletion the campaign's own trigger queues its folder instead.
create or replace function hoard_image_gone() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.assets'::regclass then
    raise exception 'hoard_image_gone() runs only as the trigger on assets' using errcode = 'insufficient_privilege';
  end if;
  if exists (select 1 from public.campaigns where id = old.campaign_id) then
    insert into public.image_files_gone (campaign_id, id, pipeline, phone) values (old.campaign_id, old.id, old.pipeline, old.phone)
      on conflict (campaign_id, id) do nothing;
  end if;
  return null;
end $$;
drop trigger if exists assets_gone on assets;
create trigger assets_gone after delete on assets for each row execute function hoard_image_gone();

create or replace function hoard_campaign_images_gone() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.campaigns'::regclass then
    raise exception 'hoard_campaign_images_gone() runs only as the trigger on campaigns' using errcode = 'insufficient_privilege';
  end if;
  delete from public.image_files_gone where campaign_id = old.id;
  insert into public.image_files_gone (campaign_id) values (old.id) on conflict (campaign_id, id) do nothing;
  return null;
end $$;
drop trigger if exists campaign_images_gone on campaigns;
create trigger campaign_images_gone after delete on campaigns for each row execute function hoard_campaign_images_gone();

-- Counts an image's uses under its row's lock, and marks when it last lost one (section 6, rule 2). A use whose
-- image a cascade already deleted updates nothing.
create or replace function hoard_image_use_counted() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.asset_uses'::regclass then
    raise exception 'hoard_image_use_counted() runs only as the trigger on asset_uses' using errcode = 'insufficient_privilege';
  end if;
  if tg_op = 'INSERT' then
    update public.assets set uses = uses + 1, unused_since = null where id = new.asset_id;
  else
    update public.assets set uses = uses - 1, unused_since = case when uses = 1 then now() else unused_since end
     where id = old.asset_id;
  end if;
  return null;
end $$;
drop trigger if exists asset_use_counted on asset_uses;
create trigger asset_use_counted after insert or delete on asset_uses
  for each row execute function hoard_image_use_counted();

-- Before a page's delete, its images' rows in ID order, so Delete now, the purge and every cascade take them in the
-- order a save does (section 6, rule 1).
create or replace function hoard_lock_page_images() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.pages'::regclass then
    raise exception 'hoard_lock_page_images() runs only as the trigger on pages' using errcode = 'insufficient_privilege';
  end if;
  perform 1 from public.assets a
   where a.id in (select u.asset_id from public.asset_uses u where u.page_id = old.id)
   order by a.id for no key update;
  return old;
end $$;
drop trigger if exists page_deleting_images on pages;
create trigger page_deleting_images before delete on pages for each row execute function hoard_lock_page_images();

-- For a save and Duplicate: the given images of budgets the caller writes, locked in ID order before any use changes,
-- since the app's role may not lock assets rows itself. It answers how many it locked.
create or replace function hoard_lock_images(images uuid[]) returns int language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  n int;
begin
  if public.hoard_preview() <> '' or not public.hoard_can_write() then
    return 0;
  end if;
  perform 1 from public.assets a
   where a.campaign_id = public.hoard_campaign_id() and a.id = any(images)
     and ((a.owner_id is null and public.hoard_role(a.campaign_id) = 'dm') or a.owner_id = public.hoard_account_id())
   order by a.id for no key update;
  get diagnostics n = row_count;
  return n;
end $$;

-- A reused image's 48 hours start again (section 5.2), for a writer of its budget in an open campaign.
create or replace function hoard_keep_image(image uuid) returns boolean language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  update public.assets a set unused_since = now()
   where a.id = image and a.campaign_id = public.hoard_campaign_id() and a.uses = 0
     and public.hoard_can_write() and public.hoard_preview() = ''
     and ((a.owner_id is null and public.hoard_role(a.campaign_id) = 'dm') or a.owner_id = public.hoard_account_id());
  return found;
end $$;

-- One campaign's sweep (section 5.10), with no scope, under the campaign's lock taken exclusively before any row:
-- at most 1,000 images unused for 48 hours, and the budgets of departed owners left at 0. It answers each image it
-- deleted with what names its files, which its trigger also queued, and its counted bytes for the log line. A null
-- campaign, or a caller in a scope, touches nothing.
create or replace function hoard_sweep_images(c uuid) returns table (image_id uuid, pipeline int, phone boolean, bytes int)
  language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  if c is null or public.hoard_account_id() is not null then
    return;
  end if;
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(c));
  return query
    delete from public.assets a where a.id in (
      select x.id from public.assets x
       where x.campaign_id = c and x.uses = 0 and x.unused_since < now() - interval '48 hours'
       order by x.id limit 1000)
    returning a.id, a.pipeline, a.phone, a.bytes;
  delete from public.image_bytes b where b.campaign_id = c and b.owner_id is not null and b.bytes = 0
     and not exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = b.owner_id);
end $$;

-- The mover's queue, with no scope: a campaign's folder first, then at most 1,000 files, and the rows it moved.
create or replace function hoard_files_gone(c uuid) returns table (image_id uuid, pipeline int, phone boolean)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$ select g.id, g.pipeline, g.phone from public.image_files_gone g
         where public.hoard_account_id() is null and g.campaign_id = c
         order by g.id nulls first limit 1000 $$;
create or replace function hoard_files_moved(c uuid, images uuid[]) returns int language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  n int;
begin
  if c is null or public.hoard_account_id() is not null then
    return 0;
  end if;
  delete from public.image_files_gone g where g.campaign_id = c and (g.id = any(images) or (g.id is null and images is null));
  get diagnostics n = row_count;
  return n;
end $$;

-- No policy and no grant: only its trigger writes it, and the restore reads it as the owner (D-261208-137).
alter table deleted_accounts enable row level security;

-- Records each deleted account's ID, from Delete account and the admin command alike, so a restore of an older dump
-- deletes it again. It refuses any table but users.
create or replace function hoard_account_gone() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.users'::regclass then
    raise exception 'hoard_account_gone() runs only as the trigger on users' using errcode = 'insufficient_privilege';
  end if;
  insert into public.deleted_accounts (id) values (old.id) on conflict (id) do nothing;
  return null;
end $$;
drop trigger if exists account_gone on users;
create trigger account_gone after delete on users for each row execute function hoard_account_gone();

-- The orphan sweep's two questions, with no scope: which of a folder's image IDs, and which campaign folders,
-- still have rows. Each answers only IDs the caller named.
create or replace function hoard_image_rows(c uuid, ids uuid[]) returns setof uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select a.id from public.assets a where public.hoard_account_id() is null and a.campaign_id = c and a.id = any(ids) $$;
create or replace function hoard_campaign_rows(ids uuid[]) returns setof uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select x.id from public.campaigns x where public.hoard_account_id() is null and x.id = any(ids) $$;
```

Milestone 3's and 4's functions grow by these branches:

```sql
-- hoard_page_bytes(): each use of the page counts 128 bytes, read under the policies like the rest.
              + coalesce((select count(*) * 128 from public.asset_uses u where u.page_id = p.id), 0)
-- hoard_purge_due(): campaigns with an image to sweep or files to move.
        union select campaign_id from public.assets where unused_since < now() - interval '48 hours'
        union select campaign_id from public.image_files_gone
-- hoard_purge_campaign(), after the departures whose pages are all gone are deleted: the images of an owner who is
-- neither a member nor departed any more go at once, locked in ID order first, and their budget rows left at 0.
  perform 1 from public.assets a where a.campaign_id = c and a.owner_id is not null
     and not exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = a.owner_id)
     and not exists (select 1 from public.page_owner_departures d where d.campaign_id = c and d.account_id = a.owner_id)
   order by a.id for no key update;
  delete from public.assets a where a.campaign_id = c and a.owner_id is not null
     and not exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = a.owner_id)
     and not exists (select 1 from public.page_owner_departures d where d.campaign_id = c and d.account_id = a.owner_id);
  delete from public.image_bytes b where b.campaign_id = c and b.owner_id is not null and b.bytes = 0
     and not exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = b.owner_id);
-- hoard_join_campaign(), beside the delete of a freed joiner's only-me pages and before its departure's delete.
  delete from public.assets a where a.campaign_id = c and a.owner_id = actor
     and exists (select 1 from public.page_owner_departures d
                  where d.campaign_id = c and d.account_id = actor and d.freed_at is not null);
-- hoard_named_campaigns(): campaigns whose images name the account, so Delete account locks them first.
        union select a.campaign_id from public.assets a
         where (account = public.hoard_account_id() or session_user = current_user) is true
           and (a.owner_id = account or a.created_by = account)
```

The grants, beside milestone 4's:

```sql
  execute format('revoke all on assets, asset_uses, image_bytes, image_files_gone, deleted_accounts from %I', app);
  execute format('grant select, insert (campaign_id, id, owner_id, sha256, pipeline, width, height, phone, still, bytes, created_by) '
                 'on assets to %I', app);
  execute format('grant select, insert (campaign_id, page_id, asset_id), delete on asset_uses to %I', app);
  execute format('grant select on image_bytes to %I', app);
  -- Executed by the app's role: hoard_image_in_budget(uuid, uuid), hoard_lock_images(uuid[]), hoard_keep_image(uuid),
  -- hoard_sweep_images(uuid), hoard_files_gone(uuid), hoard_files_moved(uuid, uuid[]), hoard_image_rows(uuid, uuid[])
  -- and hoard_campaign_rows(uuid[]). Revoked from public and the role, as trigger functions:
  -- hoard_image_bytes_moved(), hoard_image_gone(), hoard_campaign_images_gone(), hoard_image_use_counted(),
  -- hoard_lock_page_images() and hoard_account_gone().
```

The restore's deletions, run as the owner with the app stopped, once the dump is back and the IDs from the list beside the backups and from the database before it have been inserted into `deleted_accounts` (section 5.10):

```sql
-- A campaign whose only DMs are recorded accounts came back because its deletion or hand-over came after the dump.
-- A campaign keeps at least one DM and those accounts must go, so the campaign goes first, named for the operator.
delete from campaigns c
 where exists (select 1 from campaign_members m join deleted_accounts d on d.id = m.account_id
                where m.campaign_id = c.id and m.role = 'dm')
   and not exists (select 1 from campaign_members m
                    where m.campaign_id = c.id and m.role = 'dm'
                      and not exists (select 1 from deleted_accounts d where d.id = m.account_id))
returning c.id;
delete from email_tokens t using users u, deleted_accounts d where u.id = d.id and t.email = u.email;
delete from users u using deleted_accounts d where u.id = d.id;
```

`docker/squid.conf`'s lists and its public port. Each list is every entry of the IANA special-purpose address registry for its family that is not globally reachable, with multicast, `fec0::/10`, `2002::/16` and `64:ff9b::/96` beside them, and `192.0.0.0/24` and `2001::/23` whole. The IPv6 list still has no `::ffff:0:0/96`, for docker/squid.conf's reason, and `isPublicAddress()` reads the same lists.

```
acl to_private dst 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4
acl to_private6 dst ::1 ::/128 64:ff9b::/96 64:ff9b:1::/48 100::/64 100:0:0:1::/64 2001::/23 2001:db8::/32 2002::/16 3fff::/20 5f00::/16 fc00::/7 fe80::/10 fec0::/10 ff00::/8
# The public port takes a CONNECT to an IPv4 literal alone, four decimal parts of 0 to 255 with no leading zero, so
# squid never resolves a name for it (section 5.5).
acl public_literal dstdom_regex -n ^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$
# before `http_access deny to_private`, so a name sent to the public port is refused before any lookup:
http_access deny public_port !public_literal
# after `http_access allow strict_port strict_hosts`, before `http_access deny all`:
http_access allow public_port
```

## Appendix C. Screen states and words

Every screen can also meet milestone 3's and 4's words: `campaign_archived`, `page_in_trash`, `read_only` and `storage_full` keep theirs.

| Screen | Primary action | States, with their words |
| --- | --- | --- |
| The bar and `/` | None | **Image**, its tooltip "Image". The `/` row "Image". Offline, off, with "You can add images once you're back online." |
| Add an image | **Choose a picture** | "Add an image". "JPEG, PNG, WebP, GIF or AVIF, up to 10 MB." "Or paste its address", placeholder "https://…", **Add**. **Cancel**. Before sending: "That file isn't an image.", "SVG images aren't supported. Use a JPEG, PNG, WebP, GIF or AVIF image.", "Paste a whole address that starts with https://", "That address is too long." |
| The adding state | **Cancel** | "Uploading…", "Fetching the image…" |
| An image, for a writer | None | Selected: **Description**, **Remove image**. No description yet: **Add a description**. After an animated one: "An animated image keeps its first frame." |
| The description | **Save** | "Describe this image for someone who can't see it", placeholder "A rusted key on a velvet cushion", "280 of 300" from 250, **Cancel** |
| An image that cannot load | None | Its description, or "Image", in a box with "This image isn't available." |
| A held save | **Remove image** | "An image here isn't available to this page, so your changes aren't saved. Remove the image to save them." The same at a waiting copy's opening |
| Paste and drop | None | "Only the first 10 images were added.", "Some pasted images couldn't be added. Upload them instead.", "You're offline, so the image wasn't added." |

The refusals' words, in the editor's status line:

| Code | Words |
| --- | --- |
| `unsupported_type` | "That file type isn't supported. Use a JPEG, PNG, WebP, GIF or AVIF image." |
| `too_large` | "That image is over 10 MB. Try a smaller one." |
| `image_too_big` | "That image has too many pixels. Make it smaller, then try again." For an AVIF: "That AVIF image is too large to use. Save it as a JPEG or PNG, then try again." |
| `unsupported_avif` | "This AVIF image is made of parts the server can't check. Save it as a JPEG or PNG, then try again." |
| `bad_image` | "That file couldn't be read as an image." |
| `image_space`, DM pages | "Images on DM pages here use all of their 336 MB. Remove images you don't need: their space comes back 2 days after they leave every page." |
| `image_space`, own pages | "Your images in this campaign use all of your 2 MB. Remove images you don't need: their space comes back 2 days after they leave every page." |
| `rate_limited` | "That's a lot of images in an hour. Wait a little, then try again." |
| `busy` | "The server is busy. Trying again…", then after a minute "The server is busy. Try again in a minute." |
| `too_slow` | "The upload was too slow and stopped. Try again on a better connection." |
| `upload_aborted`, no answer | "The upload was interrupted. Try again." |
| `bad_url` | "That address can't be used. Paste a public https:// address of an image." |
| `fetch_failed` | "That address didn't give an image the server could fetch. Download the image and upload it instead." |

The paste's decoration markers (section 5.6, D-261208-134), one list for the paste's cleaner and its tests. An outside `img` becomes its `alt` text when any of these holds:

- a declared `width` or `height` of at most 48, in pixels or with no unit
- an `alt` of the `:name:` form: a colon, 1 to 64 letters, digits, `_`, `+` or `-`, and a colon
- a `class` token among `emoji`, `emojione`, `twemoji`, `c-emoji` and `wp-smiley`
- a `data-type` or `data-stringify-type` whose value is `emoji`
- a `data-emoji`, `data-emoji-id`, `data-emoji-name` or `data-stringify-emoji` attribute, whatever its value

The words, beside ux-pass.md's glossary and milestones 3 and 4's:

| Say | Not |
| --- | --- |
| Image, picture | Asset, media, file |
| Description | Alt text, alt attribute |
| Address | URL, link, source |
| Choose a picture | Browse, select file |

## Appendix D. Error codes

| Code | Status | When |
| --- | --- | --- |
| `unsupported_type` | 415 | A type other than `image/*`, SVG by type, or bytes that are none of the five types |
| `too_large` | 413 | A body or a fetched image past 10 MiB, by its header or as it streams |
| `too_slow` | 408 | A body past 60 seconds, or under 32 KiB a second after 10 |
| `upload_aborted` | 400 | A body that ended before its length |
| `image_too_big` | 422 | Pixels past the encoding's limit, from the header |
| `unsupported_avif` | 422 | An AVIF that is not one plain coded image: a grid, an overlay, a crop, another coded item, a `meta` box past its bounds, or an `ispe` that disagrees with libheif (D-261208-138) |
| `bad_image` | 422 | A damaged file, or one whose decode ended the decoder |
| `image_space` | 409 | The budget full for a new image, at step 6 or at the commit, never for a reuse, with `max` and `cap` (`dms` or `player`) |
| `busy` | 503 | No slot, the queue full, or a decode past 30 seconds, with `Retry-After`, D-261208-111's choice for load. A deadlock or serialization failure in step 9's or a save's transaction keeps milestone 3's `429 busy`, as every write's transaction does |
| `rate_limited` | 429 | `limit: "images:new"` or `"images:fetch"`, and the image route's 3,000 a minute |
| `bad_url` | 400 | An address that fails the URL's own check |
| `fetch_failed` | 422 | Every fetch that failed after that check |
| `image_refused` | 400 | A save whose body holds an image its page cannot use, with `ids` |
| `not_found` | 404 | Every refusal of the image route |

The image route's `preview` query meets milestone 4's `403 dm_only`, `409 not_a_player` and, on any other route, `400 previewing`. On the image route, `x-hoard-preview`, and a `preview` query that is repeated, empty or not one string, answer `400 previewing` before `withViewer()`.

## Appendix E. Log lines

| Message | Fields |
| --- | --- |
| `image added` | `campaignId`, `pageId`, `accountId`, `imageId`, `bytes` (counted), `fetched`, `reused` |
| `image refused` | `campaignId`, `pageId`, `accountId`, `code`, for the pipeline's and a fetch's codes |
| `image decoder ended`, warn | `code`, `signal` |
| `images swept` | `campaignId`, `count`, `bytes` |
| `image sweep failed`, warn | `campaignId` |
| `image files moved` | `campaignId`, `count` |
| `image files cleaned` | `count` |
| `image trash emptied` | `days` |
| `image file missing`, warn | `campaignId`, `imageId` |

## Appendix F. Departures from RaccoonVTT

| Area | RaccoonVTT | Hoard | Why |
| --- | --- | --- | --- |
| Files | Named by content, kind and pipeline, shared by every room that uploads the same bytes, with a lock per file and a check of every room's rows before a delete | One set per row, named by its random ID under its campaign's folder | D-261208-103 |
| Reuse | The same bytes as the same kind in one room, adding the uploader to the row | The same bytes in one budget of one campaign | D-261208-104 |
| Decoding | In the server's process, sharp's own thread, one job at a time | In a child process, one job at a time, ended at 30 seconds, first to go at the memory limit | D-261208-111 |
| Pixel limits | 100 million for every format | By the encoding the header gives: 100 million for JPEG and PNG, 200 MiB of whole copy for a progressive JPEG or an interlaced PNG, 50 million for GIF, 32 for WebP, 12.6 for 8-bit AVIF without alpha and 6 for the rest, and an AVIF only as one plain coded image | D-261208-112, D-261208-136, D-261208-138, Appendix A |
| Quota | A room's total, reserved in memory before the body and committed under a per-room mutex, a player refused only once the room is full | A budget per page writer in Postgres, checked at the commit under its row's lock | D-261208-106, D-261208-115 |
| Limits | 30 an hour a session, 60 an address, 120 a room, slots per address with one kept for pinned rooms | 120 an hour an account, 240 for a campaign's DM pages, 30 fetches, slots per account and campaign | D-261208-115 |
| Image reads | 3,000 a minute a session, a key apart from the 600 (`IMAGE_READS_PER_MINUTE`) | The same, `images:read`, kept as RaccoonVTT has it | Section 4 |
| Fetch by address | squid resolves the name and checks its addresses, then connects, and two host firewall rules close the gap between | The app looks the name up by DNS over HTTPS through the strict port, checks every address, and squid's public port connects only to that address literal | D-261208-118 |
| Backups | `docker/backup.sh` as a nightly service with a store, retention and a log | The same steps for the dump and the image files, run once or as a restore, until milestone 10's service runs it nightly, and a restore that deletes again the accounts deleted since its dump, which RaccoonVTT, with no accounts, does not need | D-261208-127, D-261208-137 |
| Sizes | Full, mobile and thumb by kind, up to 8,192 px for maps | Full at 2,048 and phone at 1,024 | D-261208-114 |
| Who reads | The room's projection's visible set and a player's own uploads, computed in the app | I in the policies | D-261208-109 |
| Cleanup | A DM deletes from the library, thumbnails and sounds go a day after nothing names them, orphans swept | Every image unused for 48 hours, hourly, a departed owner's at once with their departure, files moved from a queue a committed deletion leaves, orphans weekly | D-261208-122 |
| The route | `PUT /api/rooms/:id/assets?kind=` | `POST .../pages/:pageId/images`, so the page decides the budget | D-261208-104 |
| Search, credits, starter art, video, sound, models | Openverse and SerpApi searches with their credits, a starter catalog, and the other kinds | None: Hoard ships no art and searches no outside service | mvp.md section 22 and the content rules |

## Appendix G. Files copied

| Hoard file | From RaccoonVTT `282963d130ec` | What changes |
| --- | --- | --- |
| `server/images/intake.ts` | `server/assets/upload.ts` | `receiveToFile()`, `tempFile()` and `UPLOAD_RATE` as they are, with Hoard's error |
| `server/images/fetch.ts` | `server/assets/fetchPublic.ts` | The user agent, no `allowedHost`, since Hoard has no search thumbnails, and each hop looked up by DNS over HTTPS through the strict port and sent to its checked address with the name for TLS |
| `server/egress.ts`, grown | `server/assets/egress.ts` | `createEgress()` with both dispatchers and `untilAborted()`, without the desktop app's case, and `isPublicAddress()` reading the IANA lists of Appendix B |
| `server/images/queue.ts` | `server/assets/process.ts` | `ProcessingQueue` as it is |
| `server/images/decoder.ts` | `server/assets/process.ts` | `configureSharp()`, the loader list and `processImage()`'s steps, run in the child, with the header read first, the encoding limits, `timeout()` and two sizes |
| `server/images/recognize.ts` | `server/assets/process.ts` | `sniffImage()` and its list of types as they are |
| `server/images/slots.ts` | `server/assets/slots.ts` | `IntakeSlots` per account and campaign, with no pinned rooms or room imports, and `Semaphore` as it is |
| `server/images/limits.ts` | `server/assets/limits.ts` | `WindowLimiter` as it is, with Hoard's keys |
| `server/images/errors.ts` | `server/assets/errors.ts` | `AssetError` as `ImageError`, with Hoard's codes |
| `server/images/serve.ts` | `server/assets/serve.ts` | `ASSET_HEADERS` and `sendVariant()`, its path from a `ReadableImage` |
| `server/images/trash.ts` | `server/assets/store.ts` | `trashDay()`, `trashPath()` and `purgeTrash()`, for paths by row, with moves that merge and repeat safely |
| `docker/backup-images.sh` | `docker/backup.sh` | The lock, the list from the dump, the copy from the live folder or the trash, the completion record and the restore, for Hoard's paths, run once or as a restore, without the nightly loop, retention or the log |
| `client/lib/imageUpload.ts` | `client/features/images/upload.ts`, `sizing.ts`, `orientation.ts` | `checkImageFile()`, `prepareImageUpload()` at 2,048 px, `checkImageUrl()`, `fitWithin()`, `outputType()`, `smaller()` and `honorsImageOrientation()` |
| `client/lib/imageWords.ts` | `client/features/images/errors.ts` | Hoard's words, Appendix C |

## Appendix H. The assurance case's requirements

| Requirement | Where it is met |
| --- | --- |
| What you can expect 1: an image outside a viewer's audience, and anything that points at it, never leaves the server | I (section 2), the image route and the page's `images` through `project.ts` (5.3, 5.11), the twins and canaries (12). Secrets' images: 4c. Exports: milestone 10 |
| What you can expect 6: quotas per account and campaign, size limits on every upload | Budgets, hourly limits, slots, the queue and the body's limits (section 7) |
| What you can expect 7: a proxy that refuses every private address for images fetched by URL | Section 5.5: the app's checked lookup and squid's public port for checked address literals alone, with the IANA lists of Appendix B |
| What you can expect 8: images checked by contents, a short list of loaders, re-encoded and stripped of metadata | Section 5.4 |
| What you can expect 9: CSP and the browser's protections | The image's own headers (5.3), the CSP unchanged, no image loaded from another host, pasted HTML parsed where nothing loads (5.6) |
| Threat model: a hostile file as an upload, an image URL or pasted HTML | Sections 5.4 to 5.6 |
| Attacks: server-side request forgery, path tricks in file names, decompression bombs | Section 5.5, files named by the server's IDs and every path part checked in one module (1, 5.11), per-encoding limits before decoding (5.4, Appendix A) |
| Trust boundary: the app to the internet, every response hostile | Section 5.5 |
| Hashing: the queue keeps sign-ins from starving the pool sharp shares | sharp runs in the decoder child, with a pool of its own (5.4) |
| Authorization: an asset in a document belongs to the campaign and is readable by the caller | `planImages()`, `uses_make` and `image_refused` (5.7) |
| Rich text: a pasted image refused until images come, then an asset ID, fetched and re-encoded, never hotlinked | Sections 1, 5.5 and 5.6 |
| Projection: images served only to a viewer who reads a page or block that uses them, or who writes their budget, under random IDs, and a reuse revealing nothing | Sections 2, 5.3, 5.11 and the Reuse paragraph of section 1. The budget writers' clause is the stated exception to rule 5 in the Scope |
| Projection: View as | The image route's `preview` (5.3, D-261208-117) |
| Projection: errors, limits and timing | Section 5.11's same answers |
| Projection: copies kept on a device | Section 5.8 |
| Share links: images served through the link, only those its view uses | Later, with share links (Appendix I) |
| Outbound requests: the public port's rules | Section 5.5, which pins each fetch to the address the app checked |
| Browser protections: every `/api/` answer `no-store` | The image's bytes, cached privately for a year, are the one exception, with its residual stated and narrowed (5.1, 5.3, D-261208-133) |
| Rate limits: every expensive action limited per address, account or campaign | Uploads per account and per campaign's DM pages, image reads per session (section 7) |
| Uploads and quotas: RaccoonVTT's pipeline, at most 100 million input pixels, `failOn: 'warning'`, oriented, WebP without metadata, a name no user sends, a fixed type with `nosniff` | Sections 1, 5.3 and 5.4, with the encoding limits of D-261208-112 and the plain AVIF of D-261208-138 |
| Uploads and quotas: PDF handouts drawn by the browser | v1 (Appendix I) |
| Uploads and quotas: intake slots, a bounded queue, trickling bodies aborted | Sections 5.2 and 7, and the slots' shared load named in 5.11 |
| Uploads and quotas: quotas per account and campaign, 1 GiB per campaign, uploads limited per session, address and campaign | Sections 3 and 7: budgets by page writer that fill the 1 GiB, and limits per account and per campaign's DM pages in place of per address (D-261208-115) |
| Uploads and quotas: uploads stop under 2 GiB free | Section 5.2, step 3 |
| Uploads and quotas: every collection has a bound | Images by their budgets and 5 KiB each, uses by 128 bytes each of page text, a body's 100 (section 7) |
| Imports re-processed as untrusted uploads | Milestone 10 (Appendix I) |
| OWASP A10, CWE-918 | Section 5.5 |
| OWASP CWE-434 | Sections 1, 5.2 and 5.4 |
| OWASP CWE-400 | Sections 5.4 and 7 |
| The operator: quotas set for the server's disk | Section 3 and docs/operations.md |
| Backups: a service on the database's network only, with a read-only root and no capabilities, that never receives the app's key, copies that leave the server encrypted, and deletions recorded by account ID that a restore deletes again | Section 5.10 and commit 6: `docker/backup-images.sh` under the `backup` service, encryption with `gpg` in docs/operations.md, `deleted_accounts` and the restore's deletions (D-261208-137). The nightly loop, 7 daily and 4 weekly backups and the 2 GiB floor: milestone 10 |
| Demo mode: large uploads and outbound fetches off | v1, with demo mode (D-261208-130) |
| API tokens: a creature's portrait for RaccoonVTT | Later (Appendix I) |

## Appendix I. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Secrets (milestone 4c) | `asset_uses` gains `source_secret`, its key becomes `(page_id, source_secret, asset_id)` with nulls not distinct, and `uses_read` adds the secret's audience, as `page_links` does. The split writes uses per source, the body and each secret, `checkBody()`'s 100 images count across the whole DM document, and the projection, twin and canary tests grow to images inside secrets. **Duplicate** copies a secret's uses with it |
| Co-editing (milestone 5) | Image nodes travel in the Yjs documents as any node. The uses sync runs on each snapshot the server stores, so I follows the stored body. Uploads stay HTTP and the adding state stays a decoration, so no update carries an image without its ID. Yjs's offline store keeps IDs, never bytes |
| Players (milestone 6) | A Player's pages gain audiences, and their images follow through the uses under R with no change. A Player who writes a party page adds images counted against their own budget, so `uses_make` admits, on party pages alone, the writer's own images, decided there. `IMAGE_BYTES_PER_PLAYER` is revisited with notes and the Journal, as `PAGE_BYTES_PER_PLAYER` is (D-261208-132). `assets_make`'s `hoard_owns_only_me()` clause is revisited with the other `author` reads (OPUS-15) |
| Sessions (milestone 7) | An image in a log entry is a use of that entry, read under its audience |
| Search (milestone 8) | A description is indexed with its page's text under the page's audiences, and never matches for a viewer who cannot read the page |
| Stat blocks (milestone 9) | A creature's portrait is an image of its page, which RaccoonVTT's `defaultImage` names when a block is sent |
| Export, import and backups (milestone 10) | A member's export holds each image their projection reads, as its full file under `images/<id>.webp`, with Markdown's `![description](images/<id>.webp)`. An import runs every image through the upload pipeline into the importer's budget, counting entries and bytes as it reads. The backup service runs `docker/backup-images.sh` nightly, with RaccoonVTT's retention and log, and the self-hosting guide shows the volume and RaccoonVTT's two host firewall rules on `br-hoard-egress` as a recommended extra, since section 5.5 already pins each fetch's address |
| v1 | Map pages with a map's own sizes up to 8,192 px, pan and zoom, a pipeline number and limits of their own. Handouts from PDFs, drawn by the browser and uploaded as images. An image as its own secret, which 4c's secret blocks already hold. Pins on maps. A library of a campaign's images. Moving images. Share links serving the images their view uses. Demo mode turning fetches off and capping uploads. **Send to RaccoonVTT** with a portrait |
| The admin page (later) | A campaign's storage counts its image budgets beside its page text |
| Core (after milestone 10) | The URL check and fetch, the body intake, the slots, the queue, the window limiter, the guarded and checked lookups and the encoding limits move into a core tag reviewed with RaccoonVTT |
