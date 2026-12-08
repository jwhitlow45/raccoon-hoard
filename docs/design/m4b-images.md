# Milestone 4b: images

Status: draft for its design review, 2026-12-07. It builds on milestone 4 (the bookmark `m4-audiences-2` at `007312d6`), whose per-viewer projection, viewer functions, **Preview as**, **Duplicate**, twin tests and route catalog it extends, and on milestone 3's pages, editor, saves and device copies. The owner decisions it relies on, D-261208-101 to D-261208-131, are in section 15. The image pipeline's time and memory were probed on 2026-12-07 ([Appendix A](#appendix-a-measured-numbers)), and the probe changed the plan: one image of 1,794 bytes took a decoder past 2 GiB.

[build-plan.md](build-plan.md) gives the milestone as "Upload, paste and fetch by address through the egress proxy, re-encoding, storage, quotas, and serving each image only to readers of a page that uses it, and from milestone 4c of a secret that uses it". The features come from [mvp.md](mvp.md) sections 4 ("Images come from an upload, a paste, or an image's address, which the server fetches and re-encodes. Each image takes alt text, and shows only to readers of a page or block that uses it."), 19 and 21, and from [exploration.md section 4](exploration.md#4-the-visibility-model)'s rule 5, "Images follow their page". The rules that bind them are the [assurance case](../assurance-case.md)'s What you can expect items 1 and 6 to 9, its threat model's hostile file, its trust boundary from the app to the internet, its sections Authorization on every row, The projection and its side channels (Images), Rich text and links, Browser protections, Outbound requests and Uploads and quotas, its OWASP rows for server-side request forgery (CWE-918), unrestricted upload (CWE-434) and resource exhaustion (CWE-400), and [development.md](../development.md)'s property tests for the projection and the editor schema. [Appendix H](#appendix-h-the-assurance-cases-requirements) maps every requirement that names images, uploads, hostile files, the public-image port, quotas or serving to the part of this note that builds it, or the milestone that does. Milestones 3 and 4 hold unless this note says otherwise, and their Appendix H rows for images ([m3-pages.md](m3-pages.md#appendix-h-hooks-for-later-milestones), [m4-audiences.md](m4-audiences.md#appendix-h-hooks-for-later-milestones)) are each met here. RaccoonVTT at `282963d130ec` is the model for the pipeline (`server/assets/`, `server/http/assets.ts`, `client/features/images/`), [Appendix G](#appendix-g-files-copied) lists what is copied and [Appendix F](#appendix-f-departures-from-raccoonvtt) where Hoard departs.

## Scope

- **In:** an image block in the editor with a description (alt text), added by **Image** in the formatting bar or `/`, from a file, a paste of an image or of HTML that holds one, a drop, or an image's address, which the server fetches through the egress proxy's public-image port. The server recognizes each image by its bytes, refuses SVG and every type but five, decodes it in a child process under limits measured for each format, keeps its first frame, and stores two WebP sizes without metadata, a full one and a phone one. Images belong to a budget by who writes the page they are added for, the DMs' or a member's own only-me pages, each budget with its own byte limit, and the same bytes added twice in one budget make one image. Uses are rows the server writes from each saved body, read under the page's policies, so an image serves only to someone who writes its budget or reads a page that uses it, through `project.ts`, with the same `404` for every other request, a previewed one included. **Duplicate** copies a page's uses. Upload limits, intake slots, a bounded queue, the free-disk stop, the hourly cleanup that deletes images no page has used for 48 hours, the image trash that keeps deleted files 48 hours more for backups, and the projection's twin, canary and property tests grown to images.
- **Out**, each with its hook in [section 11](#11-hooks-for-later-milestones): an image inside a secret (milestone 4c adds a secret as a use), images in co-edited documents (milestone 5), a Player's images on pages other members read, party pages players write, and players' budgets revisited with notes and the Journal (milestone 6), images in session logs (milestone 7), alt text in search (milestone 8), a creature's portrait (milestone 9), images in exports and imports, the backup service that copies them, and the self-hosting guide (milestone 10), and in v1 Map pages with pan and zoom, handouts drawn from PDFs, an image as its own secret, pins, a campaign's image library, animated images, share links' images and demo mode's switches.
- **Fixed by J** (mvp.md sections 4, 10, 19, 21 to 23, exploration.md sections 4, 7 and 12, the assurance case and the owner's words in [exploration.md](exploration.md#what-was-asked)): "The same baseline rules regarding content should be followed as raccooon vtt. No ai art is a big one." No image generation of any kind, and every image the project ships is openly licensed and credited. Images come from an upload, a paste or an image's address, which the server fetches and re-encodes, never links. Each takes alt text and shows only to readers of a page or block that uses it, and a hidden page's images do not exist for a player. Uploaded images are recognized by their bytes, decoded only by a short list of loaders, re-encoded to WebP without metadata, and SVG is refused. The egress proxy is the app's only way out, its public-image port refuses private addresses, and a fetch is `https:` on port 443 with no userinfo, a URL of at most 2 KB, at most 3 redirects, 10 seconds and 10 MiB. Uploads take a few server-wide intake slots and a bounded queue, and stop when the disk has under 2 GiB free. Images come in phone sizes, and the phone is the main device. 1 GiB of storage per campaign by default. A refusal never depends on what its asker cannot read (D-261202-29). The server filters and the device never hides, and property tests check that no projection carries an image outside the viewer's audience.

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
```

**Budgets (D-261208-104, D-261208-105).** An image belongs to the budget of the page it is added for, as a page's text does (D-261206-8): `owner_id` null for a DM's page, whatever its audience, so the DMs' budget, and the owner's account for an only-me page, so that member's own. A DM adds images to DM pages, a Player and a promoted DM to their own only-me pages, and a Viewer adds none. Every DM reads every image of the DMs' budget, and a member every image of their own, so a refusal by a budget, its hourly limit or its reuse depends only on images its asker reads.

**Reuse (D-261208-104).** `sha256` is the digest of the bytes the server received. The same bytes added again in the same budget of the same campaign, by any of its writers, answer the stored image, whose 48 hours restart (section 5.10), and add nothing, so a retry after a lost answer makes no second image. Reuse never crosses budgets or campaigns: a Player's upload of a picture a DM page holds makes the Player's own image, so no upload's answer, time or refusal says what another budget holds.

**Files (D-261208-103).** Each image row has its own files, named by its random ID, never by its hash or a name the client sent, on the image volume (`IMAGE_DIR`): `campaigns/<campaign id>/<first two characters of the image ID>/<image ID>-full-v<pipeline>.webp`, and `-phone-` beside it when the row says so. `tmp/` holds uploads and the decoder's output while they are made, and is emptied at each start. `trash/<UTC day>/` holds deleted files, under the same path below the day, for 48 hours after their day ends, so a backup that copies the files a database dump names still finds them (section 5.10). Every part of a path is checked before it is joined: the IDs as lower-case UUIDs, the size as `full` or `phone`, the pipeline as a whole number. No two rows share a file, so placing, serving and deleting a file need no lock across rows.

**Counted bytes (D-261208-107).** An image counts each of its files rounded up to the next 4 KiB, the disk's block, and 1 KiB for its row and indexes, so a flood of tiny images still meets its budget. The probe's 12 MP photo counts 685,056 bytes, about 670 KiB ([Appendix A](#appendix-a-measured-numbers)). A use counts 128 bytes for its row and index entries in its page's `text_bytes`, against the page's own text budget, as a link row counts its 256: `hoard_page_bytes()` adds them, and the save's growth check and free-disk check count them with the rest, so uses are bounded with page text.

**Uses (D-261208-108).** A use is a row per image a page's body holds, written by the server from the stored body at each save, never from the client's word, read under its page's policies. An image node holds the image's ID and its alt text, with no handle: the ID names a picture every reader of the page receives anyway, so a handle per page would hide nothing and would make the browser fetch one picture once per page. `uses` and `unused_since` are kept by a trigger on `asset_uses`, which counts under the image's row lock, so two saves that drop the last two uses of one image at once leave it counted unused. Milestone 4c adds `source_secret` to the uses and its secret's audience to their read policy, as it does to links.

**The image node.** `shared/editor/extensions.ts` gains `image`, a block node in the block group, so it may stand wherever a paragraph may, in a list item, a quote or a table cell, an atom with no content, draggable, with two attributes: `asset`, a UUID version 4 in lower case, required, and `alt`, 0 to 300 code points on one line with no control or format character, `""` by default (D-261208-123, D-261208-124). m3's Appendix C gains its row, the schema test pins it, and `checkBody()` counts at most 100 image nodes a body beside its other bounds. Bodies stored before this milestone hold no image, so nothing is rewritten.

## 2. Row-level security

Each table follows m2-campaigns.md section 2's template and milestone 4's viewer functions ([Appendix B](#appendix-b-the-schemas-security-sql)).

| Table | Read | Insert | Update | Delete |
| --- | --- | --- | --- | --- |
| `assets` | I, below | a writer of its budget, `created_by` the actor: a DM for the DMs', or the actor's own while they own an only-me page there (`hoard_owns_only_me()`) | none: the use trigger and `hoard_keep_image()` | none: the sweep and the cascades of a campaign's or an account's deletion |
| `asset_uses` | its page's R | its page's W, of an image whose `owner_id` is not distinct from the page's | none | its page's W |
| `image_bytes` | a writer of that budget, as `page_bytes` | none | none | none: only its trigger and the sweep write it |

**I, who reads an image (D-261208-109):** `campaign_id = (select hoard_campaign_id()) and ((owner_id is null and (select hoard_viewer_role()) = 'dm') or (owner_id = (select hoard_account_id()) and (select hoard_preview()) = '' and (select hoard_role(hoard_campaign_id())) is not null) or exists (select 1 from asset_uses u where u.campaign_id = assets.campaign_id and u.asset_id = assets.id))`. The first two clauses are its budget's writers, as O reads them, so the uploader sees a new image before any save uses it and an undo's image comes back. The third reads `asset_uses` under its own policy, its page's R, so a use on a page the viewer cannot read, in the trash for a reader, of a departed owner or hidden again, counts for nothing. Every clause reads the viewer functions or the preview as R does, so **Preview as** reads images as the previewed Player or the party.

**Uses stay in their budget (D-261208-110).** `uses_make` joins the image under I and requires its `owner_id` to be the page's, so the database refuses an image of another budget in a body whatever the route checked. A DM page never uses a member's own image, and an only-me page never a DM's, so an image is counted where its writers read it whole and kept alive only by pages they write.

**Definers.** `hoard_image_bytes_moved()` adds and subtracts an image's counted bytes in its budget's `image_bytes` row after each insert and delete on `assets`, only while the campaign and the owner exist, as `hoard_page_bytes_moved()` does. `hoard_image_use_counted()`, after each insert and delete on `asset_uses`, updates its image's `uses`, and `unused_since` to null at the first use or to now when the last goes. `hoard_keep_image(id)` sets an unused image's `unused_since` to now for a writer of its budget in an open campaign, which a reuse calls (section 5.2). `hoard_sweep_images(c)` deletes, with no scope and under the campaign's lock taken exclusively, at most 1,000 images of the campaign unused for 48 hours, and the `image_bytes` rows of departed owners left at 0, and answers the deleted IDs. `hoard_image_rows(c, ids)` and `hoard_campaign_rows(ids)` answer which of a folder's IDs still have rows, for the orphan sweep, and `hoard_owned_images(account)` the images an account's deletion takes, under `hoard_named_campaigns()`'s guard. `hoard_purge_due()` adds the campaigns with an image unused for 48 hours, and `hoard_named_campaigns()` the campaigns whose images name the account as owner or maker. Each trigger function refuses any table but its own and takes no grant, as milestone 4's do. The catalog, no-scope and policy-text tests take every new table and function.

## 3. Settings

| Setting | Default | Bounds | What it does |
| --- | --- | --- | --- |
| `IMAGE_DIR` | `/data/images` in the image, `data/images` under the app's folder in development, which `.gitignore` gains | a folder the server can write | Where images live. The server makes `campaigns/`, `tmp/` and `trash/` there and refuses to start when it cannot write it, as `DATABASE_DISK_DIR`'s check stops a start |
| `IMAGE_BYTES_DMS` | 336 MiB (`352321536`) | 1 MiB to 64 GiB | The counted bytes a campaign's DM pages' images hold |
| `IMAGE_BYTES_PER_PLAYER` | 2 MiB (`2097152`) | 1 MiB to 1 GiB | The counted bytes each member's own only-me pages' images hold in one campaign |

So at the defaults a campaign counts at most `PAGE_BYTES_DMS` + `IMAGE_BYTES_DMS` + 2 × `MEMBERS_PER_CAMPAIGN` × (`PAGE_BYTES_PER_PLAYER` + `IMAGE_BYTES_PER_PLAYER`) + 32 MiB of history: 256 + 336 + 100 × 4 + 32 = 1,024 MiB, the 1 GiB (D-261208-106). A campaign whose page text sits past a budget, as milestone 4c's recount can leave one (M4D-ASTRA-18), keeps its image budgets whole, so its total can pass 1 GiB until its pages shrink. `.env.example`, the `hoard` service's environment in `docker-compose.server.yml` and docs/operations.md gain all three. `EGRESS_PUBLIC_PROXY`, which production already requires, comes into use.

## 4. Routes

Under `/api/campaigns/:id/`, with milestone 3's session check, CSRF hook and request limiter. Every refusal is JSON `{error}` with `cache-control: no-store`.

| Route | Who | Body, then answer | Slow limits |
| --- | --- | --- | --- |
| `POST .../pages/:pageId/images` | a writer of the page | the image's bytes as `image/*`, at most 10 MiB, then `200 {image: {id, width, height, phone, still}}` | `images:new`, an intake slot |
| `POST .../pages/:pageId/images/fetch` | a writer of the page | `{url}`, then the same | `images:new`, `images:fetch`, a fetch slot |
| `GET .../images/:imageId/:size` | a member who reads it (I), previewable by its `preview` query | the WebP, `full` or `phone`, or `404 not_found` | |
| `GET .../pages/:pageId` (milestone 3's) | reader | gains `images: [{id, width, height, phone}]`, the facts of the images its body uses | |
| `POST .../pages/:pageId/body` (milestone 3's) | writer | the body may hold image nodes, and an image the page cannot use answers `400 image_refused` with `ids` | |
| `POST .../pages/:pageId/duplicate` (milestone 4's) | writer | the copy gains its source's uses | |

The upload route lives in a scope of its own with every body parser removed but a pass-through for `image/*`, so the handler reads the raw stream itself once it holds a slot and Fastify buffers nothing, as RaccoonVTT's does. `image/svg+xml` is refused with `415 unsupported_type` before a byte is read. Its content type is not one a cross-site form can send without a preflight, and the CSRF hook checks `Sec-Fetch-Site` on it as on every write. The image route reads its preview from the `preview` query rather than `x-hoard-preview`, since an `<img>` sends no header of its own: the global hook takes the query on that route alone, through the same `withViewer()` checks, and refuses it anywhere else with `400 previewing` (D-261208-117). `shared/apiErrors.ts` gains the codes of [Appendix D](#appendix-d-error-codes).

## 5. Flows

### 5.1 Who reads an image

I is the whole rule. A DM reads every image of the DMs' budget, and a member every image of their own, while they are a member. Anyone else reads an image while they read a page that uses it, in milestone 4's terms: a Player and a Viewer through a party page, a chosen Player through a page shared with them, never through a page in the trash, of a departed owner or hidden again. A change of membership, role or audience takes effect at the next request, so **Hide again** stops an image of that page from serving at once unless another page the reader still reads uses it. What a browser already fetched stays in its cache until it is cleared, which sign-out does with `Clear-Site-Data: "cache", "storage"`, and the words of a narrowing already say "anyone who read it may remember it" (D-261208-116).

### 5.2 Adding an image: upload

The route takes these steps, in this order, each refusal before any cost the next would add:

1. The path's IDs as UUIDs, the type `image/*` and not SVG, and a `Content-Length` past 10 MiB refused with `413 too_large`.
2. In one short transaction: `writerRole()`, the campaign's lock in shared mode and the role and archive read again (`lockWriterRole()`), the page read under R with O, so a reader who does not write it meets `403 read_only` and anyone else `404 not_found`, then `409 campaign_archived` and `409 page_in_trash`, and the budget's `image_bytes` row: one already at its limit answers `409 image_space` with `max`. The transaction ends before a byte of the body is read.
3. The free-disk stop on `IMAGE_DIR`'s disk, `507 storage_full` under 2 GiB, read once in 10 seconds through milestone 3's `FreeDisk`.
4. The hourly limit, `429 rate_limited` with `limit: "images:new"`, then an intake slot, `503 busy` with `Retry-After: 2`, then the hour counted, as RaccoonVTT orders them, so a busy server spends no budget.
5. The body streamed to `tmp/intake-<random>`, counted and hashed as it comes (`receiveToFile()`), cut off past 10 MiB, after 60 seconds, or under 32 KiB a second once 10 seconds have passed, and the connection closed on any refusal so Node never drains the rest.
6. Reuse: an image of the same budget with the same digest, read under I, is answered as itself with no decode, through step 9's transaction with `hoard_keep_image()` in place of the insert.
7. Recognition by the first bytes (`file-type`): JPEG, PNG and APNG, WebP, GIF and AVIF, anything else `415 unsupported_type`. A file's name or its sent type decides nothing.
8. The decoder (section 5.4), which answers the full file, the phone file when the image is larger than 1,024 px, their sizes, and whether it had more than one frame.
9. The files renamed from `tmp/` to their places, then one transaction: the campaign's lock shared, the page under W again (a miss reads why through `refusedWrite()`), the archive and the trash again, the row inserted `on conflict (campaign_id, owner_id, sha256) do nothing`, and the budget's row read after the trigger moved the bytes: past its limit, the transaction rolls back with `409 image_space`. A conflict means a twin upload won: its row is kept with `hoard_keep_image()`, this upload's files go, and it answers that row as its own.
10. `200 {image: {id, width, height, phone, still}}`, built the same for a new row and a reused one, and the log line. The slot, the queue's place and every temporary file are given back in `finally`, and files placed for a row that never committed are deleted.

Concurrent uploads near a budget's limit all pass step 2 and meet the row lock at step 9, where the first to commit wins, so a budget is never passed and no reservation is kept in memory (D-261208-115).

### 5.3 Serving

An `<img>` on the app's own pages sends the session cookie, which `SameSite=Strict` keeps off every other site's request, and a request with no session answers milestone 1's `401`. `GET .../images/:imageId/:size` runs `requireMember()` in `withViewer()`, so a preview reads as its viewer, then `projectImage()` in `project.ts`, one row under I. No row, a `size` other than `full` or `phone`, an ID that is no UUID, another campaign's image, a missing file and an image the viewer cannot read each answer the same `404 not_found`, status, headers and body, and nothing about which. `phone` for an image with no phone file serves the full one, which is at most 1,024 px. The file is opened from a path built from that row alone: `imagePath()` takes only the `ReadableImage` `projectImage()` returns, and a source test fails any other server file that builds a path under the image folder or opens one (section 5.11). The answer carries RaccoonVTT's headers: `content-type: image/webp`, `x-content-type-options: nosniff`, `cross-origin-resource-policy: same-origin`, `content-security-policy: default-src 'none'; sandbox`, `content-length`, and `cache-control: private, max-age=31536000, immutable`, since an ID's bytes never change and no shared cache may keep an image that is checked per viewer. A previewed answer is `no-store`, so the next preview asks again as its viewer. HEAD answers the same headers. Requests count against the everyday limiter as every other does.

The page answer carries `images`, the ID, size and phone flag of each image its body uses, read through the uses under R, so the client sets `width`, `height` and `srcset` before the bytes come. The page's `<img>` asks for the phone file on a narrow screen and the full one past it, lazily, and its `alt` is the node's. The CSP's `img-src 'self' blob: data:` already admits it, and no image is ever loaded from another host.

### 5.4 The pipeline

**Where it runs (D-261208-111).** Decoding runs in a child process, `server/images/decoder.ts`, started by `child_process.fork()` at the first image and ended after 5 minutes idle, with an empty environment, so it holds no setting or secret of its own. It takes one job at a time over IPC, a path in `tmp/` and the format the parent recognized, and answers the files it wrote in `tmp/`. On Linux it writes 1000 to its own `oom_score_adj` first, so when the container nears its memory limit the kernel ends the decoder rather than the server. The parent keeps RaccoonVTT's queue in front of it, one job running and at most 8 waiting, live uploads first, and gives each job 30 seconds: past them, or when the child exits, the parent kills it, answers the job and starts a new child for the next. A job past its time answers `503 busy` with `Retry-After: 5`, since the server may be the one that is slow, and a child that ends otherwise answers `422 bad_image` and logs `image decoder ended`. The child is no sandbox against code a decoder flaw might run, since it is the same user in the same container: it contains a crash, a runaway decode's memory and its time, and sharp no longer shares the server's thread pool with argon2.

**What it does.** As RaccoonVTT's `processImage()`: `sharp.block()` every loader and `unblock()` only `VipsForeignLoadJpegFile`, `PngFile`, `WebpFile`, `NsgifFile` and `HeifFile`, so a file read from disk is the only input and no other parser runs, `concurrency(1)` and `cache(false)`. It reads the header first with `metadata()` and holds the image to its format's pixel limit as libvips reads the format, whatever `file-type` said: 100,000,000 for JPEG and PNG, 50,000,000 for GIF, 32,000,000 for WebP and 12,000,000 for AVIF, each past it `422 image_too_big` before a pixel is decoded (D-261208-112). Then `failOn: 'warning'`, so a damaged file is refused rather than half read (`422 bad_image`), `limitInputPixels` at the same limit, `timeout({seconds: 25})`, `autoOrient()`, a resize to fit 2,048 px with no enlargement, and `webp({quality: 82})`, then the phone file from the original to fit 1,024 px when the full one is larger. Only the first frame is read, so an animated image becomes its first frame and the answer says `still: true` (D-261208-113). sharp writes no metadata unless asked, so EXIF with GPS, XMP, ICC profiles, comments and any bytes after the image are gone, and the output holds only decoded pixels, which also undoes a polyglot.

**Why those limits.** The probe measured each format's memory in a fresh process: JPEG shrinks as it loads, so 12 and 48 MP photos both stayed under 50 MiB over the start, PNG reads in strips at about 1.5 bytes a pixel, GIF holds a whole frame at about 5, WebP at 6 to 8 and AVIF at 21 to 23. At one limit of 100 million, a 1,794-byte AVIF took the process to 2,171 MiB, a 182 KB WebP to 660 MiB and a 68 KB GIF to 558 MiB. At the limits above the decoder's measured peak stays under about 350 MiB for any image that passes, and the `hoard` container's memory limit rises from 768 MiB to 1,024 MiB to hold it beside the server (D-261208-126). A phone's photo passes as it is: 48 MP JPEG took 370 ms and 112 MiB.

**What the client does first.** As RaccoonVTT's `prepareImageUpload()`, a picked or pasted picture larger than 2,048 px is drawn down to it in the browser, upright, and encoded as JPEG, or PNG when it has transparency, and the smaller of that and the original is sent. A phone's HEIC photo reaches the server as the JPEG its browser draws. This spares a phone's data and the server's slots and is never a trust boundary: the server checks and re-encodes everything.

### 5.5 Fetch by address

`POST .../pages/:pageId/images/fetch` takes `{url}` and runs section 5.2's steps 1 to 4, with a fetch slot, 4 on the server and 1 an account, in place of the intake slot, and `images:fetch` beside `images:new`. Then RaccoonVTT's `validateImageUrl()` and `fetchPublicImage()`, copied: the URL is parsed, at most 2,048 characters, `https:` on the default port, no userinfo, a DNS name with a dot and no IP literal, else `400 bad_url`. Each request goes out through the egress proxy's public port (3129) with an explicit undici dispatcher, never an environment variable, asks for image types with `accept-encoding: identity` and the user agent `raccoon-hoard image fetch`, and follows at most 3 redirects by hand, each checked as the first, within 10 seconds for every hop and the whole body, and at most 10 MiB by `Content-Length` and again as it streams. Every failure after the URL's own check, a private address squid refused, a name that does not resolve, a timeout, a status other than 200, a compressed answer, a bad redirect, is the same `422 fetch_failed`, so the asker learns nothing of the network behind the proxy, while a body past the cap is `413 too_large` and bytes that are no image `415 unsupported_type`. The body then takes steps 6 to 10. Nothing of the address is stored or logged, and the image never links to its host, since a hotlinked image would tell that host who reads the page.

**The proxy (D-261208-118).** `docker/squid.conf` opens the public port, `http_access allow public_port`, after its private-address denies and its `deny CONNECT !SSL_ports`, so it reaches any public host on 443 and nothing else. The deny lists gain the ranges the assurance case calls reserved that they missed: 192.0.2.0/24, 198.51.100.0/24 and 203.0.113.0/24 for documentation, and ff00::/8 (multicast), 100::/64 (discard), 2001::/32 (Teredo) and 2001:db8::/32 (documentation) for IPv6. Squid matches `dst` against every address a name resolves to before it connects, and as docker/squid.conf already notes, a record with a zero TTL could in principle answer differently between that check and the connect, a residual the public port now carries too, which RaccoonVTT's two host firewall rules on the egress bridge close and milestone 10's self-hosting guide documents. Without squid, in development, the public dispatcher is the guarded direct agent milestone 1 built, whose lookup refuses a name if any of its addresses is not public unicast. `server/egress.ts` grows to RaccoonVTT's `createEgress()` with both dispatchers and `untilAborted()`.

### 5.6 The editor

**Adding an image.** **Image** in the formatting bar, after **Table** with Lucide's `image` icon and its words in the tooltip, and "Image" in the `/` menu, open **Add an image**: **Choose a picture**, which opens the device's picker (`accept` lists the five types), and **Or paste its address** with **Add**. The image goes in as a block after the block holding the cursor, or in place of an empty paragraph. A paste of image files puts each at the cursor, a drop at the drop point, at most 10 a paste or drop, with "Only the first 10 images were added." for the rest.

**Pasted HTML (D-261208-119).** The paste allowlist keeps `img` with `alt`, `src` and Hoard's own `data-hoard-image` and `data-hoard-owner`, and drops every other attribute, `srcset` among them. An image copied in Hoard carries its ID and its budget, `dms` or the copier's own account, the only two the copier can name, and no address, so pasted into another app it shows nothing and names no campaign. Pasted into a page of that budget, the image node keeps its ID. Pasted into a page of another budget, the editor reads the picture from the image's address in this campaign, which the device may already hold, and uploads it as a new image of this page's budget, so a Player can copy a party page's picture into their own notes, counted against their own budget. An ID of another campaign answers that read `404` and is dropped with the words below. An `https:` `src` from anywhere else is fetched by address, a `data:` image of one of the five types is uploaded from its bytes, and any other `src` is dropped with "Some pasted images couldn't be added. Upload them instead." Each keeps its place in the pasted text: the paste reads it as a marker the editor turns into the image's adding state at that place in the same transaction, so a body never holds an image without an ID. ProseMirror still parses pasted HTML in its detached document, where nothing loads, so no address in a paste is requested before the server's fetch.

**The adding state.** Until the server answers, the image is a widget decoration, not a node: the picture the device has, through a `blob:` address revoked when the state ends, dimmed, with "Uploading…" or "Fetching the image…" and **Cancel**, which aborts the request. The answer puts the image node at the decoration's mapped place as one step of the undo history. A refusal takes the decoration away and shows its words in the editor's status line (Appendix C). Since a decoration is no part of the document, an autosave, a device copy or another tab never sees an image without its ID.

**Alt text (D-261208-123).** An image added from a file asks at once, under it, "Describe this image for someone who can't see it", with a fetched or pasted image's own `alt` filled in. Tapping a writer's image shows its bar: **Description** and **Remove image**. An image without a description shows writers a chip **Add a description**, words with an icon, and readers an empty `alt`, read as decorative. The description saves with the body.

### 5.7 Saves and uses

The body save keeps milestone 3's steps and adds one plan and one sync. After the link plan, `planImages()` reads the image IDs the canonical body holds, the page's stored uses, and each new ID among the images of the page's own budget readable under I. Any other, missing, deleted, of another budget or another campaign, answers `400 image_refused` with those IDs, the same for each, and nothing is written. After the update and the link sync, the sync deletes the uses the body no longer holds and inserts the new ones, whose trigger counts each image's uses, and then the page's bytes are stored as before, each use counting 128 bytes. The growth check before the update counts the uses the plan leaves, so a save that only adds images meets the free-disk stop and the page's budget as added text does. A save applied before answers from `applied()` with nothing planned. The editor and a device copy never turn a refused image into something else: the editor holds the save with "An image here isn't available to this page, so your changes aren't saved. Remove the image to save them." and **Remove image**, and a copy waits, marked, until the page opens, as D-261206-46 has a refused mention wait (D-261208-121). Since a cross-budget paste uploads a copy (section 5.6), this meets an image deleted by the sweep, or a body forged or written by an older build.

**Duplicate** writes a use of the copy for each image the source's body holds, in the copy's transaction, read under W from the source, and adds no image: a copy is always of its source's budget (D-261206-17). Moving a page to the trash keeps its uses, so its images stay counted and serve to its writers, and **Restore** brings them back to its readers. **Delete now**, the purge and a campaign's deletion take the uses with the page, which marks images left with none unused.

### 5.8 Device copies, offline and previews

A device copy holds the body as JSON, so an image in it is its ID and description, never its bytes, and no image's bytes are kept in `localStorage`, IndexedDB or a cache the app writes (D-261208-120). While the browser is offline, **Image** is off with "You can add images once you're back online.", and a paste or drop of an image says "You're offline, so the image wasn't added." An upload in flight when the connection drops is answered by its own refusal, `upload_aborted` or a network error, with "The upload was interrupted. Try again." A copy sent after its images were swept meets `image_refused` and waits as section 5.7 says. A tab in **Preview as** never edits, and its image addresses carry `preview`, so the preview shows only what the previewed device would load. The read generation of milestone 4 needs nothing new: an image is a fresh request, and its `404` deletes no copy.

### 5.9 Members, roles and the trash

A DM made a Player or a Viewer stops reading the DMs' images, but those on pages they still read. A Player made a DM reads the DMs' and keeps their own. A member who leaves or is removed reads nothing at their next request, and their only-me pages, with their images' uses, wait 30 days for the purge as milestone 3 has them, so a member who returns within them finds their images. After the purge those images are unused and go 48 hours later. Deleting an account deletes its own images with its only-me pages, through the owner's cascade, and then moves their files to the trash, from `hoard_owned_images()` read before the deletion, from the app or the admin command alike. Deleting a campaign moves its folder to the trash once the deletion commits, from the app or the admin command alike. An archived campaign serves its images and takes no new one (`409 campaign_archived`).

### 5.10 Cleanup

**The sweep (D-261208-122).** An image with no use, since its upload or since its last use went, is deleted 48 hours later. The hourly cleanup of milestone 3, one minute after each start and then hourly, asks `hoard_purge_due()`, which now also names campaigns with such images, and for each runs `hoard_sweep_images()` in a transaction of its own after the page purge, under the campaign's lock taken exclusively, at most 1,000 images a call, calling again while a call is full. Its delete trigger takes each image's bytes from its budget. Once the transaction commits, each deleted image's files move to `trash/<today>/` under their own path, and the line `images swept` names the campaign, the count and the bytes. The 48 hours let an undo, a device copy or a page left open bring an image back, and a reuse of the same bytes restarts them, so an upload's answer is always followed by 48 hours in which a save can use it.

**The trash and backups (D-261208-127).** The hourly cleanup also deletes each trash day whose last moment is more than 48 hours past, as RaccoonVTT's `purgeTrash()` does. So a file goes at least 48 hours after its row, and a backup that copies `campaigns/` and the trash days just after its database dump holds every file the dump names. Milestone 10's backup service does that copy, and until then docs/operations.md says how: dump, then copy the volume, within the 48 hours.

**Orphans.** A file whose row never committed or was deleted while the server stopped is found by the orphan sweep, which once a week, and at boot after an hour, lists each campaign folder, asks `hoard_image_rows()` and `hoard_campaign_rows()` which IDs still have rows, and moves to the trash the files and folders without one that are older than 24 hours, so an upload whose files are placed but whose row is still to commit is never touched. A line `image files cleaned` gives the count.

### 5.11 The projection and how a route that skips it is caught

`project.ts` stays the one module that reads image facts for an answer: `projectImage()` for the image route, `projectImages()` for a page's `images`, and `copySource()`'s uses for **Duplicate**. `server/images/` may read what a write decides on, its budget's rows for reuse, its `image_bytes` row and the IDs a save checks, and nothing else, and milestone 3's source test grows to `assets`, `asset_uses` and `image_bytes` with that allowlist. A second source test fails any server file but `server/images/serve.ts` that joins a path under `IMAGE_DIR`'s `campaigns/` or opens a file there, and `imagePath()` takes only the branded `ReadableImage` that `projectImage()` returns, so a new route cannot serve a file without a row read under I. The route catalog test fails until each new route is in the twin catalog or on the no-content list, and the twins compare every image route for every viewer (section 12).

**Same answers.** For a Player or a Viewer, the image route answers an image of a hidden page exactly as a made-up ID. An upload's answer, time, slot, hourly spend and refusals depend only on the asker's own budget and the server's load, never on what other budgets hold, so a Player's upload of a picture only a DM page holds is a new image of the Player's, refused or not by the Player's own limit. A save's `image_refused` names only IDs its writer sent. The page answer's `images` lists only the images its readable body holds.

## 6. Locks and races

1. Every write keeps milestone 3's order and adds images after the page's row: budget locks, the campaign's lock in shared mode, the page's row, then image rows (a use's foreign key check and its trigger's count), then the page's budget row. An upload's commit takes the campaign's lock shared, then its new image row, then its budget's `image_bytes` row. The sweep holds the campaign's lock exclusively, so no save, upload or **Duplicate** of that campaign runs while it deletes, and a save that checked an image before the sweep began inserts its use before the sweep can start.
2. A use's insert and delete update its image's `uses` under that image's row lock, so concurrent saves count exactly, and the table's check holds `uses = 0` exactly when `unused_since` is set.
3. Two uploads of the same bytes to one budget meet at the unique key: one inserts, the other finds the conflict, keeps the winner and deletes its own files. Two uploads to one budget near its limit serialize on the `image_bytes` row their triggers update, and the later reads the earlier's bytes before it commits.
4. Files are placed before their row commits and moved to the trash only after the row's deletion commits. A crash between leaves a file without a row, which the orphan sweep takes after 24 hours, and never a row without its files, except by an operator's hand, which the image route answers as `404` and logs.
5. The decoder takes one job at a time, and the parent's queue, slots and temporary files are released however a job ends: answered, refused, timed out, crashed or abandoned by a client that went away.
6. Deleting a page for good cascades into its uses after milestone 4's history lock, so it takes image rows after `history_bytes` and before `page_bytes`, the order a save keeps. Account deletion locks every campaign `hoard_named_campaigns()` names, which now includes those whose images name the account, before its cascade.

Milestone 3's randomized saves test grows to images over two app instances: uploads and reuses to each budget, saves that add and remove images, **Duplicate**, trash and restore, **Delete now**, purges and sweeps with the clock moved, role changes and departures. After every commit it checks that each budget's `image_bytes` equals the sum of its images' counted bytes, that each image's `uses` equals its rows and `unused_since` is set exactly when they are none, that each body's image IDs equal its page's uses, that no use joins two budgets, that no image in use was deleted, that every row's files exist, and that each member's image route answers 200 for exactly the images the model gives them. The decoder's parent has one randomized test of its own over jobs, answers, crashes, timeouts, aborts and idle exits, whose invariants are that each job is answered once, that no temporary file outlives its job, and that slots, queue and child return to rest.

## 7. Limits

| Bound | Value | When reached |
| --- | --- | --- |
| An upload's body | 10 MiB, 60 seconds, 32 KiB a second after the first 10 | `413 too_large`, `408 too_slow`, `400 upload_aborted` |
| Types | JPEG, PNG and APNG, WebP, GIF, AVIF, by their bytes, SVG refused before reading | `415 unsupported_type` |
| Pixels | 100 million for JPEG and PNG, 50 million for GIF, 32 million for WebP, 12 million for AVIF, by the header, before decoding | `422 image_too_big` |
| A decode | 30 seconds, one at a time, 8 waiting | `503 busy` with `Retry-After` |
| Stored sizes | the full file at most 2,048 px on its longer side, the phone file 1,024 px, WebP quality 82, the first frame | |
| Budgets | `IMAGE_BYTES_DMS` 336 MiB for a campaign's DM pages, `IMAGE_BYTES_PER_PLAYER` 2 MiB for each member's own pages, counted as section 1 says | `409 image_space` with `max` and `cap`, at step 2 or at the commit |
| New images | 120 an hour per account (`images:new:<account>`), and 240 an hour for a campaign's DM pages together (`images:new:dms:<campaign>`), in memory, as RaccoonVTT's hourly limits are, reuses and refusals after the slot included | `429 rate_limited` with `limit: "images:new"` |
| Fetches | 30 an hour per account (`images:fetch:<account>`), within `images:new`, and 4 at once on the server, 1 an account | `429`, `503 busy` |
| Intake slots | 4 on the server, 2 a campaign, 1 an account | `503 busy` with `Retry-After: 2` |
| A fetch | `https:` on 443, a DNS name, at most 2,048 characters, 3 redirects, 10 seconds, 10 MiB | `400 bad_url`, `422 fetch_failed`, `413 too_large` |
| Free disk | 2 GiB on `IMAGE_DIR`'s disk | `507 storage_full` before the body is read |
| A body | 100 image nodes, a description of 300 code points | `400 invalid_body` |
| A paste or drop | 10 images | the rest dropped with words |
| Unused images | 48 hours, then deleted, and their files 48 hours more in the trash | |

**Counting (D-261208-106, D-261208-107).** Each budget is counted in `image_bytes` by its trigger and checked at the upload's commit under that row's lock, so it holds at every commit. Lowering a budget deletes nothing: a budget already past its limit refuses only new images, and removing images frees their bytes 48 hours after they leave every page. The probe's 12 MP photo counts about 670 KiB, so the DMs' 336 MiB holds about 500 of them, more of real photos, which hold less noise than the probe's, and a member's 2 MiB about 3, which milestone 6 revisits with notes and the Journal. Images per budget are bounded by the budget through the 5 KiB each counts at least, about 69,000 for the DMs at the default, and uses by the page budgets through the 128 bytes each counts.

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

Every event is one info line with IDs only ([Appendix E](#appendix-e-log-lines)): an image added, with its counted bytes and whether it was fetched or reused, a refusal by the pipeline or a fetch, with its code, an ended decoder at warn, each campaign's sweep, the orphan sweep and the trash days emptied. No line holds an image's address or any part of it, its file name, its digest, its description, a page's title or a body. Squid's own log names each host an image was fetched from, which docs/operations.md says beside the public port. The log canaries add a description, an address and a file name through every new flow.

## 10. Where the code comes from

**From RaccoonVTT at `282963d130ec`, copied (D-261208-102):** each file's header names that commit and its source path, and [Appendix G](#appendix-g-files-copied) lists what changes. `receiveToFile()` and `tempFile()` from `server/assets/upload.ts`, `validateImageUrl()` and `fetchPublicImage()` from `fetchPublic.ts`, `createEgress()`, `untilAborted()` and the rest of `egress.ts` into Hoard's `server/egress.ts`, `ProcessingQueue`, `configureSharp()`, the loader list and `processImage()`'s steps from `process.ts`, `IntakeSlots` and `Semaphore` from `slots.ts`, `WindowLimiter` from `limits.ts`, `AssetError` from `errors.ts`, `ASSET_HEADERS` and `sendVariant()` from `serve.ts`, `trashDay()` and `purgeTrash()` from `store.ts`, and on the client `checkImageFile()`, `prepareImageUpload()`, `checkImageUrl()` and the sizing and orientation helpers from `client/features/images/`, with the words of its `errors.ts` rewritten in Hoard's voice. RaccoonVTT's content-addressed store, its file locks, `RoomQuota`, `AssetService`, its library cleanup and its kinds are not copied: Hoard stores a row's own files and counts budgets in Postgres.

**Into core later.** Core holds no image code, and moving these modules first would need a core tag reviewed on its own and RaccoonVTT's agreement under CORE-SHAPE-NOTICE before Hoard's milestone could start. The pure parts, the URL check and fetch, the body intake, the slots, the queue, the window limiter, the guarded lookup and the per-format pixel limits, are proposed for one core tag after milestone 10, reviewed with RaccoonVTT, starting with the pixel limits, since the probe's AVIF reaches RaccoonVTT's pipeline too (section 14, Appendix F).

**New in Hoard:** the tables, policies, triggers and definers, `server/images/` (the decoder child and its parent, the intake, the budget, the routes' steps, serving, the sweep, the trash and the orphan sweep), `projectImage()` and `projectImages()`, the image node, `planImages()` and the uses sync, the editor's image block, bar button, adding state, description field and paste and drop handling, and the tests of section 12.

**Dependencies.** `sharp` 0.35.5 and `file-type` 22.3.0, RaccoonVTT's pins, each exact, installed with pnpm under `minimumReleaseAge`, with RaccoonVTT's `pnpm-workspace.yaml` overrides for `file-type`'s dependencies where the lockfile needs them. sharp ships libvips in its `@img/sharp-linux-*` packages, which the Dockerfile's `prod-deps` stage installs for the image's own platform on its glibc base, so the image installs no system libvips. The runtime stage makes `/data/images` owned by `node` before `USER node`, so a new named volume starts writable, and sets `IMAGE_DIR` there. `docker-compose.server.yml` mounts the volume `hoard-images` at `/data/images` and raises `hoard`'s memory limit to 1,024 MiB.

## 11. Hooks for later milestones

[Appendix I](#appendix-i-hooks-for-later-milestones) says where secrets, co-editing, players' pages, sessions, search, stat blocks, export and import, backups and the v1 features hook into this note.

## 12. Tests

Milestones 3 and 4's suites and file names, and RaccoonVTT's image fixtures made by script, never shipped art.

| Requirement | Test | Suite |
| --- | --- | --- |
| Schema | Applies twice to a fresh database and once to milestone 4's (`server/fixtures/schema-m4.sql`), the format stays 1, and the checks refuse a digest that is not 32 bytes, sizes past 2,048, negative uses, `uses = 0` without `unused_since` and the reverse, two rows of one budget with one digest while two budgets may hold it, a use or an image naming another campaign's row, and `hoard_page_bytes()` counting 128 bytes a use | integration |
| Catalog and no scope | `assets`, `asset_uses` and `image_bytes` in `rls.itest.ts`, every new definer checked as every definer is, each trigger function attached to a temporary copy of its table refused, the app's role refused any update or delete on `assets`, any write on `image_bytes` and any column grant beyond Appendix B's, no scope reading any new row, and the policy-text test finding W in every write policy and the viewer functions in I alone | integration |
| Image access | Random campaigns, roles, role changes, departures, rejoins, account deletions, pages of every audience in and out of the trash, previews and images of both budgets with random uses, against a model: I for every member and every preview, writes of uses across budgets refused by the policy, and a Viewer and a non-writer refused every insert | property, integration |
| Projection | From commit 1, grown in each commit: `projectImage()`, `projectImages()` and the page answer's `images` for every viewer, each Player previewed and the party, equal an independent model's, and a change confined to images, uses and pages a viewer cannot read changes none of that viewer's outputs | property, integration |
| Twins | The upload, fetch and image routes and their HEADs join `TWIN_ROUTES`. The twins differ in every image, use, file and budget row the viewer cannot read, bytes, sizes, descriptions and IDs among them, and the image route is called for every image ID either twin holds, a made-up one and one of the other campaign, for every viewer and preview, with the same status, headers but `Date`, body bytes and rate-limit spend. A Player uploads the bytes of an image only a hidden DM page holds, and the answers match | property, integration |
| Route catalog and sources | Every new route placed, the source test for `assets`, `asset_uses` and `image_bytes`, and the path test failing a file that joins a path under `campaigns/` or opens one outside `serve.ts` | integration, unit |
| Canaries | Hidden images' descriptions, IDs, sizes and counted bytes, and fetched addresses, found in no answer to a viewer who cannot read them and in no log line | integration |
| Same answers | The image route's `404` for an unreadable image byte for byte equal to a made-up ID's, a bad size's, another campaign's and a row with its file removed. A Player's upload, fetch, reuse, refusals and hourly spend equal whatever the DMs' images and budget hold. `image_refused` naming only what was sent | integration, property |
| Recognition and decoding | Each allowed type passes. SVG by type and by bytes, HTML, PDF, TIFF, BMP, HEIC, a JPEG named `.png` with an SVG type, and a polyglot refused or re-encoded. Each format at its pixel limit passes and one row past it is refused before decoding, a header claiming 60,000 by 60,000 refused in milliseconds, a truncated file refused, EXIF orientation applied, and the output read back holding no EXIF, GPS, XMP, ICC profile, comment or trailing bytes. An animated GIF keeps its first frame with `still`. The full and phone sizes, the phone file only past 1,024 px | unit, integration |
| The decoder | A child killed mid-job, one that hangs past 30 seconds, one that exits at start and one that ends idle, each answered with the right code while the next job runs, an empty environment in the child, and on Linux the child's `oom_score_adj` at 1000. The randomized test of section 6 | unit, property |
| Intake | Past 10 MiB by header and by stream, too slow after the grace, aborted, SVG refused before a byte is read, the connection closed on every refusal, no parser buffering the body, slots per account, campaign and server, the queue's 8, the hourly limits spent only after a slot, and the free-disk stop | integration |
| Budgets | Each budget apart, the counted bytes rounded to 4 KiB with the row's 1 KiB, `409 image_space` at step 2 and at the commit, two uploads racing at the limit on two connections making one image, a reuse costing nothing, a budget lowered refusing only growth, a Player's limit untouched by the DMs' images, and the mutant that reads the DMs' row for a Player killed | integration |
| Reuse | The same bytes in one budget making one row, by two writers and by a retry, in two budgets or two campaigns making two, a reuse restarting the 48 hours, and its answer equal to a new image's | integration |
| Saves and uses | Uses following the body at every save, `image_refused` for a missing ID, another budget's, another campaign's and a swept one alike with nothing written, a save applied before answering without a plan, **Duplicate** copying uses, the trash keeping them, **Delete now** and the purge dropping them, and section 6's randomized test | integration, property |
| Serving | The headers of section 5.3, `no-store` on refusals and previews, HEAD, the phone file's fallback, **Hide again** stopping an image at the next request, a page in the trash hiding its images from readers alone, a departure, each role change, an archived campaign serving, no session `401`, and the preview's `preview` query: a Player previewed equal to the Player's own answers, a non-DM `403 dm_only`, and the query refused on every other route with `400 previewing` | integration |
| Fetch by address | Each URL rule refused as `bad_url` before any request, squid's public port through the pinned image refusing every private and reserved range of section 5.5 and a name that resolves to one, a redirect to one, a fourth redirect, 10 seconds, 10 MiB by header and by stream, a compressed answer and a non-image each refused with its code, every network failure the same `fetch_failed`, and the development dispatcher refusing a name with any private address | integration, unit |
| Cleanup | An image swept 48 hours after its last use and not a minute before, an upload never used swept 48 hours on, a page in the trash keeping its images, **Restore**, an undo bringing an image back inside the 48 hours and a save after the sweep meeting `image_refused`, a departed member's images going 48 hours after the purge and kept for a rejoin, an account's and a campaign's deletion moving their files, the sweep and a save on two connections, files in the trash and the trash's days emptied after 48 hours, and the orphan sweep leaving a file under 24 hours old | integration |
| Editor schema | The image node pinned attribute by attribute, random documents with images round-tripping and passing `checkBody()` again, and mutations past 100 images, a description past 300 code points or with a line break, an ID that is not a version 4 UUID and an extra attribute refused without a throw | unit, property |
| Paste and drop | Files pasted and dropped at their places, 10 at most, HTML with outside images fetched in place, Hoard's own copy keeping its ID in its budget and uploaded again into another, a `data:` image uploaded, hostile HTML with `srcset`, `javascript:`, `blob:` of another origin and SVG loading nothing, and the browser test finding no request leave the page but to the app's own routes | unit, browser |
| Device copies and offline | A copy holding IDs and descriptions only, nothing of an image in any storage the app writes, **Image** off offline with its words, an upload cut by the connection, a decoration never reaching a save, a copy or another tab, and a copy whose image was swept waiting with **Remove image** | unit, browser |
| Browser protections | No `securitypolicyviolation` or Trusted Types error through adding, describing, copying, pasting, dropping, previewing and reading images, and every `blob:` address revoked | browser |
| Every route, every role | Each new route as DM, Player, Viewer, another campaign's member, signed out, with a made-up ID and previewing | integration |
| Logs, CSRF | The canaries of section 9 through every new flow, and the upload and fetch routes refusing a cross-site request, `text/plain` and a form's types | integration |
| Flows end to end | A DM adds an image from a file, a paste, a drop and an address, describes it, shares the page with Bree, who sees it, hides it again, after which Bree's image answers `404`, previews as Bree and as a Viewer, and duplicates the page. Bree adds a picture to her own page and copies the party's picture into it | browser |
| Narrow screens | Every state of Appendix C at the four widths and 1,280 px | browser |

## 13. Build plan

One commit per creation point, each with its tests, FEATURES.md, docs/operations.md, `.env.example` and the compose file where it changes, and the assurance case's claims it makes true, from "must" to "does", with links. Five commits, on one bookmark, so no split is needed (D-261208-101).

1. `feat(db): images and their uses under row-level security`, with the three tables, I and the policies, the triggers and definers of section 2, `hoard_page_bytes()` counting each use, `hoard_purge_due()`, `hoard_named_campaigns()` and the grants grown, `server/fixtures/schema-m4.sql`, and the Schema, Catalog and no scope, and Image access rows, with the Projection row's model for images seeded as the owner.
2. `feat(images): upload an image for a page and serve it to the page's readers`, with the dependencies, the Dockerfile's folder, the compose volume and memory, the three settings, `server/images/` with the decoder child, intake, slots, limits, budgets and serving, the upload and image routes, the preview's query, `projectImage()` and `projectImages()`, the page answer's `images`, both source tests, each route in the twin catalog, and the Recognition and decoding, Decoder, Intake, Budgets, Reuse, Serving, Same answers, Twins and Canaries rows for uploads.
3. `feat(editor): add images to a page with a description`, with the image node, `checkBody()`'s bounds, `planImages()` and the uses sync with `image_refused`, **Duplicate**'s uses, **Image** in the bar and `/`, **Add an image**, files from the picker, paste and drop, the client's drawing down, the adding state, the description field, the image bar, copies within Hoard and across budgets, `data:` images, offline words, held saves and waiting copies, and the Saves and uses, Editor schema, Paste and drop, Device copies and offline, Browser protections and Flows rows for those.
4. `feat(images): add an image from its address through the egress proxy`, with `server/egress.ts`'s public dispatcher, squid's public port and the added ranges, the fetch route, **Or paste its address**, outside images in pasted HTML, the egress integration test against the pinned squid image, and the Fetch by address row.
5. `feat(images): delete images no page uses after 48 hours`, with `hoard_sweep_images()` in the hourly cleanup, the trash and its purge, the orphan sweep, the file moves after an account's and a campaign's deletion, docs/operations.md's Images section with the backup steps, and the Cleanup row.

## 14. Choices the sources leave open

Where the sources leave room and no owner decision was needed, the design chooses in these places, each explained where it is made: the folder layout (1), 4 KiB blocks and 1 KiB a row (1), the 100 images a body (1), 2,048 and 1,024 px and quality 82 (5.4), the 30-second decode and 5-minute idle (5.4), the client drawing down to 2,048 px (5.4), the user agent's words (5.5), the 10 images a paste (5.6), 300 code points of description (5.6), the 24 hours before an orphan moves (5.10), the hourly and slot numbers (7), and the words (Appendix C). The probe found that RaccoonVTT's single 100-million-pixel limit lets an AVIF of under 2 KB take 2 GiB, which reaches RaccoonVTT's own pipeline, so the report passes it on as a follow-up for RaccoonVTT.

## 15. Decisions

Decided as the owner would, from the sources and earlier decisions. Each names what it rejected and why.

- **D-261208-101. Images are one milestone of five commits.** Rejected: a split, which the size does not need, since five commits sit inside the nine one review carries well. Why: each commit lands a whole step, and milestone 4c follows as planned.
- **D-261208-102. The pipeline's modules are copied from RaccoonVTT into Hoard now, each with a header naming the commit, and the pure parts are proposed for core after milestone 10.** Rejected: moving them into core first, which needs a core tag reviewed on its own and RaccoonVTT's agreement under CORE-SHAPE-NOTICE, holding this milestone up, for modules Hoard changes (per-format limits, per-row files, a child process). Why: earlier milestones copied this way, and the parts that stay the same are clear only once both apps run them.
- **D-261208-103. Images are files on a volume, one set for each row, named by the row's random ID under its campaign's folder, and Postgres holds their facts.** Rejected: bytes in Postgres, which hold a pool connection and the whole image in the server's memory for every request, swell every dump, and depart from RaccoonVTT's served files. Also rejected: RaccoonVTT's content-addressed files shared across rooms, which need a lock per file and a reference check across every campaign that row-level security hides from the app's role, and would share one campaign's files with another. Why: no file is ever shared, so placing, serving and deleting need no lock across rows, and a campaign's deletion moves one folder.
- **D-261208-104. An image belongs to the budget of the page it is added for, and the same bytes make one image only within one budget of one campaign.** Rejected: reuse across a campaign, under which a Player's upload of a picture a hidden DM page holds would answer faster, with that image's ID, and without spending space, telling the Player what the DMs hold. Also rejected: reuse across campaigns. Why: every writer of a budget reads all of it, so no reuse tells anyone anything, and D-261202-29 holds for images.
- **D-261208-105. In this milestone a Player, and a promoted DM, add images to their own only-me pages against their own budget, and a Viewer adds none.** Rejected: DMs only until milestone 6, which leaves players' pages without the editor's images and a player's Character page without its portrait. Why: a member's own pages already have the whole editor, the budget keeps a Player's refusals their own, and milestone 6's audiences on those pages need no change to the serving rule.
- **D-261208-106. Images have budgets of their own, `IMAGE_BYTES_DMS` 336 MiB and `IMAGE_BYTES_PER_PLAYER` 2 MiB, which fill the 1 GiB with page text and history at the defaults, and no campaign-wide total is enforced.** Rejected: counting images in `page_bytes`, where a DM's pictures would stop text from saving, and one total for the campaign, under which a Player's upload would be refused for what the DMs hold. Why: each budget is read whole by its writers, and the operator's sum stays the 1 GiB.
- **D-261208-107. An image counts each file rounded up to 4 KiB and 1 KiB for its row, and a use 128 bytes of its page's text.** Rejected: the files' sizes alone, under which tiny images grow rows and files with almost no count, and uncounted uses, about 225 MiB of rows at the page caps with 100 in every page. Why: the count follows the disk, every image costs at least 5 KiB, which bounds the rows, and every collection has a bound counted where its writers read it.
- **D-261208-108. An image node holds the image's ID and description, and uses are rows per page the server writes from each saved body, with no handles.** Rejected: handles per page as `page_links` keeps them, which hide nothing from a reader who receives the picture anyway, add a map to every save and fetch one picture again for each page. Why: m3's Appendix H and the assurance case name an asset ID in the document, and the rows give the policies what to read.
- **D-261208-109. An image serves to a writer of its budget and to a member who reads a page that uses it, through the policies, with one `404` for everyone else.** Rejected: RaccoonVTT's visible set computed in the app, which Hoard's policies already are. Why: the rule is exploration.md's rule 5, and the policies also hold it for a route that forgets to.
- **D-261208-110. A body holds only images of its page's own budget, and a copy into another budget uploads the picture again.** Rejected: uses across budgets, under which one budget's image is counted while another's page shows it and keeps it alive with pages its owner cannot see. Why: counts stay with the readers who see them whole, and a Player still copies a party page's picture into their notes.
- **D-261208-111. Decoding runs in a child process, one image at a time, ended past 30 seconds and started again after a crash, which raises its own `oom_score_adj`.** Rejected: decoding in the server's process as RaccoonVTT does, where the probe's 1,794-byte AVIF took 2,171 MiB and a decoder crash would end every request, and worker threads, which share the process's native memory and crash with it. Why: a hostile file is the threat model's own row, and the child contains its crash, its memory and its time.
- **D-261208-112. Each format has its own pixel limit, read from the header before decoding: 100 million for JPEG and PNG, 50 for GIF, 32 for WebP, 12 for AVIF.** Rejected: one limit of 100 million, which the probe measured at 2,171 MiB for AVIF, 660 MiB for WebP and 558 MiB for GIF. Why: each limit keeps the decoder near 350 MiB, while a phone's 48 MP photo still passes.
- **D-261208-113. An animated image keeps its first frame, and the answer says so.** Rejected: keeping animation, whose frames multiply the decode's time and the stored bytes, 6.8 MB for the probe's 100-frame GIF. Why: a page's pictures are portraits, maps and handouts, and v1 may add moving images on purpose.
- **D-261208-114. Two sizes, the full one at 2,048 px and a phone one at 1,024 px, WebP at quality 82, chosen by `srcset`.** Rejected: RaccoonVTT's map sizes up to 8,192 px, which Map pages bring later with pan and zoom. Why: a page's column is under 800 px, 2,048 covers its sharpest screen, and mvp.md asks for phone sizes.
- **D-261208-115. Uploads are limited per account and, for DM pages, per campaign, with slots per account, campaign and server, and the budget is checked at the commit under its row's lock.** Rejected: RaccoonVTT's counts per address, under which a Player's upload at a table would wait on the DM's, and its in-memory reservations, which the row lock makes unneeded. Why: D-261202-29, and the database holds the bound at every commit.
- **D-261208-116. An image is cached privately for a year, as its bytes never change, refusals and previews are not cached, and the browser's cache is the stated residual of Hide again.** Rejected: revalidating every view, a request and a query for each image each time a page opens on a phone. Why: a reader's device asks only for images in bodies it receives, sign-out clears the cache, and the narrowing's words already say readers may remember.
- **D-261208-117. The image route takes a preview from its `preview` query, through the same checks as the header.** Rejected: serving a preview's images as the DM, which shows the same pixels today but is not the previewed path. Why: **Preview as** is the viewer's own path, and an `<img>` sends no custom header.
- **D-261208-118. Fetch by address follows RaccoonVTT's rules through the public port, every failure after the URL's own check is one `fetch_failed`, and squid's deny lists gain the documentation, discard, Teredo and IPv6 multicast ranges.** Rejected: fetching on the client and uploading, which a page's CSP forbids and which hands the outside host the reader's address. Why: the assurance case's rules, with the reserved ranges it names.
- **D-261208-119. A paste keeps each image in its place: Hoard's own within its budget by ID, others uploaded or fetched, at most 10.** Rejected: putting pasted images at the paste's end, which loses where the writer had them, and dropping them as milestone 3 did. Why: mvp.md's "from a paste".
- **D-261208-120. No image is added offline, and a device keeps only IDs and descriptions.** Rejected: keeping picked files in IndexedDB until the connection returns, private bytes on the device whose bound and clearing at sign-out would need a design of their own. Why: the brief's rule, and uploads need the server anyway.
- **D-261208-121. A save with an image its page cannot use is refused with `image_refused`, and the editor holds it until the image is removed.** Rejected: dropping the image without a word, or turning it into text. Why: D-261206-46 holds a refused mention the same way, and nothing the writer put in goes without their choice.
- **D-261208-122. An image with no use is deleted 48 hours after its last use went, by the hourly cleanup under the campaign's lock, and an orphan sweep runs weekly.** Rejected: mvp.md's weekly cadence for the deletion itself, which returns a budget's space up to 9 days late, and deleting at once, which an undo, a device copy or a backup would meet. Why: the 48 hours are mvp.md's, the hourly cleanup already runs, and mvp.md's v1 cleanup is needed now, since the budgets would otherwise fill with removed images.
- **D-261208-123. A description is 0 to 300 code points on one line, asked for after each image, and writers see "Add a description" on an image without one.** Rejected: a required description, which stops a paste of many images and refuses decorative ones. Why: mvp.md's alt text, with the asking that makes it likely.
- **D-261208-124. An image is a block, wherever a block may stand, 100 to a body.** Rejected: images inside a line of text. Why: a block is what a page's pictures are, and it keeps the schema and the phone's layout plain.
- **D-261208-125. No image library in this milestone.** Rejected: a list of a campaign's images to pick from, which needs its own projection, delete flow and words. Why: copy and paste reuse an image within a budget, and v1 can add a library.
- **D-261208-126. The `hoard` container's memory limit rises to 1,024 MiB.** Rejected: 768 MiB, which leaves the server about 400 MiB beside the decoder's measured peak. Why: the probe's numbers, with room for the server under load.
- **D-261208-127. Deleted files wait 48 hours in the image trash, and a backup copies the volume after its dump within them.** Rejected: unlinking at once, which a backup taken across a deletion would miss. Why: RaccoonVTT's rule, and milestone 10's backup service reads it.
- **D-261208-128. mvp.md's "stored under their hash" reads as reused by their hash within a budget and stored under the server's own name, and its v1 cleanup moves into the MVP.** Rejected: hash-named files, which need D-261208-103's rejected locks. Why: the point of both is that no name a user sends reaches the disk and the same bytes are kept once, which this keeps.
- **D-261208-129. No log line holds an image's address, file name, digest or description.** Rejected: logging the fetched host, which squid's own log already names for the operator. Why: an address can carry a token or say what a group reads.
- **D-261208-130. Demo mode's switch for fetches and large uploads is v1's, with demo mode.** Rejected: a setting now. Why: exploration.md section 14 places demo mode in v1.
- **D-261208-131. The probe's AVIF finding goes to RaccoonVTT as a follow-up, and Hoard ships its own limits now.** Rejected: waiting for a shared fix in core. Why: Hoard may not ship a known 2 GiB decode, and RaccoonVTT's pipeline is its own lanes' to change.

## Appendix A. Measured numbers

**The pipeline**, measured on 2026-12-07 on the design machine (Apple silicon, macOS) with Node 26.14.0, `sharp` 0.35.5 (libvips 8.18.7) and `file-type` 22.3.0, installed in an empty folder outside the repository. Each input went through the steps of section 5.4 in a fresh process with RaccoonVTT's `configureSharp()`, its five loaders and one limit of 100 million pixels: `file-type`'s sniff, then the full file and the phone file, each `autoOrient()`, a resize to fit 2,048 and 1,024 px and `webp({quality: 82})`. Time is the whole job, and peak memory the process's largest resident size (`process.resourceUsage().maxRSS`), the median of 3 runs, 2 for the largest. A process with sharp loaded and nothing decoded peaked at 64 MiB, and every sniff took 1.2 to 1.8 ms. The photos are made by script, blurred Gaussian noise, which compresses worse than a real photo, so their WebP sizes are a ceiling. The probe's scripts and their output are kept outside the repository.

| Input | File | Result | Time | Peak |
| --- | --- | --- | --- | --- |
| 12 MP JPEG photo, 4,032 × 3,024 | 2.9 MB | full 2,048 × 1,536 in 577 KB, phone 106 KB | 293 ms | 104 MiB |
| 48 MP JPEG photo, 8,064 × 6,048 | 11.7 MB | 416 KB, 25 KB | 370 ms | 112 MiB |
| The same with EXIF orientation 6 | 11.6 MB | 1,536 × 2,048, upright | 445 ms | 121 MiB |
| 3 MP PNG photo | 6.4 MB | 450 KB, 153 KB | 265 ms | 96 MiB |
| 12 MP AVIF photo | 1.5 MB | 587 KB, 114 KB | 589 ms | 349 MiB |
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

**What it shows.** Over the 64 MiB a process starts with, a JPEG costs under 50 MiB whatever its size, since it shrinks as it loads to no more than about twice the size asked for, PNG about 0.9 to 1.5 bytes a pixel, since it reads in strips, GIF about 5 and WebP 6 to 8, which hold a whole frame, and AVIF 21 to 23. So under one limit of 100 million, any member could take a decoder past 2 GiB with a file of under 2 KB. The limits of section 5.4 give the largest images that pass about 150 MiB over the start for JPEG and PNG, 245 MiB for GIF at 50 million, 270 MiB for WebP at 32 million and 280 MiB for AVIF at 12 million, so the decoder's peak stays near 350 MiB. A refusal by the limit costs about 2 ms, before any pixel is decoded, and a damaged file under 30 ms. The 12 MP photo's two files count 577,536 and 106,496 bytes rounded to 4 KiB, and 1,024 for the row, 685,056 in all.

**For the build to measure**, recorded in each commit's As built: commit 2 runs the same inputs at each format's limit and one row past it through the decoder child on Linux in the image, on its glibc build of libvips, and a case past 400 MiB at its limit lowers that limit before the commit lands. It also times an upload of 10 MiB at 32 KiB a second, a page of 50 images read on a phone's width as the app's role (the image route's query under I, with the plan using `asset_uses_asset`), and a decode answered while 8 wait. Commit 3 times a save that adds 100 images against milestone 3's save. Commit 5 times a sweep of 1,000 images and an orphan sweep of a campaign folder of 69,000 images.

## Appendix B. The schema's security SQL

The policies follow milestone 4's Appendix B, with R and W as section 2 of that note writes them.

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

alter table asset_uses enable row level security;
drop policy if exists uses_read on asset_uses;
create policy uses_read on asset_uses for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = asset_uses.campaign_id and p.id = asset_uses.page_id));
-- Its page's W, and an image of the page's own budget (D-261208-110).
drop policy if exists uses_make on asset_uses;
create policy uses_make on asset_uses for insert with check (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p join assets a on a.campaign_id = p.campaign_id and a.owner_id is not distinct from p.owner_id
               where p.campaign_id = asset_uses.campaign_id and p.id = asset_uses.page_id and a.id = asset_uses.asset_id
                 and (select hoard_can_write())
                 and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                   or p.owner_id = (select hoard_account_id()))));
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

-- A reused image's 48 hours start again (section 5.2), for a writer of its budget in an open campaign.
create or replace function hoard_keep_image(image uuid) returns boolean language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  update public.assets a set unused_since = now()
   where a.id = image and a.campaign_id = public.hoard_campaign_id() and a.uses = 0 and public.hoard_can_write()
     and ((a.owner_id is null and public.hoard_role(a.campaign_id) = 'dm') or a.owner_id = public.hoard_account_id());
  return found;
end $$;

-- One campaign's sweep (section 5.10), with no scope, under the campaign's lock taken exclusively before any row:
-- at most 1,000 images unused for 48 hours, and the budgets of departed owners left at 0. It answers the images it
-- deleted, whose files the app moves once this commits. A null campaign, or a caller in a scope, touches nothing.
create or replace function hoard_sweep_images(c uuid) returns setof uuid language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if c is null or public.hoard_account_id() is not null then
    return;
  end if;
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(c));
  return query
    delete from public.assets a where a.id in (
      select x.id from public.assets x
       where x.campaign_id = c and x.uses = 0 and x.unused_since < now() - interval '48 hours'
       order by x.unused_since, x.id limit 1000)
    returning a.id;
  delete from public.image_bytes b where b.campaign_id = c and b.owner_id is not null and b.bytes = 0
     and not exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = b.owner_id);
end $$;

-- The orphan sweep's two questions, with no scope: which of a folder's image IDs, and which campaign folders,
-- still have rows. Each answers only IDs the caller named.
create or replace function hoard_image_rows(c uuid, ids uuid[]) returns setof uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select a.id from public.assets a where public.hoard_account_id() is null and a.campaign_id = c and a.id = any(ids) $$;
create or replace function hoard_campaign_rows(ids uuid[]) returns setof uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select x.id from public.campaigns x where public.hoard_account_id() is null and x.id = any(ids) $$;

-- The images an account's deletion takes with it, read before it, under hoard_named_campaigns()'s guard.
create or replace function hoard_owned_images(account uuid) returns table (campaign_id uuid, image_id uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$ select a.campaign_id, a.id from public.assets a
         where (account = public.hoard_account_id() or session_user = current_user) is true and a.owner_id = account $$;
```

Milestone 3's and 4's functions grow by one branch each:

```sql
-- hoard_page_bytes(): each use of the page counts 128 bytes, read under the policies like the rest.
              + coalesce((select count(*) * 128 from public.asset_uses u where u.page_id = p.id), 0)
-- hoard_purge_due(): campaigns with an image to sweep.
        union select campaign_id from public.assets where unused_since < now() - interval '48 hours'
-- hoard_named_campaigns(): campaigns whose images name the account, so Delete account locks them first.
        union select a.campaign_id from public.assets a
         where (account = public.hoard_account_id() or session_user = current_user) is true
           and (a.owner_id = account or a.created_by = account)
```

The grants, beside milestone 4's:

```sql
  execute format('revoke all on assets, asset_uses, image_bytes from %I', app);
  execute format('grant select, insert (campaign_id, id, owner_id, sha256, pipeline, width, height, phone, bytes, created_by) '
                 'on assets to %I', app);
  execute format('grant select, insert (campaign_id, page_id, asset_id), delete on asset_uses to %I', app);
  execute format('grant select on image_bytes to %I', app);
  -- Executed by the app's role: hoard_keep_image(uuid), hoard_sweep_images(uuid), hoard_image_rows(uuid, uuid[]),
  -- hoard_campaign_rows(uuid[]) and hoard_owned_images(uuid). Revoked from public and the role, as trigger
  -- functions: hoard_image_bytes_moved() and hoard_image_use_counted().
```

`docker/squid.conf`'s lists and its public port:

```
acl to_private dst 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4
acl to_private6 dst ::1 ::/128 fc00::/7 fe80::/10 64:ff9b::/96 64:ff9b:1::/48 2002::/16 ff00::/8 100::/64 2001::/32 2001:db8::/32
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
| `image_too_big` | "That image has too many pixels. Make it smaller, then try again." |
| `bad_image` | "That file couldn't be read as an image." |
| `image_space`, DM pages | "Images on DM pages here use all of their 336 MB. Remove images you don't need: their space comes back 2 days after they leave every page." |
| `image_space`, own pages | "Your images in this campaign use all of your 2 MB. Remove images you don't need: their space comes back 2 days after they leave every page." |
| `rate_limited` | "That's a lot of images in an hour. Wait a little, then try again." |
| `busy` | "The server is busy. Trying again…", then after a minute "The server is busy. Try again in a minute." |
| `too_slow` | "The upload was too slow and stopped. Try again on a better connection." |
| `upload_aborted`, no answer | "The upload was interrupted. Try again." |
| `bad_url` | "That address can't be used. Paste a public https:// address of an image." |
| `fetch_failed` | "That address didn't give an image the server could fetch. Download the image and upload it instead." |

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
| `image_too_big` | 422 | Pixels past the format's limit, from the header |
| `bad_image` | 422 | A damaged file, or one whose decode ended the decoder |
| `image_space` | 409 | The budget full, at step 2 or at the commit, with `max` and `cap` (`dms` or `player`) |
| `busy` | 503 | No slot, the queue full, or a decode past 30 seconds, with `Retry-After` |
| `rate_limited` | 429 | `limit: "images:new"` or `"images:fetch"` |
| `bad_url` | 400 | An address that fails the URL's own check |
| `fetch_failed` | 422 | Every fetch that failed after that check |
| `image_refused` | 400 | A save whose body holds an image its page cannot use, with `ids` |
| `not_found` | 404 | Every refusal of the image route |

The image route's `preview` query meets milestone 4's `403 dm_only`, `409 not_a_player` and, on any other route, `400 previewing`.

## Appendix E. Log lines

| Message | Fields |
| --- | --- |
| `image added` | `campaignId`, `pageId`, `accountId`, `imageId`, `bytes` (counted), `fetched`, `reused` |
| `image refused` | `campaignId`, `pageId`, `accountId`, `code`, for the pipeline's and a fetch's codes |
| `image decoder ended`, warn | `code`, `signal` |
| `images swept` | `campaignId`, `count`, `bytes` |
| `image sweep failed`, warn | `campaignId` |
| `image files cleaned` | `count` |
| `image trash emptied` | `days` |
| `image file missing`, warn | `campaignId`, `imageId` |

## Appendix F. Departures from RaccoonVTT

| Area | RaccoonVTT | Hoard | Why |
| --- | --- | --- | --- |
| Files | Named by content, kind and pipeline, shared by every room that uploads the same bytes, with a lock per file and a check of every room's rows before a delete | One set per row, named by its random ID under its campaign's folder | D-261208-103 |
| Reuse | The same bytes as the same kind in one room, adding the uploader to the row | The same bytes in one budget of one campaign | D-261208-104 |
| Decoding | In the server's process, sharp's own thread, one job at a time | In a child process, one job at a time, ended at 30 seconds, first to go at the memory limit | D-261208-111 |
| Pixel limits | 100 million for every format | 100 million for JPEG and PNG, 50 for GIF, 32 for WebP, 12 for AVIF, from the header | D-261208-112, Appendix A |
| Quota | A room's total, reserved in memory before the body and committed under a per-room mutex, a player refused only once the room is full | A budget per page writer in Postgres, checked at the commit under its row's lock | D-261208-106, D-261208-115 |
| Limits | 30 an hour a session, 60 an address, 120 a room, slots per address with one kept for pinned rooms | 120 an hour an account, 240 for a campaign's DM pages, 30 fetches, slots per account and campaign | D-261208-115 |
| Sizes | Full, mobile and thumb by kind, up to 8,192 px for maps | Full at 2,048 and phone at 1,024 | D-261208-114 |
| Who reads | The room's projection's visible set and a player's own uploads, computed in the app | I in the policies | D-261208-109 |
| Cleanup | A DM deletes from the library, thumbnails and sounds go a day after nothing names them, orphans swept | Every image unused for 48 hours, hourly, orphans weekly | D-261208-122 |
| The route | `PUT /api/rooms/:id/assets?kind=` | `POST .../pages/:pageId/images`, so the page decides the budget | D-261208-104 |
| Search, credits, starter art, video, sound, models | Openverse and SerpApi searches with their credits, a starter catalog, and the other kinds | None: Hoard ships no art and searches no outside service | mvp.md section 22 and the content rules |

## Appendix G. Files copied

| Hoard file | From RaccoonVTT `282963d130ec` | What changes |
| --- | --- | --- |
| `server/images/intake.ts` | `server/assets/upload.ts` | `receiveToFile()`, `tempFile()` and `UPLOAD_RATE` as they are, with Hoard's error |
| `server/images/fetch.ts` | `server/assets/fetchPublic.ts` | The user agent, and no `allowedHost`, since Hoard has no search thumbnails |
| `server/egress.ts`, grown | `server/assets/egress.ts` | `createEgress()` with both dispatchers and `untilAborted()`, without the desktop app's case |
| `server/images/queue.ts` | `server/assets/process.ts` | `ProcessingQueue` as it is |
| `server/images/decoder.ts` | `server/assets/process.ts` | `configureSharp()`, the loader list and `processImage()`'s steps, run in the child, with the header read first, the per-format limits, `timeout()` and two sizes |
| `server/images/recognize.ts` | `server/assets/process.ts` | `sniffImage()` and its list of types as they are |
| `server/images/slots.ts` | `server/assets/slots.ts` | `IntakeSlots` per account and campaign, with no pinned rooms or room imports, and `Semaphore` as it is |
| `server/images/limits.ts` | `server/assets/limits.ts` | `WindowLimiter` as it is, with Hoard's keys |
| `server/images/errors.ts` | `server/assets/errors.ts` | `AssetError` as `ImageError`, with Hoard's codes |
| `server/images/serve.ts` | `server/assets/serve.ts` | `ASSET_HEADERS` and `sendVariant()`, its path from a `ReadableImage` |
| `server/images/trash.ts` | `server/assets/store.ts` | `trashDay()`, `trashPath()` and `purgeTrash()`, for paths by row |
| `client/lib/imageUpload.ts` | `client/features/images/upload.ts`, `sizing.ts`, `orientation.ts` | `checkImageFile()`, `prepareImageUpload()` at 2,048 px, `checkImageUrl()`, `fitWithin()`, `outputType()`, `smaller()` and `honorsImageOrientation()` |
| `client/lib/imageWords.ts` | `client/features/images/errors.ts` | Hoard's words, Appendix C |

## Appendix H. The assurance case's requirements

| Requirement | Where it is met |
| --- | --- |
| What you can expect 1: an image outside a viewer's audience, and anything that points at it, never leaves the server | I (section 2), the image route and the page's `images` through `project.ts` (5.3, 5.11), the twins and canaries (12). Secrets' images: 4c. Exports: milestone 10 |
| What you can expect 6: quotas per account and campaign, size limits on every upload | Budgets, hourly limits, slots, the queue and the body's limits (section 7) |
| What you can expect 7: a proxy that refuses every private address for images fetched by URL | Section 5.5, squid's lists in Appendix B |
| What you can expect 8: images checked by contents, a short list of loaders, re-encoded and stripped of metadata | Section 5.4 |
| What you can expect 9: CSP and the browser's protections | The image's own headers (5.3), the CSP unchanged, no image loaded from another host, pasted HTML parsed where nothing loads (5.6) |
| Threat model: a hostile file as an upload, an image URL or pasted HTML | Sections 5.4 to 5.6 |
| Attacks: server-side request forgery, path tricks in file names, decompression bombs | Section 5.5, files named by the server's IDs and every path part checked (1), per-format limits before decoding (5.4, Appendix A) |
| Trust boundary: the app to the internet, every response hostile | Section 5.5 |
| Hashing: the queue keeps sign-ins from starving the pool sharp shares | sharp runs in the decoder child, with a pool of its own (5.4) |
| Authorization: an asset in a document belongs to the campaign and is readable by the caller | `planImages()`, `uses_make` and `image_refused` (5.7) |
| Rich text: a pasted image refused until images come, then an asset ID, fetched and re-encoded, never hotlinked | Sections 1, 5.5 and 5.6 |
| Projection: images served only to a viewer who reads a page or block that uses them, under random IDs, and a reuse revealing nothing | Sections 2, 5.3, 5.11 and the Reuse paragraph of section 1 |
| Projection: View as | The image route's `preview` (5.3, D-261208-117) |
| Projection: errors, limits and timing | Section 5.11's same answers |
| Projection: copies kept on a device | Section 5.8 |
| Share links: images served through the link, only those its view uses | Later, with share links (Appendix I) |
| Outbound requests: the public port's rules | Section 5.5 |
| Uploads and quotas: RaccoonVTT's pipeline, at most 100 million input pixels, `failOn: 'warning'`, oriented, WebP without metadata, a name no user sends, a fixed type with `nosniff` | Sections 1, 5.3 and 5.4, with the lower limits of D-261208-112 |
| Uploads and quotas: PDF handouts drawn by the browser | v1 (Appendix I) |
| Uploads and quotas: intake slots, a bounded queue, trickling bodies aborted | Sections 5.2 and 7 |
| Uploads and quotas: quotas per account and campaign, 1 GiB per campaign, uploads limited per session, address and campaign | Sections 3 and 7: budgets by page writer that fill the 1 GiB, and limits per account and per campaign's DM pages in place of per address (D-261208-115) |
| Uploads and quotas: uploads stop under 2 GiB free | Section 5.2, step 3 |
| Uploads and quotas: every collection has a bound | Images by their budgets and 5 KiB each, uses by 128 bytes each of page text, a body's 100 (section 7) |
| Imports re-processed as untrusted uploads | Milestone 10 (Appendix I) |
| OWASP A10, CWE-918 | Section 5.5 |
| OWASP CWE-434 | Sections 1, 5.2 and 5.4 |
| OWASP CWE-400 | Sections 5.4 and 7 |
| The operator: quotas set for the server's disk | Section 3 and docs/operations.md |
| Demo mode: large uploads and outbound fetches off | v1, with demo mode (D-261208-130) |
| API tokens: a creature's portrait for RaccoonVTT | Later (Appendix I) |

## Appendix I. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Secrets (milestone 4c) | `asset_uses` gains `source_secret`, its key becomes `(page_id, source_secret, asset_id)` with nulls not distinct, and `uses_read` adds the secret's audience, as `page_links` does. The split writes uses per source, the body and each secret, `checkBody()`'s 100 images count across the whole DM document, and the projection, twin and canary tests grow to images inside secrets. **Duplicate** copies a secret's uses with it |
| Co-editing (milestone 5) | Image nodes travel in the Yjs documents as any node. The uses sync runs on each snapshot the server stores, so I follows the stored body. Uploads stay HTTP and the adding state stays a decoration, so no update carries an image without its ID. Yjs's offline store keeps IDs, never bytes |
| Players (milestone 6) | A Player's pages gain audiences, and their images follow through the uses under R with no change. A Player who writes a party page adds images counted against their own budget, so `uses_make` admits, on party pages alone, the writer's own images, decided there. `IMAGE_BYTES_PER_PLAYER` is revisited with notes and the Journal, as `PAGE_BYTES_PER_PLAYER` is. `assets_make`'s `hoard_owns_only_me()` clause is revisited with the other `author` reads (OPUS-15) |
| Sessions (milestone 7) | An image in a log entry is a use of that entry, read under its audience |
| Search (milestone 8) | A description is indexed with its page's text under the page's audiences, and never matches for a viewer who cannot read the page |
| Stat blocks (milestone 9) | A creature's portrait is an image of its page, which RaccoonVTT's `defaultImage` names when a block is sent |
| Export, import and backups (milestone 10) | A member's export holds each image their projection reads, as its full file under `images/<id>.webp`, with Markdown's `![description](images/<id>.webp)`. An import runs every image through the upload pipeline into the importer's budget, counting entries and bytes as it reads. The backup service copies `campaigns/` and the trash's days after its dump, within the 48 hours, and the self-hosting guide shows the volume and RaccoonVTT's two host firewall rules on `br-hoard-egress`, which close the zero-TTL residual of section 5.5 |
| v1 | Map pages with a map's own sizes up to 8,192 px, pan and zoom, a pipeline number and limits of their own. Handouts from PDFs, drawn by the browser and uploaded as images. An image as its own secret, which 4c's secret blocks already hold. Pins on maps. A library of a campaign's images. Moving images. Share links serving the images their view uses. Demo mode turning fetches off and capping uploads. **Send to RaccoonVTT** with a portrait |
| The admin page (later) | A campaign's storage counts its image budgets beside its page text |
| Core (after milestone 10) | The URL check and fetch, the body intake, the slots, the queue, the window limiter, the guarded lookup and the per-format pixel limits move into a core tag reviewed with RaccoonVTT |
