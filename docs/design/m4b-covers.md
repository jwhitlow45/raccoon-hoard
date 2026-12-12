# Milestone 4b: cover images

Status: reviewed (2 rounds, consensus at `e8798716`), 2026-12-11, and built: both commits of section 13 are built, and [As built](#as-built) records where the build departs from this note. An addendum to [m4b-images.md](m4b-images.md), whose rules hold here unless this note says otherwise. It builds on that note's commits 1 to 3, images and their uses under row-level security, upload and serving, and images in the editor, all three built, and its two commits come after commit 3 and before commit 4 (section 13). It records the owner's decisions D-261211-5 and D-261211-17 and makes D-261211-101 to D-261211-114 (section 15). Its SQL ran on Postgres 17 after commit 2's `db/schema.sql`, as the owner and as the app's role, and its cover lookup was timed on a campaign of 5,000 pages ([Appendix C](#appendix-c-the-sql)).

[mvp.md section 3](mvp.md#3-pages-types-and-fields) gives the feature: "Every page can have one cover image, set from the page's header by an upload, a paste, an image's address, or an image already on the page. It appears wherever the page appears", its shape set by the page's type, "a small avatar in index rows and link chips, and in the `@` menu, link previews, search results, both homes and **Who knows what**", with a focal point that "whoever may edit the page drags", seen by "only the page's readers". [build-plan.md](build-plan.md) puts "cover images for every page type" in milestone 4b, and "alias names with an alias's own cover image" in 4c. The owner asked for it: "characters can have portraits added to the top of their notes like a profile picture, locations can have hero images, etc.", and chose to build it "Right after 4b". D-261211-5 records it: "Every page gets one optional cover, shaped by its type (a round portrait for Person, Character and Creature, a wide banner for Place, Faction, Quest, Lore and Session, a square picture for Item, the map or handout itself for Map and Handout), shown wherever the page shows (index, link chips, the `@` menu, previews, search, homes, Who knows what), with a focal point the DM drags, readable only by the page's readers, and later the token art sent to RaccoonVTT."

## Scope

- **In:** one optional cover a page, stored as a use of the page with a part of its own, so its image is read under m4b's I by the page's readers and its budget's writers alone, counted in its budget, kept alive by its use and swept 48 hours after its last use goes. A writer of the page sets, moves, describes and removes it from the page's header, from a new upload, a paste or an image the page's body already uses, through one route that checks the image as a save does. Each type has a shape, drawn at display from the cover's focal point, two numbers the writer sets by dragging or tapping. Every image gains a third file, `small`, for lists. The cover shows in the page's header, a type's list, mentions in a body and a pages field, the `@` and `[[` menu and the pages field's picker, hover previews, **Linked from**, **Who knows what** and the trash, and each of those answers carries a cover only for a page its viewer reads. **Duplicate** copies it, **Preview as** shows it as the previewed viewer sees it, and the projection's twin, canary and property tests grow to it.
- **Out**, each with its hook in [section 11](#11-hooks-for-later-milestones): a cover from an image's address (4b's commit 4), an alias's own cover and the true cover behind it (4c), covers on the homes (milestone 6), a Map page's map (7b), covers in search (8), the stat block naming a creature's cover as its portrait (9), covers in exports and imports (10), the token art **Send to RaccoonVTT** carries (v1), and later a zoom on the crop, covers in the desktop app and a PDF handout's first page as its cover.
- **Fixed by J** (mvp.md section 3, D-261211-5 and the owner's words above): one optional cover a page, its shape by type as D-261211-5 lists, a focal point set by dragging, never a second copy of the image, shown wherever the page shows and read only by the page's readers. "The same baseline rules regarding content should be followed as raccooon vtt. No ai art is a big one.": a cover is a picture a member uploads, pastes or picks from the page through m4b's pipeline, and Hoard generates, suggests and ships none. "Be sure to follow security best practices and all other high level policies from raccoon vtt.": m4b's rules for images hold for covers unchanged, and a cover adds no serving path and no policy.

## 1. Data model

`asset_uses` (m4b section 1) gains a part and three facts only a cover holds. No database outside development holds that table before this note's first commit, since milestone 4b reaches main in one pull request, so commit 1's `create table` changes in place, its key with it, and the database format stays 1 (D-261211-109).

```sql
create table if not exists asset_uses (
  campaign_id uuid not null,
  page_id uuid not null,
  part text not null default 'body' check (part in ('body', 'cover')),
  asset_id uuid not null,
  focus_x smallint check (focus_x between 0 and 10000),       -- ten-thousandths of the picture's width, from the left
  focus_y smallint check (focus_y between 0 and 10000),       -- and of its height, from the top
  description text check (char_length(description) <= 300),  -- '' for a decorative cover
  primary key (page_id, part, asset_id),
  -- m4b's two foreign keys, unchanged
  check (case when part = 'cover' then num_nulls(focus_x, focus_y, description) = 0
              else num_nonnulls(focus_x, focus_y, description) = 0 end)
);
create unique index if not exists asset_uses_cover on asset_uses (page_id) where part = 'cover';
```

**A cover is a use (D-261211-101).** A page holds at most one row of part `cover`, which the unique index keeps. It names an image of the page's own budget, as every use does, so `uses_make`'s check, I, the use trigger's count, the sweep, the trash, the locks of **Delete now** and the purge, the cascades and **Duplicate** take it as they take a body's image. An image may be a page's cover and in its body at once, as two rows and two uses. Removing the cover deletes its row, so an image no other use holds is unused from then and the sweep deletes it 48 hours later (m4b section 5.10).

**The focal point (D-261211-102).** Two numbers, `x` and `y`, each from 0 to 1 in the API, stored in ten-thousandths, RaccoonVTT's crop precision (`round()` in `client/features/images/crop.ts`): the point of the picture to center. Every frame shows the picture at cover scale, offset so the point sits at the frame's center and clamped at the picture's edges, as RaccoonVTT's `cropSourceRect()` draws a token's crop at zoom 1. `coverPosition()` in `shared/images.ts` turns the picture's size, the frame's aspect and the point into `object-position` percentages, so a frame of fixed aspect and any width needs no measuring, and the header, every list, **Move**'s previews and the export all draw through it. On an axis where the picture does not overflow the frame, the point cannot move, so a point very near a corner can still fall outside a round frame: a 2,048 × 512 picture with its point at (0.1, 0.1) lands at (16, 4) in a 40 px circle, inside it, where `object-position: 10% 10%` put it at (4, 4), outside, while a point at (0.02, 0.02) still lands at (3.2, 0.8). The server crops nothing, so a move or a change of type rewrites no file. A new cover starts at the middle, 0.5 and 0.5, as RaccoonVTT's `DEFAULT_CROP` does.

**The description (D-261211-103).** A cover's own words for someone who can't see it, 0 to 300 code points on one line, cleaned and refused as m4b's image node's `alt` is (section 5.6 there), `''` for a decorative cover. It lives on the use, since one image may be Mira's portrait on her page and a face in a crowd on another, and a cover need not be in the body whose node carries an `alt`. Picking an image of the body starts it at that node's `alt`.

**Counted bytes.** A use counts 128 bytes of its page's text (D-261208-107), and a cover also its description's UTF-8 bytes, at most 1,200, so `hoard_page_bytes()` sums `128 + octet_length(coalesce(description, ''))` over the page's uses. On the probe's page (Appendix C), a cover described in 15 bytes and a body use of the same image counted 271 bytes beside the body's 51. Every growth check counts the stored cover the same way (section 5.5).

**The page's type.** The shape follows the type at display (section 5.3), so **Change type** keeps the cover, its point and its description and stores nothing new.

**The small file (D-261211-104 to D-261211-106).** From this note's first commit, the decoder writes a third file for every image beside `full` and `phone`: `small`, WebP at quality 82, as `<image ID>-small-v2.webp`. Its size comes from the full file's in this order: the shorter side fit to 160 px, then the whole fit inside 640 px on the longer side, never enlarged, in whole pixels with each side at least 1 px, so a 4:3 picture's is 213 × 160, an 8:1 picture's 640 × 80 and a 2,048 × 1 picture's 640 × 1 (FABLE-13). `smallSize()` in `shared/images.ts` computes it for the decoder and for the header's `srcset`. It is made in the same job from the phone file the job just wrote, or from the full one when there is none, never from the original. `PIPELINE` becomes 2, the recipe of three files. `paths.ts` checks a size as `full`, `phone` or `small`, and `storedImagePaths()` names the small file, so the upload's placing, the mover, the trash and the orphan sweep take it with the others, while commit 6's backup script names it itself (section 11). Its bytes join the row's counted bytes, rounded to 4 KiB as each file is. Every image has one: a lane database made by 4b's commits 1 to 3 holds images of pipeline 1 and the old `asset_uses`, which this schema cannot upgrade, so it is made again (D-261211-106).

**Why a third file.** A type's list answers 100 rows at a time (`PAGE_LIST_SIZE`) and **Linked from** up to 500. Measured on 2026-12-11 on the design machine with Node 26.14.0 and the build's `sharp` 0.35.5, from pictures made by script of eight octaves of Gaussian noise, which keep detail at every scale and so compress worse than photos, a ceiling (the scripts and logs are kept outside the repository):

| Picture | Full, counted bytes | Phone, counted bytes | Small, counted bytes and time |
| --- | --- | --- | --- |
| 4:3, 4,032 × 3,024 | 2,048 × 1,536, 1,085,440 | 1,024 × 768, 352,256 | 213 × 160, 24,576, 16 ms |
| 16:9, 3,840 × 2,160 | 2,048 × 1,152, 802,816 | 1,024 × 576, 262,144 | 284 × 160, 28,672, 13 ms |
| 4:1, 8,000 × 2,000 | 2,048 × 512, 466,944 | 1,024 × 256, 143,360 | 640 × 160, 61,440, 14 ms |

So a list of 100 covers drawn from phone files would move up to 35 MB at this ceiling, about 10.6 MB with m4b Appendix A's 106 KB phone file, and a phone's screen of about 10 rows 1 to 3.5 MB. Drawn from small files a list of photos moves about 2.5 MB and a screen about 250 KB. The small file adds 1.7% to a photo's count at this ceiling and 10% to a 4:1 panorama's, and m4b Appendix A's 12 MP photo counts at most 709,632 bytes rather than 685,056, 3.6% more. 160 px covers a 48 px avatar on a 3× screen, and 640 keeps the square crop of a panorama up to 4:1 at 160 px. A member's 2 MiB holds three of that photo only if its small file counts 12,288 bytes or less, so commit 1 measures the small file of m4b's real photo fixture and restates m4b section 7's count of a member's photos if three no longer fit.

## 2. Row-level security

No policy changes. `uses_read` reads a cover under its page's R, so I, whose third clause reads `asset_uses` under that policy, admits a cover's image to exactly its page's readers, and its first two clauses to its budget's writers, as for a body's image. `uses_make` asks the page's W and an image of the page's own budget through `hoard_image_in_budget()` whatever the part, and `uses_delete` the page's W. The app's role gains insert on the four new columns and still has no update on `asset_uses`, so a move replaces the row (section 5.1). The probe ran each of these as the app's role: a DM's cover on a page hidden from the party, a Player reading the party page's cover, its point, its description and its image but nothing of the hidden page's, the Player's cover on the DM's page refused by the policy, and an update refused by the grant ([Appendix C](#appendix-c-the-sql)).

## 3. Settings

None. The small file counts in m4b's budgets and needs no setting.

## 4. Routes

Under `/api/campaigns/:id/`, with milestone 3's session check, CSRF hook and request limiter.

| Route | Who | Body, then answer | Limits |
| --- | --- | --- | --- |
| `POST .../pages/:pageId/cover` | a writer of the page | `{cover: {image, x, y, description}}` to set, move or describe it, or `{cover: null}` to remove it, then `200 {cover, updatedAt}` | the everyday 600 a minute |
| `GET .../images/:imageId/:size` (m4b's) | as m4b's | `size` may also be `small` | `images:read` |
| `GET .../pages/:pageId` (milestone 3's) | reader | gains `cover: {id, width, height, phone, x, y, description}`, or null | |
| A type's list, the matches, every link map, a preview, **Linked from**, **Who knows what** and the trash | as today | each page in them gains `cover: {id, width, height, x, y}`, or null | |
| `POST .../pages/:pageId/duplicate` (milestone 4's) | writer | the copy gains its source's cover | |

`shared/pages.ts` gains `PageCover` and `ListCover`, each with the picture's `width` and `height` from its image row, so a frame's offset is known before the picture loads. `shared/pageTypes.ts` gains `COVER_SHAPES`. The cover route meets `x-hoard-preview` with `400 previewing`, as every write does, and adds no error code ([Appendix B](#appendix-b-error-codes)).

## 5. Flows

### 5.1 Setting a cover

Whoever writes the page under W sets its cover (D-261211-108): a DM on a DM page, a Player or a promoted DM on their own only-me pages, and a Viewer none. The header's sheet (section 8) takes a picture from the device through m4b's upload route for the page, a paste of an image file or of Hoard's own copied image, handled as m4b section 5.6 handles one in the editor (its ID within the page's campaign and budget, else uploaded again), or an image the body uses, from the page answer's `images`. An upload answers an image unused until the cover route uses it, which m4b's 48 hours cover, so the sheet needs no upload path of its own (D-261211-110).

The cover route takes a save's steps for its one image, in this order:

1. The path's IDs, then the body: `image` a version 4 UUID in lower case, `x` and `y` numbers from 0 to 1, rounded to 4 places, and `description` cleaned as section 1 says, else `400 invalid_body`.
2. In the properties route's order (`setProperties()`, m3-pages.md section 5.3): `requireWriter()` under the campaign's lock in shared mode, `403 read_only` for a Viewer and `409 campaign_archived`, then the page `for no key update` under W, `403 read_only` for a reader who does not write it and `404 not_found` for anyone else, then `409 page_in_trash`.
3. `planCover()`, as `planImages()`: the image must be among the images of the page's own budget readable under I. Any other ID, missing, swept, of another budget or of another campaign, answers `400 image_refused` with `ids` holding it, the same for each, and nothing is written.
4. `hoard_lock_images()` on the old cover's image and the new one, in ID order, then the old row deleted and the new one inserted, whose trigger counts the uses, then `updated_at` raised and the page's counted bytes set again, their growth, counted as `grows()` counts a save's (section 5.5), meeting the page's budget (`409 page_space`) and the free-disk stop (`507 storage_full`).
5. `200 {cover, updatedAt}`, the cover read back through `projectCover()`, and the log line.

`{cover: null}` deletes the row and answers `{cover: null}`. A cover equal to the stored one, image, point and description alike, or `{cover: null}` with none stored, writes nothing, keeps `updated_at` and logs nothing, as `setProperties()` does when nothing changed, and answers the stored state. The last write wins, as for properties, and the same request sent twice leaves the page as the first did, so a retry after a lost answer is safe. A cover is set online alone, for D-261208-120's reason: the controls are off offline with words, and a device copy never holds a cover.

### 5.2 Who reads a cover

I stays the whole rule. A cover's image serves to its page's readers through the cover's use, and to its budget's writers. Every answer that names a page with its cover reads it in `project.ts` through one fragment, `COVER`, a lateral join from the page's row to its `cover` use under R and to its image under I ([Appendix C](#appendix-c-the-sql)). It joins the rows an answer sends, after its limit, as `WHO_KNOWS_SQL` reads titles: the type list, the matches, the `@` menu's recent pages, previews and **Linked from** pick their rows first, so the lookup runs once a row sent, not once a candidate. On a campaign of 5,000 party pages, each with a cover, as the app's role, a type's list of 101 and the menu's 8 recent pages took 12 to 19 ms with `COVER` before the limit, its lookup run 5,000 times, against 1.8 to 2.5 ms without covers, and 2.2 to 2.8 ms with it after the limit. The lists already read pages under R, so a list carries a cover only for a page its viewer reads, and a page the viewer cannot read, hidden again, in the trash for a reader or of a departed owner, is absent with its cover's ID, point and description. The cover adds no row, count or order to any list. **Preview as** reads covers as the previewed viewer through the previewable routes, and the client puts `preview` on every cover's address, as on a body image's (m4b section 5.8). **Hide again** stops a cover at the next request unless a page its reader still reads uses the image, and m4b section 5.1's residual of the browser's private cache holds as stated. The cover route's `image_refused` names only the ID sent (m4b section 5.11).

### 5.3 Shapes and display

| Type | Shape | In the header |
| --- | --- | --- |
| Person, Character, Creature | a round portrait | 72 px above the title under 768 px, 112 px beside it from 768 px |
| Place, Faction, Quest, Lore, Session | a wide banner | across the column above the title, 3:1 under 768 px and 4:1 from 768 px, with no cap on its height, so the aspect `coverPosition()` draws at holds at every width (FABLE-14) |
| Item | a square picture with 8 px corners | as a portrait |
| Map, Handout | the picture whole | under the title row, at most the column's width and 70% of the window's height, `object-fit: contain`, its height kept from its facts before it loads |

`COVER_SHAPES` in `shared/pageTypes.ts` maps each of the 11 types to its shape (D-261211-107). Lists draw the small file alone, lazily, in a square frame, round for the three portrait types and with 6 px corners for the rest, centered on the focal point through `coverPosition()`: 40 px in a type list's row, 28 px in the menu and **Linked from**, 32 px in **Who knows what** and the trash, and 1.25em before the name in a mention and in a pages field's chip, so the line keeps its height. A `[[` link stays words in its sentence (D-261211-111). In a type list and the menu every row keeps the avatar's slot, holding the type's mark where the page has no cover, so the names line up. A hover preview shows a banner type's cover, or a Map's or a Handout's, across the card's top at 3:1 from the phone file, and a portrait or a square at 48 px beside the title from the small file.

The header's `<img>` lists the three files in `srcset` with their widths and gives `sizes` the width it is drawn at, its frame's widened by the crop, so a portrait on a phone takes the small or the phone file. Its `alt` is the cover's description, `""` when there is none, read as decorative. A list's avatar has `alt=""`, since the page's name beside it says what it is.

### 5.4 Map and Handout

Both types exist on main, with fields alone (m3-pages.md Appendix B). Their cover is "the map or handout itself": the picture whole under the title, at most 2,048 px like every image, so a DM can put a letter the party found or a region's map on its page now, while lists center it on its focal point. Milestone 7b gives a Map page its map, an image of a map pipeline with sizes up to 8,192 px, and pan and zoom in place of the whole picture, and decides how the map and the cover relate, through the hook of section 11. A PDF handout, in v1, draws each page as an image, and its first page may become its cover.

### 5.5 Duplicate, the trash, members and the body's save

**Duplicate** writes the copy's cover with the source's image, point and description, read under W in the copy's transaction beside its body's uses (m4b section 5.7), since a copy is of its source's budget (D-261211-112). Moving a page to the trash keeps its cover, **Restore** brings it back to its readers, and **Delete now**, the purge and the cascades take it with the page after its before-delete trigger locks its images. Departures, role changes and account deletions treat a cover as m4b section 5.9 treats a body's image. Commit 3 reads `asset_uses` in four places that mean the body, and each holds to part `body`: `planImages()`, the sync's delete, `projectImages()` and `copySource()`, which feeds **Duplicate**'s `insertUses()`. And `grows()` in `server/pages/body.ts`, which reads no use, newly counts the stored cover (FABLE-15). So a save never touches the cover, the page answer's `images` stays the body's, and **Duplicate** copies the cover once, through its own row, whether its image is also in the body or not. `grows()` compares a save's new count with `text_bytes`, which holds the cover, so it counts the stored cover's 128 bytes and its description's on both sides, and the free-disk stop sees every save's real growth: below the floor, a save that grows a page with a cover by a few bytes is refused, and an unchanged or shrinking one passes. The cover route's growth check counts the same way. Commit 1 here adds each filter commit 3 left out, with tests.

## 6. Locks and races

1. The cover route keeps a save's order (m4b section 6, rule 1): the campaign's lock shared, the page's row, the two images in ID order through `hoard_lock_images()`, then the page's budget row. A save of the same page waits on the page's row, so a cover write and a body write serialize and each image's `uses` stays exact. A cover write on page P that swaps image A for B, beside a save of page Q that swaps B for A, takes both images in one order.
2. The sweep holds the campaign's lock exclusively, so a cover write never inserts a use of an image it is deleting. An image picked after its 48 hours went, from a sheet left open for days, meets `image_refused` and the sheet's words.
3. **Delete now** takes the campaign's lock exclusively, so it never runs beside a cover write.
4. Two writers setting one page's cover at once: the later commit wins, each answer carries the cover it set, and each writer's page shows the other's at its next read.

m4b's two-connection swap gets a cover on one side, and its randomized saves test grows to covers set, moved, removed, picked from the body, duplicated, trashed, restored and deleted for good, with m4b section 6's invariants, its "each body's image IDs equal its page's uses" read as uses of part `body`, and two more: a page holds at most one cover, and a cover's image is of its page's budget.

## 7. Limits

| Bound | Value | When reached |
| --- | --- | --- |
| A page's cover | one | a second replaces the first |
| A description | 0 to 300 code points on one line | `400 invalid_body` |
| The focal point | 0 to 1 each, rounded to 4 places | `400 invalid_body` past the bounds |
| Counted | 128 bytes and the description's bytes of the page's text, and the image in its budget as m4b counts it | `409 page_space`, and m4b's `image_space` at the upload |
| The small file | the shorter side fit to 160 px, then inside 640 px on the longer, never enlarged, each side at least 1 px | |
| Cover lookups | one for each row an answer sends, after its limit | |
| Reads | a list of 100 rows asks at most 100 small files against m4b's 3,000 a minute a session | `429 rate_limited` |

## 8. Screens

They follow ux-pass.md section 2 and m4b section 8: phones first, 44 px targets and 16 px fields, labels that never wrap, one crest-yellow action per area, words with every icon, color never alone. [Appendix A](#appendix-a-screen-states-and-words) gives the words.

- **Page actions** (⋯) gains **Add a cover** for a writer while the page has none.
- **The cover**, for a writer, opens on a tap its menu: **Change cover**, **Move**, **Description** and **Remove cover**. For a reader it is the picture alone.
- **Add a cover** (a sheet on a phone, a dialog from 1,024 px): **Choose a picture**, the primary action, "Or use one from this page" with the body's images as 64 px tiles from their small files when it has any, and a paste anywhere in the sheet. A chosen picture opens **Move**.
- **Move**: the whole picture with a round marker at the focal point, which a drag or a tap puts and the arrow keys move by 1%, or 10% with Shift, and beside it the header's frame and a 40 px avatar, each drawn through `coverPosition()` in its real mask, round included, so the writer sees what readers see, then **Description** and **Save** and **Cancel**. The marker is a button named with its place in words, so a screen reader and a single tap both set it.
- **Removed**: "Cover removed." with **Undo**, which sets it again while its image lives.
- **Offline**: **Add a cover** and the cover's menu off, with "You can change the cover once you're back online." **Preview as**: no controls.
- **Refusals** show in the header's status line, as milestone 3's do.

The browser tests take each type's header and each list's avatar at 320, 360, 390, 768 and 1,280 px with a 3:4, a 4:1 and a 100 px picture and an 80-character title, and fail on sideways overflow, a wrapped label, a target under 44 px or a name that does not line up with its row's neighbors.

## 9. Logs

One info line, `page cover changed`, with `campaignId`, `pageId`, `accountId` and `imageId`, null when removed. No line holds a cover's description or point, and the log canaries add a cover's description through the route.

## 10. Where the code comes from

New in Hoard: the part and the cover's columns, the cover route with `planCover()`, `COVER` and `projectCover()` in `project.ts`, the small file with `smallSize()`, `coverPosition()`, `COVER_SHAPES`, the header's cover, the sheet, **Move** and the avatars. From RaccoonVTT at `282963d130ec`, copied with a header naming that commit and its path: `cropSourceRect()` from `client/lib/tokenView.ts` into `shared/images.ts`, at zoom 1, which `coverPosition()` turns into `object-position` percentages. RaccoonVTT's zoom, its stored crop and `CropEditor.tsx` are not copied (D-261211-102). RaccoonVTT makes each size from the original, and Hoard makes the small file from the phone file (D-261211-105).

## 11. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| 4b's commit 4, fetch by address | The sheet gains "Or paste its address" with **Add**, which calls the fetch route for the page and then the cover route, hidden while `IMAGE_FETCH` is off, and outside images pasted into the sheet are fetched as in the editor. Its Fetch by address row takes a cover by address |
| 4b's commits 5 and 6 | The sweep takes a removed cover's image 48 hours after its last use through `uses`, and its Cleanup row adds a removed cover. `docker/backup-images.sh`, which runs in the Postgres image without Node, builds each pipeline 2 row's `<id>-small-v<pipeline>.webp` name in its own file list beside the full and phone ones, and its Backups row adds a test that a backup holds three files an image and a restore puts all three back |
| Secrets and true values (4c) | An alias's own cover. Setting an alias moves the page's cover, in the same transaction, to a true cover, a use of part `true_cover` whose read adds the true title's audience as `uses_read` grows for secrets, so the real face never reaches a reader of the alias, and the alias may take a cover of its own as the page's cover. Revealing the real name reveals the true cover with it, **Remove alias** makes it the page's cover again, the unique index holds one row of each of the two parts, and m4b's planned key for secrets becomes `(page_id, part, source_secret, asset_id)`. **Preview as**, **Who knows what** and the twins follow |
| Co-editing (5) | A cover is no part of the Yjs document: it stays an HTTP write, the last winning, and reaches other open tabs at their next read or with the page's change notice |
| Players (6) | The homes' **Pinned** and **Favorites** rows take `COVER`. Whether a Player who writes a party page sets its cover from their own budget follows `uses_make` there, decided with images |
| Maps (7b) | A Map page's map is a use of part `map`, of a map pipeline with its own sizes and a small file, under the same I. 7b decides whether a Map page with no cover shows its map's small file in lists, with the cover left for a crest or a view |
| Search (8) | Results and the `⌘K` box take `COVER`, and a cover's description is indexed with its page's text under the page's audiences |
| Bestiary (9) | A creature's stat block names its page's cover as its portrait |
| Export and import (10) | A member's export holds each cover its projection reads as `images/<id>.webp`, named with its point and description beside the page, and an import runs it through the pipeline into the importer's budget |
| **Send to RaccoonVTT** (v1, mvp.md section 20) | It carries the cover's full file as the creature's portrait and token art, from a page the sender reads, with its point as RaccoonVTT's token crop `{cx: x, cy: y, zoom: 1}` unchanged, since both center and clamp alike |
| Later | A zoom on the crop, which would need larger files in lists. The desktop app keeps the small files of the covers its member reads, under its rule for image bytes on a device |

## 12. Tests

m4b's suites and file names, and its fixtures made by script.

| Requirement | Test | Suite |
| --- | --- | --- |
| Schema | `asset_uses` with its part, key and columns applied twice to a fresh database and once to milestone 4's fixture, the check refusing each cover fact alone and each pair of them on a body use, and a cover missing each fact, a point outside 0 to 10,000, a description past 300 code points, another part and a second cover on a page, while a page's body use and cover of one image pass, and `hoard_page_bytes()` counting 128 bytes a use and a cover's description | integration |
| Catalog and no scope | The insert grant naming the new columns, no update on `asset_uses`, the policies unchanged and the policy-text test as before | integration |
| Image access | m4b's model grown to covers: I for every member and every preview admitting a cover's image to exactly its page's readers and its budget's writers, a cover across budgets refused by `uses_make`, and a Viewer and a non-writer refused every insert | property, integration |
| The cover route | Set, moved, described and removed, each sent twice, an equal cover and `{cover: null}` with none stored writing nothing and keeping `updated_at`, from an upload, from the body and the same image again, `image_refused` alike for a missing, swept, other budget's and other campaign's ID with nothing written, `invalid_body` for a point outside 0 to 1, a description too long or with a control character, U+2028 or U+2029, a ZWJ emoji passing, `403 read_only` for a Viewer, `409 campaign_archived`, the page's `403 read_only` or `404 not_found` and `409 page_in_trash` in the properties route's order, `409 page_space`, `507 storage_full`, `400 previewing`, a cross-site request, every role and a made-up ID | integration |
| Saves and uses | A body save keeping the cover, an image in both the body and the cover counted twice and used while either stays, `projectImages()` listing the body's alone, **Duplicate** copying the cover with its point and description, of a page whose cover is also in its body and of one whose cover is not, below the disk floor a body save that grows a page with a cover by a few bytes refused and an unchanged or shrinking one passing, the trash keeping it, **Delete now** and the purge dropping it, a removed cover marking its image unused | integration |
| Races | m4b's two-connection swap with a cover on one side, a cover write beside a save of the same page, the sweep beside a cover write, and m4b's randomized saves test grown to covers with section 6's invariants | integration, property |
| Projection | The page, a type's list, the matches, a link map, a preview, **Linked from**, **Who knows what** and the trash each carrying the cover the model gives, for every viewer and preview, and a change confined to covers of pages a viewer cannot read changing none of their answers. A plan test: the cover's lookup runs once for each row sent, not once a candidate, for the type list, the matches, the recent pages, previews and **Linked from** | property, integration |
| Cover cost | On a campaign of 5,000 pages with covers, a type's list of 101 and the menu's 8 recent pages as a Player and as a DM, bounded by the lookup count alone, the plan test's, which `COVER` before the limit fails by 5,000 lookups against 101, with the median of 7 runs with covers and without recorded in As built, not bounded, since a ratio of two medians near 2 ms moves on a busy machine (FABLE-16) | integration |
| Twins | The cover route joins `TWIN_ROUTES`. The twins differ in the covers of pages the viewer cannot read, their images, points and descriptions, and in images only those covers use, and every list route answers alike | property, integration |
| Canaries | A hidden page's cover ID, point and description in no answer and no log line | integration |
| The small file | `smallSize()` giving 213 × 160 for 2,048 × 1,536, 640 × 80 for an 8:1 picture, 100 × 100 for 100 × 100, and 640 × 1 for 2,048 × 1 and 1 × 640 for 1 × 2,048 (FABLE-13), pipeline 2 writing three files, the small one at that size, made from the phone file or the full one, its bytes in the row's count, the image route serving `small` with m4b's headers and the same `404`, `paths.ts` refusing any other size, and the mover, the trash and the orphan sweep moving the small file | unit, integration |
| Shapes and display | `COVER_SHAPES` pinned for the 11 types. `coverPosition()` equal to `cropSourceRect()` at zoom 1 on random pictures, frames and points, a 2,048 × 512 picture with its point at (0.1, 0.1) landing at (16, 4) in a 40 px frame, inside the circle, a point at each corner, and pictures wider than, taller than and equal to the frame. The header's `srcset`, `sizes` and `alt`, and the lists' `alt=""` | unit, property |
| Screens | Section 8's widths and pictures, **Move** by drag, tap and arrow keys with its previews in their real masks, **Undo**, the offline words, no controls in a preview, and no `securitypolicyviolation` | browser |
| Flows end to end | A DM gives Mira Vell, a Person, a portrait from a file and moves its point, shares her with Bree, who sees the portrait in the header, the People list and a mention, then hides her again, after which Bree's list and mention lose it and the image answers `404`. The DM makes a body image a Place's banner, previews as Bree and as a Viewer, changes the Place to a Map and sees the picture whole, and duplicates it. Bree gives her own Character a portrait | browser |

## 13. Build plan

Two commits, after m4b's commit 3 (`feat(editor): add images to a page with a description`) and before its commit 4 (`feat(images): add an image from its address through the egress proxy`), on the same bookmark, each with its tests, FEATURES.md, docs/operations.md where it changes, and the assurance case's claims it makes true, from "must" to "does", with links (D-261211-113).

1. `feat(images): give each page a cover that only its readers receive`, with the part, the columns, the key, the unique index, the grant and `hoard_page_bytes()`, commit 3's four reads held to part `body` (`planImages()`, the sync's delete, `projectImages()` and `copySource()`) and `grows()`, which newly counts the stored cover, the small file with `smallSize()` and `PIPELINE` 2, `paths.ts` and `storedImagePaths()`, the image route's `small`, the cover route with `planCover()`, `COVER` after the limit in every answer of section 4 and `projectCover()` in the page answer, each with the picture's size, **Duplicate**'s cover, the shared types and `COVER_SHAPES`, the log line, the twin route, and the Schema, Catalog and no scope, Image access, The cover route, Saves and uses, Races, Projection, Cover cost, Twins, Canaries and The small file rows. It measures the small file of m4b's real photo fixture, and restates m4b section 7's count of a member's photos if three no longer fit in 2 MiB. docs/operations.md says each image has a small file and what it adds to a budget and the disk, and the assurance case's Images bullet names a page's cover.
2. `feat(ui): show a page's cover in its header and wherever the page is listed`, with `cropSourceRect()` copied and `coverPosition()`, the header's cover in its type's shape, **Add a cover**, the sheet with its paste, **Move**, the description, **Undo**, the offline words, the avatars in each list, mention and field chip and preview, and the Shapes and display, Screens and Flows end to end rows. FEATURES.md describes covers.

Commit 4 then adds the address to the sheet (section 11). Each commit adds its subsection to an As built section of this note.

## 14. Choices the sources leave open

Where the sources leave room and no owner decision was needed, the design chooses in these places, each explained where it is made: the small file's 160 and 640 px (1), 4 decimal places (1, 5.1), the header's frame sizes and ratios, the avatars' sizes, the slot that keeps names aligned and the preview's layout (5.3), the cover's menu and the sheet (8), the arrow keys' steps (8), the log line (9), and the words (Appendix A).

## 15. Decisions

Decided as the owner would, from the sources and earlier decisions. Each names what it rejected and why.

- **D-261211-101. A cover is a use of its page with a part of its own, `cover`, in `asset_uses`.** Rejected: a column on `pages`, which I, the use count, the sweep, **Duplicate** and the cascades would each have to read as a second path, and which 4c's hidden true cover could not use, since every reader of a page reads its row. Also rejected: a table of covers, the same second path. Why: everything m4b built for images follows uses, so a cover is read, counted, kept and swept with no new path, and the policies hold it for a route that forgets to.
- **D-261211-102. The focal point is two numbers on the cover's use, centered in every frame and clamped at the picture's edges by one shared function, never a cropped copy, starting at the middle.** Amended in round 1 (COV-ASTRA-03, FABLE-12): `object-position: x% y%` kept the point inside a frame's rectangle but could hide it behind a round portrait's clipped corner. Limit: on an axis where the picture does not overflow the frame, the point cannot move, so a point very near a corner can still fall outside a round frame, which **Move**'s masked previews show. Rejected: `object-position` from the point's fractions, for that reason, RaccoonVTT's zoom and stored crop per token, since a zoom needs larger files than lists receive and a crop stored per frame goes stale at a change of type, and a cropped file for each shape, a second copy. Also rejected: a portrait's default above the middle, a guess, and finding faces on the server, a new model and dependency on the hostile file's path for what the writer sets with one tap. Why: RaccoonVTT's `cropSourceRect()` at zoom 1 is the rule, so the header, the lists, the previews and the token art draw the same pixels.
- **D-261211-103. A cover's description lives on its use and counts in its page's text.** Rejected: the body node's `alt`, absent when the cover is not in the body, a description on the image's row, one text for every page that uses it, and the page's title as `alt`, which repeats the name beside it. Why: m4b's alt text rule holds for a cover, and every collection has a bound counted where its writers read it.
- **D-261211-104. Every image gets a small file at upload, its shorter side fit to 160 px, then inside 640 px on its longer side.** Rejected: lists drawing the phone file scaled down, up to 35 MB for one list at the measured ceiling, a small file made only when an image becomes a cover, a decode at the cover's write with its own slots and queue, and RaccoonVTT's token thumbnail, 128 px on its longer side, under which a 4:1 banner's square crop holds 32 px. Why: section 1's numbers, a photo counting 1.7% to 3.6% more, and any image of a page may become its cover.
- **D-261211-105. The small file is made from the phone file, or the full one, not from the original.** Rejected: RaccoonVTT's sizes each made from the original, which decodes a hostile file a third time and adds up to that decode's time to every upload. Why: the phone file is the server's own WebP of at most 1,024 px, read in 13 to 16 ms, and the hostile file meets no more decodes than m4b gives it.
- **D-261211-106. No image of pipeline 1 is carried forward: a lane database made by 4b's commits 1 to 3 is made again.** Amended in round 1 (FABLE-7). Rejected: a job that makes the missing files, and a `small` that serves a pipeline 1 image's phone file, since such a database also holds the old `asset_uses`, which this schema cannot upgrade. Why: milestone 4b reaches main in one pull request, so only development databases hold such images.
- **D-261211-107. Each type's shape is fixed in shared code and applied at display, Map and Handout show the picture whole, and a change of type stores nothing.** Rejected: a shape chosen per page, which mvp.md does not ask for, and storing the shape, which a change of type would leave wrong. Why: D-261211-5's list, and the type already says it.
- **D-261211-108. Whoever writes the page sets its cover, not the DMs alone.** Rejected: reading D-261211-5's "a focal point the DM drags" as DMs only, which leaves a Player's Character without the portrait the owner asked for. Why: mvp.md's "whoever may edit the page", and D-261208-105 gives Players images on their own pages.
- **D-261211-17. Any writer of a page sets and moves its cover, not DMs alone (the owner's question, confirming D-261211-108).** Why: mvp.md section 3 says "Whoever may edit the page", and D-261211-5's "the DM drags" described the common case, not a rule. A Player's cover on an only-me page reaches no one else. Both reviewers agree. Rejected: DMs only.
- **D-261211-109. Commit 1's `create table` for `asset_uses` changes in place, with its key.** Rejected: an upgrade step for databases made by commits 1 to 3, which only development holds. Why: m4b reaches main whole, and the schema tests still apply it to a fresh database and to milestone 4's.
- **D-261211-110. One route sets, moves, describes and removes a cover, through m4b's upload route for new pictures, the last write winning.** Rejected: a route for each action, an upload route of covers, a cover in the properties route, whose answer and checks are the fields', and a revision to compare, which one value does not need. Why: the properties route's rule (m3-pages.md section 5.3), and a request equal to what is stored writes nothing, so a repeat leaves the page as the first did.
- **D-261211-111. Covers show in the header, a type's list, mentions and pages fields' chips, the menu, previews, Linked from, Who knows what and the trash, decorative in lists, and a `[[` link stays words.** Rejected: an avatar inside every `[[` link, which breaks a sentence's line, and leaving Linked from and the trash out, which mvp.md's "wherever the page appears" covers. Why: D-261211-5's list, with the homes and search when they come.
- **D-261211-112. Duplicate copies the cover with its point and description.** Rejected: a copy without a cover. Why: a copy is of its source's budget and starts as its source looks, as its body's images do.
- **D-261211-113. Covers are two commits, after m4b's commit 3 and before commit 4, and commit 4 adds the address.** Rejected: one commit, whose server and screens would be reviewed as one, and building after commit 6, which the owner's "Right after 4b" and D-261211-5 place sooner. Why: each commit lands a whole step, as m4b's commits 2 and 3 do.
- **D-261211-114. Removing a cover offers Undo, and its image waits 48 hours.** Rejected: asking first, a step for a choice the 48 hours already make safe. Why: milestone 3's **Delete page** has **Undo**, and m4b's sweep keeps the image for it.

## As built

Where the build departs from this note, commit by commit, and why.

### Commit 1: give each page a cover that only its readers receive

- **The cover route also takes `page:writes`.** Section 4 names the everyday 600 a minute alone, but every route that writes a page takes milestone 3's `page:writes` too (m3-pages.md, section 4), and the cover route raises `updated_at` and the page's counted bytes, so its 121st write in a minute answers `429 rate_limited` as the properties route's does.
- **The route's order.** The session's binding comes first, as the body save's does (D-261202-34), then the path's IDs, then the body, then `page:writes`, then section 5.1's steps 2 to 5 in `setCover()` (`server/pages/cover.ts`).
- **The server refuses a description and cleans none.** Section 5.1's step 1 reads "cleaned as section 1 says, else `400 invalid_body`". The server holds a description to an image node's `alt` rule and refuses what breaks it, as `checkBody()` does for an `alt`: past 300 code points, a control character, U+2028 or U+2029, and, since the column stores what it is given, text that is not well formed (`CoverBody` in `shared/pages.ts`). The sheet cleans what is typed or pasted with `cleanDescription()` first, in commit 2. A point is rounded to 4 places by the same schema and stored in ten-thousandths.
- **Where the pieces sit.** `planCover()`, `storedCover()`, `sameCover()`, `writeCover()`, `insertCover()` and `STORED_COVER_BYTES` live in `server/pages/images.ts` beside the save's plan and sync, the one file outside `project.ts` that may read uses. `sameCover()` compares the stored image, point and description in its statement and selects the image's ID alone, so no description leaves the database for a write. `server/pages/projectSource.test.ts` lets that file also select a cover's counted bytes, `sum(128 + octet_length(description))`, and never its text. `lockPage()` and `touch()` in `server/pages/pages.ts` are exported for `setCover()`.
- **The growth check reads `hoard_page_bytes()` itself.** Once the old row is gone and the new one in, and before the bytes are stored, the page grew exactly when `hoard_page_bytes()` passes its stored `text_bytes`, which counts the cover's 128 bytes and its description's as section 5.5 says, so below the free-disk floor a cover that grows the page answers `507 storage_full` and rolls back, and one that moves, shrinks or goes passes. Then `storeBytes()` meets the page's budget (`409 page_space`).
- **`COVER`'s form.** A type's list and the menu's recent pages and matches join the cover to their own limited rows in a subquery, and the matches keep their order's keys as columns of those rows, so the rows keep their order once joined. Linked from joins covers in a materialized step over the pages it sends, so the lookup runs once a page rather than once a sentence. Who knows what and a preview join over the rows they send, and a link map and the trash, which have no limit, over each row. `RECENT_PAGES_SQL`, `MATCHES_SQL` and `PREVIEW_SQL` sit apart, as `LINKED_FROM_SQL` and `WHO_KNOWS_SQL` do.
- **Duplicate locks the cover's image with the body's in one call.** The copy's images, the cover's among them, are locked in ID order through one `hoard_lock_images()` call before any use is written, then the body's uses go in and the cover's row after them (`insertCover()`).
- **The small file.** The decoder writes it at exactly `smallSize()`'s size with `fit: "fill"`, so the decoder and the header's `srcset` agree to the pixel, from the phone file it just wrote or the full one, with sharp's own timeout and `failOn: "warning"`. The job names a fourth temporary file, deleted however the job ends. `storedImagePaths()` names a small file for every image, since no image of pipeline 1 is carried forward (D-261211-106), and the seeded images of every test helper are of `PIPELINE` 2. The small file row's mover, trash and orphan sweep come with commit 5 of m4b-images.md, which builds them: until then only the upload's placing takes the small file, and the path tests pin its name.
- **Measured: the small file of m4b's photo fixture.** m4b Appendix A's 12 MP photo is the probe's blurred Gaussian noise (`t.noise(4032, 3024).jpeg({quality: 90})` in `server/images/probe.ts`). Decoded three times through `decodeFile()` on the build machine, its small file of 213 × 160 held 246 to 266 bytes, one 4 KiB block, since blurred white noise averages to flat grey at 160 px, and the decode took 367 to 377 ms in all. So Appendix A's photo counts 685,056 + 4,096 = 689,152 bytes, three hold 2,067,456 and fit in 2 MiB, and m4b section 7's "a member's 2 MiB about 3" stands. Section 1's octaves of noise, which keep detail at 160 px, are the ceiling: there the small file counts 24,576 bytes and three such photos, 2,128,896 bytes, would not fit, and a real photo sits between the two. The fixture's full file now holds 958 to 966 KB against Appendix A's 577 KB, which round 0 made outside the repository with its own noise, so the count above uses Appendix A's own files and the small file measured here.
- **Measured: the cover's cost (FABLE-16).** `server/pages/coverPlans.itest.ts` bounds each answer by its lookups alone, as a Player and as a DM on 5,000 party pages each with its own cover: at most one lookup and one cover read a row sent, for a type's list by name and by last change, the matches for a key every page holds, the recent pages, a preview, Linked from of 600 linking pages and Who knows what. It prints the median of 7 runs as a Player on the build machine, with covers against the same campaign without: a type's list of 101 by name 2.51 ms against 1.89, and the menu's 8 recent pages 1.75 ms against 1.45, near Appendix C's.
- **Tests the rows did not name.** A race of **Duplicate** beside a save of another page that adds the copy's two images, in both ID orders, since the random saves test never caught a Duplicate that locked only the body's images (`server/http/coverRaces.itest.ts`). `SeedWorld` gains `covers`, seeded as uses of part `cover`. The random saves test counts each kind of cover step and fails when a run reached none.
- **Section 12 rows.** Schema: `server/pages/imageSchema.itest.ts`. Catalog and no scope: `server/campaigns/rls.itest.ts`, `server/campaigns/catalog.itest.ts` and the grant's refusals in `server/images/access.itest.ts`. Image access: `server/images/access.itest.ts`, with Appendix C's runs, and `server/images/access.prop.itest.ts`, whose model holds covers. The cover route, Saves and uses, and the routes' Canaries: `server/http/pageCover.itest.ts`. Races: `server/http/coverRaces.itest.ts` and `server/http/saves.prop.itest.ts`, with the invariants of section 6 and their planted faults. Projection: `server/pages/project.prop.itest.ts`, with a world of covers and hidden covers set, moved, described and removed, and `server/pages/whoKnows.prop.itest.ts`. Projection's plan test and Cover cost: `server/pages/coverPlans.itest.ts`. Twins and the twins' Canaries: `server/fixtures/twins.ts`, `server/http/twins.prop.itest.ts` and `server/http/routes.itest.ts`. The small file: `shared/images.test.ts`, `server/images/decoder.test.ts`, `server/images/paths.test.ts`, `server/images/limits.test.ts`, `server/images/budgets.itest.ts` and `server/http/images.itest.ts`. `COVER_SHAPES` is pinned in `shared/pageTypes.test.ts` now, and the body's rules in `shared/pages.test.ts`. The Shapes and display, Screens and Flows end to end rows are commit 2's.
- **Outside the server.** The answers' shared types gain `cover`, so three client files that build a menu's row for a page just made give it `cover: null`, and the client's tests that build a page, a link map, a list row, a preview, a Linked from row or a Who knows what entry gain `cover: null` too. Nothing the client draws changes until commit 2.
- **Carried fixes.** From m4b's reviews: the catalog's guard map (OPUS-7, FABLE-6, m4b-images.md's As built), `hoard_keep_image()`'s comment on its callers' lock order (OPUS-8), Appendix D's `unsupported_webp` row naming a frame's unknown chunks (B2-OPUS-5), docs/operations.md's long line (B2-OPUS-6), and `oddFrameWebp("stillThenFrames")`, a still by its flags with its picture and then two frames, which the walk passes as 2 frames and only the decoder's pages check refuses (B2-FABLE-15). From this note's review: the small file's 1 px floor (FABLE-13), the four reads and `grows()` (FABLE-15), and the Cover cost row's bound (FABLE-16), each now in the sections above.
- **FEATURES.md** says every page can have a cover through the server's API, which only its readers receive, and that every image has a small file for lists. docs/operations.md says what the small file adds to a budget and the disk, what a cover counts and its log line. The assurance case's Images claim names a page's cover, with the uses' rules and the small file made from the server's own file, with links.

### Commit 1's review fixes

Round 1 of the build review (hoard-m4b-covers1), at consensus, with its follow-ups fixed in their own commit before commit 2.

- **The log canary reads each line without its request time (COV1-FABLE-1).** `server/http/pageCover.itest.ts` checked a cover's point, such as `0.1357`, against the log's whole text, where Fastify's `responseTime` floats can hold the same digits, about one run in 65. `logHolds()` parses each line and drops `responseTime` alone before it looks, so a point anywhere else in a line still fails the test, and a test plants a line whose time holds a point's digits, which the old check fails.
- **Smaller fixes.** FEATURES.md and docs/operations.md say the small file is at most 160 px on its shorter side and 640 px on its longer, never enlarged (COV1-OPUS-1), and docs/operations.md gives the small file's share as measurements of detailed test pictures, up to about 4% of a photo's count, varying with size and detail (COV1-ASTRA-01). `SMALL_IMAGE_BYTES` and `insertImage()` in `server/itesting.ts` say theirs is a seeded count, not an upload's (COV1-OPUS-2). The image route's comment names the small file (COV1-FABLE-2). This note's status line says m4b's commits 1 to 3 are built (COV1-FABLE-5), and commit 1's As built says the session's binding comes first as the body save's does (COV1-FABLE-6). `e2e/images.e2e.ts`'s `uses()` reads uses of part `body` (COV1-FABLE-9). `COVER_POINT_START` is the sheet's starting point (COV1-FABLE-7).

### Commit 2: show a page's cover in its header and wherever the page is listed

- **A banner has no cap on its height (FABLE-14).** Section 5.3's 240 px would have cut a 3:1 banner where the column is wider than 720 px, and with it the aspect `coverPosition()` draws at. The cap is gone, so a banner keeps 3:1 under 768 px and 4:1 from it at every width. In the campaign's layout the column is at most 607 px wide under 640 px and 439 px from 640 to 767 px, where the index stands beside it, so a 3:1 banner stands at most about 202 px tall, and a 4:1 one at most 190 px. A browser test measures the frame at 752, 760 and 767 px.
- **Every list keeps the avatar's slot.** Section 5.3 asks it of a type's list and the menu. **Linked from**, **Who knows what** and the trash keep it too, holding the type's mark, the index's colored square, where a page has no cover or its picture cannot load, so every list's names line up, which the browser tests check in each. In **Linked from** the avatar sits inside the link, so a short name still makes a whole target. A mention and a pages field's chip draw nothing where a page has no cover, so a sentence keeps its words.
- **Move holds the description.** Section 8 lists **Description** after Move's previews, so Move ends with the description's field in m4b's words, filled from the picture's own: an image of the body starts at its node's `alt`, a pasted copy at its own, a new upload empty. **Description** in the cover's menu opens the sheet at that field alone. **Move** keeps room for its off-center words while they are hidden, so the sheet never grows, and the picture never shifts, under a finger mid-drag. Its words show when a frame shows the point more than 1% of the frame off its center, the header's or a list's, so also for a point off the middle on an axis where the picture cannot move.
- **The sheet's paste reads no HTML.** The page's Trusted Types let only ProseMirror's policy parse pasted HTML, so a paste into the sheet reads the first `img` tag's attributes as text (`firstImageTag()` in `client/lib/coverPaste.ts`) and classifies them with the editor's own `PastedImages.read()`: Hoard's copy of an image of this campaign and budget is that image, by its ID, and any other copy, or a `data:` picture, is uploaded again. A copy wins over a file beside it, then an image file. An outside address is dropped with the editor's "Some pasted images couldn't be added. Upload them instead." until commit 4 fetches it. An image of this budget the page answer does not list gets its size from its full file, which only its readers receive.
- **Where words show.** An upload's refusal shows in the sheet in m4b's Appendix C words, and a cover write's refusal in the sheet while it is open and in the header's line once it closes. `image_refused` takes the sheet back to **Choose a picture**. Leaving the sheet takes its words with it. The cover's menu is a panel under the header, as the page's menu is. **Add a cover** and the cover's menu are `aria-disabled` offline, not `disabled`, so a tap says why, as **Image** does.
- **How the client holds a cover.** `client/lib/covers.ts` holds a screen's uploads and writes, one of each at a time, with **Cancel** aborting the upload and its late answer placing nothing, and a model test, `client/lib/covers.prop.test.ts`, with named invariants. A write's answer reaches the page through the store's `cover` event, which shows it at once with a read behind it, as a change of audience does. `client/lib/coverView.ts` holds the header's frames, `srcset` and `sizes`, the avatars and the preview's banner, and `client/components/coverAvatar.ts` the avatars, made with `createElement` so the body drawn without the editor draws a mention's avatar as the editor's view does. The menu learns its campaign (`PageMenu`'s `campaignId`) and a mention its cover's address (`LinkView`'s `coverAddress`), and a page picked from the menu shows its cover in its mention at once.
- **`sizes` follows the campaign's layout.** The header's `sizes` gives a portrait's side widened by the crop, and a banner's or a whole picture's the column's width in the layout's bands: the window less its padding under 640 px, less the index from 640 px, less the properties panel from 1,024 px, and 760 px at most.
- **A preview's banner** draws the phone file when the picture has one, which a list's cover does not say, so the client reads it from the picture's size, since the decoder writes a phone file only for a picture over 1,024 px.
- **Tests the rows did not name.** A cancelled upload's late answer opens nothing, a cover whose image was swept refuses **Undo** with Appendix A's words, a mention's avatar keeps its line's height, and a drag lands where the finger or the pointer goes, which caught the sheet growing under it.
- **Section 12 rows.** Shapes and display: `shared/images.test.ts` (`cropSourceRect()` held to RaccoonVTT's at zoom 1, `coverPosition()` against the browser's own rule on random pictures, frames and points, the 2,048 × 512 picture's (16, 4), each corner, and pictures wider than, taller than and of the frame's shape), `client/lib/coverView.test.ts` (the header's `srcset`, `sizes` and `alt`, the lists' `alt=""`, the corners and the previewed viewer in every address), and `shared/pageTypes.test.ts` from commit 1. Screens and Flows end to end: `e2e/covers.e2e.ts`, each shape's header with a 3:4, a 4:1 and a 100 px picture and an 80-character title and each list's avatar at 320, 360, 390, 768 and 1,280 px, **Add a cover**, its upload with **Cancel**, **Move** by tap on a phone and drag on a laptop and by the arrow keys with its previews' masks, **Description**, **Remove cover** and **Undo** at each width, the offline words, a paste, a refusal, a preview with no controls, the flows of the DM and Bree, and no policy violation, Trusted Types error or unrevoked `blob:` address. The sheet's paste: `client/lib/coverPaste.test.ts`. The writes: `client/lib/covers.test.ts` and `client/lib/covers.prop.test.ts`.
- **FEATURES.md** describes covers: the shapes, **Add a cover**, **Move**, the description, **Undo**, the offline words and where covers show. The assurance case says a previewing tab names its viewer in every cover's address and shows no cover control, a cover never reaches a device copy, and the sheet's paste parses no HTML, with links.

### Commit 2's review fixes, round 1

Round 1 of the build review (hoard-m4b-covers2), its 20 adopted items fixed in one commit, with D-261212-1 to D-261212-3.

- **The sheet's rim is the sheet (COV2-FABLE-1, COV2-OPUS-1).** The dialog carried the padding and the safe area, so a press there landed on the dialog itself, which the sheet took for its backdrop, and the sheet closed with its pick. The padding is the content's now, as in Sharing's sheet and the invite code's, and a press closes the sheet only when it began and ended outside the dialog's box, so a selection dragged out of it closes nothing. Both looks size by `dvh`, as the other sheets do (COV2-OPUS-6).
- **One opening of the sheet is a store of its own (COV2-ASTRA-01, COV2-ASTRA-02, COV2-FABLE-2, COV2-FABLE-3).** `client/lib/coverSheet.ts` holds what the sheet does, apart from how it draws. Each pick, paste, cancel and leave starts a new attempt, and the continuation of an older one changes nothing. So a cancelled upload whose drawing in the browser ends late, a step no abort reaches, and a pasted image's facts read after another pick no longer reset what the sheet shows. A save's answer closes only the sheet that sent it, and only while that sheet shows. **Add a cover** opens nothing while a cover write is out, as the cover's menu does, so no second sheet waits on the first one's answer. In the browser that guard makes the old save's close unreachable, so the unit test reaches the close directly. A pick by paste clears the last words as a tile does, and every `blob:` address is revoked once nothing shows it.
- **A small picture shown whole is still a touch target (COV2-ASTRA-03).** A writer's Map or Handout cover is a button at least 44 px on each side, as wide as the picture when the picture is wider, with the picture whole in its middle.
- **Move's frame fits a thin picture (COV2-OPUS-12, COV2-FABLE-11).** Move's frame is at least 44 px on each side, the picture's own box is centered in it, and a press maps to the picture's box, so a tap sets a 2,048 × 1 picture's point. The marker stands in the frame over its point, placed with the frame's width in `cqw`. The picture fills its box exactly (`object-fit: fill`), since a thin picture's smaller files keep 1 px on their short side. That gives each file a shape of its own, which `contain` drew at half the box's width. Move's preview of a Map's frame stops at 160 px tall, so a tall, thin picture no longer draws thousands of pixels tall.
- **The preview card measures itself (COV2-ASTRA-04).** The card goes by its height as drawn, measured before the browser paints it: below the link when it fits there, else above when it fits there, else on the side with more room and cut to it. It never covers the link or leaves the window.
- **Focus (COV2-OPUS-2, D-261212-2).** As the sheet opens, its step's control takes the focus: **Choose a picture**, Move's marker or the description's field. Each later step gives it to its heading (`tabIndex={-1}`), or in Move to the marker. As the sheet closes, the header's **Cover** takes it, or **Page actions** when the page has no cover. **Undo** takes it after **Remove cover**, and **Cover** again after **Undo**, each only while the focus has nowhere else to be. Enter in Move's description saves, as in **Description**.
- **A writer's cover is described (COV2-OPUS-3, COV2-FABLE-5).** The button keeps its name, "Cover", and `aria-describedby` names a visually hidden copy of the description.
- **The paste reader (COV2-OPUS-4, COV2-OPUS-5, COV2-FABLE-4).** `firstImageTag()` reads the paste in one pass. The first `<img` that whitespace, `/` or `>` follows is the tag, its attributes are read once, and a tag or a quoted value the paste never closes reads as no picture. 256 KB of unclosed tags now take milliseconds, where the old pattern took seconds. `&nbsp;` decodes to U+00A0.
- **No state outlives what it shows (COV2-OPUS-8, COV2-FABLE-8).** The sheet and the cover's menu go when the cover goes under a step that needs it, or when the page can no longer be written here. So neither opens again by itself, and the header's line and the sheet read the same open flag.
- **`srcset` lists each width once (COV2-OPUS-9).** A smaller file as wide as a larger one gives way to it, so a 100 px picture lists its full file alone, and so does a 1 × 2,048 one. Move's previews ask for the width they draw at, widened by the crop as the header's own are (`movePreviewSizes()`, COV2-OPUS-10).
- **Only the primary pointer moves the point (COV2-OPUS-11).** A second finger and a mouse's other buttons leave it, and only the pointer that began a drag ends it.
- **The off-center words (D-261212-3).** "The picture can't move further this way, so this part sits off center." in `client/lib/coverWords.ts` and Appendix A.
- **Smaller fixes (COV2-FABLE-9, COV2-FABLE-10).** `shapeOf()` is gone. `onConnection()` and `useOnline()` live in `client/lib/connection.ts`, and `accountId()` in `client/lib/session.ts`, each shared with the editor. `phoneSize()` lives once, in `client/lib/imageAddress.ts`, and the sheet reads `hasPhone()`. A comment says why the marker's colors are literals. `imageAddress()`'s comment names the small file, the page menu's comment the cover, and m4b-images.md's status line says commits 1 to 3 are built.
- **Tests.** `client/lib/coverSheet.test.ts` drives the sheet's store over the real cover controller: a cancelled upload that ends after a second began, a refused one after another pick, an image's facts that answer after a pick or after the sheet went, a pick by paste's words, the old save, `image_refused`, leaving mid-upload, and the offline words. `client/lib/covers.prop.test.ts` keeps the state at `end()` and compares each later one with it, with a dismissal among its steps, and holds what the page is told to the accepted answers that landed while the screen stood, so a doubled `changed()` and a `#set()` without its ended guard each fail it. `client/lib/coverPaste.test.ts` gains `&nbsp;`, `<img-x>`, unclosed tags and a time bound on 256 KB of hostile tags, and `client/lib/coverView.test.ts` the widths listed once, 1 × 2,048 among them, and Move's `sizes`. `e2e/covers.e2e.ts` gains round 1's browser tests: the rim at 390 and 1,280 px, the late upload with its drawing held, a copy of a real editor image from another page read from its file and that read held past a tile's pick, **Add a cover** while a save is out, `image_refused` back to the pick, the cover gone under its menu and its sheet, the keyboard alone, the pointer filter, 20 × 20 and 2,000 × 20 headers, 2,048 × 1 and 1 × 2,048 in Move, the preview near both edges and in a 400 px window, and a cover that cannot load in the header, a list, a mention and a preview. The flows wait for the list's empty words rather than a pause, a previewed list names its viewer in every avatar's address, and the screens test says "each shape's header".

## Appendix A. Screen states and words

Every screen can also meet m4b's and milestones 3 and 4's words: `campaign_archived`, `page_in_trash`, `read_only`, `page_space` and `storage_full` keep theirs, and the upload's refusals keep m4b's Appendix C.

| Screen | Primary action | States, with their words |
| --- | --- | --- |
| Page actions | None | **Add a cover**. Offline, off, with "You can change the cover once you're back online." |
| The cover's menu | None | **Change cover**, **Move**, **Description**, **Remove cover**, each off offline with the same words |
| Add a cover | **Choose a picture** | "Add a cover" or "Change cover". "JPEG, PNG, WebP or GIF, up to 10 MB." "Or use one from this page". "Uploading…" over the chosen picture, and **Cancel** |
| Move | **Save** | "Drag or tap the part to center." Under the previews when the point cannot reach a frame's center: "The picture can't move further this way, so this part sits off center." The marker: "Center of the cover, 30% across, 50% down". "In the header" and "In lists" over the two previews, each in its real shape. **Cancel** |
| Description | **Save** | m4b's: "Describe this image for someone who can't see it", placeholder "A rusted key on a velvet cushion", "280 of 300" from 250, **Cancel** |
| Removed | **Undo** | "Cover removed.", then "Cover is back." |
| A cover that cannot load | None | The type's mark in the frame, and in the header "This image isn't available." |

The refusal words, in the header's status line:

| Code | Words |
| --- | --- |
| `image_refused` | "That picture isn't available to this page. Choose another." |
| `invalid_body` | "That cover couldn't be saved. Try again." |

The words, beside m4b's and ux-pass.md's glossary:

| Say | Not |
| --- | --- |
| Cover | Hero image, banner image, thumbnail, avatar |
| Move, the part to center | Crop, focal point, focus |
| Description | Alt text |

## Appendix B. Error codes

The cover route adds no code. It answers milestone 3's and m4b's: `invalid_body` (400), `image_refused` (400, with `ids`), `read_only` (403), `not_found` (404), `campaign_archived`, `page_in_trash` and `page_space` (409), `storage_full` (507), milestone 3's `429 busy` for a deadlock or serialization failure, and milestone 4's `400 previewing`. The image route's `small` answers m4b's `404 not_found` for every refusal, a size other than `full`, `phone` or `small` among them.

## Appendix C. The SQL

Run on Postgres 17 on 2026-12-11, and again after round 1's check: commit 2's `db/schema.sql` with these changes, applied twice to a fresh database, then the checks of section 12's Schema row as the owner, each cover fact alone and each pair refused on a body use and each fact missing refused on a cover, and section 2's reads and writes as the app's role, each answering as section 2 says.

```sql
-- Which page uses which image: its body's images, written by the server from the body at every save
-- (m4b-images.md, section 5.7), and its cover (m4b-covers.md, section 1), with the cover's focal point and
-- description, which only a cover holds.
create table if not exists asset_uses (
  campaign_id uuid not null,
  page_id uuid not null,
  part text not null default 'body' check (part in ('body', 'cover')),
  asset_id uuid not null,
  focus_x smallint check (focus_x between 0 and 10000),       -- ten-thousandths of the picture's width, from the left
  focus_y smallint check (focus_y between 0 and 10000),       -- and of its height, from the top
  description text check (char_length(description) <= 300),  -- '' for a decorative cover
  primary key (page_id, part, asset_id),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  foreign key (campaign_id, asset_id) references assets (campaign_id, id) on delete cascade,
  check (case when part = 'cover' then num_nulls(focus_x, focus_y, description) = 0
              else num_nonnulls(focus_x, focus_y, description) = 0 end)
);
create index if not exists asset_uses_asset on asset_uses (asset_id);
create unique index if not exists asset_uses_cover on asset_uses (page_id) where part = 'cover';

-- hoard_page_bytes(): each use counts 128 bytes, and a cover its description's too.
              + coalesce((select sum(128 + octet_length(coalesce(u.description, ''))) from public.asset_uses u
                           where u.page_id = p.id), 0))::int

-- The grant: insert on the cover's columns, and still no update, so a move replaces the row.
  execute format('grant select, insert (campaign_id, page_id, part, asset_id, focus_x, focus_y, description), delete '
                 'on asset_uses to %I', app);
```

`COVER`, joined to the rows an answer sends, `l`, after its own statement's order and limit, each row a page already read under R. Its image is read under I too, which I's third clause makes the same set, and a list answers `id`, `width`, `height`, `x` and `y`:

```sql
select l.*, cover.*
  from (select p.id, p.campaign_id, p.title -- and the rest of the answer's columns
          from pages p
         where p.campaign_id = $1 and p.type = $2 and p.trashed_at is null
         order by p.title, p.id limit 101) l
  left join lateral (
    select a.id as cover_id, a.width, a.height, a.phone, u.focus_x, u.focus_y, u.description
      from asset_uses u join assets a on a.campaign_id = u.campaign_id and a.id = u.asset_id
     where u.campaign_id = l.campaign_id and u.page_id = l.id and u.part = 'cover') cover on true
 order by l.title, l.id
```

In the probe's campaign, with a party page and a page only its DM reads, each with a cover, the fragment answered both covers to the DM, the party page's alone to the Player, and the party page's alone to the DM previewing as the Player.

**The cost.** A campaign of 5,000 party pages of one type, each with its own cover, timed with `explain (analyze, buffers, timing off)` as the app's role, the median of 7 runs:

| Answer | Viewer | No cover | `COVER` before the limit | `COVER` after the limit |
| --- | --- | --- | --- | --- |
| A type's list of 101 by name | Player | 2.5 ms | 19.2 ms, 5,000 lookups | 2.8 ms, 101 lookups |
| The menu's 8 recent pages | Player | 1.9 ms | 19.3 ms, 5,000 lookups | 2.3 ms, 8 lookups |
| A type's list of 101 by name | DM | 1.9 ms | 12.4 ms, 5,000 lookups | 2.4 ms, 101 lookups |
| The menu's 8 recent pages | DM | 1.8 ms | 12.4 ms, 5,000 lookups | 2.2 ms, 8 lookups |
