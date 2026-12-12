# Milestone 4b: images

Status: reviewed (5 rounds, consensus at `3647937a`), 2026-12-08, and being built: commits 1 to 3 of section 13 are built, and [As built](#as-built) records where the build departs from this note. It builds on milestone 4 as main merged it at `007312d6`, with the three commits above it that mark milestone 4 built, to `a797efdc`, whose per-viewer projection, viewer functions, **Preview as**, **Duplicate**, twin tests and route catalog it extends, and on milestone 3's pages, editor, saves and device copies. The owner decisions it relies on, D-261208-101 to D-261208-145, are in section 15. The image pipeline's time and memory were probed on 2026-12-07 ([Appendix A](#appendix-a-measured-numbers)), and the probes changed the plan five times: one image of 1,794 bytes took a decoder past 2 GiB, progressive and interlaced files within a format's limit took it past 1 GiB, so each limit follows what the header says of the encoding, AVIF hid its decoded size from every reader the server could keep, so the server no longer decodes AVIF and the editor redraws it, and a PNG's text chunks and a very wide image spent memory the pixel limits did not count, so a PNG is copied without them and PNG and GIF have a longest side, and repeated segments and frames did the same, so every structure a format lets a file repeat is counted and capped. Appendix B's SQL ran on Postgres 17 as the app's role (Appendix A).

[build-plan.md](build-plan.md) gives the milestone as "Upload, paste and fetch by address through the egress proxy, re-encoding, storage, quotas, cover images for every page type, the cleanup of images no page uses, a backup and restore of the database with its image files, and serving each image only to readers of a page that uses it, and from milestone 4c of a secret that uses it". Cover images have their own addendum, [m4b-covers.md](m4b-covers.md), whose two commits follow commit 3 here. The features come from [mvp.md](mvp.md) sections 4 ("Images come from an upload, a paste, or an image's address, which the server fetches and re-encodes. Each image takes alt text, and shows only to readers of a page or block that uses it."), 19 and 21, and from [exploration.md section 4](exploration.md#4-the-visibility-model)'s rule 5, "Images follow their page". The rules that bind them are the [assurance case](../assurance-case.md)'s What you can expect items 1 and 6 to 9, its threat model's hostile file, its trust boundary from the app to the internet, its sections Authorization on every row, The projection and its side channels (Images), Rich text and links, Browser protections, Outbound requests and Uploads and quotas, its OWASP rows for server-side request forgery (CWE-918), unrestricted upload (CWE-434) and resource exhaustion (CWE-400), and [development.md](../development.md)'s property tests for the projection and the editor schema. [Appendix H](#appendix-h-the-assurance-cases-requirements) maps every requirement that names images, uploads, hostile files, the public-image port, quotas or serving to the part of this note that builds it, or the milestone that does. Milestones 3 and 4 hold unless this note says otherwise, and their Appendix H rows for images ([m3-pages.md](m3-pages.md#appendix-h-hooks-for-later-milestones), [m4-audiences.md](m4-audiences.md#appendix-h-hooks-for-later-milestones)) are each met here. RaccoonVTT at `282963d130ec` is the model for the pipeline (`server/assets/`, `server/http/assets.ts`, `client/features/images/`), [Appendix G](#appendix-g-files-copied) lists what is copied and [Appendix F](#appendix-f-departures-from-raccoonvtt) where Hoard departs.

## Scope

- **In:** an image block in the editor with a description (alt text), added by **Image** in the formatting bar or `/`, from a file, a paste of an image or of HTML that holds one, a drop, or an image's address, which the server fetches through the egress proxy's public-image port. The server recognizes each image by its first bytes, refuses SVG, AVIF and every type but four, decodes it in a child process under limits set by what its header says of its encoding and measured, keeps its first frame, and stores two WebP sizes without metadata, a full one and a phone one. Images belong to a budget by who writes the page they are added for, the DMs' or a member's own only-me pages, each budget with its own byte limit, and the same bytes added twice in one budget make one image. Uses are rows the server writes from each saved body, read under the page's policies, so an image serves only to someone who writes its budget or reads a page that uses it, through `project.ts`, with the same `404` for every other request, a previewed one included. **Duplicate** copies a page's uses. Upload limits, intake slots, a bounded queue, the free-disk stop, the hourly cleanup that deletes images no page has used for 48 hours, the image trash that keeps deleted files 48 hours more for backups, a script that backs up and restores the image files with the database and, at a restore, deletes again every account deleted since its dump and asks the operator about each campaign that leaves without a DM, an operator switch that turns fetch by address off, and the projection's twin, canary and property tests grown to images.
- **Out**, each with its hook in [section 11](#11-hooks-for-later-milestones): an image inside a secret (milestone 4c adds a secret as a use), images in co-edited documents (milestone 5), a Player's images on pages other members read, party pages players write, and players' budgets revisited with notes and the Journal (milestone 6), images in session logs (milestone 7), alt text in search (milestone 8), a creature's portrait, which is its page's cover ([m4b-covers.md](m4b-covers.md)), images in exports and imports, the backup service that runs the script nightly, and the self-hosting guide (milestone 10), Map pages with pan and zoom and pins on maps (milestone 7b), and in v1 handouts drawn from PDFs, an image as its own secret, a campaign's image library, animated images, share links' images and demo mode's switches.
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

-- A restore not yet finished: the server refuses to start while it holds a row. The dump leaves it out (Appendix J).
create table if not exists restore_pending (
  one boolean primary key default true check (one),
  started_at timestamptz not null default now()
);
```

**Budgets (D-261208-104, D-261208-105).** An image belongs to the budget of the page it is added for, as a page's text does (D-261206-8): `owner_id` null for a DM's page, whatever its audience, so the DMs' budget, and the owner's account for an only-me page, so that member's own. A DM adds images to DM pages, a Player and a promoted DM to their own only-me pages, and a Viewer adds none. Every DM reads every image of the DMs' budget, and a member every image of their own, so a refusal by a budget, its hourly limit or its reuse depends only on images its asker reads.

**Reuse (D-261208-104).** `sha256` is the digest of the bytes the server received. The same bytes added again in the same budget of the same campaign, by any of its writers, answer the stored image, whose 48 hours restart (section 5.10), and add nothing, so a retry after a lost answer makes no second image, and a reuse passes even when its budget is full. Reuse never crosses budgets or campaigns: a Player's upload of a picture a DM page holds makes the Player's own image, so no upload's answer, time or refusal says what another budget holds.

**Files (D-261208-103).** Each image row has its own files, named by its random ID, never by its hash or a name the client sent, on the image volume (`IMAGE_DIR`): `campaigns/<campaign id>/<first two characters of the image ID>/<image ID>-full-v<pipeline>.webp`, and `-phone-` beside it when the row says so. `tmp/<instance>/`, a folder for each running server named at its start, holds uploads and the decoder's output while they are made. At each start a server deletes the files under `tmp/` older than 24 hours one at a time and removes a folder only when it is empty, and the intake makes its own folder again before each write, retrying its `mkdir` and its exclusive open once on `ENOENT`, so a start never deletes another instance's upload in flight. `trash/<UTC day>/` holds deleted files, under the same path below the day, for 48 hours after their day ends, so a backup that copies the files a database dump names still finds them (section 5.10). One module, `server/images/paths.ts`, builds every path, `tmp/` ones included through its adapted `tempFile()`, and checks every part before it is joined: the IDs as lower-case UUIDs, the size as `full` or `phone`, the pipeline as a whole number (section 5.11). No two rows share a file, so placing, serving and deleting a file need no lock across rows.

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
| `restore_pending` | none: `prepareDatabase()` and the restore read it as the owner | none | none | none |

**I, who reads an image (D-261208-109):** `campaign_id = (select hoard_campaign_id()) and ((owner_id is null and (select hoard_viewer_role()) = 'dm') or (owner_id = (select hoard_account_id()) and (select hoard_preview()) = '' and (select hoard_role(hoard_campaign_id())) is not null) or exists (select 1 from asset_uses u where u.campaign_id = assets.campaign_id and u.asset_id = assets.id))`. The first two clauses are its budget's writers, as O reads them, so the uploader sees a new image before any save uses it and an undo's image comes back. The third reads `asset_uses` under its own policy, its page's R, so a use on a page the viewer cannot read, in the trash for a reader, of a departed owner or hidden again, counts for nothing. Every clause reads the viewer functions or the preview as R does, so **Preview as** reads images as the previewed Player or the party.

**Uses stay in their budget (D-261208-110).** `uses_make` requires the page's W and asks `hoard_image_in_budget(image, page owner)` whether the image is of the page's own budget, so the database refuses an image of another budget in a body whatever the route checked. The policy cannot read `assets` itself: I, the read policy on `assets`, reads `asset_uses` back, so Postgres refuses the insert as infinite recursion, the class milestone 4 met (OPUS-25, D-261206-45), as round 1 confirmed on Postgres 17 (Appendix A). Since the app's role may call the definer directly, it answers true only to a caller who writes that budget in the scope's open campaign with no preview, for an image of that campaign in that budget, and false for everything else, so it tells no one more than reading their own budgets' images does. A DM page never uses a member's own image, and an only-me page never a DM's, so an image is counted where its writers read it whole and kept alive only by pages they write.

**Definers.** Triggers: `hoard_image_bytes_moved()` adds and subtracts an image's counted bytes in its budget's `image_bytes` row after each insert and delete on `assets`, only while the campaign and the owner exist, as `hoard_page_bytes_moved()` does. `hoard_image_gone()`, after each delete on `assets`, queues the image's files in `image_files_gone` while its campaign exists, and `hoard_campaign_images_gone()`, after a campaign's delete, replaces its rows there with one for its folder. `hoard_image_use_counted()`, after each insert and delete on `asset_uses`, updates its image's `uses`, and `unused_since` to null at the first use or to now when the last goes. `hoard_lock_page_images()`, before a page's delete, locks the images its uses name in ID order (section 6). `hoard_account_gone()`, after each delete on `users`, records the account's ID in `deleted_accounts`, so self-service and the admin command alike leave the record a restore needs (section 5.10). Called by the app: `hoard_image_in_budget()` above. `hoard_lock_images(ids)` locks, in ID order, those of the given images in budgets the caller writes, for a save and **Duplicate**, since the app's role may not lock `assets` rows itself. `hoard_keep_image(id)` sets an unused image's `unused_since` to now for a writer of its budget in an open campaign with no preview, which a reuse calls (section 5.2). `hoard_sweep_images(c)` deletes, with no scope and under the campaign's lock taken exclusively, at most 1,000 images of the campaign unused for 48 hours, and the `image_bytes` rows of departed owners left at 0, and answers each deleted ID with its pipeline, phone flag and counted bytes, which the line `images swept` adds up. `hoard_files_gone(c)` answers, with no scope, at most 1,000 queued files of a campaign, its folder first, and `hoard_files_moved(c, ids)` deletes the queue's rows the mover moved. `hoard_image_rows(c, ids)` and `hoard_campaign_rows(ids)` answer which of a folder's IDs still have rows, for the orphan sweep. Grown: `hoard_purge_due()` adds the campaigns with an image unused for 48 hours or files queued, `hoard_purge_campaign()` deletes at once the images of an owner who is neither a member nor departed any more, `hoard_join_campaign()` deletes a freed joiner's images with their pages, and `hoard_named_campaigns()` adds the campaigns whose images name the account as owner or maker. Each trigger function refuses any table but its own and takes no grant, as milestone 4's do. The catalog, no-scope and policy-text tests take every new table and function.

## 3. Settings

| Setting | Default | Bounds | What it does |
| --- | --- | --- | --- |
| `IMAGE_DIR` | `/data/images` in the image, `data/images` under the app's folder in development, which `.gitignore` gains | a folder the server can write | Where images live. The server makes `campaigns/`, `tmp/` and `trash/` there and refuses to start when it cannot write it, as `DATABASE_DISK_DIR`'s check stops a start |
| `IMAGE_BYTES_DMS` | 336 MiB (`352321536`) | 1 MiB to 64 GiB | The counted bytes a campaign's DM pages' images hold |
| `IMAGE_BYTES_PER_PLAYER` | 2 MiB (`2097152`) | 1 MiB to 1 GiB | The counted bytes each member's own only-me pages' images hold in one campaign |
| `IMAGE_FETCH` | `1` | `0` or `1` | Fetch by address. `0` turns it off in the app and in the egress proxy (section 5.5, D-261208-142) |

So at the defaults a campaign counts at most `PAGE_BYTES_DMS` + `IMAGE_BYTES_DMS` + 2 × `MEMBERS_PER_CAMPAIGN` × (`PAGE_BYTES_PER_PLAYER` + `IMAGE_BYTES_PER_PLAYER`) + 32 MiB of history: 256 + 336 + 100 × 4 + 32 = 1,024 MiB, the 1 GiB (D-261208-106). A departed owner's images go with their departure's row (section 5.9), so the join's bound of members and departures bounds image budgets as it bounds page text. A campaign whose page text sits past a budget, as milestone 4c's recount can leave one (M4D-ASTRA-18), keeps its image budgets whole, so its total can pass 1 GiB until its pages shrink. `.env.example`, the `hoard` service's environment in `docker-compose.server.yml` and docs/operations.md gain all four, and the `egress` service's environment gains `IMAGE_FETCH`. `EGRESS_PUBLIC_PROXY`, which production already requires, comes into use.

## 4. Routes

Under `/api/campaigns/:id/`, with milestone 3's session check, CSRF hook and request limiter. Every refusal is JSON `{error}` with `cache-control: no-store`.

| Route | Who | Body, then answer | Slow limits |
| --- | --- | --- | --- |
| `POST .../pages/:pageId/images` | a writer of the page | the image's bytes as `image/*`, at most 10 MiB, then `200 {image: {id, width, height, phone, still}}` | `images:new`, an intake slot |
| `POST .../pages/:pageId/images/fetch` | a writer of the page | `{url}`, then the same, or `403 fetch_off` while `IMAGE_FETCH` is off | `images:new`, `images:fetch`, a fetch slot |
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
4. The hourly limit, `429 rate_limited` with `limit: "images:new"`, then an intake slot, `503 busy` with `Retry-After: 2`, then the hour counted, as RaccoonVTT orders them, so a busy server spends no budget. An upload whose body took more than 15 seconds, or whose decode took more than 10, spends 10 of the hour's 120 whatever its end, so time held costs more than a quick upload (section 5.11 states what remains).
5. The body streamed to `tmp/<instance>/intake-<random>`, counted and hashed as it comes (`receiveToFile()`), cut off past 10 MiB, after 60 seconds, or under 32 KiB a second once 10 seconds have passed, and the connection closed on any refusal so Node never drains the rest.
6. Reuse: an image of the same budget with the same digest, read under I. Found, it skips steps 7 and 8. Not found, a budget whose `image_bytes` row is already at its limit answers `409 image_space` with `max`, before any decode.
7. Recognition by the first bytes, in the decoder child (section 5.4): JPEG, PNG and APNG, WebP and GIF. An AVIF or a HEIC file, by a brand of its `ftyp` box, answers `422 unsupported_avif`, whose words ask for a JPEG or PNG, and anything else `415 unsupported_type`. A WebP that carries a lossless bitstream anywhere answers `422 unsupported_webp` once its chunks are walked (section 5.4, D-261211-13). A file's name or its sent type decides nothing.
8. The decoder (section 5.4), which answers the full file, the phone file when the image is larger than 1,024 px, their sizes, and whether it had more than one frame.
9. A new image's files renamed from `tmp/` to their places, then one transaction: the campaign's lock shared, the page under W again (a miss reads why through `refusedWrite()`), the archive and the trash again, and the row read again by digest under that lock, which the sweep takes exclusively. Present, it is kept with `hoard_keep_image()` and answered, and any files this upload placed go: a reuse, or a twin upload that won. Gone, a reuse the sweep deleted after step 6, the transaction ends and the upload goes on to steps 7 to 9 as a new image, its temporary file still held. Otherwise the row is inserted `on conflict (campaign_id, owner_id, sha256) do nothing`, a conflict taken as a twin, and the budget's row read after the trigger moved the bytes: past its limit, the transaction rolls back with `409 image_space`.
10. `200 {image: {id, width, height, phone, still}}`, built from the row for a new image, a reuse and a twin alike, and the log line. The slot, the queue's place and every temporary file are given back in `finally`. Placed files are deleted only when the transaction is known to have rolled back. When its commit's answer was lost (`CommitOutcomeUnknown`), they stay whatever happened, and the orphan sweep takes them after 24 hours if no row committed.

Concurrent uploads near a budget's limit all pass step 6 and meet the row lock at step 9, where the first to commit wins, so a budget is never passed and no reservation is kept in memory (D-261208-115). A reuse adds nothing, so it passes at or above the limit, a lowered one included, and a retry after a lost answer gets the same image.

### 5.3 Serving

An `<img>` on the app's own pages sends the session cookie, which `SameSite=Strict` keeps off every other site's request, and a request with no session answers milestone 1's `401`. `GET .../images/:imageId/:size` runs `requireMember()` in `withViewer()`, so a preview reads as its viewer, then `projectImage()` in `project.ts`, one row under I, and its transaction ends before the first byte is sent, so a slow reader holds no pool connection. No row, a `size` other than `full` or `phone`, an ID that is no UUID, another campaign's image, a missing file and an image the viewer cannot read each answer the same `404 not_found`, status, headers and body, and nothing about which. `phone` for an image with no phone file serves the full one, which is at most 1,024 px. The file is opened from a path built from that row alone: `imagePath()` in `paths.ts` takes only the `ReadableImage` `projectImage()` returns (section 5.11). The answer carries RaccoonVTT's headers: `content-type: image/webp`, `x-content-type-options: nosniff`, `cross-origin-resource-policy: same-origin`, `content-security-policy: default-src 'none'; sandbox`, `content-length`, and `cache-control: private, max-age=31536000, immutable`, since an ID's bytes never change and no shared cache may keep an image that is checked per viewer, with `vary: Cookie` (section 5.1). A previewed answer is `no-store`, so the next preview asks again as its viewer. HEAD answers the same headers. Both count against `images:read` (section 4).

The page answer carries `images`, the ID, size and phone flag of each image its body uses, read through the uses under R, so the client sets `width`, `height` and `srcset` before the bytes come. The page's `<img>` lists both files in `srcset` with their widths, and `sizes` gives the column's width, so a narrow screen of ordinary density takes the phone file, lazily, and its `alt` is the node's. The browser chooses, so a phone with a sharp screen may take the full file: the phone file is a saving the browser may use, not a rule, and no `media` condition forces it (D-261208-114). The CSP's `img-src 'self' blob: data:` already admits it, and no image is ever loaded from another host.

### 5.4 The pipeline

**Where it runs (D-261208-111).** Decoding runs in a child process, `server/images/decoder.ts`, started by `child_process.fork()` at the first image and ended after 5 minutes idle, with an empty environment, so it holds no setting or secret of its own. It takes one job at a time over IPC, a path in `tmp/`, recognizes the file itself, and answers its type and the files it wrote in `tmp/`. On Linux it writes 1000 to its own `oom_score_adj` first, so when the container nears its memory limit the kernel ends the decoder rather than the server. That is the one bound the kernel enforces today: the container's 1,024 MiB, with the child the first to go. The 450 MiB below is what every passing input the reviews and commit 2's Linux run have tried peaked at, a measurement and not a limit (D-261208-143). The child runs without `RLIMIT_DATA`: under `prlimit` with it set before node starts, node with sharp needed 376 MiB at rest and the passing inputs up to 744 MiB, so no value with margin sits clear of the container's 1,024 MiB, and the container's bound stays the only one ([As built](#commit-2-upload-an-image-for-a-page-and-serve-it-to-the-pages-readers)). The parent keeps RaccoonVTT's queue in front of it, which holds 8 jobs counting the running one, so one runs and at most 7 wait, live uploads first, and gives each job 30 seconds: past them, or when the child exits, the parent kills it, answers the job and starts a new child for the next. A job past its time answers `503 busy` with `Retry-After: 5`, since the server may be the one that is slow, and a child that ends otherwise answers `422 bad_image` and logs `image decoder ended`. The child is no sandbox against code a decoder flaw might run, since it is the same user in the same container: it contains a crash, a runaway decode's memory and its time, and sharp no longer shares the server's thread pool with argon2. The child shares the container's one CPU, so it runs at a lower priority than the server, niceness 10 set on itself at start, since a decode of many seconds would otherwise slow every request, as commit 2 measured in the image.

**What it does.** As RaccoonVTT's `processImage()`: `sharp.block()` every loader and `unblock()` only `VipsForeignLoadJpegFile`, `PngFile`, `WebpFile` and `NsgifFile`, so a file read from disk is the only input and no other parser runs, `HeifFile` stays blocked (D-261208-139), `concurrency(1)` and `cache(false)`. The child first recognizes the file by its first bytes (D-261208-144): `FF D8 FF` for JPEG, PNG's 8-byte signature, `GIF87a` or `GIF89a`, and `RIFF` with `WEBP` at byte 8. It names an AVIF or a HEIC file, by the major brand or any compatible brand of its first `ftyp` box (`avif`, `avis`, `heic`, `heix`, `heim`, `heis`, `hevc`, `hevx`, `mif1` or `msf1`), only to refuse it with `422 unsupported_avif`, and anything else is `415 unsupported_type`, so `file-type` is not on the image path. It then counts the structures the format lets a file repeat (below), a PNG is copied without its other chunks, and the decoder reads the copy. With the header read by `metadata()`, and its format the one the bytes said, the child holds the image to the limit of its encoding, from the format, `isProgressive`, `chromaSubsampling`, `channels`, `depth` and `hasAlpha`. Past it, `422 image_too_big`, before a pixel is decoded (D-261208-112, D-261208-136):

- JPEG: 100,000,000 pixels, and 1, 3 or 4 channels, any other count `422 bad_image`. A progressive JPEG, whose decoder keeps every coefficient, also at most 200 MiB of them: width × height × 2 bytes × its samples a pixel, 1 for grey, 1.5 for 4:2:0, 2 for 4:2:2 and 4:4:0, 2.5 for YCCK at 4:2:0, 3 for 4:4:4, and 4 for CMYK or any sampling the header does not name. So about 69.9 million pixels at 4:2:0, 34.9 million at 4:4:4 and 26.2 million for CMYK.
- PNG and APNG: 100,000,000, and at most 10,240 px on the longer side. An interlaced PNG, which the decoder holds whole, also at most 200 MiB for that copy: width × height × its channels × 1 byte a sample, or 2 at 16 bits, a palette counted as the 3 or 4 channels it opens to. So about 69.9 million pixels for 8-bit RGB, 52.4 million for 8-bit RGBA and 26.2 million for 16-bit RGBA.
- GIF 40,000,000, and at most 10,240 px on the longer side, and WebP 32,000,000, whose format holds at most 16,383 px a side, each counted on the canvas, so an animated one with small frames counts the same, and each at most 4,096 frames (below).

**Every repeated structure is counted (D-261208-145).** Each review found one more structure a file could repeat until memory or time ran out, so each one a format lets a file repeat is counted before decoding and capped at 4,096, and past it the file answers `422 bad_image`. JPEG: each kind of segment counted as its marker's byte pairs in the whole file, `FF E0` to `FF EF` for `APPn`, `FF FE` for `COM`, `FF DB` for `DQT`, `FF C4` for `DHT` and `FF DA` for `SOS`, pairs entropy-coded data never holds, so a count can only overcount. Scans (`SOS`), whose cost is a progressive decode's time, take a cap of 256, which commit 2's probe set against the 30-second kill: on Linux 256 scans of a grey picture of 100 MP took 6.0 to 10.4 seconds and 512 took 12.4 to 19.8, and 256 stays well above the 160 pairs a body of 10 MiB holds by chance. Restart markers (`FF D0` to `FF D7`) and stuffed bytes are never counted, so a JPEG with a restart interval of one block passes. PNG: chunks, in the walk below. GIF: frames and extension introducers, by a walk of its blocks that reads each data sub-block's length and skips its bytes, since `0x21` is common in LZW data, so a GIF of several MiB passes, and a file whose frames disagree with `metadata()`'s `pages` is refused (OPUS-15). WebP: its top-level chunks and the `ANMF` frames among them, by a walk of the chunk headers, and `ANMF` counted as those four bytes anywhere in the file as well, which can only overcount. A frame holds its image's chunks and then only unknown ones, which count among the chunks (below), so the cap counts every chunk libwebp's demuxer keeps (B2-FABLE-13). A WebP's lossless bitstream repeats one structure more, its Huffman groups, which no count of chunks sees, so the server decodes no such bitstream (below), and the claim holds for every bitstream it decodes. Counting without a parser, where it can, keeps a counting walker from framing a file differently from the decoder, and the GIF walk is held to nsgif's `pages`. A structure whose content rather than its count sets its cost, such as a hostile ICC profile in a JPEG or WebP, which lcms reads, is left to commit 2's probes, which measured an ICC profile of a 9 MB table in a JPEG and a WebP at 227 and 230 MiB, and to the container's bound (D-261208-143).

**A WebP's lossless bitstreams are refused (D-261211-13).** A lossless bitstream names up to 65,536 Huffman groups, which libwebp allocates in one table, and commit 2's review built four such files of 0.3 to 9.3 MB that took the decoder child to 469, 474, 469 and 969 MiB, against 110 MiB for a plain lossy WebP. So the WebP walk refuses, before `metadata()`, every file that carries one, with `422 unsupported_webp`: a `VP8L` chunk, and an `ALPH` chunk whose compression, the low two bits of its first byte, is not 0, raw. It looks at the top level and among each `ANMF` frame's own chunks. The walk is a second reader of the container, so it holds each frame to the container's rules as libwebp's demuxer reads them (SEC-7). libwebp takes a frame's chunks only while they are a first `ALPH` and a first bitstream, and reads on from any other chunk as the top level, so a frame nested in another frame's payload, after an unknown chunk or not, would reach libwebp unwalked. A frame breaking the rules answers `422 bad_image`: a chunk before the bitstream other than one `ALPH`, no bitstream, a kind of chunk the container defines after the bitstream (a second `ALPH` or bitstream, or a nested frame), or a chunk past the frame. Chunks of unknown kinds after the bitstream keep the rules, and no encoder writes them in a frame but libwebp's webpmux keeps them, so they answer `unsupported_webp`, which the editor redraws, and each counts among the file's chunks, as libwebp keeps each. Where both answers apply, `bad_image` wins. With that framing rule the walk splits a file into chunks as libwebp does, and then a chunk's FourCC and one header byte decide, so no second reader can disagree with libwebp, as D-261208-139 ended AVIF. What the server still decodes, a lossy `VP8` bitstream with raw alpha or none, holds no repeated table. The cost: a lossless or transparent WebP cannot be fetched by address (section 5.5), as an AVIF cannot, an animated WebP whose frames carry `VP8L` or `ALPH` arrives redrawn by the editor and so still, and the editor's `outputType()` encodes a drawing with transparency as PNG, never WebP, since a browser's WebP encoder writes alpha as a lossless bitstream. The server's own files are no intake: it decodes them again only where a later commit makes a size from them, and libwebp's encoder wrote them. On Linux in the app's image every WebP the probe holds now peaks at 384 MiB or less, and each that carries a lossless bitstream or breaks the frame rule is refused in 6 ms or less ([Appendix A](#appendix-a-measured-numbers)).

**A PNG is copied before it is read.** libpng inflates a compressed text chunk while it reads the header, so a 463 KB PNG of 60 `zTXt` chunks took `metadata()` to 2,112 MiB before any limit applied. So the child walks the PNG's chunk headers, at most 4,096 and never past the file's end, with `IHDR` first, and writes a copy in `tmp/`, chunk by chunk through a fixed buffer, holding only `IHDR`, `PLTE`, `tRNS`, `IDAT`, `IEND`, `gAMA`, `cHRM`, `sRGB` and `acTL`, one `iCCP` that the child inflates itself under a 1 MiB output cap and drops past it, since its cost follows the inflated size, and one `eXIf` of at most 64 KiB, which is stored raw, not compressed, so a PNG's EXIF orientation still applies. Every other chunk stays out wherever it stood, `zTXt`, `iTXt` and `tEXt` among them, and `fcTL` and `fdAT`, since only the first frame is read. The walk also reads `IHDR`'s size for the longest side and `acTL`'s frame count for `still`. PNG is the only one of the four formats with compressed metadata, and the re-encode drops metadata anyway.

Then `failOn: 'warning'`, so a damaged file is refused rather than half read (`422 bad_image`), `limitInputPixels` at the same limit, `timeout({seconds: 25})`, `autoOrient()`, a resize to fit 2,048 px with no enlargement, and `webp({quality: 82})`, then the phone file from the original to fit 1,024 px when the full one is larger. Only the first frame is read, so an animated image becomes its first frame and the answer says `still: true` (D-261208-113). sharp writes no metadata unless asked, so EXIF with GPS, XMP, ICC profiles, comments and any bytes after the image are gone, and the output holds only decoded pixels, which also undoes a polyglot.

**Why those limits.** The rounds measured each encoding at its limit, in a fresh process with the steps above ([Appendix A](#appendix-a-measured-numbers)). A baseline JPEG shrinks as it loads, so a 100 MP one, CMYK included, peaked at 118 MiB, about 60 over the process's start. A plain PNG reads in strips, but fitting it into 2,048 px holds about width ÷ 2,048 rows at once, so memory follows the stored width: a 16-bit RGBA PNG of 100 MP took 310 MiB at 10,000 px wide and 774 MiB at 100,000. At 16,384 px the widest PNG, interlaced PNG and GIF peaked at 347 to 412 MiB. A tall image is cheap even when its EXIF orientation turns it (81 MiB at 1,000 × 100,000), so the longest side is the simple rule, not the tight one. A progressive JPEG and an interlaced PNG hold one whole copy, and at their limits peaked at 201 to 412 MiB. GIF and WebP hold a whole frame. Round 4 found three more, each now refused or stripped by a count or a cap: a progressive JPEG with 2.5 million empty `APP1` segments at 784 MiB, a GIF at its limits with 454,428 more frames at 499 MiB, and the widest interlaced PNG with an `iCCP` inflating to 7.9 MB at 454 MiB. So every input the reviews tried on macOS that these rules passed peaked under 450 MiB, the highest an interlaced 16-bit RGBA PNG at 412 MiB, and the `hoard` container's memory limit rises from 768 MiB to 1,024 MiB (D-261208-126). On Linux, in the app's image, commit 2's run found the same inputs up to about 100 MiB higher at the wide end, a GIF of 50 MP at 455 MiB and a 16-bit RGBA PNG of 100 MP at 16,384 px wide at 518, so GIF's limit is 40 million and the longest side 10,240 px, where every passing input peaked at 440 MiB or less ([As built](#commit-2-upload-an-image-for-a-page-and-serve-it-to-the-pages-readers)). AVIF is no longer decoded: round 2's box reader and libheif read different files, and four AVIFs of about 1 KB got past it to 642 to 1,238 MiB (D-261208-139). At RaccoonVTT's one limit of 100 million, a 1,794-byte AVIF took the process to 2,171 MiB, and the review measured 1,004 MiB for a 4.3 MB interlaced 16-bit PNG. A phone's photo passes as it is: a 48 MP JPEG took 384 ms and 107 MiB.

**What the client does first.** As RaccoonVTT's `prepareImageUpload()`, a picked or pasted picture larger than 2,048 px is drawn down to it in the browser, upright, and the smaller of that drawing and the original is sent. A phone's HEIC photo reaches the server as the JPEG its browser draws. Hoard's copy changes two things. Its `outputType()` encodes an opaque drawing as JPEG, and one with transparency as PNG, never WebP, since a browser's WebP encoder writes alpha as a lossless bitstream, and a drawing still past 10 MiB is drawn again smaller until it fits. And every AVIF the browser can decode is drawn, whatever its size, and the drawing is sent even when the original is smaller (D-261208-138's client half), so a phone's AVIF photo arrives as a plain JPEG. A WebP that carries a lossless bitstream, by a walk of its chunks as the server's, is drawn the same way (D-261211-13's client half), and when the server answers `unsupported_webp` for one sent as it was, it is drawn and sent once more. An AVIF or such a WebP the browser cannot decode, or one fetched by address, meets `unsupported_avif` or `unsupported_webp`, whose words ask for a JPEG or PNG or an upload from the device (Appendix C). This spares a phone's data and the server's slots and is never a trust boundary: the server checks and re-encodes everything.

### 5.5 Fetch by address

`POST .../pages/:pageId/images/fetch` takes `{url}` and runs section 5.2's steps 1 to 4, with a fetch slot, 4 on the server and 1 an account, in place of the intake slot, and `images:fetch` beside `images:new`. Then RaccoonVTT's `validateImageUrl()` and `fetchPublicImage()`, copied, with one change: each hop goes to an address the app checked (D-261208-118). The URL is parsed, at most 2,048 characters, `https:` on the default port, no userinfo, a DNS name with a dot and no IP literal, else `400 bad_url`. For each hop the app looks the name's `A` records up itself, by DNS over HTTPS at `cloudflare-dns.com`, the resolver squid already uses, through the strict port, refuses the name when any address it answers is in the reserved list below or it answers none, and sends squid's public port (3129) a `CONNECT` to one of those addresses, with the name as the request's `Host` and as the TLS server name, so the certificate is checked for the name. Squid never resolves on that port, so no answer can change between the check and the connect. The lookup asks `https://cloudflare-dns.com/dns-query` for `A` records alone, with `accept: application/dns-json`, so it needs no parser of DNS's wire format. It asks for no `AAAA` record, since squid's public port connects only to a checked IPv4 literal and an IPv6 answer would guard nothing. Each answer is read to at most 64 KiB and must come with status 200 and parse as JSON with `Status` 0. An answer without `Answer` is an empty list, so a name with no IPv4 address is refused, and only its `A` records are read, at most 32, each parsed as an address. Any other status, `TC` true, an ill-formed or oversized answer, more records, a timeout or an error fails closed as `fetch_failed`. Each hop's `CONNECT` goes through a fresh connection, closed after it and never reused for another name, so the certificate is always checked for the name the hop asked for. Each request goes out with an explicit undici dispatcher, never an environment variable, asks for `image/webp, image/png, image/jpeg, image/gif`, RaccoonVTT's list without `image/avif`, with `accept-encoding: identity` and the user agent `raccoon-hoard image fetch`, and follows at most 3 redirects by hand, each looked up and checked as the first, within 10 seconds for every hop, its lookup and the whole body, and at most 10 MiB by `Content-Length` and again as it streams. Every failure after the URL's own check, a name that answers a reserved address or none, a failed lookup, squid's refusal, a timeout, a status other than 200, a compressed answer, a bad redirect, is the same `422 fetch_failed`, so the asker learns nothing of the network behind the proxy, while a body past the cap is `413 too_large` and bytes that are no image `415 unsupported_type`. The body then takes steps 6 to 10. Nothing of the address is stored or logged, and the image never links to its host, since a hotlinked image would tell that host who reads the page.

**The proxy (D-261208-118).** `docker/squid.conf` opens the public port for a `CONNECT` to an IPv4 literal on 443 alone, four decimal parts of 0 to 255 with no leading zero: `http_access deny public_port !public_literal` comes first, so squid never looks up a name sent to that port, and `http_access allow public_port` comes after its reserved-range denies and its `deny CONNECT !SSL_ports`. `docker/egress-entrypoint.sh` always adds `cloudflare-dns.com` to the strict port's names. Squid reads a numeric host such as `127.1`, `2130706433` or `012.0.0.1` as the dotted address it names before any rule, `012` as octal 10, so each meets the reserved lists as that address, and the literal check refuses one such as `1.2.3.4.5` (Appendix A). The app sends only the dotted address it checked. The reserved list is every entry of the IANA IPv4 and IPv6 special-purpose address registries that is not globally reachable, with multicast, the deprecated site-local `fec0::/10`, 6to4's `2002::/16` and NAT64's `64:ff9b::/96`, which can carry a private IPv4 address, beside them ([Appendix B](#appendix-b-the-schemas-security-sql)). `2001::/23` is denied whole and `192.0.0.0/24` too, deliberately overblocking the few globally reachable allocations inside them (AMT, AS112, ORCHIDv2 and a few anycast addresses), which no image host uses. The app's check of each answer reads the same list, `isPublicAddress()` in `server/egress.ts`, which keeps judging an IPv4-mapped address as the IPv4 it carries through `ipaddr.process()`, and so does development's lookup: without squid, the public dispatcher is the guarded direct agent milestone 1 built, which connects to the address its lookup checked. `server/egress.ts` grows to RaccoonVTT's `createEgress()` with both dispatchers and `untilAborted()`.

**Turning it off (D-261208-142).** Fetch by address is on by default, as mvp.md promises. `IMAGE_FETCH=0` turns it off: the app answers the fetch route `403 fetch_off`, `GET /api/config`'s `ServerConfig` answers `imageFetch: false`, the editor hides **Or paste its address** and drops pasted outside images with words, and `docker/egress-entrypoint.sh`, which reads the same setting as it reads `PWNED_PASSWORDS`, leaves `cloudflare-dns.com` off the strict list and writes the public port's client list empty, so the port refuses everything. While fetch is on, that list holds `all`, since only the app's network reaches squid's port.

**Why the app resolves.** The app's networks are internal, so Docker's embedded DNS answers it service names alone: on a throwaway internal network with an isolated gateway, an outside name answered `EAI_AGAIN` and `1.1.1.1` could not be reached (Appendix A). A lookup by DNS over HTTPS through the strict port needs no host setup and no new network, and it pins the address the app checked, which closes the gap docker/squid.conf notes, where squid checks one answer and could connect to another at a record's expiry edge. It is the strongest of the three ways round 1 weighed, so the weaker two are not needed: rules shipped with the proxy's container would need it to hold `NET_ADMIN` and an image with a firewall tool, and a pinned `negative_dns_ttl` with RaccoonVTT's host firewall rules leaves an expiry edge and a step outside the compose file. The pinned address still may be the host's own public address, which a perimeter firewall can hide from the internet but not from the egress bridge, so commit 4's docs/operations.md gives RaccoonVTT's first host rule, `iptables -I INPUT -i br-hoard-egress -j DROP`, as a required step, with that reason. Its second rule stays a recommended extra in milestone 10's self-hosting guide. The lookup tells Cloudflare's resolver the name, as squid's own lookups did.

### 5.6 The editor

**Adding an image.** **Image** in the formatting bar, after **Table** with Lucide's `image` icon and its words in the tooltip, and "Image" in the `/` menu, open **Add an image**: **Choose a picture**, which opens the device's picker (`accept` lists the four types and AVIF, which the client redraws), and **Or paste its address** with **Add**. The image goes in as a block after the block holding the cursor, or in place of an empty paragraph. A paste of image files puts each at the cursor, a drop at the drop point, at most 10 a paste or drop, with "Only the first 10 images were added." for the rest, and the editor sends their uploads one at a time, since an account holds one intake slot.

**Pasted HTML (D-261208-119, D-261208-134).** A paste keeps pictures and drops decorations. An outside `img` whose declared width or height is at most 48 px, or that carries one of the emoji markers Appendix C lists, becomes its `alt` text in place, cleaned as a description is. Every other `img` becomes an image block, placed after the paragraph it sat in. Then the paste allowlist keeps `img` with `alt`, `src` and Hoard's own `data-hoard-image`, `data-hoard-campaign` and `data-hoard-owner`, and drops every other attribute, `srcset` among them. An image copied in Hoard carries its ID, its campaign, as `data-hoard-page` carries a page's, and its budget, `dms` or the copier's own account, and no address, so pasted into another app it shows nothing. Pasted into a page of the same campaign and budget, the image node keeps its ID. Anywhere else, another budget or another campaign, the editor reads the picture from the image's address in its own campaign, which the device may already hold and which answers only while this account reads it, and uploads it as a new image of this page's budget, so a Player can copy a party page's picture into their own notes, counted against their own budget. A read that fails drops the image with the words below. An `https:` `src` from anywhere else is fetched by address, a `data:` image of one of the four types or AVIF is uploaded from its bytes, through the same client step, and any other `src` is dropped with "Some pasted images couldn't be added. Upload them instead." Each image to add keeps its place, and `handlePaste` owns the one transaction that puts it there. The paste's parse rule reads each such image as a transient marker. `handlePaste` builds one transaction: it pastes the slice with its markers, finds each marker in `tr.doc`, deletes them from last to first, and records each one's place and source, mapped through the later deletions. It runs the other plugins' filters and `checkBody()` on that transaction's document, as `pasteFits()` does, and dispatches it once, with the adding states' decorations at those places, so no state, save or copy ever holds a marker. Uploads and fetches start only after that dispatch, so a refused paste sends nothing. `transformPasted` cannot do this, since it takes and returns only a slice, before any transaction exists. Should a marker ever reach a save, `checkBody()` refuses a node without a version 4 ID on the client and the server alike, so the worst case is a held save. ProseMirror still parses pasted HTML in its detached document, where nothing loads, so no address in a paste is requested before the server's fetch.

**The adding state.** Until the server answers, the image is a widget decoration, not a node: the picture the device has, through a `blob:` address revoked when the state ends, dimmed, with "Uploading…" or "Fetching the image…" and **Cancel**, which aborts the request. The answer puts the image node at the decoration's mapped place as one step of the undo history. A refusal takes the decoration away and shows its words in the editor's status line (Appendix C). Since a decoration is no part of the document, an autosave, a device copy or another tab never sees an image without its ID.

**Alt text (D-261208-123).** An image added from a file asks at once, under it, "Describe this image for someone who can't see it", with a fetched or pasted image's own `alt` filled in. Tapping a writer's image shows its bar: **Description** and **Remove image**. An image without a description shows writers a chip **Add a description**, words with an icon, and readers an empty `alt`, read as decorative. Typed, pasted and fetched descriptions are cleaned as `cleanTitle()` in `shared/pages.ts` cleans a title, control characters and line breaks made spaces and direction marks removed, and cut to 300 code points, so a pasted `alt` never refuses a save. The description saves with the body.

### 5.7 Saves and uses

The body save keeps milestone 3's steps and adds one plan and one sync. After the link plan, `planImages()` reads the image IDs the canonical body holds, the page's stored uses, and each new ID among the images of the page's own budget readable under I. Any other, missing, deleted, of another budget or another campaign, answers `400 image_refused` with those IDs, the same for each, and nothing is written. After the update and the link sync, `hoard_lock_images()` locks every image the sync will count, the dropped and the added together, in ID order, before any use changes, and the sync deletes the uses the body no longer holds and inserts the new ones, whose trigger counts each image's uses, and then the page's bytes are stored as before, each use counting 128 bytes. The growth check before the update counts the uses the plan leaves, so a save that only adds images meets the free-disk stop and the page's budget as added text does. A save applied before answers from `applied()` with nothing planned. The editor and a device copy never turn a refused image into something else: the editor holds the save with "An image here isn't available to this page, so your changes aren't saved. Remove the image to save them." and **Remove image**, and a copy waits, marked, until the page opens, as D-261206-46 has a refused mention wait (D-261208-121). Since a paste across budgets or campaigns uploads a copy (section 5.6), this meets an image deleted by the sweep, or a body forged or written by an older build.

**Duplicate** locks the source's images the same way, then writes a use of the copy for each image the source's body holds, in the copy's transaction, read under W from the source, and adds no image: a copy is always of its source's budget (D-261206-17). Moving a page to the trash keeps its uses, so its images stay counted and serve to its writers, and **Restore** brings them back to its readers. **Delete now** takes the campaign's lock exclusively, in place of the shared one its writer check takes, before any page, link or image lock, and then reads the write right again under it, as `lockAsMember()` does, so two **Delete now** in one campaign wait for each other and no save runs beside either. The purge and every delete of many pages already lock this way. Without that, a save holds a link row from `applyLinks()` before it locks its images, while a page's delete locks its images in its before-delete trigger and then waits on that link through `on delete set null`, a cycle sorted image IDs cannot break. **Delete now**, the purge and a campaign's deletion take the uses with the page, after that trigger locks its images in ID order, which marks images left with none unused.

### 5.8 Device copies, offline and previews

A device copy holds the body as JSON, so an image in it is its ID and description, never its bytes, and no image's bytes are kept in `localStorage`, IndexedDB or a cache the app writes (D-261208-120). While the browser is offline, **Image** is off with "You can add images once you're back online.", and a paste or drop of an image says "You're offline, so the image wasn't added." An upload in flight when the connection drops is answered by its own refusal, `upload_aborted` or a network error, with "The upload was interrupted. Try again." A copy sent after its images were swept meets `image_refused` and waits as section 5.7 says. A tab in **Preview as** never edits, and its image addresses carry `preview`, so the preview shows only what the previewed device would load. The read generation of milestone 4 needs nothing new: an image is a fresh request, and its `404` deletes no copy.

### 5.9 Members, roles and the trash

A DM made a Player or a Viewer stops reading the DMs' images, but those on pages they still read. A Player made a DM reads the DMs' and keeps their own. A member who leaves or is removed reads nothing at their next request, and their only-me pages, with their images' uses, wait 30 days for the purge as milestone 3 has them, so a member who returns within them finds their images. When the purge has taken a departure's last page and its row, after the 30 days or at once for a freed seat, the same transaction deletes that owner's images, with no 48 hours, and their files wait in the trash for backups, so a departure's images leave the bound when its row does (section 3). A freed owner who rejoins before the purge runs has their pages and images deleted by the join itself, so a rejoined owner reads none of them. Deleting an account deletes its own images with its only-me pages, through the owner's cascade, and deleting a campaign deletes its images with it, and in both the delete triggers queue the files for the trash (section 5.10), from the app or the admin command alike. An archived campaign serves its images and takes no new one (`409 campaign_archived`).

### 5.10 Cleanup

**The sweep (D-261208-122).** An image with no use, since its upload or since its last use went, is deleted 48 hours later. The hourly cleanup of milestone 3, one minute after each start and then hourly, asks `hoard_purge_due()`, which now also names campaigns with such images, and for each runs `hoard_sweep_images()` in a transaction of its own after the page purge, under the campaign's lock taken exclusively, at most 1,000 images a call, calling again while a call is full. Its delete triggers take each image's bytes from its budget and queue its files, and the line `images swept` names the campaign, the count and the bytes. The 48 hours let an undo, a device copy or a page left open bring an image back, and a reuse of the same bytes restarts them, so an upload's answer is always followed by 48 hours in which a save can use it.

**Moving files.** No file moves on a deletion's word alone. The mover runs after each sweep, purge, account deletion and campaign deletion, and in each hourly cleanup, and reads the queue itself in a transaction of its own: `hoard_files_gone()` answers the files a committed deletion left, a campaign's folder first, the mover moves each to `trash/<today>/` under its own path, and `hoard_files_moved()` deletes those rows. Only a deletion that committed leaves a queue row, so a deletion whose commit's answer was lost moves nothing until the queue says it committed, and a file is never moved while its row lives. A move merges into a trash day that already holds the campaign's folder, and it is safe to repeat: a file already in the trash and gone from its place counts as moved, so a mover cut off midway finishes on its next run. The line `image files moved` gives the count.

**The trash (D-261208-127, D-261208-141).** The hourly cleanup also deletes each trash day whose last moment is more than 48 hours past, as RaccoonVTT's `purgeTrash()` does, so a file goes at least 48 hours after its row. When `IMAGE_DIR`'s disk is under the 2 GiB floor, the cleanup first empties trash older than 2 hours, with the warn line `image trash emptied early`, since a full disk stops every upload and every page write that grows text, and a backup that misses a file never counts as good. Two paths skip the 48 hours of disuse, a departure's images and a deleted campaign's folder, so the trash follows upload rates rather than budgets, and docs/operations.md states its arithmetic: leave-and-rejoin cycles can move about 30 × 2 MiB an hour an account into it, and deleted campaigns 5 × 336 MiB a day, each held 48 to 72 hours unless the floor empties it early.

**Backups and the restore (D-261208-137, D-261208-140).** `docker/backup-images.sh`, copied from RaccoonVTT's `docker/backup.sh`, backs up the database and the image files together and restores them, as [Appendix J](#appendix-j-the-backup-and-the-restore) gives step by step. The dump leaves out the data of `auth_sessions`, `email_tokens` and `rate_events`, and lists the files its image rows name, each copied from its place or from the trash, with a completion record written last, only when every file was copied. The `backup` service has the assurance case's containment: the database's network alone, a read-only root, no capabilities, the image volume read-only and never the app's key. A separate `restore` service runs as the app's user with the image volume writable, so the files it puts back are the app's. Account deletion records the account's ID in `deleted_accounts` through a trigger on `users`, and once the deletion is known to have committed the app also appends the ID to `deleted-accounts` on the image volume, so losing the database alone loses no record. The restore service marks the restore unfinished before it touches the dump: a `restore-pending` file on the image volume first, then a row in `restore_pending`, a table in `db/schema.sql` that the dump leaves out, in its own committed statement. The server refuses to start while the row or the file is there, so a restore stopped halfway never serves. After the restore service, the admin command `finish-restore` deletes every session and unspent email link, revokes every campaign invite and sign-up invite, deletes those accounts again, and settles each campaign whose only DMs they were: one with no other member is deleted, and one with other members is deleted or handed to a member only by the operator's choice in that run. It then clears the row and removes the file. docs/operations.md gives the commands, says a copy that leaves the server is encrypted first with `gpg --symmetric --cipher-algo AES256` and a passphrase kept apart from it, and says what a restore rolls back.

**Orphans.** A file whose row never committed or was deleted while the server stopped is found by the orphan sweep, which once a week, and at boot after an hour, lists each campaign folder, asks `hoard_image_rows()` and `hoard_campaign_rows()` which IDs still have rows, and moves to the trash the files and folders without one that are older than 24 hours, so an upload whose files are placed but whose row is still to commit, or whose commit's answer was lost, is never touched. A line `image files cleaned` gives the count.

### 5.11 The projection and how a route that skips it is caught

`project.ts` stays the one module that reads image facts for an answer: `projectImage()` for the image route, `projectImages()` for a page's `images`, and `copySource()`'s uses for **Duplicate**. `server/images/` may read what a write decides on, its budget's rows for reuse, its `image_bytes` row and the IDs a save checks, and nothing else, and milestone 3's source test grows to `assets`, `asset_uses` and `image_bytes` with that allowlist. `server/images/paths.ts` builds every path under `IMAGE_DIR`: `imagePath()` for a read, from the branded `ReadableImage` that `projectImage()` returns and nothing else, and `storedImagePaths()` for the writers, from an image's campaign, ID, pipeline and phone flag, which the upload's placing, the mover, the trash and the orphan sweep use. It also builds the `tmp/<instance>/` paths, which the intake, recognition and the decoder child read. Two source tests cover `campaigns/` and `trash/`: one fails any file but `paths.ts` that builds a path under them, and the other any file but `server/images/serve.ts` that opens one there for reading, so a new route cannot serve a file without a row read under I. The route catalog test fails until each new route is in the twin catalog or on the no-content list, and the twins compare every image route for every viewer (section 12).

**Same answers.** For a Player or a Viewer, the image route answers an image of a hidden page exactly as a made-up ID. An upload's answer, time, hourly spend and refusals depend only on the asker's own budget and the server's load, never on what other budgets hold, so a Player's upload of a picture only a DM page holds is a new image of the Player's, refused or not by the Player's own limit. Hourly limits and budgets never depend on another member. The intake slots, 2 a campaign and 4 on the server, the queue and the decoder are shared load: a Player's upload may meet `503 busy` while another member uploads, a residual that tells them uploads are in flight and nothing about images, counts or budgets (D-261208-135). Since an upload that holds its slot past 15 seconds of body or 10 of decode counts 10, an account can hold its slot for at most 12 uploads of 60 seconds' body and 30 of decode, 18 minutes an hour, or for 120 quick ones of up to 15 seconds' body and 10 of decode, 50 minutes, 30 with reuses alone, which skip the decode. So four accounts in two campaigns can still hold the server's four slots for most of an hour, a residual of invited members that the hourly limits, the campaign's two slots and the operator's removal bound, and the slots' fairness accepts. A save's `image_refused` names only IDs its writer sent. The page answer's `images` lists only the images its readable body holds.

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
| Types | JPEG, PNG and APNG, WebP and GIF, by their first bytes in the decoder child, SVG refused before reading. An AVIF or a HEIC file is named by its `ftyp` brand and refused. A WebP that carries a lossless bitstream, a `VP8L` chunk or an `ALPH` chunk not raw, at the top level or in any frame, is refused before its header is read (D-261211-13), and so is a frame with unknown chunks after its bitstream, while a frame breaking the container's rules is a bad image (SEC-7) | `415 unsupported_type`, `422 unsupported_avif`, `422 unsupported_webp`, `422 bad_image` |
| Pixels | By the header, before decoding: 100 million for JPEG and PNG, with at most 200 MiB of coefficients for a progressive JPEG and of the whole copy for an interlaced PNG, 40 million for GIF, 32 million for WebP, and at most 10,240 px on the longer side for PNG and GIF. A JPEG of 1, 3 or 4 channels, else `422 bad_image`. A PNG decoded from a copy holding only the allowed chunks (section 5.4). Every input the reviews and commit 2's Linux run tried that these rules pass peaked under 450 MiB, a measurement and not a bound | `422 image_too_big` |
| Repeated structures | 4,096 of each a format lets a file repeat, counted before decoding: JPEG segments by their byte pairs, PNG chunks, GIF frames and extensions, WebP chunks and `ANMF` frames, and a JPEG's scans at most 256 (section 5.4). A frame's chunks after its bitstream count among a WebP's chunks. A WebP's Huffman groups are never decoded, since the Types row refuses every lossless bitstream | `422 bad_image` |
| A decode | 30 seconds, one at a time, 7 waiting, the child at a lower CPU priority | `503 busy` with `Retry-After` |
| Stored sizes | the full file at most 2,048 px on its longer side, the phone file 1,024 px, WebP quality 82, the first frame | |
| Budgets | `IMAGE_BYTES_DMS` 336 MiB for a campaign's DM pages, `IMAGE_BYTES_PER_PLAYER` 2 MiB for each member's own pages, counted as section 1 says | `409 image_space` with `max` and `cap`, at step 6 or at the commit, never for a reuse |
| New images | 120 an hour per account (`images:new:<account>`), and 240 an hour for a campaign's DM pages together (`images:new:dms:<campaign>`), in memory, as RaccoonVTT's hourly limits are, reuses and refusals after the slot included, and an upload whose body took more than 15 seconds or whose decode took more than 10 counting 10 | `429 rate_limited` with `limit: "images:new"` |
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
- **Add an image** (a sheet on a phone, a popover under the bar from 1,024 px): **Choose a picture**, the primary action, the address field with **Add**, and the line "JPEG, PNG, WebP or GIF, up to 10 MB."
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

**New in Hoard:** the tables, policies, triggers and definers, `server/images/` (the decoder child and its parent, recognition by first bytes, the PNG chunk copy, the encoding limits, the intake, the budget, the routes' steps, `paths.ts`, serving, the sweep, the mover, the trash and the orphan sweep), the lookup by DNS over HTTPS and the checked `CONNECT`, the admin command `finish-restore`, `projectImage()` and `projectImages()`, the image node, `planImages()` and the uses sync, the editor's image block, bar button, adding state, description field and paste and drop handling, and the tests of section 12.

**Dependencies.** `sharp` 0.35.5, RaccoonVTT's pin, exact, installed with pnpm under `minimumReleaseAge`. `file-type` is not added: the child recognizes the four types by their first bytes, which keeps its parsers and their dependencies off the path a hostile file takes (D-261208-144). sharp ships libvips in its `@img/sharp-linux-*` packages, which the Dockerfile's `prod-deps` stage installs for the image's own platform on its glibc base, so the image installs no system libvips. The runtime stage makes `/data/images` owned by `node` before `USER node`, so a new named volume starts writable, and sets `IMAGE_DIR` there. `docker-compose.server.yml` mounts the volume `hoard-images` at `/data/images` and raises `hoard`'s memory limit to 1,024 MiB.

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
| Recognition and decoding | Each of the four types passes, recognized by its first bytes whatever its name or sent type. SVG by type and by bytes, HTML, PDF, TIFF, BMP, a JPEG named `.png` with an SVG type, and a polyglot refused or re-encoded. An AVIF and a HEIC file, the reviews' crafted AVIFs among them and one whose major brand is `mif1` with `avif` among its compatible brands, refused as `unsupported_avif` before `metadata()`, with an upload's words and a fetch's own, and `HeifFile` still blocked in the child. A WebP that carries a lossless bitstream, a still's `VP8L` or compressed `ALPH`, every frame's, or the second frame's alone, refused as `unsupported_webp` before `metadata()`, the four files of 65,536 Huffman groups in milliseconds, and a lossy WebP with raw alpha or none passing. A frame nested in another frame's payload, directly, after an unknown chunk or after a picture, and a frame with an unknown chunk first, trailing bytes, a second `ALPH` or bitstream, no bitstream, or 1,310,458 unknown chunks after its bitstream, refused as `bad_image` before `metadata()`, one unknown chunk after the bitstream as `unsupported_webp`, an animated WebP whose pages differ from its frames as `bad_image`, and sharp's own animated output passing. The reviews' JPEGs of empty `APP1` segments, GIF of 454,428 extra frames and WebP of 95,000 frames refused by their counts before decoding, a JPEG with a restart interval of one block and a GIF of several MiB passing, and each counted structure repeated to 10 MiB by commit 2's probe, its memory and time recorded. Every input of Appendix A's tables, made by script, at its encoding's limit passes with its peak recorded, and one row past it is refused before decoding. A PNG and a GIF at 10,240 px on the longer side passing and at 10,241 refused, a progressive JPEG of 256 scans passing and of 257 refused, a GIF of 40 million pixels passing its header's check and one row more refused, a JPEG of 5 components refused, a PNG of 60 `zTXt` chunks before `IDAT` and the same chunks after it each read through the copy near its pixels' cost, a PNG past 4,096 chunks, without `IHDR` first or with a chunk past its end refused, an `iCCP` inflating past 1 MiB, as in the review's interlaced PNG, and a second or oversized `eXIf` dropped, `fcTL` and `fdAT` left out, a PNG's `eXIf` orientation applied through the copy, and an APNG's `acTL` giving `still`. A header claiming 60,000 by 60,000 refused in milliseconds, a truncated file refused, EXIF orientation applied, and the output read back holding no EXIF, GPS, XMP, ICC profile, comment or trailing bytes. An animated GIF keeps its first frame with `still`. The full and phone sizes, the phone file only past 1,024 px | unit, integration |
| The decoder | A child killed mid-job, one that hangs past 30 seconds, one that exits at start and one that ends idle, each answered with the right code while the next job runs, an empty environment in the child, on Linux the child's `oom_score_adj` at 1000 and its niceness above the server's. Commit 2 sets no `RLIMIT_DATA` (D-261208-143), so a child the kernel ends is the child killed mid-job above, answered `422 bad_image` while the server runs on. The randomized test of section 6 | unit, property |
| Intake | Past 10 MiB by header and by stream, too slow after the grace, aborted, SVG refused before a byte is read, the connection closed on every refusal, no parser buffering the body, slots per account, campaign and server, the queue's 7 waiting, the hourly limits spent only after a slot, an upload whose body took more than 15 seconds or whose decode took more than 10 spending 10 of the hour's 120, whatever its end, `mkdir` and the exclusive open retried once on `ENOENT`, a paste's uploads sent one at a time, and the free-disk stop | integration |
| Budgets | Each budget apart, the counted bytes rounded to 4 KiB with the row's 1 KiB, `409 image_space` at step 6 and at the commit, two uploads racing at the limit on two connections making one image, a reuse costing nothing and answered at the limit, above a lowered limit and after a lost answer, a reuse at a full budget while the sweep runs never inserted past the budget or answered for a deleted image, a budget lowered refusing only growth, a Player's limit untouched by the DMs' images, and the mutant that reads the DMs' row for a Player killed | integration |
| Reuse | The same bytes in one budget making one row, by two writers and by a retry, in two budgets or two campaigns making two, a reuse restarting the 48 hours, a reuse the sweep deleted after step 6 made again as new, and its answer equal to a new image's, `still` included, for an animated image's reuse, retry after a lost answer and twin | integration |
| Saves and uses | Uses following the body at every save, `image_refused` for a missing ID, another budget's, another campaign's and a swept one alike with nothing written, a save applied before answering without a plan, **Duplicate** copying uses, the trash keeping them, **Delete now** and the purge dropping them, the two-connection swap of section 6, a save of page P that changes its link to trashed page Q and drops image A racing **Delete now** of Q, which also uses A, on two connections, both answered, two **Delete now** in one campaign on two connections, both answered once, and section 6's randomized test | integration, property |
| Serving | The headers of section 5.3 with `vary: Cookie`, `no-store` on refusals and previews, `Clear-Site-Data: "cache"` on a `401` whose cookie names no live session and not on one with no cookie, `images:read` at 3,000 a minute apart from the everyday 600, the route's transaction ended before the first byte, so a reader that stops reading a large image holds no pool connection, HEAD, the phone file's fallback, **Hide again** stopping an image at the next request, a page in the trash hiding its images from readers alone, a departure, each role change, an archived campaign serving, no session `401`, and the preview's `preview` query: a Player previewed equal to the Player's own answers, a non-DM `403 dm_only`, `x-hoard-preview` and a repeated, empty or non-string `preview` query on the image route `400 previewing`, and the query refused on every other route with `400 previewing` | integration |
| Fetch by address | Each URL rule refused as `bad_url` before any request, squid's public port through the pinned image refusing a `CONNECT` by name and one to a representative address of every reserved range of Appendix B, `127.1`, `2130706433`, `012.0.0.1` and `1.2.3.4.5` refused with no lookup, the app refusing a name whose lookup answers one such address among public ones, no IPv4 address or nothing, an oversized, a malformed and a slow answer and one with `TC` true each failing closed, the lookup asking for `A` records alone, a name with `A` records and no `AAAA` record fetched, and connecting to the checked address through a fresh connection with the certificate checked for the name, a redirect to a reserved address, a fourth redirect, 10 seconds, 10 MiB by header and by stream, a compressed answer and a non-image each refused with its code, every network failure the same `fetch_failed`, the request's `accept` without `image/avif`, `isPublicAddress()` and the development dispatcher refusing the same representative addresses, `::ffff:127.0.0.1` and `::ffff:10.0.0.1` among them, and the public port's client list holding `all` while fetch is on, and with `IMAGE_FETCH=0` the route answering `403 fetch_off`, `ServerConfig` answering `imageFetch: false`, the public port refusing every `CONNECT` and `cloudflare-dns.com` off the strict list | integration, unit |
| Cleanup | An image swept 48 hours after its last use and not a minute before, an upload never used swept 48 hours on, a page in the trash keeping its images, **Restore**, an undo bringing an image back inside the 48 hours and a save after the sweep meeting `image_refused`, the sweep deleting an image between a reuse's lookup and its commit, after which the upload makes it again as new, a departed member's images kept for a rejoin within 30 days and deleted at once with their departure's row, a freed seat's images deleted at its purge and at a rejoin before it, repeated join, leave and free cycles never passing the 1 GiB sum, an account's and a campaign's deletion moving their files, a lost commit answer for an upload, a sweep and an account's deletion each moving and deleting no file in both outcomes, a trash move into a day that holds the campaign's folder and a mover cut off and run again, a start racing another instance's first upload after a long idle and leaving it whole, the sweep and a save on two connections, files in the trash and the trash's days emptied after 48 hours, under the disk floor trash older than 2 hours emptied first with its warn line, so leave-and-rejoin cycles and campaign deletions never leave uploads stopped past the trash's 2 hours and one cleanup, and the orphan sweep leaving a file under 24 hours old | integration |
| Backups | A backup during a sweep that moves one of its files still good, a backup missing a listed file never counted good, the dump holding no row of `auth_sessions`, `email_tokens` or `rate_events`, the deleted-accounts list renamed from its `.part` file before the completion record and a list the restore cannot read refused, the `restore` service running as the app's user and putting a file from the trash back at its row's place, and the server refusing to start while `restore_pending` holds a row. `finish-restore` deleting every session and unspent email link and revoking every invite, so an invite revoked after the dump does not join, deleting again an account deleted after the dump, through self-service and the admin command alike, read from `deleted_accounts` and from the volume's file each alone, deleting a campaign whose only DMs those accounts were and that has no other member, keeping a campaign when its DM handed it over and then deleted the account after the dump, and the operator names the later DM, a run with no terminal deleting nothing and stopping, a `--hand` that changes no row refusing the run with words, a run with no restore pending doing nothing, the newest deleted-accounts list on the backups volume read whatever backup is chosen, and a restore killed right after the dump is back, or before the dump, leaving the server refusing to start. `deleted_accounts` written only by its trigger and refused to the app's role, and the `backup` service's compose entry holding only the database's network, a read-only root, no capabilities, the image volume read-only and no `SECRET_KEY` | integration |
| Editor schema | The image node pinned attribute by attribute, random documents with images round-tripping and passing `checkBody()` again, and a description with a ZWJ emoji, a ZWNJ and a U+200B passing, and mutations past 100 images, a description past 300 code points or with a control character, U+2028 or U+2029, an ID that is not a version 4 UUID and an extra attribute refused without a throw | unit, property |
| Paste and drop | Files pasted and dropped at their places, 10 at most, uploaded one at a time, HTML with outside images fetched in place, a Discord or Slack emoji and a small wiki icon becoming their `alt` and a photo inside text becoming a block after its paragraph, a pasted `alt` with U+200B kept and one with a line break cleaned, Hoard's own copy keeping its ID in its campaign and budget and uploaded again into another budget, and from DM page to DM page and own page to own page across two campaigns, a `data:` image uploaded, a marker never reaching a save, a paste the bounds refuse sending no request, a paste into a list item and a table cell placing each image at its mapped place, an AVIF the browser can decode sent as its drawing even when the original is smaller, and one it cannot decode sent as it is and refused with words that ask for a JPEG or PNG, a 2,048 px opaque photo drawn as JPEG and one with transparency as PNG, never WebP (D-261211-13), so Safari's PNG answer to a WebP request no longer arises, and a drawing still past 10 MiB drawn smaller until it fits, outside images in a paste dropped with words while fetch is off, hostile HTML with `srcset`, `javascript:`, `blob:` of another origin and SVG loading nothing, and the browser test finding no request leave the page but to the app's own routes | unit, browser |
| Device copies and offline | A copy holding IDs and descriptions only, nothing of an image in any storage the app writes, **Image** off offline with its words, an upload cut by the connection, a decoration never reaching a save, a copy or another tab, and a copy whose image was swept waiting with **Remove image** | unit, browser |
| Browser protections | No `securitypolicyviolation` or Trusted Types error through adding, describing, copying, pasting, dropping, previewing and reading images, and every `blob:` address revoked | browser |
| Every route, every role | Each new route as DM, Player, Viewer, another campaign's member, signed out, with a made-up ID and previewing | integration |
| Logs, CSRF | The canaries of section 9 through every new flow, and the upload and fetch routes refusing a cross-site request, `text/plain` and a form's types | integration |
| Flows end to end | A DM adds an image from a file, a paste, a drop and an address, describes it, shares the page with Bree, who sees it, hides it again, after which Bree's image answers `404`, previews as Bree and as a Viewer, and duplicates the page. Bree adds a picture to her own page and copies the party's picture into it | browser |
| Narrow screens | Every state of Appendix C at the four widths and 1,280 px | browser |

## 13. Build plan

One commit per creation point, each with its tests, FEATURES.md, docs/operations.md, `.env.example` and the compose file where it changes, and the assurance case's claims it makes true, from "must" to "does", with links. Six commits, on one bookmark, so no split is needed (D-261208-101).

1. `feat(db): images and their uses under row-level security`, with the four tables, I and the policies, the triggers and definers of section 2, **Delete now**'s exclusive lock, `hoard_page_bytes()` counting each use, `hoard_purge_due()`, `hoard_purge_campaign()`, `hoard_join_campaign()`, `hoard_named_campaigns()` and the grants grown, `server/fixtures/schema-m4.sql`, and the Schema, Catalog and no scope, and Image access rows, with the Projection row's model for images seeded as the owner.
2. `feat(images): upload an image for a page and serve it to the page's readers`, with the dependencies, the Dockerfile's folder, the compose volume and memory, the three settings, `server/images/` with the decoder child, recognition by first bytes and brands, the counts of repeated structures and their probe, the PNG chunk copy, the encoding limits and the longest side, the child's lower priority, the child's measurement under `RLIMIT_DATA`, intake, slots, limits, budgets, `paths.ts` and serving, the upload and image routes, the preview's query, `images:read`, the `401`'s `Clear-Site-Data`, `projectImage()` and `projectImages()`, the page answer's `images`, both source tests, each route in the twin catalog, and the Recognition and decoding, Decoder, Intake, Budgets, Reuse, Serving, Same answers, Twins and Canaries rows for uploads.
3. `feat(editor): add images to a page with a description`, with the image node, `checkBody()`'s bounds, `handlePaste`'s one transaction, the client's AVIF redraw and `outputType()`, `planImages()` and the uses sync with `image_refused`, **Duplicate**'s uses, **Image** in the bar and `/`, **Add an image**, files from the picker, paste and drop, the client's drawing down, the adding state, the description field, the image bar, copies within Hoard and across budgets, `data:` images, offline words, held saves and waiting copies, and the Saves and uses, Editor schema, Paste and drop, Device copies and offline, Browser protections and Flows rows for those.
4. `feat(images): add an image from its address through the egress proxy`, with `server/egress.ts`'s public dispatcher, the lookup by DNS over HTTPS and the checked `CONNECT`, squid's public port for address literals, `cloudflare-dns.com` on the strict port and the IANA ranges, `IMAGE_FETCH` with `fetch_off` in the app and the egress entrypoint, docs/operations.md's host rule for the egress bridge as a required step, the fetch route, **Or paste its address**, outside images in pasted HTML, the egress integration test against the pinned squid image, and the Fetch by address row.
5. `feat(images): delete images no page uses after 48 hours`, with `hoard_sweep_images()` in the hourly cleanup, the mover and its queue, the trash and its purge, the trash emptied early under the disk floor, the orphan sweep, docs/operations.md's Images section with the disk's estimate and the trash's arithmetic, and the Cleanup row.
6. `feat(ops): back up and restore the database with its image files`, with `docker/backup-images.sh`, the `backup` service under its compose profile and its containment, the `restore` service, `finish-restore` with its run form and `restore_pending` in `db/schema.sql` with its file on the image volume, `deleted_accounts` with its trigger and the image volume's `deleted-accounts` file, docs/operations.md's backup, encryption and restore steps and what a restore rolls back, and the Backups row.

## 14. Choices the sources leave open

Where the sources leave room and no owner decision was needed, the design chooses in these places, each explained where it is made: the folder layout (1), 4 KiB blocks and 1 KiB a row (1), the 100 images a body (1), 2,048 and 1,024 px and quality 82 (5.4), the 30-second decode and 5-minute idle (5.4), the 200 MiB whole copy (5.4), the child's niceness of 10 (5.4), the client drawing down to 2,048 px and its `outputType()` (5.4), the user agent's words, the lookup's resolver and its bounds (5.5), the 10 images a paste (5.6), 300 code points of description (5.6), the 24 hours before an orphan moves and the queue's 1,000 a call (5.10), the hourly, read and slot numbers (7), and the words (Appendix C). The probes found that RaccoonVTT's single 100-million-pixel limit lets an AVIF of under 2 KB take 2 GiB, and a progressive JPEG or an interlaced PNG of a few MB take 0.7 to 1 GiB, and that a PNG's compressed text chunks and a very wide PNG pass any pixel limit, which reaches RaccoonVTT's own pipeline, so the reports pass it on as a follow-up for RaccoonVTT, which has since stopped decoding AVIF (D-261207-087).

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
- **D-261208-112. Each image has a pixel limit set by what its header says of its encoding, read before decoding: 100 million for a baseline JPEG and a plain PNG, at most 200 MiB of the whole copy a progressive JPEG or an interlaced PNG needs, 40 million for GIF, 32 million for WebP, and at most 10,240 px on the longer side for PNG and GIF.** Rejected: one limit of 100 million, which the probe measured at 2,171 MiB for AVIF, 660 MiB for WebP and 558 MiB for GIF, and round 0's one limit per format, under which the review measured 681 MiB for a progressive JPEG and 1,004 MiB for an interlaced 16-bit PNG that passed. Why: every passing input the reviews tried peaked under 450 MiB (Appendix A), while a phone's 48 MP JPEG still passes. Amended in round 3: AVIF's limits left with its decoding (D-261208-139), and the longest side came in once FSEC-4 showed memory following a PNG's stored width, 774 MiB at 100,000 × 1,000. Commit 2's Linux measurement set GIF's 40 million and the side's 10,240 px, down from 50 million and 16,384 px, where inputs passed 450 MiB ([As built](#commit-2-upload-an-image-for-a-page-and-serve-it-to-the-pages-readers)). A tall image stays cheap even when turned, so the longest side is the simple rule, not the tight one.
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
- **D-261208-126. The `hoard` container's memory limit rises to 1,024 MiB.** Rejected: 768 MiB, which leaves the server about 320 MiB beside the decoder's measured peaks. Why: the kernel ends the decoder first (D-261208-136), and the measured peaks leave the server room under load. Amended in round 3 (D-261208-143): this promises the server no fixed share. The container's 1,024 MiB, with the child the first to go, is the one bound the kernel enforces, and 450 MiB is a measurement of the inputs the reviews tried, not a limit.
- **D-261208-127. Deleted files wait 48 hours in the image trash, and `docker/backup-images.sh`, from RaccoonVTT's `docker/backup.sh`, copies the files a dump names from their place or the trash, counts the backup only when it holds every one, and restores each where its restored row expects it.** Rejected: unlinking at once, which a backup taken across a deletion would miss, and copying the volume after the dump, which can miss a file moved between its two folders' scans and restores deleted files into the trash, where the image route cannot find them and the trash's purge deletes them. Why: RaccoonVTT's rule and script, and milestone 10's backup service runs the same script nightly.
- **D-261208-128. mvp.md's "stored under their hash" reads as reused by their hash within a budget and stored under the server's own name, and its v1 cleanup moves into the MVP.** Rejected: hash-named files, which need D-261208-103's rejected locks. Why: the point of both is that no name a user sends reaches the disk and the same bytes are kept once, which this keeps. exploration.md's "Content-addressed WebP variants" and policies.md's "names from hashes" read the same way, each with a note linked here.
- **D-261208-129. No log line holds an image's address, file name, digest or description.** Rejected: logging the fetched host, which squid's own log already names for the operator. Why: an address can carry a token or say what a group reads.
- **D-261208-130. Demo mode's switch for fetches and large uploads is v1's, with demo mode.** Rejected: a setting now. Why: exploration.md section 14 places demo mode in v1. Amended in round 3: `IMAGE_FETCH` (D-261208-142) is now the operator's setting for fetches, so demo mode sets it off, and only the cap on large uploads waits for v1.
- **D-261208-131. The probe's AVIF finding goes to RaccoonVTT as a follow-up, and Hoard ships its own limits now.** Rejected: waiting for a shared fix in core. Why: Hoard may not ship a known 2 GiB decode, and RaccoonVTT's pipeline is its own lanes' to change.
- **D-261208-132. 2 MiB of images a member stays for milestone 4b, and milestone 6 revisits it with notes and the Journal.** Rejected: a larger default now, which would pass the 1 GiB sum. Why: the 1 GiB sum is J's, an operator can raise the setting, and Players' pages are only-me until milestone 6.
- **D-261208-133. Images may stay in a device's private cache for a year, with the full residual stated and FABLE-5's two narrowings.** Rejected: revalidating every view (D-261208-116). Why: whoever already saw an image keeps what they saw however it is cached, and revalidating every view costs a phone a request per image.
- **D-261208-134. A paste keeps pictures and drops decorations: an outside image of at most 48 px or marked as an emoji becomes its `alt` text, and every other image becomes a block and a fetch.** Rejected: Fable's rule (every inline image becomes text), which astra and sol showed loses real pictures, and fetching everything. Why: emoji and icons from chat apps and wikis would otherwise split paragraphs and spend the hour's fetches, while a picture inside pasted text is still a picture J's mvp asks to keep.
- **D-261208-135. The two upload slots a campaign stay, and the claim is corrected.** Rejected: dropping the campaign's slots, which lets one campaign hold all four of the server's. Why: fairness between campaigns on one server matters more than one member's wait, and the wait tells no one anything about images.
- **D-261208-136. Images past the new per-encoding limits are refused with `image_too_big`, and the container stays at 1,024 MiB if the measured peaks allow.** Rejected: a larger container, which every server would pay for. Why: a hostile or unusual encoding must not take the container, and phone photos still pass. The measured peaks allow it: every passing input the reviews tried peaked under 450 MiB (Appendix A), once the server stops decoding AVIF (D-261208-139), the longest side holds wide images, the PNG copy drops compressed text and every repeated structure is capped (D-261208-145). Amended in round 3: that is a measurement, not a bound. Commit 2 set no `RLIMIT_DATA` on the child, so the container's limit is the only one (D-261208-143, [As built](#commit-2-upload-an-image-for-a-page-and-serve-it-to-the-pages-readers)).
- **D-261208-137. Milestone 4b's restore ships with the record of deleted accounts it needs: account deletion records the account's ID, and a restore deletes those accounts again before the app serves anything.** Why: the assurance case says a restore never brings back an account its owner deleted. A restore that returns deleted email addresses, password hashes and notes is a privacy failure, not a gap to document. Rejected: shipping the restore with a manual step (Fable's recommendation), since `delete-account <email>` cannot find a restored account by ID and refuses a sole DM (astra), leaving the restore to milestone 10, since the image trash's 48 hours rest on a backup that can be restored, and a restore tested but kept out of docs/operations.md until milestone 10 (Fable's second option), for the same reason: the image trash's 48 hours promise a restore that works.
- **D-261208-138. An AVIF must be one plain coded image: the server refuses a grid, an overlay or a cropped AVIF with words, and the client redraws every AVIF it can decode before upload, so a phone's photo still arrives. Its server half is superseded by D-261208-139.** Why: counting coded pixels needs box arithmetic the server would have to trust, while refusing is a rule that cannot be fooled, and the redraw keeps phone photos working (M4B-ASTRA-14). Rejected: counting coded pixels across tiles, and assuming the browser always redraws, which the copied `prepareImageUpload()` does not. Amended in round 3: round 3 found four AVIFs the box reader passed and libheif read otherwise, so the server decodes no AVIF and the box reader is gone. The client half stays.
- **D-261208-139. The server does not decode AVIF, superseding D-261208-138's server half.** Why: four bypasses in one round show a hand-written reader and libheif read different files, RaccoonVTT ended the same class the same way (D-261207-087), and the client's redraw keeps phone photos working. Cost: a direct AVIF link cannot be fetched. Rejected: the reviewers' stricter readers (FSEC-2's OBU walk, FSEC-3's rewritten container, OPUS-1's padded count), each more parser surface.
- **D-261208-140. A restore never deletes a campaign with other members, and never makes anyone a DM, without the operator's choice in that run.** Why: a campaign handed over after the dump is the state a restore exists to bring back, and the hand-over is the common path, since account deletion refuses a sole DM (Opus). A run with no terminal rolls back and stops, names those campaigns, and the operator runs it again with a choice for each. Rejected: round 2's rule, which deletes the hand-over case unseen, promoting a DM from a record beside each backup (Fable withdrew it: making a member a DM shows them every DM page, so a person decides), and deleting on a run with no terminal (Fable's narrowed form: nothing is lost unseen if the run stops instead).
- **D-261208-141. Under the disk floor, the trash keeps 2 hours, not 48.** Why: a full disk stops every upload and text growth on the server, and a backup that misses a file already never counts as good. Rejected: counting trash against budgets, under which a member's departure would refuse the DMs' uploads.
- **D-261208-142. An operator setting, `IMAGE_FETCH`, turns fetch by address off.** On by default, as mvp.md promises. Off answers the fetch route `403 fetch_off` and leaves the public port closed and `cloudflare-dns.com` off the strict list, read by the app and docker/egress-entrypoint.sh, as `PWNED_PASSWORDS` works today. Why: least exposure for a server that does not want outbound fetches, and all three reviewers agree. Rejected: fetch always on, which leaves such a server's public port open, and off by default, which breaks mvp.md's promise.
- **D-261208-143. The decoder child runs under `RLIMIT_DATA` if commit 2's measurement shows node and every passing input run under it with margin, and otherwise the note states the container bound as the only one. As built it runs without one: commit 2's Linux measurement found node needs 376 MiB and passing inputs up to 744 MiB ([As built](#commit-2-upload-an-image-for-a-page-and-serve-it-to-the-pages-readers)).** Why: defense in depth past measured peaks, since every round found inputs the measured set missed. Rejected: a resident-size poll from the parent, which overshoots by 100 to 250 MiB at the measured growth of 4 to 5 MiB a millisecond and which RaccoonVTT's D-261207-088 rejected too, and `RLIMIT_AS`, which V8's address reservations would trip.
- **D-261208-144. The child recognizes images by their first bytes, and `file-type` leaves Hoard's image path (FABLE-38, answering FSEC-8).** Why: with four types left, a signature check is a few lines, and it takes `file-type`'s parsers and their dependencies off the hostile-file path, as the "few dependencies" policy asks. A departure from RaccoonVTT, recorded in Appendix F. Rejected: keeping `file-type` behind a prefix read and a timeout (FSEC-8's form), more code to keep for no gain.
- **D-261208-145. Every structure a format lets a file repeat is counted and capped at 4,096 before decoding, and commit 2 probes each one to the file's 10 MiB.** Why: each of four rounds found one more input of this kind, so a general rule with a probe for every structure ends the class rather than its next instance. What is counted is named, and what is not: JPEG `APPn`, `COM`, `DQT`, `DHT` and `SOS` segments, never restart markers or stuffed bytes, GIF frames and extension introducers, never data sub-blocks, PNG chunks, WebP chunks and `ANMF` frames, counted without a parser where possible (FABLE-44), GIF and WebP by a walk of their blocks (OPUS-15). Progressive scans take a cap of 256, which commit 2's probe set far below 4,096, since their cost is time. A structure whose content sets its cost, such as a hostile ICC profile, is left to commit 2's probes and the container's bound, since commit 2 set no `RLIMIT_DATA`. Rejected: fixing them one review at a time. Amended by D-261211-13: a WebP's lossless bitstream repeats Huffman groups, which no count of chunks sees, so the server refuses every such bitstream, and the claim holds for every bitstream it decodes. A frame's chunks after its bitstream count among the chunks, since libwebp's demuxer keeps each as a chunk of the file, so the cap holds for what libwebp reads (B2-FABLE-13).
- **D-261211-13. The server never decodes a WebP's lossless bitstream.** A `VP8L` chunk, or an `ALPH` chunk whose compression is not 0, at the top level or among any `ANMF` frame's chunks, answers `422 unsupported_webp` before `metadata()`, and the editor redraws such a file before upload, as it does an AVIF. Each frame is held to the container's rules, so the walk splits a file into chunks as libwebp's demuxer does (amended in round 2, SEC-7, D-261211-20 and D-261211-21): a frame breaking them answers `422 bad_image`, as any malformed structure does, and a frame with chunks of unknown kinds after its bitstream, which the rules allow and libwebp's webpmux keeps though no encoder writes them, answers `unsupported_webp`, so the editor redraws it. Where both apply, `bad_image` wins. Why: a lossless bitstream names up to 65,536 Huffman groups, which libwebp allocates in one table, and commit 2's review measured four files of 0.3 to 9.3 MB at 469, 474, 469 and 969 MiB, against 110 MiB for a plain lossy WebP. With the framing rule, a FourCC and one header byte decide, so no second reader can disagree with libwebp, D-261208-139's reason for AVIF, and RaccoonVTT ended AVIF the same way (D-261207-087). What the server still decodes, lossy `VP8` with raw alpha or none, holds no repeated table, so D-261208-145 holds again for every bitstream it decodes. Cost: a direct link to a lossless or transparent WebP cannot be fetched, an animated WebP whose frames carry `VP8L` or `ALPH` arrives redrawn and still, and the editor's `outputType()` encodes a drawing with transparency as PNG, never WebP, since a browser's WebP encoder writes compressed alpha. Rejected: a parser that counts the groups, since libwebp exposes no count to check it against, and it would need Huffman codes, LZ77, the color cache and the transforms' sub-images on four carriers. Also rejected: `RLIMIT_DATA` measured on Linux as the bound, under which about 520 MiB of tables still fit under 896 MiB, past the 450 MiB target, and which needs a larger container, and a size check alone, which leaves about 1 GiB from a 9.3 MB file.
- **D-261211-14. A slow decode is timed from when its job leaves the decoder's queue.** Only the decode's own run counts toward the 10 seconds after which an upload spends 10 of the hour. Why: the wait is spent on other accounts' decodes, which are charged already, and an honest member behind slow hostile decodes would pay for them. Rejected: counting the wait, as commit 2 built it.
- **D-261211-15. A `401 no_session` does not expire the session cookie.** Why: an expiring `Set-Cookie` lands whatever the cookie's value, so a `401` still in flight after a sign-in in another tab would sign the new session out. The repeated `Clear-Site-Data: "cache"` costs only refetches on a device with no session. Rejected: expiring the cookie.
- **D-261211-16. The `preview` query is refused on every other API route, under `/api/`, and not on built pages and static files.** Why: those answer no data and never read the query, so refusing it there protects nothing, and section 5.3's "anywhere else" reads as every other route that answers data. Rejected: refusing it on every route, as commit 2 built it.

## As built

Where the build departs from this note, commit by commit, and why.

### Commit 1: images and their uses under row-level security

- **Section 2's definers land now, but the restore's.** The four tables, I and the policies, the triggers, `hoard_image_in_budget()`, `hoard_lock_images()` and `hoard_keep_image()`, and the cleanup's `hoard_sweep_images()`, `hoard_files_gone()`, `hoard_files_moved()`, `hoard_image_rows()` and `hoard_campaign_rows()` are in `db/schema.sql` with their grants, though their callers come in commits 2, 3 and 5, so the Catalog and no scope row covers each function as it is made. `deleted_accounts`, `restore_pending` and `hoard_account_gone()` are commit 6's, with the restore that reads them. The tables sit after milestone 4's, and the policies, triggers and definers after `hoard_check_readers()`, before the departures' functions, since `hoard_page_bytes()`, `hoard_purge_due()` and `hoard_join_campaign()` read the tables and the grants block names the functions.
- **`uses_make` and `uses_delete` also hold `p.campaign_id = (select hoard_campaign_id())`.** Appendix B's text leaves it out of both. It changes nothing a write can do, since the use's own campaign is already the scope's and its page's, but it writes W on the page exactly as `fields_make`, `links_make` and their delete policies write it, so the policy-text test reads every child table's W the same way.
- **Delete now takes the campaign's lock exclusively through `requireWriter(tx, actor, "exclusive")`.** `server/pages/writer.ts` gains a lock mode for `lockWriterRole()`, `lockWriter()` and `requireWriter()`, shared by default, so the exclusive lock is taken in place of the shared one and never after it, and the role and the archive are read again under it. Every other delete of many pages already held the lock exclusively: the purge, `hoard_join_campaign()`, a campaign's deletion through `lockAsMember()` and an account's through `lockMemberCampaigns()`. Two of milestone 4's races in `server/pages/history.itest.ts` watched Delete now wait for a change of audience on the change's rows, and beside it, and now find it waiting on the campaign's lock instead, with no row: the change can no longer run beside it. `hoard_lock_history()` stays as a guard on section 6's order: while every page delete holds the campaign's lock exclusively, no path depends on it, and a test pins it at the owner's level (review fixes, FABLE-2).
- **The saves in the race tests are SQL.** The body save's image sync is commit 3's, so `server/pages/imageLocks.itest.ts` makes each save as section 5.7 orders it, as the app's role: `lockWriter()`, the page's row, the link row `applyLinks()` rewrites, `hoard_lock_images()`, then the uses. It runs two Delete now in one campaign behind a page write in flight, a DM's Delete now refused once a role change it waited behind made her a Viewer, astra's save of P with its link to trashed Q racing Delete now of Q over a shared image A, section 6's swap of A and B between two pages, the sweep waiting for a save that checked an unused image, and Delete account of a former DM named only by her images. Commit 3 runs the swap and astra's case through the routes.
- **The cleanup names campaigns before commit 5 cleans them.** `hoard_purge_due()` names a campaign with an image unused for 48 hours or files queued, and every campaign's deletion leaves its folder's row in `image_files_gone`, so until commit 5's sweep and mover the hourly cleanup also calls `hoard_purge_campaign()` for those, which finds nothing more to do. Nothing makes an image before commit 2.
- **The Projection row's images answer is the scope's read under I.** `projectImage()` and `projectImages()` are commit 2's, so `server/pages/project.prop.itest.ts` grows its model to images of both budgets and their uses, seeded as the owner, and compares each scope's and each preview's reads of `assets` and `asset_uses` with I and R in the model, with a new image and a new use hidden from an account among the changes that must change none of its answers. Commit 2 puts `projectImage()` and the page answer's `images` in that answer's place.
- **Test helpers.** `insertImage()` and `insertUse()` in `server/itesting.ts` seed an image and a use as the owner, an image starting unused so its uses come from the trigger, and `SMALL_IMAGE_BYTES` is an image of two 4 KiB blocks and its row. `server/fixtures/schema-m4.sql` is milestone 4's `db/schema.sql` word for word. The Schema row's "a use or an image naming another campaign's row" reads as a use naming another campaign's page or image, and an image of a campaign or an account that does not exist, each a foreign key's refusal.
- **Section 12 rows.** This commit covers the Schema row (`server/pages/imageSchema.itest.ts`, with a milestone 4 database upgraded in place, every member reading and every page counting as before, and milestone 4's schema run after it and this one again), the Catalog and no scope row (`server/campaigns/catalog.itest.ts`, `server/campaigns/rls.itest.ts` and the image policy-text test in `server/pages/access.itest.ts`), the Image access row (`server/images/access.itest.ts`, with Appendix A's run as tests and a rejoin before and after a freed seat, and `server/images/access.prop.itest.ts`, with role changes, removals, freed seats, purges, rejoins by invite, account deletions, shares, trash moves, archives and previews, and the counts of section 6 after every step), and the Projection row's model for images. Of rows later commits finish, it covers the Saves and uses row's races at the level of SQL, as above, and the Cleanup row's departure, freed-seat, rejoin, account and campaign clauses through the purge, the join and the cascades.
- **FEATURES.md** gains nothing, since no screen or route changes until commit 2. docs/operations.md says a page counts 128 bytes for each image it shows and the purge takes a departed member's images with their pages, and the assurance case says what the policies, the counts, the cascades and Delete now's lock now hold, with links.
- **Appendix A** needs nothing measured by this commit.

### Commit 1's review fixes

Round 1 of the build review (hoard-m4b-build1), with two owner decisions.

- **D-261211-10. The purge definers answer nothing in a scope now, not only the five new cleanup definers.** `hoard_purge_due()` answers no campaign and `hoard_purge_campaign()` returns before any lock when `hoard_account_id()` is set, as `hoard_sweep_images()` and the queue and orphan definers do, so no scope learns which campaigns hold unused images or queued files, and none purges another campaign (M4B1-ASTRA-01, OPUS-3). Every caller already runs with no scope. Why: security best practice and section 12's own Catalog row. Rejected: keeping milestone 3's unguarded pair and narrowing the row's wording. The catalog test asks both in an account scope, a campaign scope and another campaign's, and finds no row changed.
- **D-261211-11. Delete now checks the page without a lock before it takes the campaign's exclusive lock.** `deleteForGood()` first reads, with no lock, the role and the archive (`readWriterRole()` in `server/pages/writer.ts`, which `lockWriterRole()` now reads under its lock), then the page under W and whether it is in the trash, and refuses with the answers and in the order the checks under the lock give: `404 not_found` or `403 read_only` for the role, `409 campaign_archived`, then `403 read_only` or `404 not_found` for the page through `refusedWrite()`, and `409 not_in_trash`. The checks under the lock stay as they were, for a change that commits between (OPUS-4). Why: no writer should hold back every write in a campaign with a page ID they cannot delete. Rejected: accepting the convoy as a residual.
- **`hoard_lock_images()`'s order has a test.** With the larger ID stored first and index, index-only and bitmap scans off under `force_custom_plan`, a caller held at the smaller ID holds nothing yet, so the larger stays free, which a version without `order by` fails, since a sequential scan meets the larger first. A text check also finds `order by a.id for no key update` in `hoard_lock_images()`, `hoard_lock_page_images()` and `hoard_purge_campaign()` (FABLE-1, OPUS-1, M4B1-ASTRA-02). The mutant is killed.
- **The sweep reads its conditions again on the row it locks, and `hoard_keep_image()` takes the campaign's lock itself.** Both depart from Appendix B. The sweep's delete also holds `a.campaign_id = c and a.uses = 0 and a.unused_since < now() - interval '48 hours'` outside its subquery, since Postgres reads a row that changed after the statement began against the outer conditions alone, so a use or a reuse that committed first keeps its image. `hoard_keep_image()` refuses a preview or a non-writer first, then takes the campaign's lock in shared mode, which a caller that holds it takes again at once, so it never answers for an image the sweep is deleting, whatever its caller locked (OPUS-2).
- **The catalog makes every new guard join its test.** The set of trigger functions in `public`, and of definers the app's role may execute, must each equal a list that names the test file of each one's guard, so a new trigger or definer fails until its guard is tested (OPUS-5). Another file must name the function, or the words given for it. For the functions mapped to `server/campaigns/catalog.itest.ts` itself, whose own text always names them, the map must equal the union of the lists that file's tests run through (OPUS-7, FABLE-6, fixed with covers' commit 1): milestone 4's and 4b's triggers, which the copy tests attach, `hoard_owns_only_me()`, which a test of its own asks, and the budget, cleanup and purge definers, which each test asks through a recorder and then checks it asked exactly its list. Commit 6's `hoard_account_gone()` joins the map then.
- **`hoard_lock_history()` and `hoard_lock_page_images()` are pinned at the owner's level.** A delete of a page as the owner, with the campaign's history total or one of the page's images held on another connection, waits on it while the page's history rows and uses still lock with `nowait`, so both triggers run before the cascades they guard (FABLE-2). `db/schema.sql` says `hoard_lock_history()` is kept as a guard on the order.
- **Smaller fixes.** Comments in `server/campaigns/membership.ts` name images among what names an account, and `server/campaigns/scope.ts` and `server/http/pages.ts` say **Delete now** takes the lock exclusively. m3-pages.md's section 6, rule 1, stays as it is, since this note says where milestones 3 and 4 no longer hold. The assurance case says what I admits, a DM the DMs' budget and a member their own while a member, or an image a readable page uses, with Delete now's unlocked check and the purge's scope guard. The catalog test's reader case puts the used image on a party page the Player and the Viewer read, and asks `hoard_image_in_budget()` of it (FABLE-3 to FABLE-5, OPUS-6).

### Commit 2: upload an image for a page and serve it to the page's readers

- **Two limits fell on Linux (D-261208-112, D-261208-136).** Commit 2's run in the app's image ([Appendix A](#appendix-a-measured-numbers)) found seven passing inputs past 450 MiB, so GIF's pixel limit is 40 million, not 50, and PNG and GIF hold at most 10,240 px on the longer side, not 16,384, where the highest passing input peaks at 440 MiB. The note's body states the built values, and Appendix A's rows keep what each run measured. The JPEG scan cap, which the design left to the probe, is 256.
- **No `RLIMIT_DATA` (D-261208-143).** Node with sharp needs 376 MiB of data limit at rest and the passing inputs up to 744 MiB, 1.7 to 3.3 times their resident peaks, so the child runs without one and the container's 1,024 MiB, with the child the first to go, is the one bound. The residual stands as section 5.4 states it: a decode that passes every rule yet takes the container to its limit ends in the child, answered `422 bad_image` with `image decoder ended`, while the server goes on.
- **How GIF and WebP are counted (OPUS-15).** The GIF walk reads every block, an extension's sub-blocks and an image's LZW sub-blocks as lengths, so a `0x21` inside image data is never an introducer. It counts frames and extension introducers, each capped at 4,096, and refuses a file whose frames disagree with `metadata()`'s `pages`, or whose blocks hold anything but an extension, an image or the trailer. The extension count stays: the walk reads every block for the frames anyway, and at the cap nsgif skipped 4,096 comments at no cost the probe could see. Nine crafted GIFs, with empty, truncated, zero-width, oversized and orphan frames and blocks after the trailer, never made nsgif's `pages` and the walk disagree, so that refusal stands as a guard no test reaches. The WebP walk reads the top-level chunks by their lengths, capped at 4,096, and counts the top-level `ANMF` chunks as frames. Since round 1's review fixes it also walks each frame's own chunks for a lossless bitstream (D-261211-13).
- **The scan count reads the whole file (FABLE-45, FSEC-24).** `FF DA` pairs are counted to the file's end, past the first `FF D9`, so a thumbnail's and appended data's scans count, and a 640 × 480 photo with 9 MiB of random bytes after it passes every cap in the unit tests, as the probe's motion photo passes the decoder.
- **The decoder's protocol.** The child answers `{ready: true}` once sharp is configured, and the parent sends it a job only then. The job's 30-second timer starts before that, when the job leaves the queue, so a new child's start counts in its first job's time. A `probe` message answers its environment's names, niceness, `oom_score_adj` and peak, for the tests and the probe. sharp's own timeout is 25 seconds, inside the parent's 30-second kill, and answers `503 busy` as the kill does. RaccoonVTT's queue gains an abort signal, so an upload whose client went away while its decode waited never starts it.
- **Where the pieces sit.** `tempFile()` lives in `server/images/paths.ts` with every other path under IMAGE_DIR, and the intake's file opens there through `openIntakeFile()`. `ImageError` extends `HttpError`, so the app's error handler answers it with its `Retry-After` and `extra`. Since round 1's review fixes, an app-wide hook closes the connection instead (below). The image route registers its HEAD itself, since the HEAD Fastify adds beside a GET answers `Content-Length: 0` when no body is sent. The image route's keys sit in `server/http/preview.ts` as literal strings, which `QUERY_PREVIEW_ROUTES` names, so the hook and the routes import nothing of each other. `images:read` is a route option the request limiter in `server/auth/ratelimit.ts` reads, with its own key per session. The `401`'s `Clear-Site-Data: "cache"` is an `onSend` hook in `server/http/sessions.ts` for every route, sent when the request carried a session cookie and the answer is `no_session`.
- **Same answers.** A missing file answers the image route's `404`, header for header, and logs `image file missing` at warn with the campaign's and the image's IDs. An upload refused before its body is read closes the connection, never drains it, and a pipeline refusal logs `image refused` with the three IDs it knows and the code.
- **The twins.** `SeedWorld` gains images and uses, seeded as the owner with their times, and each twin its own IMAGE_DIR with each image's files, bytes of no picture, which the route serves as they are. The twin differs in every image, use, file and budget row its viewer cannot read, holds images only it has, among them for a viewer who is no DM a DMs' image of 400 MiB, past the DMs' whole limit, and plants each hidden image's ID and counted bytes as canaries. The sweep reads every image either twin holds in each size by both campaigns' paths, a made-up one, one that is no ID and each image the run uploaded, under a preview by its query and once by its header, and uploads to every page the bytes of a DMs' image only a DM page uses, then a picture no world holds. Each viewer gets a sixth write device, for the uploads. `images:read` is not drained, since both twins receive the same reads, and its key is apart from the counters the drains spend.
- **The queue's 7 waiting** run in `server/images/decode.test.ts`, with the real child: 8 jobs at once, the ninth `503 busy` with `Retry-After: 5`. Through the route, the server's 4 intake slots fill before the queue's 8, so the route's tests hold slots, and fetches and copies join the queue in commits 3 and 4.
- **Outside `server/images/`.** `Page` gains `images`, so the client's tests that build a page literal gain `images: []`. `server/itesting.ts`'s `insertImage()` takes an ID, sizes and the phone flag. `.dockerignore` keeps `server/images/testing.ts`, `server/images/probe.ts` and `data/` out of the image, and `.gitignore` gains `/data/`, development's IMAGE_DIR. The development compose file's `hoard` service gains a volume for `/data/images`, since its root is read only.
- **Section 12 rows.** Recognition and decoding: `server/images/recognize.test.ts`, `structures.test.ts`, `png.test.ts`, `encoding.test.ts` and `decoder.test.ts`, every fixture made by `server/images/testing.ts`. Decoder: `decode.test.ts` with the real child, and `decode.prop.test.ts` with a fake child and clock, killing, timing out and ending it at random. Intake: `intake.test.ts`, `limits.test.ts` and `server/http/images.itest.ts`. Budgets and Reuse: `server/images/budgets.itest.ts`, with a decoder held at a gate and a transaction held while the sweep runs. Serving, Same answers, Every route every role, Logs and CSRF: `server/http/images.itest.ts`. Twins and Canaries: `server/http/twins.prop.itest.ts`. Route catalog and sources: `server/http/routes.itest.ts`, `server/images/paths.test.ts` and `server/pages/projectSource.test.ts`. The Projection row's images answer now runs `projectImage()` in `server/pages/project.prop.itest.ts`.
- **FEATURES.md** says uploads work through the API and the editor gains images in commit 3. docs/operations.md gains Images: the folder, the volume, the settings and the memory. The assurance case's claims for the cache's one exception, the `401`'s `Clear-Site-Data`, the decoder's pool and the upload limits now say "does", with links.

### Commit 2's review fixes, round 1

Round 1 of the build review (hoard-m4b-build2), with four owner decisions.

- **D-261211-13. A WebP that carries a lossless bitstream answers `422 unsupported_webp`.** `walkWebp()` in `server/images/structures.ts` reads each `ALPH` chunk's first byte and walks each `ANMF` frame's own chunks, and the child refuses a `VP8L` chunk or an `ALPH` chunk of compression 1 to 3 anywhere, after the counts and before `metadata()`. `server/images/testing.ts` makes each carrier by script, a still, every frame and the second frame alone, SEC-1's three files of 65,536 Huffman groups by the review's own steps, and a fourth with the simple groups in two frames. `structures.test.ts` and `decoder.test.ts` refuse each, the four files in milliseconds, and pass a lossy WebP with raw alpha or none, and `images.itest.ts` answers the code through the route with its log line. Appendix A's WebP rows ran again on Linux, where none passes 382 MiB. `shared/apiErrors.ts` gains the code. The client half, `outputType()` sending a drawing with transparency as PNG and the editor's redraw on `unsupported_webp`, comes with commit 3's editor, and its words are Appendix C's.
- **D-261211-14. The slow decode's clock starts when the job leaves the queue.** `Decoder.decode()` takes a `started` callback, which the job calls as it leaves the queue, and the upload times the decode from it. A test moves the injected clock 11 seconds inside a decode and spends 10, ends a slow decode refused and still spends 10, and moves it 11 seconds before the job starts and spends 1.
- **D-261211-15** changes no code: a `401 no_session` keeps the cookie as it is.
- **D-261211-16. The `preview` query is refused under `/api/` alone.** The preview hook reads the route's path, or the request's when no route matched, so a built page or a file of the build takes the query as any other. A test builds the app over a folder of two files and reads both with the query, and two API paths answer `400 previewing`.
- **Every answer sent before its request's body was read closes the connection (M4B2-ASTRA-01).** One `onSend` hook in `server/app.ts` sets `connection: close` whenever `req.raw.complete` is false, on every route, so a hook's refusal, the CSRF check's `403`, the limiter's `429` or the preview hook's `400`, closes as a route's does, and Node never reads and discards the rest. It replaces the upload route's own two. A request Fastify injects has no `complete`, so the injected tests no longer read the header, and a real socket in `images.itest.ts` sends part of an upload's body cross-site, with a preview header, as text and with no session, reads each answer with `connection: close` and sees the server close the socket, while a GET keeps its connection.
- **Every request ends within 2 minutes (SEC-6).** Fastify's `requestTimeout` is 120 seconds, above an upload's 60-second deadline, so a body drained or trickled to any route holds no socket longer, and a test reads it from the server.
- **Smaller fixes.** `ImageError` loses `closeConnection`, which nothing read, and `isImageError()`, and the upload's limit name is `IMAGE_LIMIT`. `startDecoder()` keeps its `dataLimit` and `prlimit`, the probe's alone. `Decoder.close()` answers the job in flight `503 busy` at once, before it kills the child. `receiveToFile()` answers a source already destroyed `upload_aborted` at once, and the upload refuses a request whose signal has aborted before it reads the body. Every folder the server makes under IMAGE_DIR, IMAGE_DIR itself included, is mode 700, and the files keep the mode the folder protects. The `hoard` service sets `memswap_limit` to its 1,024 MiB, so a host with swap keeps the decoder the first to go. The twins compare an image answer's bytes, since the text of bytes that are no UTF-8 reads alike. A source test lets only `paths.ts`, `store.ts` and `upload.ts` call `storedImagePaths()` or `imageFolder()`, and the read rule also catches `sharp()` and `copyFile`.
- **Tests that were missing or waited on time.** `decodeFile()` takes sharp's timeout in seconds, which a test sets to 1 to show sharp's own timeout answers `busy`, and a child that answers `busy` answers `503` with `Retry-After: 5`. A pool whose COMMIT loses its answer shows the placed files kept on `CommitOutcomeUnknown`, with its row, which needs nothing of commit 5's mover. The slots test waits on `IntakeSlots.inUse`, the slow body's clock moves once the upload has read it at its body's start, and the decoder test kills the child once its job is sent, in place of fixed sleeps.
- **Text.** Section 5.4, section 7, section 12's Recognition row, D-261208-145, Appendices C, D, F and H, the assurance case, docs/operations.md, FEATURES.md and the compose file's comment name the WebP refusal. The As built lines on the WebP walk, the job's timer, the closed connection and the log line's three IDs now match the code.

### Commit 2's review fixes, round 2

Round 2 of the build review (hoard-m4b-build2), with two owner decisions on the answer, D-261211-20 and D-261211-21.

- **Each frame keeps the container's rules (SEC-7, B2-FABLE-12, amending D-261211-13).** Round 1's walk read an `ANMF` frame's chunks and then jumped to the frame's end, but libwebp's demuxer takes from a frame only a first `ALPH` and a first `VP8 ` or `VP8L`, and reads on from any other chunk as the top level. So a frame nested in another frame's payload, directly or after an unknown chunk, was a frame to libwebp and an unknown chunk to the walk: the reviews' probes decoded SEC-1's groups that way to 1,024 × 1,024 at 469 MiB, its compressed `ALPH` at 474 and its long codes at 969. `walkFrame()` in `server/images/structures.ts` now answers `bad_image` for a chunk before the bitstream other than one `ALPH`, no bitstream, a kind of chunk the container defines after the bitstream, or a chunk past the frame, and `unsupported_webp` for unknown chunks after the bitstream, which the container allows, no encoder writes and libwebp's webpmux keeps. Where both apply, `bad_image` wins. Every file libwebp's own encoder writes passes, sharp's animated output among them.
- **A frame's chunks count (B2-FABLE-13).** Each unknown chunk after a frame's bitstream counts among the file's chunks, so a frame of 1,310,458 empty unknown chunks, which libwebp kept one by one to 211 MiB, meets the cap of 4,096.
- **The pages check (B2-OPUS-4).** As a GIF's, an animated WebP's pages after `metadata()` must equal the frames the walk counted, else `bad_image`, a second guard behind the frame rule for a picture followed by a nested frame, which libwebp reads as two pages.
- **Tests.** `oddFrameWebp()` in `server/images/testing.ts` makes both nested shapes, a picture then a nested frame, an unknown chunk before or after the bitstream, trailing bytes, a second `ALPH`, a second bitstream, an `ALPH` alone, the header alone and the frame of 1,310,458 unknown chunks. `structures.test.ts` and `decoder.test.ts` pin each answer, and the probe's three new rows answer `bad_image` on Linux at the child's resting peak ([Appendix A](#appendix-a-measured-numbers)). sharp's own timeout test runs on 100 MP, about 3 seconds against the 1-second bound (B2-FABLE-14), and the real-socket test bounds the bytes sent before the close to half of 10 MiB, which it can fail (B2-OPUS-2).
- **The measured files (SEC-8).** The review's 110 MiB was a plain lossy WebP it decoded as a baseline. Four files of 0.3 to 9.3 MB took the child to 469, 474, 469 and 969 MiB, the fourth the groups in two frames, which a reviewer measured in round 1's confer. Section 5.4, D-261211-13, Appendix A and `decoder.test.ts` now say so.

### Commit 3: add images to a page with a description

- **D-261211-13. The editor draws the WebPs the server no longer decodes.** Commit 2's review stopped the server decoding any `VP8L` bitstream, and the upload answers `422 unsupported_webp` for a WebP holding a `VP8L` chunk, or an `ALPH` chunk whose compression bits are not 0, at the top level or inside an `ANMF` frame. `webpUnread()` in `client/lib/imageUpload.ts` walks a file's chunks by their lengths, by its bytes whatever its type says, and `prepareImageUpload()` draws such a WebP as it draws an AVIF, whatever its size and even where the orientation probe fails, an animated one as its first frame. `outputType()` writes a drawing with transparency as PNG, never WebP, since a browser's WebP encoder compresses the transparency, and an opaque one as JPEG, so section 5.4's "WebP where the browser encodes WebP" no longer holds. A copy across budgets reads Hoard's own stored WebP, whose transparency is compressed, and goes through the same step. When the server still answers `unsupported_webp` for bytes sent as they were, `sendImage()` draws the picture and sends it once more. The editor's words for `unsupported_webp` are Appendix C's. Section 5.4's "What the client does first" now says PNG where it said WebP.
- **The save answer carries `images`.** A body save answers `{bodyRev, links, images}`, the page's images as `projectImages()` gives them, so an image a paste kept by its ID gets its width, height and phone file from the next save without a reload, as the link map does for links.
- **Where the uses sync sits.** `server/pages/images.ts` holds `bodyImages()`, `planImages()`, `applyImages()`, `lockImages()` and `insertUses()`, which `saveBody()` and `duplicatePage()` call. It reads `assets` and `asset_uses` outside `project.ts`, so `server/pages/projectSource.test.ts` allows that file alone, and only selects of IDs there. A refusal's `ids` are sorted, so every refused ID answers alike.
- **Where commit 4 joins.** **Add an image** keeps a slot under **Choose a picture** for **Or paste its address**, and `imageRefusalWords()` already takes whether a picture was fetched. Until then a pasted outside picture, a decoration among them, is dropped with "Some pasted images couldn't be added. Upload them instead." and never requested, and the decoration markers' cleaning to `alt` text comes with commit 4's outside images.
- **The paste's cleaner places pictures.** A picture inside a paragraph or a heading is moved by `pastedHtml.ts` to after the outermost one, before ProseMirror reads the paste, so the line stays whole and each picture keeps its order. The shared node reads no attribute from pasted HTML itself (`parseHTML: () => null`), since TipTap reads attributes by name on top of a parse rule's own and would put a description back uncleaned. The client's parse rule alone decides an image's ID and description.
- **Asking for a description.** A picture chosen in **Add an image** asks with its field focused. Pasted and dropped ones ask under each image without the focus, so typing goes on in the text, and a pasted picture's own `alt`, cleaned, fills the field.
- **One upload at a time.** `client/lib/imageAdds.ts` sends the images to add in the order they came. A `503 busy` is asked again after its `Retry-After`, 2 seconds when it has none, for a minute, holding the queue, then refused with Appendix C's words. **Cancel** aborts its request, and each image's `blob:` address is revoked as it ends. Its randomized test, `client/lib/imageAdds.prop.test.ts`, runs adds, cancels, answers of every kind, late answers, ticks and closes, with named invariants: one at a time, in order, each ends once, nothing places after its end, ended requests are aborted, busy for a minute, and at rest.
- **Add an image's form, and Image offline.** Below 1,024 px **Add an image** is a modal `<dialog>` from the bottom, and from 1,024 px a row under the bar, as the link field is. Offline, **Image** is `aria-disabled`, not `disabled`, so a click still says why.
- **The bar wraps at 1,280 px beside the panel.** With **Image** added, the formatting bar is wider than the column at 1,280 px with the page's panel open, so **Divider** wraps to a second row, as the bar's rows allow.
- **The selected image and the read-only body.** ProseMirror marks TipTap's wrapper around the image's view as selected, so the outline is set through its `node-image` class onto the picture, and the space between blocks moves from that wrapper to the image inside it, so the body drawn before the editor arrives draws an image box for box as the editor does. `e2e/editor.e2e.ts`'s drawn body now holds an image and leaves the wrapper out.
- **Measured.** On a laptop with a scratch database, a save of a body of one paragraph of about 300 characters took 9.7 ms at the median (10.2 ms at the 90th percentile) and one that adds 100 images to it 25.9 ms (27.4 ms), 30 of each through the route.
- **Section 12 rows.** Saves and uses: `server/http/pageImages.itest.ts`, with uses following the body in a list item and a table cell, `image_refused` alike for a missing, swept, other budget's and other campaign's image with nothing written, the free disk check counting use bytes alone, a save applied before its answer, **Duplicate** for a DM and a Player, the trash, **Restore**, **Delete now** and the purge, section 6's swap on two connections and astra's case through the routes, and `server/http/saves.prop.itest.ts` grown to images, with **Duplicate** and sweeps, its new invariants' planted faults, and a count that fails the test when no run reached an image save, a refusal, a duplicate or a sweep. Editor schema: `shared/editor/schema.test.ts`, `check.test.ts`, `check.prop.test.ts` and `shared/pages.test.ts`. Paste and drop, Device copies and offline, Browser protections, Flows end to end and Narrow screens: `shared/editor/pastedHtml.test.ts`, `client/lib/imageUpload.test.ts` and `e2e/images.e2e.ts`. The flow shares the page and hides it again through the audience route, which `e2e/sharing.e2e.ts` tests through the picker, and its address step is commit 4's.
- **Outside the editor.** `CREDITS.md` lists Lucide's image and pencil icons. `server/http/pageBody.itest.ts` and `server/http/pageLinks.itest.ts` expect the save answer's `images`. `e2e/editor.e2e.ts` names **Image** among the bar's buttons, and its paste test now meets the server's refusal of a file that is no picture and the words for an outside one.
- **FEATURES.md** says how images are added, described, pasted, dropped, copied and held offline. The assurance case's claims for an image in a document, a save's `image_refused` and the uses sync, and the copies a device keeps now say "does", with links.

### Commit 3's review fixes, round 1

Round 1 of the build review (hoard-m4b-build3), with four owner decisions.

- **D-261211-25. An image added on an empty line goes before it, and the line stays, departing from section 5.6's "in place of an empty paragraph".** `placeAtCursor()` puts the image before the empty line, which stays below it with the cursor in it, so the next key types there rather than replacing an image left selected, and every image waiting at that line lands in order (FABLE-01, FABLE-02).
- **Adding states keep their places in the plugin's own state.** Each place is mapped with `mapping.map(pos, 1)` and the widgets are drawn from it, so no edit drops one: not a Backspace or a delete across it, nor an undo of the paste that brought it. Only its answer, its **Cancel** or its refusal takes it away, no edit cancels an upload, and a place an edit left inside a line moves to the nearest place an image may stand as the image lands (FABLE-02, ASTRA-01, OPUS-01).
- **A drop's place is `dropPoint()`'s.** A file dropped inside a line, and a pick with a mention selected, land at the nearest place between blocks, never the page's end (FABLE-03, ASTRA-02).
- **Each landing is its own undo step.** Its transaction is closed off with `closeHistory()`, so two images landing a moment apart are two steps (ASTRA-05).
- **The status line keeps an image's words.** A landing is marked (`isPlacement()`), and the words stay until the next paste, drop or pick, or the writer's next edit once no image is on its way (FABLE-04, OPUS-02).
- **D-261211-23. A tab that stops editing ends its uploads.** When another tab takes the page or the editor halts, every image on its way ends with "The upload was interrupted. Try again.", and an answer that lands after that places nothing (ASTRA-04, OPUS-03). A halt can show the page again in a new editor, so an editor that goes leaves its status line's words for the next editor of the same page, taken once within 5 seconds, and one that goes with images still on its way leaves these words.
- **The queue under StrictMode.** The effect that closes the queue as the editor goes opens it in its setup, so StrictMode's second mount in development keeps it open (FABLE-05, OPUS-06). The editor's images moved to `client/editor/imageKit.ts`, with `useImageQueue()` and `useStopWhenNotEditing()`, so a test runs them under React's development build.
- **D-261211-24. A paste counts its image files when the clipboard holds no text or no HTML.** A file copied in Finder carries its name as text and no HTML, so it is added rather than pasted as its name. Not checked on a device: the browser test fakes each clipboard (FABLE-07).
- **The 100 images count the ones on their way everywhere.** `pasteFits()` and a drop with no picture to add, as a drag copy, count the uploads in flight, and an answer that would land past 100, as after an undo, is not placed and says "A page holds up to 100 images.", the words a pick past 100 says too, which join Appendix C (ASTRA-03, OPUS-04, FABLE-14).
- **A paste of pictures alone leaves the line whole.** It goes after the line as pasted files do, Hoard's copies kept by their IDs at once and the rest as adding states, and one that adds nothing dispatches nothing (OPUS-05).
- **D-261211-22. A picked picture takes the focus only if the writer has not moved on.** **Choose a picture** gives the text the focus back, and the adding state keeps whether it may take it, cleared by any edit or move of the cursor but another image's landing. It lands with its description field focused only while the editor has the focus, and otherwise asks with its field open and without the focus, as a pasted one does (OPUS-09).
- **The busy wait is held to the minute.** A `Retry-After` past what is left of the minute since the first busy answer waits only that long, at least a second (OPUS-07). The model test's late answers include `busy` and `network`, so removing the whole late-answer guard fails it, and it reopens a closed queue and stops one as a tab that stops editing does (OPUS-08, FABLE-11).
- **D-261211-20, D-261211-21. The WebP walk reads frames as the server does, one level deep.** `webpUnread()` holds each frame to the encoder's shape, an optional raw `ALPH` then one lossy `VP8 ` ending at the frame's end, and names any other for the browser to draw, a frame in a frame among them, without looking further in, so no nesting reaches the call stack (FABLE-12). A retry after `unsupported_webp` whose drawing is the original rethrows rather than sending the same bytes again (FABLE-13).
- **An animated picture the browser drew says so.** `animated()` reads a GIF's frames, a PNG's `acTL`, a WebP's frames and flag, and an AVIF sequence's brand, and a drawing of one answers as a still, so "An animated image keeps its first frame." shows as it does for the server's still (FABLE-14).
- **Smaller fixes.** FEATURES.md puts the status line above the bar (FABLE-08). Section 12's Paste and drop row no longer names Safari's PNG answer to a WebP request, since `outputType()` never asks for WebP (D-261211-13, FABLE-09). `addFiles()`'s comment is right, and `addingCount()`, `states()` and the browser test's `shownImages()` are gone (FABLE-10). The image's bar, chip and description field take inline styles from the theme, and `editor.css` keeps the selected outline, the adding widget built outside React and the sheet's backdrop, its header saying why (FABLE-15).
- **Tests.** `client/editor/imageAdding.test.ts`, `client/editor/pastedImages.test.ts` and `client/editor/imageKit.test.ts` at the level of the editor's state, with `addFiles()`, `addPasted()`, `addPictures()` and `pasteFits()` exported for them, the queue's model test grown, and `client/lib/imageUpload.test.ts` for the frames and animation. The browser tests add an image on an empty page, typing after it with the keyboard on a laptop and after a tap on a phone, since the phone emulation keeps no cursor in the text after the description's **Save**, three files on an empty line, a drop's index, the words outlasting the images after them, the busy words and an animated WebP drawn, Image from `/` online and offline, the three clipboards, a picture alone inside a line, a pick past 100, and a handoff and a halt during an upload. Each new test fails with its fix taken out.

### Commit 3's review fixes, round 2

- **A table or a list of pictures keeps its shape.** Only a paste whose blocks are each an image or an empty paragraph counts as pictures alone and goes after the line. A table, a list, a quote or any other container goes through the paste as it is, Hoard's copies in it and each other picture added where it stands (ASTRA-06). Tests run the paste plugin's own handler on a table and a list of pictures, beside a lone picture.
- **The 20,000-deep frame test builds its file once.** The nest of frames is written into one buffer rather than wrapped a frame at a time, which copied it whole each time and took about two minutes. The walk it checks is unchanged (ASTRA-07).

### Commit 3's review fixes, round 3

Round 3's findings, all P3, fixed after consensus with commit 4's lane.

- **Nothing places during a handoff.** `PageSession.live()` is false from the start of **Edit here**'s handoff until the device refuses it and this tab keeps the page, and once the session ends, and the image kit edits only while the editor is editable and its session is live (`editsNow()` in `client/editor/imageKit.ts`). So an upload that answers while the copy is written, before the render that makes the editor read only, ends with "The upload was interrupted. Try again." rather than landing where no save carries it (OPUS-10).
- **A paste never leaves a block selected at the end.** A paste that sets the cursor and leaves an image or a divider selected with no line after it, as text ending in Hoard's own image pasted on the last line, gets an empty line after it with the cursor there, so the next key types rather than replacing it, as D-261211-25 keeps the line below an added image (FABLE-16). The divider has behaved this way since milestone 3, and the same rule fixes it.
- **Smaller fixes.** `animated()` reads a picture's first 16 bytes and reads the rest only for a GIF, a PNG, a WebP or a box format such as AVIF (FABLE-19). The browser test checks that a picked picture's field has the focus, and that one picked while the writer types does not (FABLE-20). D-261211-22 above and its comment say a moved-on pick asks with its field open (FABLE-17). FEATURES.md's long image bullets are lead lines with one fact a sub-bullet (FABLE-18), and a superseded comment in the paste handler is gone (FABLE-21).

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

**What round 1 shows.** Every input that passed in round 1 peaked under 450 MiB, the highest a 12.6 MP grid AVIF of two by two 4:4:4 tiles at 422 MiB, with the process's start at 58 to 59 MiB. Round 2 refused every grid AVIF (D-261208-138), and round 3 decodes no AVIF (D-261208-139), so the AVIF rows above are history, and the highest that passes is the interlaced 16-bit RGBA PNG at 412 MiB. A baseline JPEG costs about 60 MiB over the start at 100 MP, CMYK included. A progressive JPEG and an interlaced PNG cost 1.2 to 1.7 MiB of memory for each MiB of their whole copy, and the 200 MiB bound kept them at 412 MiB or under. AVIF's cost rises with bits, alpha and 4:4:4, and a grid of large tiles adds a copy: at 8 MP, AVIF with alpha or more bits peaked at 250 to 424 MiB alone and up to 467 MiB as a 12-bit grid with alpha, so its limit fell to 6 million. Past its limit each of these was refused from the header in 1 to 2 ms at 60 MiB: those 8 MP AVIFs, a 16.8 MP grid of 8 × 8 tiles, and round 0's 100 MP AVIF, GIF and WebP, 16.8 MP AVIF, 36 MP WebP and 48 MP AVIF and WebP. Round 0's truncated JPEG was refused in 32 ms and its 100-frame GIF kept its first frame at 86 MiB.

**The pipeline, round 2**, on 2026-12-07 on the same machine and install, one process at a time, 3 runs each, with round 1's limits and round 2's AVIF box rule read before `metadata()`. Its AVIF rows are history since round 3. The crafted AVIFs are the review's own files, reused as they are. Their peaks under round 1's limits, which the review measured with one run each, are beside them.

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

A grid tile whose `ispe` understated its frame was a grid, so the rule refused it before libheif read a tile. The review's GIF whose logical screen understates its frame was read at the frame's size and refused by the 50 million limit in 2 ms, and its WebP with a rewritten canvas was refused as a corrupt header in 1 ms. The same plain AVIFs peaked 5 to 15 MiB higher than in round 1, the spread of this shared machine, and all stayed under 450 MiB. Round 3's review then found four AVIFs of about 1 KB that the box rule passed and libheif read otherwise, at 642 to 1,238 MiB, so the box rule left with AVIF's decoding.

**The pipeline, round 3**, on 2026-12-08 on the same machine and install, one process at a time, 3 runs each, with section 5.4's steps as they stood in round 3: recognition by the first bytes, the PNG copy with the allowed chunks, the longest side of 16,384 px for PNG and GIF, the JPEG channel rule, then round 1's limits. The inputs are the reviews' own files and the lane's earlier ones, reused as they are. Their peaks under round 2's rules are the reviewers' runs, one each, and for the lane's files its round 1 runs, median to highest. These are macOS numbers: commit 2 measures the same files on Linux.

| Input | File | Round 2's rules | Round 3, median |
| --- | --- | --- | --- |
| 16 × 16 PNG with 10, 19 and 60 `zTXt` chunks before `IDAT`, each inflating to 7.9 MB | 77, 147 and 463 KB | passed, 447, 787 to 788 and 1,788 to 2,112 MiB | passed through the copy, 61 MiB, 2.4 ms |
| 16 × 16 PNG with 20 such chunks before `IDAT`, the same after it, and 20 of 9 MB before it | 154, 154 and 176 KB | passed, 826, 61 and 932 MiB | passed through the copy, 61 MiB |
| 16 × 16 PNG with one 60 MB chunk before `IDAT` | 58 KB | passed, 61 MiB | passed through the copy, 61 MiB |
| PNG, 16-bit RGBA, 100 MP, 16,384 × 6,103 | 4.3 MB | passed, 347, 348 MiB | 347 MiB, 1.4 s |
| The same 100 MP at 25,000 × 4,000, 100,000 × 1,000 and 500,000 × 200 | 4.3 MB | passed, 418, 773 to 774 and 1,842 MiB | refused by the longest side, 0.8 ms, 64 MiB |
| Interlaced PNG, 16-bit RGBA, 26.2 MP, 16,384 × 1,600 | 1.1 MB | passed, 402 MiB | 406 MiB |
| The same at 131,000 × 200 | 1.1 MB | passed, 554 MiB | refused by the longest side, 0.4 ms, 61 MiB |
| GIF, 50 MP, 16,384 × 3,051 | 34 KB | passed, 412 MiB | 394 MiB |
| GIF, 50 MP, 65,535 × 762 | 34 KB | passed, 552 MiB | refused by the longest side, 0.8 ms, 60 MiB |
| PNG, 16-bit RGBA, 200 × 500,000, and 1,000 × 100,000 plain and with EXIF orientation 6 | 5.5, 4.6 and 4.6 MB | passed, 65, 81 and 81 MiB | refused by the longest side, 1 ms, 65 MiB |
| WebP with alpha, 16,383 × 1,953 | 59 KB | passed, 237 MiB | 239 MiB |
| Baseline JPEG 4:4:4, 65,500 × 1,526, and progressive JPEG 4:4:4, 65,500 × 532 | 1.2 MB, 412 KB | passed, 84 and 276 MiB | 85 and 277 MiB |
| Progressive JPEG of 4 components, 5,120 × 5,120 | 103 KB | passed, 315 to 316 MiB | 316 MiB |
| The same of 5 components | 103 KB | passed, 417 to 418 MiB | refused by the channel rule, 0.8 ms, 60 MiB |
| Progressive JPEGs of 2 and 6 components, 512 px | 1.3 KB | | refused, 2 by the channel rule and 6 by libvips at open, 1 ms, 61 MiB |
| The reviews' AVIFs: a 9,000 px frame behind a 256 px `ispe`, a 64 MP frame behind a 1 × 496,200 `ispe`, and a plain item followed by a second `meta` with a grid | 1.9, 1.1 and 1.6 KB | passed, 1,238, 1,172 and 1,045 to 1,056 MiB | refused by the brand, 0.1 ms, 60 MiB |
| Round 0's 12 MP AVIF photo | 1.5 MB | passed, 359 MiB | refused by the brand, 0.1 ms, 60 MiB |
| Round 1's interlaced 16-bit RGBA 26.2 MP and 8-bit RGBA 52.4 MP PNGs, palette 69.9 MP PNG and 16-bit RGBA 100 MP PNG | 1.15, 1.05 MB, 68 KB, 4.3 MB | 395 to 412, 393, 329 to 340 and 303 to 310 MiB | 393, 380, 321 and 284 MiB |
| Round 1's 50 MP GIF and animated GIF, and round 0's 48 MP JPEG, 3 MP PNG and 100-frame GIF | 34, 102 KB, 11.7, 6.4 and 21.8 MB | 354 to 372, 108 to 110, 91 to 92 and 86 MiB | 351, 351, 107, 104 and 87 MiB |

**What round 3 shows.** The copy takes every compressed text chunk out wherever it stood, so the review's 463 KB file that took `metadata()` to 2,112 MiB peaks at the process's start. The longest side refuses every wide input that passed 450 MiB, in under 1 ms, while the widest that passes peaks at 347 to 406 MiB here and 412 in the review's GIF run. It also refuses a tall PNG the review measured at 81 MiB, the cost of a simple rule. A 5-component JPEG is refused before decoding, and every AVIF at its first 16 bytes, by its brand. Every input that passes still peaks under 450 MiB, the highest round 1's interlaced 16-bit RGBA PNG at 412 MiB. The probe's copy reads the file whole, so it costs about twice the file's size: the 6.4 MB photo peaked 12 MiB over its round 1 run. The build's copy writes chunk by chunk through a fixed buffer instead. Each PNG sharp wrote for these tests also lost its `pHYs` chunk, which no output keeps. With one `eXIf` of at most 64 KiB kept in the copy, a 400 × 200 PNG with EXIF orientation 6 came out 200 × 400 at 63 MiB, and round 0's 100 MP PNG with orientation 6 came out upright at 157 MiB.

**Round 4's inputs**, measured by the review's security seat on macOS under round 3's rules, through the lane's probe, one run each. Round 4's counts and caps refuse or strip each before decoding, by construction, and commit 2 measures them on Linux:

- A 16 × 16 JPEG with 100,000 empty `APP1` segments, 400 KB, passed at 80 MiB, and with 2,600,000, 10.4 MB, at 552 MiB. A progressive JPEG at its limit, 5,120 × 5,120 with 4 components, with 2,500,000 of them, 10.1 MB, passed at 784 MiB against 315 without them, and `APP2` cost the same. libjpeg keeps every `APP1` and `APP2` segment, about 190 bytes each. `APP3` and `COM` segments cost nothing (332 MiB). Now refused: each holds far more than 4,096 `APPn` pairs.
- A GIF at both limits, 16,384 × 3,051, followed by 454,428 frames of 1 × 1, 10.0 MB, passed at 499 MiB against 394 to 412 without them, about 235 bytes a frame. Reading `pages` stays cheap: 430,434 frames in 99 ms at 161 MiB. Now refused past 4,096 frames.
- The widest interlaced PNG at its limit with an `iCCP` of 7,755 bytes inflating to 7.9 MB, under libpng's 8 MB cap, passed at 454 MiB against 406, about 40 MiB for the profile. Now the copy drops a profile that inflates past 1 MiB.
- An animated WebP of 95,000 frames of 16 × 16, 4.75 MB, passed after 22.8 seconds of CPU spent reading the header, which sharp's `timeout()` does not cover, and 198,000 frames took 106 seconds, which the 30-second kill ends. Now refused past 4,096 `ANMF` frames.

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
- Round 3's restore, cut from Appendix J and run as the owner: with Bree's account recorded as deleted after the dump, and the dump holding her as the only DM of Driftwood, where Cai plays, and the only member of Lone, the restore service's statements merged the record and marked the restore unfinished. `finish-restore`'s step 2 named both, Driftwood with 1 other member and Lone with none. Lone was deleted and named, the operator's choice handed Driftwood to Cai, step 3 deleted Bree's account, and step 4 cleared `restore_pending`, leaving Driftwood with Cai as its DM and the seed campaign with its own.

**The app's network.** On 2026-12-07, Docker Engine 29.5.2: a container on a throwaway network made `--internal` with `gateway_mode_ipv4` isolated, as `hoard-proxy` is, resolved its own alias through Docker's embedded DNS, but an outside name answered `EAI_AGAIN` and `SERVFAIL` and `1.1.1.1` could not be reached at all, while the same container on an ordinary bridge resolved both. Then the compose file's pinned squid image, with Appendix B's lists and public port, answered a `CONNECT` to `1.1.1.1:443` with 200 and refused with 403 one to `example.com`, `localhost`, `1.1.1.1:80`, `10.0.0.1`, `127.0.0.1` and `0x7f.1`, `169.254.169.254`, `192.0.0.9`, `192.88.99.1`, `198.51.100.7`, `224.0.0.1`, `[2001:db8::1]` and `[::ffff:10.0.0.1]`, and its DNS log showed no lookup. Round 2's check of four decimal parts refused `1.2.3.4.5`, while squid read `127.1` and `2130706433` as `127.0.0.1` and `012.0.0.1` as `10.0.0.1` before any rule, so the reserved lists refused them, and `01.1.1.1` as `1.1.1.1`, which passed. No lookup was logged. Both networks and the containers were removed after.

**For the build to measure**, recorded in each commit's As built: commit 2 runs every input of the four pipeline tables that is not an AVIF, and one row past each limit, through the decoder child on Linux in the image, on its glibc build of libvips, and a case past 450 MiB at its limit lowers that limit before the commit lands. On Linux it settles the 60-chunk `zTXt` PNG and the same chunks after `IDAT`, which the copy leaves out either way, the widest PNG, interlaced PNG and GIF at 16,384 px, lowering the side if one passes 450 MiB, the `iCCP`'s 1 MiB inflated cap against real camera and editor profiles, round 4's six inputs, a lossless JPEG (SOF3), which libjpeg-turbo reads without shrinking as it loads, and the child under `prlimit` with `RLIMIT_DATA` set before node starts, `metadata()` included: whether node and every passing input run under one value with margin (D-261208-143). The reviews' AVIFs run as tests that each is refused by its brand. D-261208-145's probe repeats each counted structure to the file's 10 MiB, JPEG segments of each kind, PNG chunks, GIF frames and extensions, WebP chunks and frames, and records memory and time, capping any it finds unbounded, sets the progressive scan cap against the 30-second kill, and tries a hostile ICC profile in a JPEG and a WebP, which lcms reads uncompressed. It also measures the child's niceness, times an upload of 10 MiB at 32 KiB a second, a page of 50 images read on a phone's width as the app's role (the image route's query under I, with the plan using `asset_uses_asset`), and a decode answered while 7 wait. Commit 2's run on Linux, below, gives what it found. Commit 3 times a save that adds 100 images against milestone 3's save. Commit 4 times a fetch's lookup through the strict port. Commit 5 times a sweep of 1,000 images, the mover's 1,000 files and an orphan sweep of a campaign folder of 69,000 images. Commit 6 times a backup and a restore of a campaign at its 1 GiB.

**Commit 2's run on Linux**, on 2026-12-11, in a throwaway container of the app's own image (Node 24.21.0, Debian's glibc 2.41, `sharp` 0.35.5 with libvips 8.18.7) on Docker's Linux machine of 2 CPUs and 2 GiB, aarch64, on the build machine. Each input was made by `server/images/probe.ts` in a process of its own, then run 3 times, one process at a time, through the build's own decoder child as an upload runs, from recognition to both files written. The time is the decode's alone, the median of the 3, and the peak the child's own high-water mark (`VmHWM`), the highest of the 3, since on Linux `getrusage()` carries the parent's peak across the fork. The child at rest holds 94 MiB, against 58 to 64 MiB on macOS. Each limit is the one that applies to the input as commit 2 builds it, and a row whose answer changed gives the number under the design's limits after it.

| Input | Limit | File | Answer, time, peak |
| --- | --- | --- | --- |
| 12 MP JPEG photo 4,032 × 3,024 | 100 MP | 5.9 MB | 2,048 × 1,536, phone, 408 ms, 152 MiB |
| 48 MP JPEG photo 8,064 × 6,048 | 100 MP | 17.6 MB | 2,048 × 1,536, phone, 535 ms, 155 MiB |
| 48 MP JPEG photo with EXIF orientation 6 | 100 MP | 15.1 MB | 1,536 × 2,048, phone, 571 ms, 148 MiB |
| 3 MP PNG photo | 100 MP, 10,240 px | 7.2 MB | 2,000 × 1,500, phone, 396 ms, 137 MiB |
| 48 MP WebP (past WebP's limit) | 32 MP, 4,096 frames | 87 KB | refused, `image_too_big`, 2 ms, 94 MiB |
| 100 MP PNG of one color 10,000 × 10,000 | 100 MP, 10,240 px | 311 KB | 2,048 × 2,048, phone, 365 ms, 171 MiB |
| 100 MP PNG of one color with EXIF orientation 6 | 100 MP, 10,240 px | 1.4 MB | 2,048 × 2,048, phone, 875 ms, 177 MiB |
| 100 MP PNG of one color with transparency | 100 MP, 10,240 px | 406 KB | 2,048 × 2,048, phone, 677 ms, 235 MiB |
| 100 MP GIF of one color (past GIF's limit, its header rewritten) | 40 MP, 10,240 px, 4,096 frames | 34 KB | refused, `image_too_big`, 2 ms, 94 MiB |
| 100 MP WebP of one color with transparency (past WebP's limit, its canvas rewritten) | 32 MP, 4,096 frames | 58 KB | refused, `bad_image`, 2 ms, 94 MiB |
| 36 MP WebP of one color with transparency (past WebP's limit) | 32 MP, 4,096 frames | 66 KB | refused, `image_too_big`, 2 ms, 94 MiB |
| PNG one row past 100 MP 10,000 × 10,001 | 100 MP, 10,240 px | 311 KB | refused, `image_too_big`, 3 ms, 94 MiB |
| PNG whose header claims 60,000 × 60,000 | 100 MP, 10,240 px | 94 B | refused, `image_too_big`, 2 ms, 94 MiB |
| 12 MP JPEG photo cut in half | 100 MP | 1.5 MB | refused, `bad_image`, 25 ms, 114 MiB |
| GIF of 100 frames 400 × 400 | 40 MP, 10,240 px, 4,096 frames | 2 KB | 400 × 400, `still`, 7 ms, 97 MiB |
| Baseline JPEG 4:2:0 100 MP | 100 MP | 1.6 MB | 2,048 × 2,048, phone, 193 ms, 138 MiB |
| Baseline JPEG 4:4:4 100 MP | 100 MP | 2.7 MB | 2,048 × 2,048, phone, 224 ms, 140 MiB |
| Baseline CMYK JPEG 100 MP | 100 MP | 4.7 MB | 2,048 × 2,048, phone, 919 ms, 148 MiB |
| Baseline JPEG one row past 100 MP | 100 MP | 1.6 MB | refused, `image_too_big`, 2 ms, 94 MiB |
| Progressive JPEG 4:2:0 69.9 MP 8,360 × 8,360 | 200 MiB of coefficients | 411 KB | 2,048 × 2,048, phone, 448 ms, 333 MiB |
| Progressive JPEG 4:2:0 past its copy 8,370 × 8,370 | 200 MiB of coefficients | 413 KB | refused, `image_too_big`, 2 ms, 94 MiB |
| Progressive JPEG 4:4:4 34.9 MP 5,912 × 5,912 | 200 MiB of coefficients | 410 KB | 2,048 × 2,048, phone, 451 ms, 342 MiB |
| Progressive JPEG 4:4:4 past its copy 5,920 × 5,920 | 200 MiB of coefficients | 412 KB | refused, `image_too_big`, 2 ms, 94 MiB |
| Progressive grey JPEG 100 MP | 200 MiB of coefficients | 391 KB | 2,048 × 2,048, phone, 492 ms, 314 MiB |
| Progressive CMYK JPEG 26.2 MP 5,120 × 5,120 | 200 MiB of coefficients | 411 KB | 2,048 × 2,048, phone, 1.3 s, 346 MiB |
| Progressive CMYK JPEG past its copy 5,130 × 5,130 | 200 MiB of coefficients | 413 KB | refused, `image_too_big`, 3 ms, 94 MiB |
| PNG 8-bit RGB 100 MP | 100 MP, 10,240 px | 311 KB | 2,048 × 2,048, phone, 353 ms, 171 MiB |
| PNG 8-bit RGBA 100 MP | 100 MP, 10,240 px | 406 KB | 2,048 × 2,048, phone, 688 ms, 275 MiB |
| PNG 16-bit RGB 100 MP | 100 MP, 10,240 px | 892 KB | 2,048 × 2,048, phone, 982 ms, 275 MiB |
| PNG 16-bit RGBA 100 MP | 100 MP, 10,240 px | 1.2 MB | 2,048 × 2,048, phone, 1.5 s, 335 MiB |
| Interlaced PNG 8-bit grey 100 MP | 200 MiB copy, 10,240 px | 127 KB | 2,048 × 2,048, phone, 966 ms, 224 MiB |
| Interlaced PNG 8-bit RGB 69.9 MP 8,360 × 8,360 | 200 MiB copy, 10,240 px | 231 KB | 2,048 × 2,048, phone, 841 ms, 353 MiB |
| Interlaced PNG palette 69.9 MP 8,360 × 8,360 | 200 MiB copy, 10,240 px | 68 KB | 2,048 × 2,048, phone, 902 ms, 353 MiB |
| Interlaced PNG 8-bit RGBA 52.4 MP 7,240 × 7,240 | 200 MiB copy, 10,240 px | 228 KB | 2,048 × 2,048, phone, 894 ms, 387 MiB |
| Interlaced PNG 8-bit RGBA past its copy 7,250 × 7,250 | 200 MiB copy, 10,240 px | 228 KB | refused, `image_too_big`, 3 ms, 94 MiB |
| Interlaced PNG 16-bit RGB 34.9 MP 5,912 × 5,912 | 200 MiB copy, 10,240 px | 324 KB | 2,048 × 2,048, phone, 783 ms, 370 MiB |
| Interlaced PNG 16-bit RGBA 26.2 MP 5,120 × 5,120 | 200 MiB copy, 10,240 px | 321 KB | 2,048 × 2,048, phone, 828 ms, 399 MiB |
| GIF 50 MP 10,000 × 5,000 | 40 MP, 10,240 px, 4,096 frames | 34 KB | refused, `image_too_big`, 2 ms, 93 MiB. Under the design's limits: 2,048 × 1,024, phone, 601 ms, 455 MiB |
| GIF one row past 50 MP 10,000 × 5,001 | 40 MP, 10,240 px, 4,096 frames | 34 KB | refused, `image_too_big`, 2 ms, 94 MiB |
| Animated GIF 3 frames on a 50 MP canvas | 40 MP, 10,240 px, 4,096 frames | 34 KB | refused, `image_too_big`, 2 ms, 93 MiB. Under the design's limits: 2,048 × 1,024, phone, `still`, 734 ms, 453 MiB |
| WebP lossy 32 MP 8,000 × 4,000 | 32 MP, 4,096 frames | 57 KB | 2,048 × 1,024, phone, 177 ms, 123 MiB |
| WebP lossy with alpha 32 MP | 32 MP, 4,096 frames | 58 KB | 2,048 × 1,024, phone, 277 ms, 174 MiB |
| WebP lossless with alpha 32 MP | 32 MP, 4,096 frames | 1 KB | 2,048 × 1,024, phone, 341 ms, 151 MiB |
| WebP one row past 32 MP 8,000 × 4,001 | 32 MP, 4,096 frames | 57 KB | refused, `image_too_big`, 2 ms, 94 MiB |
| Animated WebP 3 frames on a 32 MP canvas | 32 MP, 4,096 frames | 194 B | 2,048 × 1,024, phone, `still`, 398 ms, 356 MiB |
| 16 × 16 PNG with 10 zTXt before IDAT, each inflating to 7.9 MB | copied without them | 77 KB | 16 × 16, 7 ms, 94 MiB |
| 16 × 16 PNG with 60 zTXt before IDAT, each inflating to 7.9 MB | copied without them | 463 KB | 16 × 16, 4 ms, 94 MiB |
| 16 × 16 PNG with 20 zTXt after IDAT | copied without them | 154 KB | 16 × 16, 3 ms, 94 MiB |
| 16 × 16 PNG with 20 zTXt of 9 MB before IDAT | copied without them | 176 KB | 16 × 16, 4 ms, 94 MiB |
| 16 × 16 PNG with one 60 MB zTXt before IDAT | copied without them | 58 KB | 16 × 16, 3 ms, 94 MiB |
| PNG 16-bit RGBA 100 MP 16,384 × 6,103 | 100 MP, 10,240 px | 1.2 MB | refused, `image_too_big`, 11 ms, 94 MiB. Under the design's limits: 2,048 × 763, phone, 1.3 s, 518 MiB |
| PNG 16-bit RGBA 100 MP 25,000 × 4,000 (past the longest side) | 100 MP, 10,240 px | 1.2 MB | refused, `image_too_big`, 8 ms, 93 MiB |
| Interlaced PNG 16-bit RGBA 26.2 MP 16,384 × 1,600 | 200 MiB copy, 10,240 px | 310 KB | refused, `image_too_big`, 6 ms, 94 MiB. Under the design's limits: 2,048 × 200, phone, 502 ms, 454 MiB |
| Interlaced PNG 16-bit RGBA 131,000 × 200 (past the longest side) | 200 MiB copy, 10,240 px | 306 KB | refused, `image_too_big`, 3 ms, 94 MiB |
| GIF 50 MP 16,384 × 3,051 | 40 MP, 10,240 px, 4,096 frames | 34 KB | refused, `image_too_big`, 2 ms, 94 MiB. Under the design's limits: 2,048 × 381, phone, 521 ms, 465 MiB |
| GIF 16,385 × 1 (past the longest side) | 40 MP, 10,240 px, 4,096 frames | 196 B | refused, `image_too_big`, 3 ms, 94 MiB |
| PNG 16-bit RGBA 1,000 × 100,000 with EXIF orientation 6 (past the longest side) | 100 MP, 10,240 px | 2.3 MB | refused, `image_too_big`, 15 ms, 94 MiB |
| WebP with alpha 16,383 × 1,953 | 32 MP, 4,096 frames | 59 KB | 2,048 × 244, phone, 200 ms, 153 MiB |
| Baseline JPEG 4:4:4 65,500 × 1,526 | 100 MP | 2.7 MB | 2,048 × 48, phone, 86 ms, 129 MiB |
| Progressive JPEG 4:4:4 65,500 × 532 | 200 MiB of coefficients | 412 KB | 2,048 × 17, phone, 270 ms, 319 MiB |
| Progressive JPEG of 4 components 5,120 × 5,120 | 1, 3 or 4 components | 411 KB | 2,048 × 2,048, phone, 1.2 s, 346 MiB |
| JPEG of 5 components (refused) | 1, 3 or 4 components | 512 KB | refused, `bad_image`, 2 ms, 94 MiB |
| JPEG of 2 components (refused) | 1, 3 or 4 components | 2 KB | refused, `bad_image`, 2 ms, 94 MiB |
| JPEG of 6 components (refused) | 1, 3 or 4 components | 6 KB | refused, `bad_image`, 2 ms, 94 MiB |
| 16 × 16 JPEG with 100,000 empty APP1 | 4,096 of each segment | 401 KB | refused, `bad_image`, 7 ms, 94 MiB |
| 16 × 16 JPEG with 2,600,000 empty APP1 | 4,096 of each segment | 10.4 MB | refused, `bad_image`, 45 ms, 94 MiB |
| Progressive CMYK JPEG 5,120 × 5,120 with 2,500,000 empty APP1 | 4,096 of each segment | 10.4 MB | refused, `bad_image`, 44 ms, 94 MiB |
| GIF 16,384 × 3,051 with 454,428 more frames | 40 MP, 10,240 px, 4,096 frames | 6.9 MB | refused, `bad_image`, 8 ms, 108 MiB |
| Interlaced PNG 16-bit RGBA 16,384 × 1,600 with an iCCP inflating to 7.9 MB | 200 MiB copy, 10,240 px, one iCCP to 1 MiB | 341 KB | refused, `image_too_big`, 4 ms, 94 MiB. Under the design's limits: 2,048 × 200, phone, 527 ms, 451 MiB |
| Animated WebP of 95,000 frames 16 × 16 | 32 MP, 4,096 frames | 4.8 MB | refused, `bad_image`, 20 ms, 96 MiB |
| Progressive CMYK JPEG 5,120 × 5,120 with APP1 to the cap | 4,096 of each segment | 427 KB | 2,048 × 2,048, phone, 1.2 s, 347 MiB |
| Progressive CMYK JPEG 5,120 × 5,120 with APP2 to the cap | 4,096 of each segment | 427 KB | 2,048 × 2,048, phone, 1.2 s, 346 MiB |
| Progressive CMYK JPEG 5,120 × 5,120 with COM to the cap | 4,096 of each segment | 427 KB | 2,048 × 2,048, phone, 1.1 s, 346 MiB |
| Progressive CMYK JPEG 5,120 × 5,120 with DQT to the cap | 4,096 of each segment | 427 KB | 2,048 × 2,048, phone, 1.2 s, 346 MiB |
| Progressive CMYK JPEG 5,120 × 5,120 with DHT to the cap | 4,096 of each segment | 427 KB | 2,048 × 2,048, phone, 1.2 s, 346 MiB |
| 16 × 16 JPEG with COM to 10 MiB | 4,096 of each segment | 10.4 MB | refused, `bad_image`, 47 ms, 94 MiB |
| 16 × 16 JPEG with empty DQT to 10 MiB | 4,096 of each segment | 10.4 MB | refused, `bad_image`, 50 ms, 94 MiB |
| 16 × 16 JPEG with empty DHT to 10 MiB | 4,096 of each segment | 10.4 MB | refused, `bad_image`, 47 ms, 94 MiB |
| Progressive grey JPEG 100 MP of 512 scans | 256 scans | 286 KB | refused by the count since commit 2. Under the probe's first cap of 512: 2,048 × 2,048, phone, 12.4 s (19.8 s in an earlier run), 314 MiB |
| Progressive grey JPEG 100 MP of 256 scans | 256 scans | 241 KB | 2,048 × 2,048, phone, 6.0 s (10.4 s in an earlier run), 314 MiB |
| 16 × 16 JPEG with SOS pairs to 10 MiB (refused) | 256 scans | 10.0 MB | refused, `bad_image`, 80 ms, 94 MiB |
| 12 MP JPEG photo with 8 MiB appended, a motion photo | 100 MP | 10.5 MB | 2,048 × 1,536, phone, 361 ms, 148 MiB |
| JPEG with a restart interval of one block 2,048 × 2,048 | 100 MP | 197 KB | 2,048 × 2,048, phone, 125 ms, 117 MiB |
| Lossless JPEG (SOF3) 1,000 × 1,000 | 100 MP | 125 KB | 1,000 × 1,000, 32 ms, 101 MiB |
| Lossless grey JPEG (SOF3) 77 MP 8,800 × 8,800 | 100 MP | 9.7 MB | 2,048 × 2,048, phone, 280 ms, 129 MiB |
| GIF 45 MP 16,384 × 2,746 with 4,095 more frames | 40 MP, 10,240 px, 4,096 frames | 93 KB | refused, `image_too_big`, 13 ms, 108 MiB. Under the design's limits: 2,048 × 343, phone, `still`, 480 ms, 451 MiB |
| GIF 40 MP 16,384 × 2,441 with 4,095 more frames | 40 MP, 10,240 px, 4,096 frames | 89 KB | refused, `image_too_big`, 12 ms, 107 MiB. Under the design's limits: 2,048 × 305, phone, `still`, 441 ms, 438 MiB |
| GIF 40 MP 10,000 × 4,000 | 40 MP, 10,240 px, 4,096 frames | 28 KB | 2,048 × 819, phone, 431 ms, 395 MiB |
| GIF 40 MP 12,288 × 3,255 with 4,095 more frames | 40 MP, 10,240 px, 4,096 frames | 89 KB | refused, `image_too_big`, 11 ms, 108 MiB. Under the design's limits: 2,048 × 543, phone, `still`, 467 ms, 406 MiB |
| Interlaced PNG 16-bit RGBA 26.2 MP 12,288 × 2,133 | 200 MiB copy, 10,240 px | 312 KB | refused, `image_too_big`, 7 ms, 94 MiB. Under the design's limits: 2,048 × 356, phone, 642 ms, 461 MiB |
| Interlaced PNG 16-bit RGBA 26.2 MP 10,240 × 2,560 | 200 MiB copy, 10,240 px | 314 KB | 2,048 × 512, phone, 607 ms, 439 MiB |
| Interlaced PNG 8-bit RGBA 52.4 MP 12,288 × 4,266 | 200 MiB copy, 10,240 px | 220 KB | refused, `image_too_big`, 5 ms, 94 MiB. Under the design's limits: 2,048 × 711, phone, 720 ms, 429 MiB |
| PNG 16-bit RGBA 100 MP 12,288 × 8,138 | 100 MP, 10,240 px | 1.2 MB | refused, `image_too_big`, 11 ms, 94 MiB. Under the design's limits: 2,048 × 1,356, phone, 1.3 s, 360 MiB |
| GIF 16,384 × 3,051 with 4,095 more frames | 40 MP, 10,240 px, 4,096 frames | 95 KB | refused, `image_too_big`, 10 ms, 99 MiB. Under the design's limits: 2,048 × 381, phone, `still`, 522 ms, 471 MiB |
| GIF 16,384 × 3,051 with 4,096 comment extensions | 4,096 extensions, 40 MP, 10,240 px | 54 KB | refused, `bad_image`, 7 ms, 98 MiB |
| GIF with comment extensions to 10 MiB | 4,096 extensions, 40 MP, 10,240 px | 10.0 MB | refused, `bad_image`, 9 ms, 98 MiB |
| GIF of noise 2,000 × 2,000, several MiB of LZW | 40 MP, 10,240 px, 4,096 frames | 5.3 MB | 2,000 × 2,000, phone, 474 ms, 170 MiB |
| PNG 16-bit RGBA 16,384 × 6,103 with 4,092 dropped chunks | 4,096 chunks | 1.2 MB | refused, `bad_image`, 28 ms, 97 MiB |
| PNG with chunks to 10 MiB | 4,096 chunks | 10.5 MB | refused, `bad_image`, 57 ms, 97 MiB |
| Animated WebP of 4,093 frames on a 32 MP canvas | 32 MP, 4,096 frames | 205 KB | 2,048 × 1,024, phone, `still`, 456 ms, 360 MiB |
| WebP with chunks to 10 MiB | 4,096 chunks | 10.0 MB | refused, `bad_image`, 12 ms, 96 MiB |
| PNG with the review's iCCP of 7.9 MB dropped, 16 × 16 | 100 MP, 10,240 px, one iCCP to 1 MiB | 31 KB | 16 × 16, 4 ms, 94 MiB |
| PNG with sharp's CMYK profile as iCCP | 100 MP, 10,240 px, one iCCP to 1 MiB | 237 B | 64 × 64, 4 ms, 94 MiB |
| PNG with sharp's P3 profile as iCCP | 100 MP, 10,240 px, one iCCP to 1 MiB | 568 B | 64 × 64, 6 ms, 95 MiB |
| 12 MP JPEG with a hostile ICC profile of a 9 MB CLUT | 100 MP | 9.0 MB | 2,048 × 1,536, phone, 220 ms, 227 MiB |
| 12 MP WebP with a hostile ICC profile of a 9 MB CLUT | 32 MP, 4,096 frames | 8.9 MB | 2,048 × 1,536, phone, 248 ms, 230 MiB |
| GIF one row past 40 MP 10,000 × 4,001 | 40 MP, 10,240 px, 4,096 frames | 28 KB | refused, `image_too_big`, 2 ms, 93 MiB |
| Animated GIF 3 frames on a 40 MP canvas | 40 MP, 10,240 px, 4,096 frames | 28 KB | 2,048 × 819, phone, `still`, 453 ms, 393 MiB |
| Progressive grey JPEG 100 MP of 257 scans (refused) | 256 scans | 241 KB | refused, `bad_image`, 3 ms, 94 MiB |
| PNG 16-bit RGBA 100 MP 10,240 × 9,765 | 100 MP, 10,240 px | 1.2 MB | 2,048 × 1,953, phone, 1.6 s, 335 MiB |
| PNG 8-bit RGBA 100 MP 10,240 × 9,765 | 100 MP, 10,240 px | 410 KB | 2,048 × 1,953, phone, 646 ms, 285 MiB |
| PNG 16-bit RGBA 10,241 × 1 (past the longest side) | 100 MP, 10,240 px | 229 B | refused, `image_too_big`, 2 ms, 94 MiB |
| Interlaced PNG 8-bit RGB 69.9 MP 10,240 × 6,826 | 200 MiB copy, 10,240 px | 226 KB | 2,048 × 1,365, phone, 790 ms, 373 MiB |
| Interlaced PNG palette 69.9 MP 10,240 × 6,826 | 200 MiB copy, 10,240 px | 68 KB | 2,048 × 1,365, phone, 828 ms, 369 MiB |
| Interlaced PNG 8-bit RGBA 52.4 MP 10,240 × 5,120 | 200 MiB copy, 10,240 px | 223 KB | 2,048 × 1,024, phone, 735 ms, 428 MiB |
| Interlaced PNG 16-bit RGB 34.9 MP 10,240 × 3,410 | 200 MiB copy, 10,240 px | 317 KB | 2,048 × 682, phone, 603 ms, 433 MiB |
| Interlaced PNG 16-bit RGBA 10,240 × 2,560 with an iCCP inflating to 7.9 MB | 200 MiB copy, 10,240 px, one iCCP to 1 MiB | 345 KB | 2,048 × 512, phone, 627 ms, 440 MiB |
| PNG 16-bit RGBA 10,240 × 9,765 with 4,092 dropped chunks | 4,096 chunks | 1.2 MB | refused, `bad_image`, 27 ms, 97 MiB |
| GIF 40 MP 10,240 × 3,906 with 4,095 more frames | 40 MP, 10,240 px, 4,096 frames | 89 KB | 2,048 × 781, phone, `still`, 460 ms, 388 MiB |
| GIF 40 MP 10,240 × 3,906 with 4,096 comment extensions | 4,096 extensions, 40 MP, 10,240 px | 48 KB | refused, `bad_image`, 9 ms, 98 MiB |
| GIF 10,241 × 1 (past the longest side) | 40 MP, 10,240 px, 4,096 frames | 158 B | refused, `image_too_big`, 2 ms, 94 MiB |
| PNG 16-bit RGBA 10,240 × 9,765 with dropped chunks to the cap | 4,096 chunks | 1.2 MB | 2,048 × 1,953, phone, 1.7 s, 341 MiB |
| GIF 40 MP 10,240 × 3,906 with comment extensions to the cap | 4,096 extensions, 40 MP, 10,240 px | 48 KB | 2,048 × 781, phone, 445 ms, 391 MiB |

**What commit 2's run shows.** Linux's glibc build peaks higher than macOS, most at the wide end: the 16-bit RGBA PNG of 100 MP at 16,384 px wide took 518 MiB here and 347 MiB on macOS. Under the design's limits seven passing inputs went past 450 MiB: the GIF of 50 MP at 453 to 455 MiB, at 16,384 px wide 465 MiB and 471 with 4,095 more frames, that PNG at 518, and the interlaced 16-bit RGBA PNG at 16,384 px at 454, 451 with its `iCCP`, and at 12,288 px at 461. So GIF's pixel limit falls to 40 million and the longest side of PNG and GIF to 10,240 px, where every passing input peaks at 440 MiB or less, the highest the interlaced 16-bit RGBA PNG at 10,240 × 2,560 with an `iCCP` inflating to 7.9 MB, which the copy drops. Each structure repeated to the file's 10 MiB is refused by its count in 9 to 80 ms at 98 MiB or less, and at its cap costs nothing the same picture without it does not. A progressive JPEG's time follows its scans: 512 took 12.4 to 19.8 seconds on a grey picture of 100 MP and 256 took 6.0 to 10.4, so the scan cap is 256, half again above the 160 pairs a body of 10 MiB holds by chance, and a JPEG with 8 MiB of random bytes after it, as a motion photo carries, passes at 148 MiB. A lossless JPEG (`SOF3`) of 77 MP took 280 ms and 129 MiB. A hostile ICC profile of a 9 MB table in a JPEG and a WebP took 227 and 230 MiB, so it needs no limit of its own, and the ICC profiles sharp ships, CMYK and P3, fit the `iCCP` cap of 1 MiB inflated many times over.

**`RLIMIT_DATA`.** Under `prlimit --data` set before node starts, as D-261208-143 asks, node with sharp loaded needed 376 MiB to start, and each passing input at least: 440 MiB for the 3 MP PNG photo, 448 to 456 for the 12 and 48 MP JPEG photos, 584 for the WebP with alpha at 32 MP, 608 for the 16-bit RGBA PNG of 100 MP, 624 and 656 for the grey and CMYK progressive JPEGs, 688 for the GIF of 40 MP and 744 for the interlaced 16-bit RGBA PNG at 10,240 px. The data limit counts the address space glibc's arenas and libvips reserve, 1.7 to 3.3 times the resident peak, so one value over every passing input with margin sits near 900 MiB, beside the container's 1,024, where it bounds nothing the container's limit and the child's `oom_score_adj` do not, and a value near the resident peaks refuses a phone's photo. So the child runs without it, and the container's 1,024 MiB, with the child the first to go, stays the one bound (D-261208-143's second branch).

**The child, the queue, a slow upload and a page of 50 images.** In the image the child's environment holds only `VIPSHOME`, which libvips sets in its own process as it loads, its niceness is 10 and its `oom_score_adj` 1000. Eight decodes of a 12 MP JPEG photo sent at once were answered in turn, about 380 ms apart, the eighth, which waited behind 7, at 3.0 to 3.4 seconds over 3 rounds, and a ninth sent with them answered `503 busy` with `Retry-After: 5` at once. On macOS, through the route with a real socket: a body of 10 MiB sent at exactly 32 KiB a second was cut off at the grace's end, `408 too_slow` at 10.0 s, since the check counts what has arrived and a second's chunk can arrive after it, and at 48 KiB a second it ran to the deadline, `408 too_slow` at 60.1 s after 2.9 MB. A body of 10 MiB needs at least 171 KiB a second, about 1.4 Mbit/s, to arrive within 60 seconds. A Player reading through a party page that uses 50 images, with 20,000 other images and their uses in 200 other campaigns, as the app's role: the image route's query ran on `assets_pkey`, with I's use clause on `asset_uses_asset` and its page's R on `pages_campaign_id_id_key`, in 0.4 ms. The 50 phone files took 120 to 147 ms in all read one at a time, and 39 to 56 ms read six at a time, as a browser opens them.

**Commit 2's review fixes, round 1, on Linux**, on 2026-12-11, in a throwaway container of the app's image built from those fixes, on the same machine as commit 2's run, under a 1,200 MiB memory limit: every WebP the probe holds, made and run as commit 2's run made them, 3 runs each, the time the median and the peak the highest. The animated inputs' frames are lossy now, as `animatedWebp()` makes them since D-261211-13, so their canvas is all that grows.

| Input | File | Answer, time, peak |
| --- | --- | --- |
| 48 MP WebP (past WebP's limit) | 87 KB | refused, `image_too_big`, 2 ms, 93 MiB |
| 100 MP WebP of one color with transparency (past WebP's limit, its canvas rewritten) | 58 KB | refused, `unsupported_webp`, 1 ms, 94 MiB |
| 36 MP WebP of one color with transparency (past WebP's limit) | 66 KB | refused, `unsupported_webp`, 1 ms, 94 MiB |
| WebP lossy 32 MP 8,000 × 4,000 | 57 KB | 2,048 × 1,024, phone, 172 ms, 124 MiB |
| WebP lossy with alpha 32 MP, its alpha a lossless bitstream | 58 KB | refused, `unsupported_webp`, 1 ms, 94 MiB |
| WebP lossless with alpha 32 MP | 1.3 KB | refused, `unsupported_webp`, 1 ms, 93 MiB |
| WebP one row past 32 MP 8,000 × 4,001 | 57 KB | refused, `image_too_big`, 2 ms, 94 MiB |
| Animated WebP 3 lossy frames on a 32 MP canvas | 278 B | 2,048 × 1,024, phone, `still`, 318 ms, 375 MiB |
| WebP with alpha 16,383 × 1,953 | 59 KB | refused, `unsupported_webp`, 2 ms, 94 MiB |
| Animated WebP of 95,000 frames 16 × 16 | 7.4 MB | refused, `bad_image`, 30 ms, 103 MiB |
| Animated WebP of 4,093 lossy frames on a 32 MP canvas | 319 KB | 2,048 × 1,024, phone, `still`, 481 ms, 382 MiB |
| SEC-1's lossless WebP 1,024 × 1,024 of 65,536 Huffman groups, simple codes | 295 KB | refused, `unsupported_webp`, 2 ms, 94 MiB |
| SEC-1's lossless WebP of the same groups, long codes | 9.3 MB | refused, `unsupported_webp`, 4 ms, 94 MiB |
| SEC-1's lossy WebP whose `ALPH` holds the same groups | 297 KB | refused, `unsupported_webp`, 2 ms, 94 MiB |
| Animated WebP of two frames of the same groups | 590 KB | refused, `unsupported_webp`, 2 ms, 94 MiB |
| Animated WebP of two 16 × 16 frames, the second lossless | 172 B | refused, `unsupported_webp`, 1 ms, 94 MiB |
| Lossy WebP with raw alpha 9.7 MP 3,240 × 3,000 | 9.7 MB | 2,048 × 1,896, phone, 245 ms, 195 MiB |
| WebP with chunks to 10 MiB | 10.0 MB | refused, `bad_image`, 14 ms, 96 MiB |
| 12 MP WebP with a hostile ICC profile of a 9 MB CLUT | 8.9 MB | 2,048 × 1,536, phone, 260 ms, 229 MiB |

**What it shows.** No WebP the server decodes passes 382 MiB, the animated one of 4,093 lossy frames on a 32 MP canvas, and every WebP that carries a lossless bitstream is refused in 4 ms or less at the child's resting peak. The four files, which took the child to 469, 474, 469 and 969 MiB through the same decoder on macOS, against 110 MiB for a plain lossy WebP, never reach libwebp's decoder, as long as the walk reads the container as libwebp does, which round 2 found it did not (SEC-7). Raw alpha costs a byte a pixel in the file, so the largest an upload of 10 MiB can carry is about 10 MP, and 9.7 MP peaks at 195 MiB. The animated rows on lossy frames peak 19 and 22 MiB above commit 2's lossless frames on the same canvas.

**Commit 2's review fixes, round 2, on Linux**, on 2026-12-11, on the same machine, in a throwaway container of the app's image built from round 2's fix, under a 1,200 MiB memory limit: every WebP the probe holds, 3 runs each, the time the median and the peak the highest.

| Input | File | Answer, time, peak |
| --- | --- | --- |
| Animated WebP whose one frame holds a frame of SEC-1's simple groups, nested straight after its header | 295 KB | refused, `bad_image`, 1 ms, 94 MiB |
| The same nested after an empty `JUNK` chunk | 295 KB | refused, `bad_image`, 1 ms, 94 MiB |
| Animated WebP whose one frame holds a lossy picture and 1,310,458 empty unknown chunks | 10.5 MB | refused, `bad_image`, 8 ms, 97 MiB |

**What it shows.** The nested shapes stop at the walk, where the reviews' probes decoded the first to 1,024 × 1,024 at 469 MiB, and the frame of 1,310,458 unknown chunks stops at the cap, where libwebp kept them to 211 MiB. Every other WebP row answered as in round 1, each peak within 3 MiB of it, the highest 384 MiB for 4,093 lossy frames on a 32 MP canvas.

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
-- No policy and no grant: only the restore and finish-restore write it, and prepareDatabase() reads it as the owner.
alter table restore_pending enable row level security;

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
  execute format('revoke all on assets, asset_uses, image_bytes, image_files_gone, deleted_accounts, restore_pending from %I', app);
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

`docker/squid.conf`'s lists and its public port. Each list is every entry of the IANA special-purpose address registry for its family that is not globally reachable, with multicast, `fec0::/10`, `2002::/16` and `64:ff9b::/96` beside them, and `192.0.0.0/24` and `2001::/23` whole. The IPv6 list still has no `::ffff:0:0/96`, for docker/squid.conf's reason, and `isPublicAddress()` reads the same lists.

```
acl to_private dst 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4
acl to_private6 dst ::1 ::/128 64:ff9b::/96 64:ff9b:1::/48 100::/64 100:0:0:1::/64 2001::/23 2001:db8::/32 2002::/16 3fff::/20 5f00::/16 fc00::/7 fe80::/10 fec0::/10 ff00::/8
# The public port takes a CONNECT to an IPv4 literal alone, four decimal parts of 0 to 255 with no leading zero, so
# squid never resolves a name for it (section 5.5).
acl public_literal dstdom_regex -n ^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$
# all while IMAGE_FETCH is on, since only the app's network reaches this port, and empty when it is off,
# as docker/egress-entrypoint.sh writes it.
acl public_on src "/run/hoard-egress/public-clients"
# before `http_access deny to_private`, so a name sent to the public port is refused before any lookup:
http_access deny public_port !public_literal
http_access deny public_port !public_on
# after `http_access allow strict_port strict_hosts`, before `http_access deny all`:
http_access allow public_port
```

## Appendix C. Screen states and words

Every screen can also meet milestone 3's and 4's words: `campaign_archived`, `page_in_trash`, `read_only` and `storage_full` keep theirs.

| Screen | Primary action | States, with their words |
| --- | --- | --- |
| The bar and `/` | None | **Image**, its tooltip "Image". The `/` row "Image". Offline, off, with "You can add images once you're back online." |
| Add an image | **Choose a picture** | "Add an image". "JPEG, PNG, WebP or GIF, up to 10 MB." "Or paste its address", placeholder "https://…", **Add**, not shown while fetch by address is off. **Cancel**. Before sending: "That file isn't an image.", "SVG images aren't supported. Use a JPEG, PNG, WebP or GIF image.", "Paste a whole address that starts with https://", "That address is too long.", "A page holds up to 100 images." |
| The adding state | **Cancel** | "Uploading…", "Fetching the image…". An answer that would take the page past 100 images: "A page holds up to 100 images." |
| An image, for a writer | None | Selected: **Description**, **Remove image**. No description yet: **Add a description**. After an animated one: "An animated image keeps its first frame." |
| The description | **Save** | "Describe this image for someone who can't see it", placeholder "A rusted key on a velvet cushion", "280 of 300" from 250, **Cancel** |
| An image that cannot load | None | Its description, or "Image", in a box with "This image isn't available." |
| A held save | **Remove image** | "An image here isn't available to this page, so your changes aren't saved. Remove the image to save them." The same at a waiting copy's opening |
| Paste and drop | None | "Only the first 10 images were added.", "Some pasted images couldn't be added. Upload them instead.", "You're offline, so the image wasn't added." |

The refusals' words, in the editor's status line:

| Code | Words |
| --- | --- |
| `unsupported_type` | "That file type isn't supported. Use a JPEG, PNG, WebP or GIF image." |
| `too_large` | "That image is over 10 MB. Try a smaller one." |
| `image_too_big` | "That image is too big to use. Make it smaller, then try again." |
| `unsupported_avif` | Uploaded: "That image is AVIF or HEIC, which the server can't read. Save it as a JPEG or PNG, then try again." Fetched: "That address gives an AVIF or HEIC image, which the server can't read. Download it, then upload it from your device." |
| `unsupported_webp` | Uploaded: "That WebP image is lossless or transparent, which the server can't read. Save it as a JPEG or PNG, then try again." Fetched: "That address gives a lossless or transparent WebP image, which the server can't read. Download it, then upload it from your device." |
| `bad_image` | "That file couldn't be read as an image." |
| `image_space`, DM pages | "Images on DM pages here use all of their 336 MB. Remove images you don't need: their space comes back 2 days after they leave every page." |
| `image_space`, own pages | "Your images in this campaign use all of your 2 MB. Remove images you don't need: their space comes back 2 days after they leave every page." |
| `rate_limited` | "That's a lot of images in an hour. Wait a little, then try again." |
| `busy` | "The server is busy. Trying again…", then after a minute "The server is busy. Try again in a minute." |
| `too_slow` | "The upload was too slow and stopped. Try again on a better connection." |
| `upload_aborted`, no answer | "The upload was interrupted. Try again." |
| `bad_url` | "That address can't be used. Paste a public https:// address of an image." |
| `fetch_failed` | "That address didn't give an image the server could fetch. Download the image and upload it instead." |
| `fetch_off` | "Adding images by address is turned off on this server. Download the image and upload it instead." |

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
| `unsupported_type` | 415 | A type other than `image/*`, SVG by type, or first bytes that are none of the four types and no AVIF or HEIC |
| `too_large` | 413 | A body or a fetched image past 10 MiB, by its header or as it streams |
| `too_slow` | 408 | A body past 60 seconds, or under 32 KiB a second after 10 |
| `upload_aborted` | 400 | A body that ended before its length, or a request whose client went away before its body's turn |
| `image_too_big` | 422 | Pixels past the encoding's limit, or a PNG or GIF past 10,240 px on its longer side, from the header |
| `unsupported_avif` | 422 | An AVIF or a HEIC file, by the major or a compatible brand of its first `ftyp` box, which the server does not decode (D-261208-139) |
| `unsupported_webp` | 422 | A WebP that carries a lossless bitstream, a `VP8L` chunk or an `ALPH` chunk whose compression is not 0, at the top level or among any `ANMF` frame's chunks, which the server does not decode (D-261211-13), or an `ANMF` frame with chunks of unknown kinds after its bitstream (D-261211-21) |
| `bad_image` | 422 | A damaged file, a PNG whose chunks fail the walk, a WebP frame breaking the container's rules, a frame nested in another among them, or an animated WebP whose pages differ from its frames (SEC-7, B2-OPUS-4), a JPEG whose channels are not 1, 3 or 4, a structure repeated past its cap (D-261208-145), or one whose decode ended the decoder |
| `image_space` | 409 | The budget full for a new image, at step 6 or at the commit, never for a reuse, with `max` and `cap` (`dms` or `player`) |
| `busy` | 503 | No slot, the queue full, or a decode past 30 seconds, with `Retry-After`, D-261208-111's choice for load. A deadlock or serialization failure in step 9's or a save's transaction keeps milestone 3's `429 busy`, as every write's transaction does |
| `rate_limited` | 429 | `limit: "images:new"` or `"images:fetch"`, and the image route's 3,000 a minute |
| `bad_url` | 400 | An address that fails the URL's own check |
| `fetch_failed` | 422 | Every fetch that failed after that check |
| `fetch_off` | 403 | A fetch while `IMAGE_FETCH` is off (D-261208-142) |
| `image_refused` | 400 | A save whose body holds an image its page cannot use, with `ids` |
| `not_found` | 404 | Every refusal of the image route |

The image route's `preview` query meets milestone 4's `403 dm_only`, `409 not_a_player` and, on any other API route, `400 previewing`, while built pages and static files take it as any other query (D-261211-16). On the image route, `x-hoard-preview`, and a `preview` query that is repeated, empty or not one string, answer `400 previewing` before `withViewer()`.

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
| `image trash emptied early`, warn | `days`, under the disk floor (D-261208-141) |
| `image file missing`, warn | `campaignId`, `imageId` |

## Appendix F. Departures from RaccoonVTT

| Area | RaccoonVTT | Hoard | Why |
| --- | --- | --- | --- |
| Files | Named by content, kind and pipeline, shared by every room that uploads the same bytes, with a lock per file and a check of every room's rows before a delete | One set per row, named by its random ID under its campaign's folder | D-261208-103 |
| Reuse | The same bytes as the same kind in one room, adding the uploader to the row | The same bytes in one budget of one campaign | D-261208-104 |
| Types | JPEG, PNG and APNG, WebP, GIF and AVIF, an AVIF decoded by libheif, and every WebP libwebp reads | The same four without AVIF, `HeifFile` blocked, an AVIF redrawn by the editor or refused with words, and no `image/avif` in a fetch's `accept`. A WebP that carries a lossless bitstream, redrawn by the editor or refused with words, a frame breaking the container's rules refused, and the editor's drawing with transparency sent as PNG, never WebP | D-261208-139, D-261211-13 |
| Recognition | `file-type`'s `fileTypeFromFile()`, in the server's process | The first bytes, in the decoder child, and a PNG copied without its other chunks before `metadata()` reads it | D-261208-144, section 5.4 |
| Repeated structures | Not counted | Each a format lets a file repeat counted before decoding and capped at 4,096, scans lower, and a WebP's lossless bitstream, whose Huffman groups no count sees, refused | D-261208-145, D-261211-13 |
| Decoding | In the server's process, sharp's own thread, one job at a time | In a child process, one job at a time, ended at 30 seconds, first to go at the memory limit | D-261208-111 |
| Pixel limits | 100 million for every format | By the encoding the header gives: 100 million for JPEG and PNG, 200 MiB of whole copy for a progressive JPEG or an interlaced PNG, 40 million for GIF, 32 for WebP, at most 10,240 px on the longer side for PNG and GIF, and a JPEG of 1, 3 or 4 channels | D-261208-112, D-261208-136, Appendix A |
| Quota | A room's total, reserved in memory before the body and committed under a per-room mutex, a player refused only once the room is full | A budget per page writer in Postgres, checked at the commit under its row's lock | D-261208-106, D-261208-115 |
| Limits | 30 an hour a session, 60 an address, 120 a room, slots per address with one kept for pinned rooms | 120 an hour an account, 240 for a campaign's DM pages, 30 fetches, slots per account and campaign | D-261208-115 |
| Image reads | 3,000 a minute a session, a key apart from the 600 (`IMAGE_READS_PER_MINUTE`) | The same, `images:read`, kept as RaccoonVTT has it | Section 4 |
| Fetch by address | squid resolves the name and checks its addresses, then connects, and two host firewall rules close the gap between | The app looks the name's `A` records up by DNS over HTTPS through the strict port, checks every address, and squid's public port connects only to that address literal. `IMAGE_FETCH` turns it off | D-261208-118, D-261208-142 |
| The client's redraw | A picture past its size drawn down, JPEG for a JPEG and WebP for the rest, PNG where the browser cannot encode WebP, and the smaller of drawing and original sent | The same, but the drawing's type follows its transparency, JPEG when opaque, a drawing past 10 MiB is drawn smaller, and every AVIF is drawn and sent | D-261208-138, section 5.4 |
| Backups | `docker/backup.sh` as a nightly service with a store, retention and a log | The same steps for the dump and the image files, run once or as a restore, until milestone 10's service runs it nightly, a dump without sessions, email links or rate counts, and a restore that deletes again the accounts deleted since its dump and settles their campaigns by the operator's choice, which RaccoonVTT, with no accounts, does not need | D-261208-127, D-261208-137, D-261208-140 |
| Sizes | Full, mobile and thumb by kind, up to 8,192 px for maps | Full at 2,048 and phone at 1,024 | D-261208-114 |
| Who reads | The room's projection's visible set and a player's own uploads, computed in the app | I in the policies | D-261208-109 |
| Cleanup | A DM deletes from the library, thumbnails and sounds go a day after nothing names them, orphans swept | Every image unused for 48 hours, hourly, a departed owner's at once with their departure, files moved from a queue a committed deletion leaves, orphans weekly | D-261208-122 |
| The route | `PUT /api/rooms/:id/assets?kind=` | `POST .../pages/:pageId/images`, so the page decides the budget | D-261208-104 |
| Search, credits, starter art, video, sound, models | Openverse and SerpApi searches with their credits, a starter catalog, and the other kinds | None: Hoard ships no art and searches no outside service | mvp.md section 22 and the content rules |

## Appendix G. Files copied

| Hoard file | From RaccoonVTT `282963d130ec` | What changes |
| --- | --- | --- |
| `server/images/intake.ts` | `server/assets/upload.ts` | `receiveToFile()`, `tempFile()` and `UPLOAD_RATE` as they are, with Hoard's error |
| `server/images/fetch.ts` | `server/assets/fetchPublic.ts` | The user agent, `accept` without `image/avif`, no `sniffImage()` call at the end of `fetchPublicImage()`, since the child recognizes the file, no `allowedHost`, since Hoard has no search thumbnails, and each hop looked up by DNS over HTTPS through the strict port and sent to its checked address with the name for TLS |
| `server/egress.ts`, grown | `server/assets/egress.ts` | `createEgress()` with both dispatchers and `untilAborted()`, without the desktop app's case, and `isPublicAddress()` reading the IANA lists of Appendix B |
| `server/images/queue.ts` | `server/assets/process.ts` | `ProcessingQueue` as it is |
| `server/images/decoder.ts` | `server/assets/process.ts` | `configureSharp()`, the loader list without `HeifFile` and `processImage()`'s steps, run in the child, with recognition by first bytes in place of `sniffImage()`, the PNG copy, the header read first, the encoding limits, `timeout()` and two sizes |
| `server/images/slots.ts` | `server/assets/slots.ts` | `IntakeSlots` per account and campaign, with no pinned rooms or room imports, and `Semaphore` as it is |
| `server/images/limits.ts` | `server/assets/limits.ts` | `WindowLimiter` as it is, with Hoard's keys |
| `server/images/errors.ts` | `server/assets/errors.ts` | `AssetError` as `ImageError`, with Hoard's codes |
| `server/images/serve.ts` | `server/assets/serve.ts` | `ASSET_HEADERS` and `sendVariant()`, its path from a `ReadableImage` |
| `server/images/trash.ts` | `server/assets/store.ts` | `trashDay()`, `trashPath()` and `purgeTrash()`, for paths by row, with moves that merge and repeat safely |
| `docker/backup-images.sh` | `docker/backup.sh` | The lock, the list from the dump, the copy from the live folder or the trash, the completion record and the restore, for Hoard's paths, run once or as a restore, without the nightly loop, retention or the log, with the dump leaving out sessions, email links and rate counts, the deleted-accounts list, and the restore as a `restore` service of its own run as the app's user. `finish-restore` is new in Hoard |
| `client/lib/imageUpload.ts` | `client/features/images/upload.ts`, `sizing.ts`, `orientation.ts` | `checkImageFile()`, `prepareImageUpload()` at 2,048 px, drawing every AVIF and sending the drawing, `checkImageUrl()`, `fitWithin()`, `outputType()` by the drawing's transparency and drawing again smaller past 10 MiB, `smaller()` and `honorsImageOrientation()` |
| `client/lib/imageWords.ts` | `client/features/images/errors.ts` | Hoard's words, Appendix C |

## Appendix H. The assurance case's requirements

| Requirement | Where it is met |
| --- | --- |
| What you can expect 1: an image outside a viewer's audience, and anything that points at it, never leaves the server | I (section 2), the image route and the page's `images` through `project.ts` (5.3, 5.11), the twins and canaries (12). Secrets' images: 4c. Exports: milestone 10 |
| What you can expect 6: quotas per account and campaign, size limits on every upload | Budgets, hourly limits, slots, the queue and the body's limits (section 7) |
| What you can expect 7: a proxy that refuses every private address for images fetched by URL | Section 5.5: the app's checked lookup and squid's public port for checked address literals alone, with the IANA lists of Appendix B |
| What you can expect 8: images checked by contents, a short list of loaders, re-encoded and stripped of metadata | Section 5.4: four loaders, recognition by first bytes in the decoder child, and a PNG copied without its other chunks |
| What you can expect 9: CSP and the browser's protections | The image's own headers (5.3), the CSP unchanged, no image loaded from another host, pasted HTML parsed where nothing loads (5.6) |
| Threat model: a hostile file as an upload, an image URL or pasted HTML | Sections 5.4 to 5.6 |
| Attacks: server-side request forgery, path tricks in file names, decompression bombs | Section 5.5, files named by the server's IDs and every path part checked in one module (1, 5.11), per-encoding limits, the longest side and the counts of repeated structures before decoding, no WebP lossless bitstream decoded, each WebP frame held to the container's rules, and the PNG copy without compressed text (5.4, D-261208-145, D-261211-13, Appendix A) |
| Trust boundary: the app to the internet, every response hostile | Section 5.5 |
| Hashing: the queue keeps sign-ins from starving the pool sharp shares | sharp runs in the decoder child, with a pool of its own (5.4) |
| Authorization: an asset in a document belongs to the campaign and is readable by the caller | `planImages()`, `uses_make` and `image_refused` (5.7) |
| Rich text: a pasted image refused until images come, then an asset ID, fetched and re-encoded, never hotlinked | Sections 1, 5.5 and 5.6 |
| Projection: images served only to a viewer who reads a page or block that uses them, or who writes their budget, under random IDs, and a reuse revealing nothing | Sections 2, 5.3, 5.11 and the Reuse paragraph of section 1. The budget writers' clause is the stated exception to rule 5 in the Scope |
| Projection: View as | The image route's `preview` (5.3, D-261208-117) |
| Projection: errors, limits and timing | Section 5.11's same answers |
| Projection: copies kept on a device | Section 5.8 |
| Share links: images served through the link, only those its view uses | Later, with share links (Appendix I) |
| Outbound requests: the public port's rules | Section 5.5, which pins each fetch to the address the app checked, the host rule for the egress bridge as a required step, and `IMAGE_FETCH` to close the port |
| Browser protections: every `/api/` answer `no-store` | The image's bytes, cached privately for a year, are the one exception, with its residual stated and narrowed (5.1, 5.3, D-261208-133) |
| Rate limits: every expensive action limited per address, account or campaign | Uploads per account and per campaign's DM pages, image reads per session (section 7) |
| Uploads and quotas: RaccoonVTT's pipeline, at most 100 million input pixels, `failOn: 'warning'`, oriented, WebP without metadata, a name no user sends, a fixed type with `nosniff` | Sections 1, 5.3 and 5.4, with the encoding limits of D-261208-112 and no AVIF decoded (D-261208-139) |
| Uploads and quotas: PDF handouts drawn by the browser | v1 (Appendix I) |
| Uploads and quotas: intake slots, a bounded queue, trickling bodies aborted | Sections 5.2 and 7, and the slots' shared load named in 5.11 |
| Uploads and quotas: quotas per account and campaign, 1 GiB per campaign, uploads limited per session, address and campaign | Sections 3 and 7: budgets by page writer that fill the 1 GiB, and limits per account and per campaign's DM pages in place of per address (D-261208-115) |
| Uploads and quotas: uploads stop under 2 GiB free | Section 5.2, step 3, on `IMAGE_DIR`'s disk, with the trash emptied early under it (5.10, D-261208-141) |
| Uploads and quotas: every collection has a bound | Images by their budgets and 5 KiB each, uses by 128 bytes each of page text, a body's 100 (section 7) |
| Imports re-processed as untrusted uploads | Milestone 10 (Appendix I) |
| OWASP A10, CWE-918 | Section 5.5 |
| OWASP CWE-434 | Sections 1, 5.2 and 5.4 |
| OWASP CWE-400 | Sections 5.4 and 7 |
| The operator: quotas set for the server's disk | Section 3 and docs/operations.md |
| Backups: a service on the database's network only, with a read-only root and no capabilities, that never receives the app's key, copies that leave the server encrypted, and deletions recorded by account ID that a restore deletes again | Section 5.10 and commit 6: `docker/backup-images.sh` under the `backup` service, encryption with `gpg` in docs/operations.md, `deleted_accounts`, the `restore` service and `finish-restore` (D-261208-137, D-261208-140). The nightly loop, 7 daily and 4 weekly backups and the 2 GiB floor: milestone 10 |
| Demo mode: large uploads and outbound fetches off | v1, with demo mode (D-261208-130), which sets `IMAGE_FETCH` off (D-261208-142) |
| API tokens: a creature's portrait for RaccoonVTT | Later (Appendix I) |

## Appendix I. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Secrets (milestone 4c) | `asset_uses` gains `source_secret`, its key becomes `(page_id, source_secret, asset_id)` with nulls not distinct, and `uses_read` adds the secret's audience, as `page_links` does. The split writes uses per source, the body and each secret, `checkBody()`'s 100 images count across the whole DM document, and the projection, twin and canary tests grow to images inside secrets. **Duplicate** copies a secret's uses with it |
| Co-editing (milestone 5) | Image nodes travel in the Yjs documents as any node. The uses sync runs on each snapshot the server stores, so I follows the stored body. Uploads stay HTTP and the adding state stays a decoration, so no update carries an image without its ID. Yjs's offline store keeps IDs, never bytes |
| Players (milestone 6) | A Player's pages gain audiences, and their images follow through the uses under R with no change. A Player who writes a party page adds images counted against their own budget, so `uses_make` admits, on party pages alone, the writer's own images, decided there. `IMAGE_BYTES_PER_PLAYER` is revisited with notes and the Journal, as `PAGE_BYTES_PER_PLAYER` is (D-261208-132). `assets_make`'s `hoard_owns_only_me()` clause is revisited with the other `author` reads (OPUS-15) |
| Sessions (milestone 7) | An image in a log entry is a use of that entry, read under its audience |
| Maps (milestone 7b) | Map pages with a map's own sizes up to 8,192 px, pan and zoom, a pipeline number and limits of their own, and pins on maps |
| Search (milestone 8) | A description is indexed with its page's text under the page's audiences, and never matches for a viewer who cannot read the page |
| Stat blocks (milestone 9) | A creature's stat block names its page's cover ([m4b-covers.md](m4b-covers.md)) as its portrait, which RaccoonVTT's `defaultImage` reads when v1's **Send to RaccoonVTT** sends the block |
| Export, import and backups (milestone 10) | A member's export holds each image their projection reads, as its full file under `images/<id>.webp`, with Markdown's `![description](images/<id>.webp)`. An import runs every image through the upload pipeline into the importer's budget, counting entries and bytes as it reads. The backup service runs `docker/backup-images.sh` nightly, with RaccoonVTT's retention and log, and the self-hosting guide shows the volume, the first host rule on `br-hoard-egress` that commit 4 made a required step, and RaccoonVTT's second rule as a recommended extra, since section 5.5 already pins each fetch's address |
| v1 | Handouts from PDFs, drawn by the browser and uploaded as images. An image as its own secret, which 4c's secret blocks already hold. A library of a campaign's images. Moving images. Share links serving the images their view uses. Demo mode capping uploads and turning fetches off through `IMAGE_FETCH`. **Send to RaccoonVTT** with a portrait |
| The admin page (later) | A campaign's storage counts its image budgets beside its page text |
| Core (after milestone 10) | The URL check and fetch, the body intake, the slots, the queue, the window limiter, the guarded and checked lookups and the encoding limits move into a core tag reviewed with RaccoonVTT |

## Appendix J. The backup and the restore

`docker/backup-images.sh` follows RaccoonVTT's `docker/backup.sh` at `282963d130ec`, run once or as a restore, without the nightly loop, retention or the log, which milestone 10's service adds (D-261208-127, D-261208-137, D-261208-140). Each run takes one lock on the backups volume first.

**The backup**, the `backup` service under a compose profile, from the postgres service's pinned image, as root with no capabilities, so it writes only the backups volume it owns, on the database's network alone, with a read-only root, the image volume mounted read-only and no `SECRET_KEY` in its environment:

1. It dumps the database with `pg_dump`, leaving out the table `restore_pending`, as RaccoonVTT's leaves out `backup_runs`, and the data of `auth_sessions`, `email_tokens` and `rate_events`, and reads the dump back before it counts.
2. It lists the files the dump's image rows name, and copies each from its place or, when it was deleted since the dump, from the trash. A file found in neither leaves the backup not good.
3. It writes the deleted accounts' IDs, from `deleted_accounts`, the image volume's `deleted-accounts` file and the previous backup's list, to a `.part` file, and renames it.
4. It writes the completion record last, only when every step passed.

**The restore**, the `restore` service under the same profile, from the same image, as the app's user, so every file and folder it puts back is the app's, with the image volume writable, the database's network alone and no `SECRET_KEY`, run while the `hoard` service is stopped:

1. It refuses a backup without its completion record, a file list or a deleted-accounts list it cannot read, and a backup missing any listed file.
2. It reads the deleted IDs from the newest list on the backups volume, whichever backup is chosen, since the lists only grow, the image volume's file and, when it answers, the current database's `deleted_accounts`.
3. Before it touches the database it writes `restore-pending` on the image volume, then, in a statement committed on its own, creates `restore_pending` if a lost database lacks it and inserts the mark. `prepareDatabase()` reads the table on the owner's connection at each start and the file beside it, refusing to start while either is there, so a restore stopped at any later point never serves.
4. It restores the dump with RaccoonVTT's `pg_restore --clean --single-transaction`, which never drops the mark, since the dump leaves that table out, and writes every ID back into `deleted_accounts`.
5. It puts each listed file where its row expects it, never in the trash and never over a file already there, and ends by naming the admin command and how to run it.

**`finish-restore`**, the admin command, in the app's own image. Since `restore_pending` keeps the server from starting, it runs in a container of its own, with a terminal, after `hoard` is stopped so its restart policy does not loop: `docker compose -f docker-compose.server.yml stop hoard`, then `docker compose -f docker-compose.server.yml run --rm hoard node server/admin.ts finish-restore`. It does nothing unless `restore_pending` holds a row or the file exists. It applies `db/schema.sql` first, as a start does, so it runs on the current schema, then runs its steps in one transaction, so a run that stops changes nothing:

1. It deletes every session and every unspent email link, which an older dump may still hold, and revokes every campaign invite and sign-up invite.
2. It finds each campaign whose only DMs are recorded accounts, which came back because its deletion or its hand-over came after the dump. One with no other member is deleted without asking. For each with other members it prints the campaign's ID and name, and each member's display name, account ID and role, the names through `printable()`, and takes the operator's choice: delete it, or name the member to hand it to, through the role change the app's hand-over makes. A hand-over that changes no row, to an account that is no member or is recorded as deleted, refuses the run with words. Without a terminal it prints them, rolls back and stops without reporting done, and the operator runs it again with `--delete <campaign>` or `--hand <campaign>=<account>` for each.
3. It deletes again each recorded account still present: its email links by address, and the account through its cascade, whose triggers queue its images' files.
4. It deletes the row of `restore_pending`, and once the transaction commits it removes the file, says the restore is done, and the server may start.

It never makes anyone a DM unasked, since a DM reads every DM page. The SQL, run as the owner:

```sql
-- The restore service, step 3, committed on its own after the file is written and before the dump is restored.
create table if not exists restore_pending (
  one boolean primary key default true check (one),
  started_at timestamptz not null default now()
);
insert into restore_pending default values on conflict do nothing;
-- Step 4, once the dump is back.
insert into deleted_accounts (id) select unnest(:'ids'::uuid[]) on conflict (id) do nothing;

-- finish-restore does nothing unless this answers true or the file exists.
select exists (select 1 from restore_pending) as pending;
-- Step 1.
delete from auth_sessions;
delete from email_tokens where used_at is null;
update campaign_invites set revoked_at = now() where revoked_at is null;
update signup_invites set revoked_at = now() where revoked_at is null;
-- Step 2: the campaigns whose only DMs are recorded accounts, and how many other members each has.
select c.id, c.name,
       (select count(*) from campaign_members o
         where o.campaign_id = c.id and not exists (select 1 from deleted_accounts d where d.id = o.account_id)) as others
  from campaigns c
 where exists (select 1 from campaign_members m join deleted_accounts d on d.id = m.account_id
                where m.campaign_id = c.id and m.role = 'dm')
   and not exists (select 1 from campaign_members m
                    where m.campaign_id = c.id and m.role = 'dm'
                      and not exists (select 1 from deleted_accounts d where d.id = m.account_id));
-- With no other member, or by the operator's choice, the campaign goes. Or the operator hands it to a member.
delete from campaigns where id = $1 returning id, name;
update campaign_members set role = 'dm'
 where campaign_id = $1 and account_id = $2
   and not exists (select 1 from deleted_accounts d where d.id = campaign_members.account_id)
returning account_id;
-- Step 3.
delete from email_tokens t using users u, deleted_accounts d where u.id = d.id and t.email = u.email;
delete from users u using deleted_accounts d where u.id = d.id;
-- Step 4.
delete from restore_pending;
```

**What docs/operations.md says of a restore.** It gives the restore's commands, `finish-restore`'s run form and the step that stops `hoard` first. Members, roles, audiences, pages, passwords and email addresses return to the dump's moment. Everyone signs in again, and anyone who changed a password or an email address since the backup changes it again. Every invite is revoked, so DMs make new ones. The operator asks each campaign's DMs to check members and shared pages before play. A campaign the restore deleted is still in the backup. One residual stays: an account deleted after the newest backup comes back when the database and the image volume are both lost, since both records went with them.
