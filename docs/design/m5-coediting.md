# Milestone 5: live co-editing

Status: design, 2026-12-22, revised after review round 1 (hoard-m5-design, four reviewers, no consensus, about 70 findings in groups A to M). It builds on main at `9737e553`, where milestones 3, 4, 4b and 4c are built: pages, the editor and its device copies, audiences, the per-viewer projection, **Preview as**, images, secrets stored apart from the body with their Yjs anchors, alias names and true values. The owner decisions it relies on are in [section 15](#15-decisions): D-261222-12 to D-261222-15 from the round's dispositions, and D-261222-101 to D-261222-157, where the round amended or replaced 101, 102, 104, 106 to 109, 111 to 118, 120, 121, 123, 125 to 128 and 131. The design was probed twice on 2026-12-22 ([Appendix F](#appendix-f-measured-numbers)): the first probe set the edit pacing, the room budget and the compaction rule, and the second settled undo, the binding's metadata and the sizes of inbound edits, resyncs and full pages.

[build-plan.md](build-plan.md) gives the milestone as "Yjs documents for page bodies and secrets, sync over the WebSocket with a permission check on every message, presence, and storage". The features come from [mvp.md section 14](mvp.md#14-collaboration-and-notifications) ("everyone who may edit a page edits it at once, and each person's cursor shows with their name and color", "The people on a page show by name beside **Saved**, such as "Corin is reading", only to others who can read that page", "A secret block syncs only to devices allowed to read it, and a DM's cursor inside a secret shows only to the secret's readers", "A member who may only read a page receives every change live and cannot send one"), its phone rules ("The connection recovers on its own: it reconnects and catches up without a reload, edits made while offline are kept on the device and sent on reconnect, and a banner appears only after a few seconds offline"), section 5's reveal "right away, with a notice", and [exploration.md section 4](exploration.md#4-the-visibility-model)'s rules 1, 2, 7 and 8 and its stack rows. The rules that bind them are the [assurance case](../assurance-case.md)'s What you can expect items 1, 3, 6, 8 and 9, its trust boundaries for WebSocket messages and co-editing updates, Complete mediation, its sections The projection and its side channels (Presence, The shared document itself, Who else reads a page), Rich text and links, Live co-editing, WebSocket and Logs, its Security decision 1, and its rows for CWE-352, CWE-1385, A08 and CWE-400. [Appendix H](#appendix-h-the-assurance-cases-requirements) maps each to the part of this note that builds it. Milestones 3, 4, 4b and 4c hold unless this note says otherwise, and their hook rows for milestone 5 are each met here: [m3-pages.md Appendix H](m3-pages.md#appendix-h-hooks-for-later-milestones), [m4-audiences.md Appendix H](m4-audiences.md#appendix-h-hooks-for-later-milestones), [m4b-images.md Appendix I](m4b-images.md#appendix-i-hooks-for-later-milestones), and the socket rows of [m1-accounts.md](m1-accounts.md#appendix-g-hooks-for-later-milestones) and [m2-campaigns.md](m2-campaigns.md#appendix-g-hooks-for-later-milestones). RaccoonVTT at `8f2aff5f790f` is the model for the socket (`server/rooms/ws.ts`, `connection.ts`, `actor.ts` and `budgets.ts`, `server/local/guard.ts`, `client/state/socket.ts` and `timing.ts`, and their tests). It keeps no shared document, since its design notes reject a CRDT that "cannot keep secrets", and [Appendix G](#appendix-g-departures-from-raccoonvtt) lists where Hoard departs from it.

## Scope

- **In, milestone 5a (live documents):** one WebSocket per tab for the open campaign, checked at the upgrade, with caps, budgets, heartbeats, close codes and reconnects. One serial executor per campaign that orders every open, change of access, recheck, edit and store. A page opened over the socket, with one Yjs document for its body and one for each secret its viewer may read. Writers' edits checked on a scratch copy, Yjs structure first, then the schema and the document's bounds, corrected by the server, and relayed as the update the server's own document emits, to the sender too. Readers who may only read receiving every change and sending none. Stores with the work a save does today, which retire the save route. Selective undo over the page's documents. Access kept exact through holds on the executor. **Preview as** live. Device copies as Yjs differences with a JSON copy beside them, which merge across devices and tabs, so the tab lock retires. The property, twin and catalog tests grown to every message.
- **In, milestone 5b (presence and notices):** who is on a page, by name beside **Saved**, under D-261222-12, cursors between co-editors with each person's name and color, and the reveal notice, with the panel's widening words "right away, with a notice".
- **Out**, each with its hook in [Appendix I](#appendix-i-hooks-for-later-milestones): titles, Other names, fields and true values changing live (a page shows them from its next read, and from a `revealed` for its member), party pages Players write and the cursors they see (milestone 6), **New for you** and **Recent changes** (milestone 6), the live log (milestone 7), search over stored text (milestone 8), the desktop app's offline sync (later), version history per audience and push notices (v1).
- **Fixed by J** (mvp.md sections 5 and 14, exploration.md sections 4, 7 and 12, its decision 4, ux-pass.md rules 3 and 4, D-261206-14, D-261206-42, D-261206-46, and the assurance case): live co-editing ships in the first release, everyone who may edit a page edits it at once, and a member who may only read receives every change live and sends none. One document per page body and one per secret, so a connection syncs only what its viewer may read, and the body holds no marker of a secret. A DM's cursor inside a secret shows only to the secret's readers, and the people on a page show by name only to others who can read it, while a chosen Player never learns who else reads a page. Audiences, roles and anchors live in rows only the server writes, and every stored label is the server's. Every update is validated, bounded and authorized on the server before it is applied, stored or relayed, garbage collection stays on, and messages are never logged. The upgrade needs an exact Origin match and the session cookie, a socket's membership is checked again every 60 seconds and at once on every membership, role or audience change, and sockets are capped at 8 a session, 16 an address and 400 a server. One process serves the app, the API and the socket. A reveal reaches each player's device at once with a notice. An account that stops being a DM loses its device copies of DM pages. The connection recovers on its own, offline edits are kept and sent on reconnect, and a banner shows only after a few seconds. Phones first, and color never alone.

## 1. Data model

These go into `db/schema.sql` in commit 3, in the same run, with the grants of section 2 ([Appendix E](#appendix-e-the-schemas-security-sql)). No release has shipped, so the database format stays 1 (D-261206-9).

```sql
alter table pages add column if not exists ydoc_id uuid;         -- the body's history, new each time the server builds the body's state from JSON
alter table page_secrets add column if not exists ydoc bytea;    -- the secret's Yjs state, null until its page is first opened live
alter table page_secrets add column if not exists ydoc_id uuid;  -- the secret's history, new each time the server builds its state from JSON
create table if not exists page_deleted_secrets (                -- IDs of a page's deleted secrets, so a replayed add cannot bring one back (D-261222-15)
  campaign_id uuid not null, page_id uuid not null references pages (id) on delete cascade,
  id uuid not null, deleted_at timestamptz not null default now(), primary key (page_id, id));
-- Commit 4, once the save route is gone:
alter table pages drop column if exists body_save;
```

- **The documents.** Each page has one body document and one per secret, each a `Y.Doc` holding one `XmlFragment` named `prosemirror`, as 4c pinned. The body's state stays in `pages.body_ydoc` and each secret's goes in `page_secrets.ydoc`. Garbage collection stays on in every document the server or a client makes, so deleted text does not survive in a stored state or an emitted update, and a source test fails any `gc: false`. A secret's anchor stays a Yjs relative position into the body's state on the secret's row, `assoc` −1, which only the server writes, and `at` stays the index each store resolves it to, which JSON reads use.
- **Histories, one a document (D-261222-111).** `pages.ydoc_id` names the body's history and `page_secrets.ydoc_id` each secret's. The server makes a new one each time it builds that document's state from JSON, with a client ID drawn at random for that build (D-261222-152), and only for the documents it builds, so a change confined to a secret never touches the body's history and no body reader can tell. Nothing made against another history merges into a document. The load rule for each case is in [Appendix J](#appendix-j-loads-builds-and-histories), and `finish-restore` sets every history ID to null, so a tab or a device copy from before a restore never pushes back what the restore rolled back (D-261222-151).
- **JSON stays the snapshot.** `body` and each secret's `body` stay the stored JSON every other read uses: page answers, **Linked from**, hover excerpts, **Duplicate**, search and export. Each store writes them from the documents it stores, after its corrections are in the documents, with the states, in one transaction, so JSON and states never disagree at a commit.
- **Revisions.** `body_rev` stays, raised by one at each store, and is the room's guard: a store writes `where body_rev = <the revision the room loaded or last stored>`. `bodyRev` leaves every answer, and `body_save` and save IDs retire with the save route in commit 4 (D-261222-110).
- **Deleted secrets.** `page_deleted_secrets` keeps each deleted secret's ID for 90 days, written by the store that deletes it, purged with the page and counted at 64 bytes a row in `hoard_page_bytes()`. An `add` naming one is answered as deleted (D-261222-15).
- **Counted bytes.** `hoard_page_bytes()` adds each secret's state and each deleted secret's row beside the body's state it counts since 4c, so states count against the DMs' budget or an owner's 2 MiB, whose writers read them whole. lz4 compresses `page_secrets.ydoc` where the server has it.
- **In memory, one process.** Each socket's session, account, campaign, role and tab. The **access table**: each socket's open pages, at most one subscription a page, with the documents and the mode (read or edit) the projection gave it, and for a preview the previewed viewer. The **rooms**, one for each page a writer has open, holding its decoded documents, unstored edits, the store's timers and an estimate of its states' bytes. Each campaign's **executor** (section 5.2). None of it is a source of truth for access: the table is filled from the projection and kept exact by section 5.9.

## 2. Row-level security

The policies do not change. A socket reads and writes through the same functions as the routes, in transactions with the socket's account and campaign set by `withScope()`, and a preview's through `withReadOnlyScope()` with `hoard.preview` set to the previewed viewer, so R, W, the secret's own policy and I decide what it opens, rechecks and receives as facts, as they decide what a route answers.

- The app's role gains `update (ydoc_id)` on `pages`, `update (ydoc, ydoc_id)` on `page_secrets` and insert and select on `page_deleted_secrets` under policies that follow its page's W and R, and loses `update (body_save)` with its column.
- States are read only in `server/pages/project.ts`, as `body_ydoc` is today: `projectSource.test.ts` adds `page_secrets.ydoc` to the columns no other file may select, and a room loads each document through `projectLive()`, under the scope of a viewer who opens it, so a state is only ever read for someone the policies let read it.
- **Edit mode** is W, no preview and the page outside the trash (D-261222-150). A page in the trash opens in read mode for its writers, and an edit that would put a secret in a page with an owner is refused at the edit as `invalid`, as a save refuses it today.
- **Who a store runs as.** A store runs as the account of the newest accepted edit in it whose writer still writes the page, checked again under the campaign's lock in shared mode as a save is today. With none, it runs as a writer of the page with a subscription in edit mode, and a room's first store after a build runs as the writer whose open loaded it. With no writer left, D-261222-13 applies.

## 3. Settings

None. The socket's limits are constants in `shared/live/limits.ts`, as RaccoonVTT keeps its own, and `PUBLIC_ORIGIN`, already required in production, is the one origin the upgrade accepts. The startup lock of section 6 has a switch only the test helpers pass, never a setting. docs/operations.md gains the front end's part: the reverse proxy or tunnel must pass WebSocket upgrades on the same origin (cloudflared and Caddy do by default, nginx needs the `Upgrade` and `Connection` headers), its idle timeout must be past the 30-second ping, a second server process on the same database refuses to start, and a proxy may log each connection's address.

## 4. Routes and messages

- **`GET /api/campaigns/:id/live`** upgrades to the socket. All checks run in the route's `preHandler` before the upgrade, and a refusal is an HTTP answer: the exact Origin (`403 cross_origin`), a session (`401 no_session`), membership read under the policies, an unknown campaign and one the account left answering alike (`404 not_found`), and the socket caps (`429 too_many_sockets`). The everyday limiter counts it, and the preview header is refused on it (`400 previewing`).
- **Messages** are JSON text frames, each checked against a closed zod union with explicit bounds, with Yjs bytes in base64. A binary frame, a frame that does not parse, a type outside the union, a message before `hello`, and no `hello` within 10 seconds close the socket `4003`. The 1 MiB `maxPayload` bounds what the server receives, and an edit too large for one frame arrives in pieces (section 5.6). [Appendix A](#appendix-a-messages) gives every message and its bounds.
- **From the client:** `hello`, `open` and `close` a page, `edit` (a page's updates and the row changes that go with them), `here` (5b) and `ping`.
- **From the server**, each of one class (section 5.15): socket messages (`welcome`, `pong`, and `refused` or `closed` for a page with no subscription), subscription messages (`opened`, `update`, `stored`, `unstored`, `refused`, `facts`, `mode`, `reset`, `closed`, and `presence` in 5b), and member messages (`revealed` in 5b).
- **Retired:** `POST /api/campaigns/:id/pages/:pageId/body`, with its save IDs, `409 page_changed` and the `bodyRev` of every answer, in commit 4. The route catalog drops it, places the upgrade in `SOCKET_ROUTES`, whose messages the socket twins cover, and has every route that changes data declare its hold (section 5.9).

## 5. Flows

### 5.1 The socket

A tab opens one socket while a campaign is open and moves it when the campaign changes. The cookie is `SameSite=Strict`, so a cross-site page cannot carry it, and the Origin must equal `PUBLIC_ORIGIN` exactly, a missing Origin and `null` refused, so a page of another site cannot open a socket in a member's name. The upgrade is a GET, which the CSRF hook passes, so the `preHandler`'s Origin check is the socket's own gate, as in RaccoonVTT. A browser socket cannot send `x-hoard-session`, so `hello` carries the session ID the tab holds, and one that differs from the cookie's closes `4001`. `hello` also carries the protocol version, and an older client closes `4005` and reloads once nothing is unsaved.

The server pings every 30 seconds and ends a socket that did not answer the last ping. The client pings every 25 seconds and gives up after 10 seconds without a pong. After a close or a lost connection the client reconnects after 250 ms, doubling to 5 seconds, each wait within 30 percent either way, at once when the browser comes back online or the tab becomes visible, and with its cap raised to a minute for `4011`. A banner shows only after 3 seconds without a connection. `4001` reads the account and the campaign again before any reconnect, and `4003` and `4005` never reconnect ([Appendix B](#appendix-b-close-codes-and-refusals)).

### 5.2 The campaign's executor

Every task that reads or changes who sees what in a campaign, or a document of it, runs on that campaign's **executor**, one at a time, in the order the tasks arrived (D-261222-132): a socket's admission to the campaign, `open` and `close`, each hold with the write it covers and its recheck, the 60-second check, each edit, each store, and a room's load and unload. Because nothing on the executor interleaves, an open never reads before a change of access and joins after its recheck, two rechecks never apply out of order, and an open served while a room is loaded takes the room's documents and joins its relay set in one step. A task that needs several campaigns, an account's deletion, takes their executors in ascending campaign ID, the order the database's campaign locks use. Each executor holds at most 1,000 waiting tasks, and a socket whose task would pass that closes `4011`.

A task's database transaction records `pg_current_xact_id()` first. When a COMMIT's answer is lost (`CommitOutcomeUnknown`), the task keeps the executor and reads `pg_xact_status()` of that ID until it says committed or aborted, for at most 10 seconds, and acts on what it says. When it cannot tell, a hold closes every subscription it covers with `gone` and a store resets its room (section 5.8), and `stored` goes out only after a commit the server confirmed (D-261222-133).

Every 60 seconds the executor checks each socket of its campaign: its session, its role, and with one query a viewer (each account and each previewed viewer) whether the policies still let it read each open page and secret and write each page in edit mode. It applies what it finds as a hold's recheck does, so a change made by another process, such as the admin command's `delete-campaign`, `sign-out` or `delete-account`, reaches open sockets within a minute.

### 5.3 Opening a page

`open` runs on the executor. It reads the page under the viewer's scope through `projectLive()`: R for the page, edit mode (section 2), and each secret's policy. An unreadable page, a preview this socket may not ask for, and a page the campaign does not hold all answer `closed` with `gone`. Otherwise the socket joins the access table for the page, the body and each secret the viewer reads, and `opened` carries, per document, its history ID, the server's state vector and the state or, for a tab that sent that history's state vector, only what it lacks, from the room when one is loaded and from the stored state otherwise, then the secrets as the list of the IDs this viewer reads in their order on the page, each with its anchor, never `place` or a count, the mode with its number, and the viewer's link map, image facts and, for a writer, labels, as the page answer gives them. A reader whose body has no state yet gets `state: null` for it and keeps the JSON it read, until a writer's open builds the state and the reader gets `reset` for that document.

A writer's open loads the page's room when none is loaded, under [Appendix J](#appendix-j-loads-builds-and-histories)'s rule, and stores what it built at once. A tab that reconnects with documents of the same histories answers `opened` with one edit: what it holds beyond the server's state vectors, as one difference a document, with the row changes its documents need, `links` for every handle whose target it knows and `add` for each secret it holds that `opened` did not list. Edits relayed before a restart that no store took then come back from any writer who saw them, their row changes with them, and an `add` of a deleted secret is answered as deleted. A reader's tab never sends, and on a reconnect takes the server's documents again.

### 5.4 Documents in the editor

One ProseMirror document still shows a DM the public blocks with the secrets between them. Hoard's binding, `client/editor/live.ts`, maps it to the parts: the top-level public blocks to the body's fragment, and each `secret` node's content to that secret's fragment. A local transaction writes each part it touched with y-prosemirror's `updateYFragment`, keeping one metadata object a part (`{mapping, isOMark}`, which the binding builds itself), so a keystroke on a 253 KB body costs 0.08 ms and stays correct when a remote change made the mapping stale (D-261222-138, Appendix F). A remote update rebuilds the touched part with `yXmlFragmentToProseMirrorRootNode()` and applies the difference as one step marked remote, which every `filterTransaction` and `appendTransaction` of the editor lets through unchanged. Rules the binding keeps after every local transaction, each with a property test ([Appendix K](#appendix-k-the-binding-and-undo)):

- **The parts equal the editor.** The parts spliced at their anchors equal the editor's document before every local write. When they would not, as after Enter at the end of the block before a secret, the binding moves the secret's anchor in the same edit.
- **No empty body.** A body with no public block holds one empty paragraph, as 4c stores it, and the server makes the same correction (D-261222-156).
- **Rendering writes nothing on a read-only page.** y-prosemirror's conversion deletes, inside the document, a node the schema refuses. The server runs the same conversion on each edit's scratch, so the deletion reaches every device with the edit. A writer whose own merge meets it first sends the same deletion, and a reader's tab that changes a document takes the server's documents again.

**Undo is selective (D-261222-137).** ProseMirror's history goes, and `Ctrl+Z` and `Ctrl+Shift+Z` drive a page's undo stack over one `Y.UndoManager` a document, each tracking the binding's local origin alone. A step records which documents it touched, so one undo reverses a move of text from a secret into the body in both. Undo takes back only the person's own edits: a collaborator's word typed inside them stays. **Add a secret**, **Make secret**, **Delete secret**, anchor moves, renewed handles and every server correction are made under origins no manager tracks, so undo never adds, wraps or removes a secret and never puts text a DM made secret back in the body, which the probe checked through undos and redos. **Delete secret** keeps 4c's own **Undo**, which brings the secret back under a new ID, only you. A secret deleted drops its manager and its part of every step, so 4c's `keepUndoneSecrets()` and `renewReturnedSecrets()` retire. When an undo puts back a handle another secret now holds, the binding renews it in the later secret with `renewedHandle()`, untracked, and the server makes the same correction, so both converge.

### 5.5 Edits and the server's check

The binding sends a page's local updates at most every 100 ms as one `edit`, numbered by the tab, with its updates to each document of the page and the row changes made with them: new links' targets (`links`), new secrets with their anchors, order and first state, deleted secrets (**Delete secret** only), and moved anchors. An edit is applied whole or not at all (D-261222-105). **Make secret** and **Delete secret** each go as an edit of their own, after the typing before them, with the sender's state vector of each document they take from (`base`), and the editor waits for that edit's `stored`, `unstored` or `refused` before it takes the next change to the page.

On the executor, the room checks, in order ([Appendix L](#appendix-l-the-edit-check)):

1. **The subscription.** The socket has the page open in edit mode with the mode number the edit carries, and the edit names the history of each document it touches. Each part, `delete` and `move` names a document of this page (D-261222-155).
2. **The scratch.** The room applies the edit to a scratch copy of the documents it touches. Structs or deletions left waiting for a dependency answer `refused` with `stale`.
3. **The structure walk (D-261222-134).** Each touched document's root holds `prosemirror` alone, every child is a `Y.XmlElement` or `Y.XmlText`, an element's name is a schema node and its attribute keys are that node's, a text's format keys are schema marks with their attributes, no `ContentDoc`, `ContentEmbed`, `ContentBinary` or `ContentJSON` appears, no struct or deletion reaches outside the fragment, and a new secret's first state passes the same walk. Each anchor and moved anchor decodes, is encoded again, and resolves to a top-level place of the scratch body.
4. **Corrections** on the scratch (section 5.7), then the **merge-loss guard**: **Make secret** is refused as `stale` when the room holds items its sender's `base` lacks in the blocks it takes or the block on either side, and **Delete secret** when the secret holds items the `base` lacks (D-261222-139).
5. **The bounds.** Each touched part converts to ProseMirror JSON, a conversion that throws answering `invalid`, and passes 4c's checks: `checkBody()` on the body, each secret's bounds, the whole document's 512 KiB and 100 secrets, and every string `storable()`. The room's estimate of its states' bytes plus the edit stays within its share (section 7).

A checked edit is applied to the room's documents as one transaction of each document's difference from the corrected, garbage-collected scratch, and what each document emits is relayed, to the sender too, so no client's own bytes ever leave the room and no corrected label, refused target, refused image ID, unknown attribute or root reaches a socket or a stored state (D-261222-135). Each other socket receives only the documents it reads, with `update.secrets` as the ordered list of the secret IDs that socket reads.

A refused edit answers `refused` with its number and why ([Appendix B](#appendix-b-close-codes-and-refusals)), and the room drops that subscription's later edits until the tab opens the page again. On `invalid` or `too_big`, the tab moves its unsent differences for the page out of its device copy, keeps the person's document as kept text, opens the page again and offers **Copy my text**, so a refused edit is never resent (D-261222-157). A `stale` from the merge-loss guard drops that change: the tab opens the page again and says so, and the DM sees the page as it now is. One made offline goes in the reconnect's edit with the `base` it was made on, and a guard refusal there sends the copy to the conflict words. On any other `stale`, the tab opens the page again and sends its copy's difference once more, and when that also waits on a dependency, its copy meets the conflict words (section 5.11). An edit over its rate answers `refused` with `busy`, applies nothing, and the tab sends its outstanding difference again later. An edit whose mode number is older than the subscription's answers `read_only`, and one on a subscription its viewer may never write, a preview's included, closes the socket `4003`, while a subscription read-only only because of `busy` answers `read_only` (D-261222-120).

### 5.6 Large edits

A tab's edit is at most 1 MiB of frame. A whole document pasted at once is 583 KiB in base64 and a resync after 10,000 offline edits on a 46 KB body is 324 KiB, but one after 50,000 edits was 1,311 KiB (Appendix F). An edit past one frame goes in pieces of at most 768 KiB, which the server joins before any step of section 5.5: one joined edit a socket at a time, at most 8 MiB, and at most 32 MiB being joined across the server, past which a piece answers `busy`. A tab whose edit would pass 8 MiB keeps its copy's JSON and meets the conflict words instead (D-261222-144).

### 5.7 The server's corrections

The server writes into a document only on the executor, as corrections on an edit's scratch or as an edit of its own under a client ID new at each load, which every reader of the document receives.

- **Labels (D-261222-113, D-261222-136).** A mention's `text` is the server's. A new handle's label is read under the editor's scope, and a client change of a stored label is set back. A mention the server cannot label from its row takes the target's page-wide title when the writer reads the target, and otherwise is removed, with 4c's line and **Copy my text**, so no client's text ever stands for a mention, as D-261206-46 and milestone 4's "Neither the editor nor a device copy turns a refused mention into plain text" have it. A page link mark the server refuses leaves its typed words as text. Documents keep 4c's stored labels, the link map gives each viewer its title, and the per-viewer rewrite, which 4c already retired for bodies, secrets and pages fields, stays for **Linked from** sentences and hover excerpts alone (D-261222-114).
- **Images.** An image whose ID is not usable from the page's budget is removed.
- **Handles.** A handle held by two secrets, or by a mention and a link, after a merge is renewed in the later secret by `renewedHandle()`, moved to `shared/editor/` so both ends run it.
- **Structure.** The conversion's deletion of a node the schema refuses, and the empty body's paragraph. Hoard's own bounds are not repaired: two DMs who each add a table's 20th column at once leave 21, and the second edit is refused `invalid`, as two pastes past a limit are.
- **The hide's rewrite (D-261222-112).** The hide's hold stops the campaign's edits as well as its relays. It stores each loaded room once, then runs the rewrite as 4c does, raising no revision, which sets to null the state and history ID of each document whose JSON it changes. After it commits, every loaded room in the campaign sets each mention's text from its link rows, and each unstored handle's from its target under the editor's scope, as its own correction, and stores its documents under their histories before the hold ends, so no room, state, JSON or message holds the hidden name. A document no room holds gets a new history at its next load.
- **At every store.** `storePage()` runs the corrections again under its lock and writes each change into the documents as the room's own correction before it encodes states, so a target trashed, an image swept or a label changed between an edit and its store is corrected rather than refused (D-261222-108).

### 5.8 Stores

A room stores 1 second after its last accepted edit, at most 5 seconds after its first unstored one, at once for an edit with new links, images or secrets, a deleted secret or a moved anchor, and when a hold, an unload, shutdown or **Duplicate** asks. `storePage()` is today's `saveBody()` with its inputs taken from the documents, its steps in the same order, the corrections of section 5.7 written into the documents first, and each part's JSON and state written only when it changed, so a secret edit leaves the page's time and its readers' facts alone. After a confirmed commit, each tab whose edits it took receives `stored` with its highest edit number and the state vector stored for each document, and each socket on the page receives `facts` for the handles and images that store added to the documents it reads.

The bounds are the only refusals left. `409 page_space`, `507 storage_full` and `400 page_too_big` after the store's own corrections keep the edits in the room and on every writer's device, and send each writer `unstored` with the reason, which the status shows as **Not saved** and why while the editor keeps taking edits (D-261222-140). The room tries again on the debounce, never on every edit, and compacts a document past its bound before it does, which can free the room's counted bytes. A guard that finds another revision resets the room: it loads what is stored, its sockets get `reset`, and each writer's unstored edits merge again when the history is theirs and meet the conflict words when it is not. A room unloads 60 seconds after its last subscription in edit mode closes, and after 10 minutes without an edit even with one open, storing first, and an edit to an unloaded page loads it again on the executor. **Duplicate** copies the state its store wrote, so an edit accepted after Duplicate was asked is not in the copy, as with a save racing Duplicate today.

### 5.9 Access changes

The access table is the projection's answer at each open, kept exact by holds and the 60-second check. A **hold** is a task on the executor that wraps a write, so nothing else of the campaign runs while it lasts, no relay, edit, open or store: the route reads its caller's role in a short read first, so a refused caller takes none, then the hold runs the write's transaction, rechecks the sockets it covers with one query a viewer, applies the difference, and ends, after which the edits and opens that waited behind it run (D-261222-146). A write that narrows who may write first stores the rooms it covers once and goes on whatever that store answers (D-261222-13). Every route that changes data declares its hold in the route catalog, the widest its request might need, and `live.hold()` refuses to run inside a transaction, which `withTx()` marks in `AsyncLocalStorage`.

| Write | Hold | What the recheck does |
| --- | --- | --- |
| A page's audience narrowed, **Hide again** | The page | Each socket that lost the page gets `closed` with `gone` |
| A secret's audience narrowed | The page | Each socket that lost the secret gets an `update` that removes it, with its list of secret IDs, and drops the secret's document |
| A page or secret shared, **Reveal now** | The page | Each socket on the page that gained a secret gets it with its anchor, its list and its link and image facts, and 5b's notice follows |
| Trash | The page | Readers get `gone`, and writers `mode` read with `trashed` |
| **Restore** | The page | Writers on the page get `mode` edit back |
| **Delete now**, the purge | The page, the campaign for the purge | Everyone on the page gets `gone`, and the room unloads |
| A role change, a removal, a leave, a handover | The campaign | A departed account's sockets close `4001`, a changed role's pages and secrets close, turn read-only or open further, and every preview of a Player who left or turned Viewer, and every preview by a DM who is no longer one, is rechecked or closed |
| An archive and a reopen | The campaign | Every writer gets `mode` read, or edit again |
| A campaign deleted | The campaign | Every socket in it closes `4001` |
| An account deleted | Each of its campaigns, in ascending ID | A departure from each, its rooms stored first, then its sockets close `4001` |
| A session ended | None (D-261222-14) | Its sockets close `4001` right after commit |
| A properties write that hides a name | The campaign | Section 5.7's rewrite |
| **Preview as** started or ended | None: the tab's own subscription | The tab closes its pages and opens them again as the preview, or back |

Under **D-261222-13**, taking away access never waits on storage. Edits accepted before the hold stay in the room, which stores them by its usual retries under a remaining writer's scope (section 2). Edits that arrived during the hold meet the new mode after it, `read_only` for a narrowed writer. With no writer left and the store still refused, the room unloads after a last try and logs the page ID and the reason only. A narrowed writer keeps unstored edits on the device only where D-261206-42 allows: after an archive or a trash, and on the account's own pages, with **Copy my text**. When an account stops being a DM, every tab deletes its live entries and JSON copies of DM pages and drops their documents and undo stacks, with D-261206-42's words (D-261222-148).

Every page a socket can no longer read closes with `gone`, the answer a missing page gives, so a reader cannot tell a hide from a deletion or a role change (D-261222-119). A tab that meets `gone` deletes that page's device copy, as a `404` does today.

### 5.10 Preview as

A preview is live. While it lasts, the tab's pages open with `preview` set to a Player or `party`, which only a DM's socket may send, and each such subscription is read, rechecked by its hold and the 60-second check, and given facts under `withReadOnlyScope()` with `hoard.preview` set to the previewed viewer, never the DM's scope (D-261222-154). It is read-only, sends nothing, takes no presence and appears in none. Starting a preview closes the tab's own subscriptions to its pages before it opens them as the preview, and **Back to DM view** does the reverse. A socket holds one subscription a page, so a preview and the DM's own view never share one.

### 5.11 Device copies, offline and tabs

A device copy keeps, for each page, one difference a document, taken from the tab's garbage-collected documents against the state vector the last `stored` gave for it, with the history IDs and the row changes its final state needs, never a list of steps, so a state the person later changed never leaves the device (D-261222-141). Beside it the copy keeps the person's whole document as JSON at milestone 3's cadence, marked as a DM page's copy where it is one, which **Keep my version** and **Copy my text** read. The record goes in `localStorage` under `hoard.live.<account>.<page>`, written under milestone 3's `hoard.storage` lock by reading it, merging this tab's documents into it and writing it back, so tabs never overwrite each other. A record past 1 MiB keeps its JSON alone. The sign-in epoch, the 20-page bound and the sign-out clearing stay as [m3-pages.md section 5.6](m3-pages.md#56-copies-kept-on-the-device) has them. A copy holds only documents its person reads, and goes under D-261206-42.

Offline, a tab keeps editing its documents and its copy. On reconnect, or when a tab starts with a copy, it opens the page and sends one edit: what it holds beyond the server's state vectors and its final row changes (section 5.3). A copy of another campaign's page waits until that campaign is open. A difference that waits on a dependency after one more open, one made against an older history, and the JSON copies milestones 3 and 4 kept, cannot merge, so the page opens with milestone 3's conflict words: **Keep my version** applies the copy's JSON to the current documents as one edit through `updateYFragment`, under section 5.7's label rule, and **Use the newer page** deletes it after its confirm step.

With merging, the tab lock, **Edit here** and its handoff retire in commit 6. Each tab edits through its own socket, and the property copies (title, Other names with their base, fields, drafts and kept values) are written key by key under `hoard.storage`, each key read, merged and written back, so two tabs editing one page's properties keep each other's changes (D-261222-148).

### 5.12 Presence and cursors (5b)

The server builds presence from its access table and each member's name and color, never from what a client sends. Each socket on a page receives `presence`, each member once whatever their tabs, as "Corin is reading" or "Mira is editing" by their mode, never by what they type, and never a preview. Under **D-261222-12**, on a page shared with chosen players a Player or Viewer sees only the DMs and themselves, DMs see everyone on the page, and on a party page every reader sees every other reader on it. A member's color is one of 8 the look defines for light and dark, picked by the account's ID, and always beside the name. `here` carries a cursor, a pair of relative positions in one document the subscription reads, decoded and encoded again, at most 10 a second. A cursor reaches only subscriptions in edit mode on that document, so in this milestone DMs see each other's cursors on DM pages and nobody else sees one, since a DM's cursor that left the body where a secret sits would tell a reader where it is (D-261222-122). A reader's `here` carries no cursor.

### 5.13 The reveal notice (5b)

A write that widens what a member reads reads, before its transaction and after its commit, which of the items it changes the member reads under the member's scope. Only an item the member reads after and did not before sends each of the member's sockets in the campaign `revealed` with the page's ID and the title the member now reads, so a reveal to a Player who cannot read the page sends nothing (D-261222-147). The tab shows "New for you: The Sunken Temple" with **Open**, and a tab with that page open reads it again through the HTTP projection, so a revealed real name or field value shows at once. The panel's widening line becomes "They see it right away, with a notice. You can hide it again, but anyone who read it will remember."

### 5.14 Many tabs and many people

Two DMs, a DM's phone and laptop, and two tabs on one device each hold a socket and edit at once, and each edit merges. Concurrent edits merge as Yjs merges them, with three cases the merge-loss guard turns into a `stale` refusal and a retry on the newer page rather than a loss: text typed into a block in the same moment another DM makes it a secret, a split or join of such a block, which would leave part of its text public while its DM believes it secret, and text typed into a secret in the same moment another DM deletes it (D-261222-139). A paste of that text elsewhere is the person's own act and stays.

### 5.15 How a message that skips the projection is caught

Every server message is one type of `ServerMessage`, a closed zod union, and each type belongs to one class in `server/live/deliver.ts` (D-261222-153): socket messages, sent to the socket alone and carrying no page content, subscription messages, sent only to a socket whose access table holds the page and only for documents it reads, and member messages, built only from a projection under the member's scope after commit. The message catalog test fails a type with no class, or one the socket twins do not send to every viewer through its class. Only `deliver.ts` writes to a socket, and a source test fails any other `send(`, `.write(` or `.ping(` on a socket under `server/`. States are read only in `project.ts`.

## 6. Locks and races

1. **Order.** In memory first, then the database, never the reverse: campaign executors in ascending campaign ID, then milestone 4's order, budget locks, the campaign's lock (shared for a store, exclusive for a role change, removal, leave, archive, deletion and the hide), the cap's lock, then rows, a page's, its images in ID order, the campaign's `history_bytes` row, history rows and the audience's `page_bytes` row. A task on an executor never waits for an executor it does not hold, and a write outside every executor never waits for one, so no cycle forms.
2. **One process.** At startup the server takes a session-level advisory lock on its database, and a second process on the same database refuses to start, unless the test helpers' switch lets the suites run two instances. Each store's guard on `body_rev` still catches a write no room made (D-261222-145).
3. **A store and the save route** (commit 3 only): a save to a page with a loaded room holds the page, stores the room, then runs, and sets the history of each document it builds to null, so the room resets.
4. **The hide's rewrite**, **Duplicate**, trash, **Delete now**, the purge, a reveal, a departure, a role change and the restore of a backup each run as sections 5.7 to 5.9 say. **Change type** declares no hold and takes the page's row as today, so it waits for a store or a store for it.

The randomized test for section 12's Races row runs edits from several sockets, the server's corrections and stores with opens, reconnects, restarts, lost COMMIT answers, the hide's rewrite, **Duplicate**, trash, **Restore**, **Delete now**, the purge, role changes, removals, leaves, archives, audience changes, reveals, previews and the 60-second check, over random delays, and checks after every step that no socket received a document its viewer could not read when it was sent, that nothing reached a socket after the hold of a write that removed its document, that every edit a tab sent is stored or still in its device copy, that once quiet every socket's documents equal the room's and the stored JSON equals the documents, that each page's `text_bytes` equals `hoard_page_bytes()`, and that every anchor resolves to its `at`.

## 7. Limits

| Bound | Value | When reached |
| --- | --- | --- |
| Sockets | 8 a session, 16 an address (an IPv6 /64), 400 a server, as in RaccoonVTT | `429 too_many_sockets` at the upgrade |
| Pages open on a socket | 4, one subscription each | `closed` with `too_many_pages` |
| Frames | 100 a second, 200 in a burst, a socket, counted before parsing | dropped, and 3 times the rate for 10 seconds closes `4008` |
| An inbound frame | 1 MiB (`maxPayload`) | the socket closes `1009` |
| An edit in pieces | pieces of 768 KiB, 8 MiB joined, one join a socket, 32 MiB joining across the server | `refused` with `busy` |
| Edits | 20 a second, 60 in a burst, a socket and an account, and 1 MiB a second, 8 MiB in a burst, a socket, and 2 MiB waiting on the executor a socket | `refused` with `busy`, and 3 times the rate for 10 seconds closes `4008` |
| Other messages | `here` 20 a second, 40 in a burst, and `open`, `close` and `ping` 10 a second, 30 in a burst | dropped, and 3 times the rate for 10 seconds closes `4008` |
| Opens and resets | 30 and 64 MiB a minute a session, 60 and 128 MiB an address, checked before the state is read, as RaccoonVTT's snapshot budget | `closed` with `busy`, which the tab tries again after its wait |
| A document | the body 256 KiB, a secret 64 KiB, the whole document 512 KiB and 100 secrets, 20,000 nodes a part, 500 handles, 100 images | `refused` with `too_big` or `invalid` |
| The send buffer | 16 MiB a socket, and 64 MiB queued across the server, checked before a message is queued | an `opened` or `reset` waits as `busy`, and a relay past either closes its socket `1013` |
| Decoded states | 16 MiB across loaded rooms, about 175 MiB of memory, with shares (D-261222-142): 8 MiB an account, 12 MiB a campaign, 12 MiB for DM pages, and 4 MiB kept for pages with an owner, each owner at most their own 2 MiB | a writer's open past a share reads `closed` with `busy` and opens read-only, trying again a minute later, and an accepted edit past one compacts its room first |
| A document's history | 4 times its JSON plus 16 KiB, counted at each accepted edit and exact at each store | the document compacts (D-261222-149) |
| An executor's queue | 1,000 waiting tasks | the socket adding one closes `4011` |
| Device copies | 20 pages, 1 MiB a record | the status's words, and a record past 1 MiB keeps its JSON alone |

**Pacing.** The whole check of one edit costs 0.4 to 0.7 ms for a 2 KiB body, 1.6 to 2.5 ms for 46 KiB and 7.9 to 9 ms for 253 KiB (Appendix F). The binding's 100 ms and the room's merge of a socket's waiting edits keep a full body typed into by three DMs under about a third of one core of the campaign's executor, and the build measures it on the CI machine. **Compaction** runs on the executor after a store: the document is built again from its stored JSON under a new history, every subscription to it gets `reset` with `rebase`, and since every edit the room accepted was relayed before the `reset` on each socket, a writer's tab applies its unsent changes over the new state with `updateYFragment`, exactly. Only a device copy made against the old history meets the conflict words. A state grew to 2.02 to 2.15 times its JSON after 10,000 edits in 50 sessions, depending on the run's client IDs, and a small secret to 4.24 times, 3.7 KB past 4 times its JSON, so the bound is rarely reached.

## 8. Screens

They follow ux-pass.md section 2 and milestones 3 and 4: phones first, 44 px targets, labels that never wrap, and color never alone. [Appendix C](#appendix-c-screen-states-and-words) gives each state's words.

- **The status beside the title:** **Saved**, **Saving…**, **Offline, saved on this device** and **Not saved** with its reason, where **Saved** means every edit this tab made is stored, and **Saving…** covers an edit accepted but not yet stored. In 5b the people on the page follow it ("Corin is reading", "Mira is editing, Corin is reading", "Mira, Corin and 3 others are here", which opens the list). On a phone it shows the first name and a count, and the list opens as a sheet.
- **The connection banner** under the header, after 3 seconds without a connection, in words, with no button, one for writers and one for readers.
- **Cursors (5b):** a caret and selection in the person's color, with their name above the caret for 3 seconds after it moves and then their initial, at the contrast the look sets for text.
- **A page closed under you:** milestone 3's lines for a writer, and for a reader the words a missing page shows. A secret closed under a reader leaves the page as if it never held it.
- **Refusals, conflicts and secret changes refused as stale:** a line above the body with **Copy my text**, milestone 3's conflict line with **Keep my version** and **Use the newer page**, or a line that says the page changed and to try again.
- **Make secret and Delete secret** show **Saving…** until their answer, with the editor waiting.
- **The reveal notice (5b):** a polite status line over the bottom bar on a phone, a toast at the corner from 1,024 px, with **Open**, gone after 10 seconds or on tap.
- **Retired** in commit 6: "This page is open for editing in another tab.", **Edit here**, **Discard and edit here** and their handoff lines.

The browser tests take each new state at 320, 360, 390 and 768 px and at 1,280 px, with a 40-character display name and five people on a page, and fail on sideways overflow and a wrapped label.

## 9. Logs

A socket's open and close are one info line each with IDs, the close code and counts ([Appendix D](#appendix-d-log-lines)). A refused edit, an unstored or refused store, a reset, a compaction, an unload with unstored edits, a settled commit and a socket closed for abuse each write one line with IDs, a reason and sizes. No message body, update, state, cursor, title, label, display name or link target is ever logged, the upgrade's request line keeps milestone 1's shape with no query string, and a store writes no line, as a save writes none. The log canaries send a secret's text, a hidden title, a display name and a label through every message type and find none of them in any line.

## 10. Where the code comes from

- **RaccoonVTT at `8f2aff5f790f`, as a model, copying no file:** the upgrade's order of checks (`server/rooms/ws.ts`), the exact Origin policy (`server/local/guard.ts`), close codes and their client handling (`connection.ts`, `client/state/socket.ts`), token buckets, frame budgets, sustained-violation closes, socket caps and the snapshot budget (`server/rooms/budgets.ts`), one serial queue (`server/rooms/actor.ts`), back-off and heartbeat timings (`client/state/timing.ts`), the banner's delay, shutdown's `1012`, and its tests' cases. Hoard writes its own, since build-plan.md lets only the image pipeline be copied before milestone 10 (D-261222-129).
- **Dependencies:** `@fastify/websocket` 11.3.7 and `ws` 8.23.0, RaccoonVTT's versions, pinned, and the pinned `yjs` 13.6.33, whose `UndoManager` the undo uses, and `y-prosemirror` 1.3.7, whose `updateYFragment`, marked private and unstable, and conversions the binding uses, with a test that fails when their behavior changes. Its sync and cursor plugins are the model for the binding and the cursors, not used. `y-protocols` stays unused on the wire.
- **Hoard:** 4c's `buildAnchors()`, `anchorIndex()`, `splitDocument()` and `spliceDocument()`, `saveBody()` as `storePage()`, milestone 3's device store and epochs, `withScope()` and `withReadOnlyScope()`, `afterCommit()`, `membershipChanged()` and `endSessions()`.

## 11. Hooks for later milestones

[Appendix I](#appendix-i-hooks-for-later-milestones) says where Player writers, a Player's cursors, **New for you**, **Recent changes**, live properties, the live log, search, exports, the desktop app's sync, version history and push notices hook into this milestone.

## 12. Tests

Milestones 3, 4, 4b and 4c's suites and file names. Socket tests use real sockets against the app on a test database through `ws` clients in Node with their own `Y.Doc`s, browser tests run two or three browser contexts at once, and the browser suite runs in Chrome, so `connect-src 'self'` for `wss:` is shown there.

| Requirement | Test | Suite |
| --- | --- | --- |
| Schema | Applies twice to a fresh database and once to milestone 4c's, the format stays 1, the new columns' and table's grants and policies and no others, `hoard_page_bytes()` counting each secret's state and deleted secret, `finish-restore` setting every history ID to null, and the source test refusing a select of `page_secrets.ydoc` outside `project.ts` | integration |
| The upgrade | The exact origin passes, and a foreign origin, `null`, a missing Origin, `http` for `https` and another port answer `403` before any upgrade. No cookie, an ended session, another account's session, a non-member, another campaign and a made-up ID answer as section 4 says, a preview header `400`, the caps at 8, 16 and 400, the everyday limiter, `hello` with another session ID `4001`, no `hello` in 10 seconds `4003`, and a second process refused by the startup lock | integration |
| Messages | Every type at each bound and one past it, a binary frame, bad JSON, an unknown type, a message before `hello` and a second `hello` `4003`, a frame past 1 MiB `1009`, each rate, frames before parsing, opens and resets at each budget, an executor's queue at 1,000 `4011`, a stalled reader and the server-wide send buffer `1013`, a stalled socket that reopens a full page, an unanswered ping, and shutdown `1012` | integration, unit |
| Sessions and members | Sign-out, signing out other devices, a session replaced or evicted at sign-in, a password change, an email change, the admin `sign-out` and `delete-account`, and an account deletion closing their sockets as section 5.9 says, a removal, a leave, a handover, a role change, an archive and a campaign deletion as its table says, a previewed Player demoted or removed and a previewing DM demoted, and a change no hook reaches caught by the 60-second check | integration |
| Access | Every viewer, previews included, opening every page and receiving exactly the documents the policies give, with secrets as each viewer's list. Each write of section 5.9 on two connections with an `open` paused between its read and its join, with the 60-second check paused between its read and its apply, and a reveal followed at once by a hide, never leaving a socket a document it lost. A lost COMMIT answer on a hold and on a store. A Viewer's refused call taking no hold. Edits with a stale mode `read_only`, on a read-only or preview subscription `4003`, on a `busy` read-only subscription `read_only` | integration, property |
| Socket twins | Two databases alike but for what a viewer cannot read, with DMs typing in, revealing, hiding, deleting and compacting pages and secrets the viewer cannot read in one twin between steps, a hidden secret that mentions a page given an alias, a hidden secret typed past its compaction bound, a hidden co-reader on a chosen page, and two readable secrets at one anchor with a hidden one between. Each viewer's and each preview's stream of messages, close codes and rate spend equal in both, and no canary in any message or log line | property, integration |
| Projection | Random campaigns, roles, departures, audiences, secrets, trash and previews with random edits and writes, against an independent model: each message concerns only documents its viewer may read at that moment, and each `facts` equals `projectLinks()`'s and `projectImages()`'s for that viewer or preview | property, integration |
| Catalog and sources | Every `ServerMessage` type with a class and sent by the socket twins to every viewer through it, `deliver()` the only send path, every changing route declaring its hold, `live.hold()` refused inside a transaction, the save route gone in commit 4, and no `gc: false` anywhere | integration, unit |
| The edit check | Each case of the structure walk refused with nothing applied, relayed or stored: an unknown attribute, a second root, a root `Y.Map`, a subdocument, an embed, a `Y.Map` as a child, a format key outside the marks, a struct or deletion outside the fragment, waiting structs and waiting deletions, a conversion that throws, a bad first state, an anchor not at the top level. A canary label, link target, image ID, attribute and root in a client's update that the server refuses or corrects found in no byte any socket receives and in no stored state, the sender receiving its corrections, and each naming rule of D-261222-155 | integration, unit |
| Labels and the hide | A hide paused in its transaction while a DM mentions the page leaving no document, state, JSON or Player message with the name. **Keep my version** and a JSON copy with a label from before a hide, on a handle whose row is gone, giving a Player no real name. Each step of D-261222-136's rule | integration |
| Merge | Two to five Node clients typing, formatting, splitting, joining and deleting at once converge to one document equal to the stored JSON. Milestone 4's anchor cases on Hoard's schema (OPUS-18). The merge-loss guard refusing **Make secret** against a split, a join and typing in its blocks, and **Delete secret** against typing in its secret, each leaving no text public or lost, and an offline **Make secret** it refuses meeting the conflict words. Two DMs each adding a table's 20th column, the second refused. An empty body corrected to one paragraph | integration, property |
| Stores | The debounce and its at-once cases, `stored` with its numbers and state vectors after confirmed commits only, a store equal to the save route's on the same documents, a secret-only store leaving the page's time and readers' facts alone, a target trashed, an image swept and a label changed between an edit and its store corrected, `page_space`, `storage_full` and `page_too_big` sending `unstored` and storing after a shrink on the debounce, the guard resetting a room, both unloads, compaction with a rebase reset, **Duplicate**'s boundary, and D-261222-13's narrowing with each refusal | integration |
| Device copies | Offline typing, **Make secret**, a reload and a reconnect while a Player's socket is open, with the canary never in the Player's stream. A restart with two writers and one reloaded tab merging every edit. Compaction and a hide against a reloaded offline copy, each ending merged or offered. An `add` stored, its `stored` lost, another DM deleting the secret, and the replay leaving it deleted. A record past 1 MiB keeping its JSON. A refused edit leaving no difference to resend. A demotion out of DM deleting every tab's live entries, JSON copies, documents and undo stacks of DM pages | unit, property, browser |
| Large edits | A whole document pasted, a resync after 50,000 offline edits sent in pieces and joined, a piece past each bound, and a tab past 8 MiB meeting the conflict words | integration, unit |
| The binding and undo | Random ProseMirror transactions on a DM's document with secrets, mapped to the parts and back, equal the document, the anchor rule, remote steps passing every `filterTransaction` and `appendTransaction` unchanged, `updateYFragment` with kept metadata equal to fresh metadata, and Appendix K's undo cases: a remote insertion inside a local one surviving undo, one step over a secret and the body, undo and redo after **Make secret** never putting its text in the body, **Delete secret** dropping its part of each step, and an undo that shares a handle renewed by both ends to one result | unit, property |
| Budgets | The shares and the owners' 4 MiB, an accepted edit past a share compacting its room, a Player's own page never `busy` because of DM pages, idle unloads with a writer on the page, and state growth counted at each edit | integration |
| Tabs | Two tabs editing one page's body and properties at once keeping both | browser |
| The connection | Back-off from 250 ms to 5 seconds within 30 percent, at once on online and visible, a cap of a minute after `4011`, each close code's handling, the heartbeat, the banner after 3 seconds, and a random sequence of drops, closes, sleeps, `busy` and refusals keeping one socket per tab and every unstored edit | unit, property |
| Presence (5b) | Names reaching only sockets on the page, once a member, by mode, never a preview, D-261222-12 on chosen and party pages, names and colors from the server whatever `here` sends, cursors decoded and encoded again and reaching only edit subscriptions on their document, the rates, and the twins grown to `presence` | integration, property |
| Reveal notice (5b) | Each widening sending `revealed` once to each of the member's sockets with the title they now read, nothing for a narrowing or for a reveal to a Player who cannot read the page, an open page read again, and the twins grown to it | integration, property |
| Logs | The canaries through every message type, and no line holding a message's body | integration |
| Browser protections | The socket opening under `connect-src 'self'` with no violation, and no Trusted Types error through live editing | browser |
| Flows end to end | Two DMs type in one page at once on two browsers and each sees the other's text, and from 5b cursor, with undo taking back only one's own. A Player reading the page sees every change and no cursor. A DM makes a secret, reveals it to the Player, who sees it appear with the notice, and hides it again, after which it is gone from the Player's screen. A DM edits offline on one device and online on another, and both edits merge. A DM previews as the Player and sees the same page | browser |
| Narrow screens | Every state of Appendix C at the four widths and 1,280 px | browser |

## 13. Build plan

One commit per creation point, each with its tests, FEATURES.md, docs/operations.md and the assurance case's claims it makes true, from "must" to "does", with links. Milestone 5 is two stacks, each its own reviewed pull request, as build-plan.md now allows for it: 5a of six commits and 5b of two (D-261222-101).

**Milestone 5a:**

1. `feat(live): open a websocket for a campaign's members, checked at the upgrade`, with the dependencies, the socket, `deliver.ts` and its classes, the upgrade's checks, `hello` and its deadline, caps, budgets, heartbeats, close codes, shutdown's `1012`, the startup lock, `endSessions()` and `membershipChanged()` closing sockets, the client's connection and banner, Vite's proxy with `ws: true`, docs/operations.md's front end, the integration job sharded in two (CI-INT-SHARD), and the Upgrade, Messages, Sessions and members, The connection and Logs rows.
2. `feat(live): open a page over the websocket and lose it the moment access narrows`, with the executor, `open` and `close`, `projectLive()` reading no state yet, the access table, holds and rechecks on every write of section 5.9, the route catalog's holds, the 60-second check, settled commit outcomes, `mode` and `closed`, live previews, the socket twins and the message catalog, and the Access, Socket twins, Projection and Catalog and sources rows.
3. `feat(live): keep a page's body and secrets as documents the server checks and stores`, with section 1's columns and table, rooms, histories, builds, resets and compaction, the edit check and its walk, corrections, the merge-loss guard, emitted relays, `storePage()` shared with the save route, `stored`, `unstored` and `facts`, the hide's rewrite into loaded rooms, the budgets and shares, pieces, `finish-restore`'s new histories, and the Schema, The edit check, Labels and the hide, Merge, Stores, Large edits, Budgets and Races rows.
4. `feat(editor): edit a page live with everyone who may edit it`, with the binding, selective undo, the statuses, readers live, refusals and resets, previews in the page, the JSON copy at milestone 3's cadence with the conflict words on reload, the save route, `body_save`, save IDs and `bodyRev` retired, M4-READ-BEFORE-WRITE's audience and cover writes moved into the page store's queue, E2E-FLAKE-SECRETS's wait in the rewritten secrets browser test, and The binding and undo, Browser protections and Flows rows.
5. `feat(editor): keep unsent live edits on the device and merge them on reconnect`, with the copies' differences, the resync's row changes, large edits in pieces from the client, D-261206-42's deletion of live copies, and the Device copies row.
6. `feat(editor): edit one page in many tabs at once`, with the tab lock and its handoff retired, property copies merged key by key, and the Tabs row.

**Milestone 5b:**

7. `feat(live): show who is on a page and each co-editor's cursor`, with `here` and `presence`, D-261222-12, the colors, the status's names, cursor decorations, and the Presence row.
8. `feat(live): tell a member at once when something is revealed to them`, with `revealed`, the notice, the open page's read, the panel's widening words, and the Reveal notice row.

## 14. Choices the sources leave open

Where the sources leave room and no owner decision was needed, the design chooses in these places, each explained where it is made: the socket's path (4), JSON frames with base64 bytes (4), the executor's 1,000 tasks and 10 seconds to settle a commit (5.2), 100 ms between a tab's edits (5.5), pieces of 768 KiB up to 8 MiB (5.6), the server's client ID new at each load (5.7), 1 and 5 seconds between stores, 60 seconds and 10 minutes before unloads (5.8), 90 days of deleted secret IDs (1), the 1 MiB copy record (5.11), 4 pages a socket, the rates, the snapshot budget's numbers, the send buffers, the decoded budget and its shares and the compaction bound (7), the 8 colors and the 3 seconds a cursor's name shows (8), the notice's 10 seconds (8), and the words (Appendix C).

## 15. Decisions

Decided as the owner would, from the sources and earlier decisions, on 2026-12-22. D-261222-12 to D-261222-15 are the owner's dispositions of review round 1, and the round amended or replaced the decisions each names. Each names what it rejected and why.

- **D-261222-12. On a page shared with chosen players, a Player or Viewer sees in presence only the DMs and themselves. DMs see everyone on the page, and on a party page every reader sees every other reader on it.** Rejected: every reader seeing every other reader, which breaks D-261206-14. Why: D-261206-14 and the assurance case promise that a chosen Player never learns who else reads the page, mvp.md's "to others who can read that page" limits who may appear without requiring every co-reader to, and DMs read every page, so showing them tells a Player nothing new. Where the sources leave room, the stricter privacy rule wins (M5D-FABLE-9, M5D-OPUS-15).
- **D-261222-13. Taking away access never waits on storage.** A write that narrows who may write tries one store of the rooms it holds, then goes on whatever that store answers. Edits accepted before the hold were accepted under the writer's authority and stay in the room, which stores them by its usual retries under a remaining writer's scope. Edits that arrive during a hold wait, and after the release meet the new mode (`read_only` for a narrowed writer). A narrowed writer keeps their unstored edits on the device only where D-261206-42 allows (an archive, their own pages), with **Copy my text**. With no writer left and the store still refused, the room unloads after a last try and logs the page ID and the reason only. Rejected: refusing or delaying the narrowing, under which the member keeps access while storage is full, and removing one writer's edits from the merged document, a deletion edit other edits may rest on. Why: "loses access at once" is the rule every narrowing has kept, and a full budget must not stretch it (M5D-ASTRA-09, M5D-FABLE-11, M5D-OPUS-17).
- **D-261222-14. Ending a session closes its sockets right after commit, with no hold, as milestone 1 planned.** Sign-out, signing out other devices, a session replaced or evicted at sign-in, the password change and the admin `sign-out` work this way. Ending a session takes nothing from what the account may read, so the window is a moment after commit, as for an HTTP request in flight. Deleting an account is a departure from every campaign, and does take each campaign's hold and stores its rooms first. Rejected: a hold before every session-ending transaction. Why: every caller finds its sessions inside its transaction, so a hold before it cannot be taken without a second read (M5-CONC-06).
- **D-261222-15. A page keeps the IDs of its deleted secrets, and an `add` of one is answered as deleted.** Nothing is applied and the tab gets the removal. A `move` or `delete` of an unknown ID is ignored, as 4c's `deleted` is. The IDs go with the page. Rejected: no record, under which a replayed or resynced edit brings back a secret another DM deleted. Why: Yjs makes a resent update harmless, but not a resent row change (M5D-ASTRA-06, M5D-FABLE-19).
- **D-261222-101, amended in round 1. Milestone 5 is one design note and two stacks: 5a, live documents, in six commits, and 5b, presence and the reveal notice, in two.** Round 1 gave device copies a commit of their own (M5D-FABLE-17), and build-plan.md gains the exception of two pull requests for this milestone. Rejected: one stack of eight, and 5a for bodies with 5b for secrets, since a DM edits one document holding the body and its secrets, and the store and the hide's rewrite join them. Why: 5a lands the data path whole, and 5b adds message types and screens on its executor, access table and twins without changing them.
- **D-261222-102, amended by D-261222-144. One socket per tab, at `GET /api/campaigns/:id/live`, carrying JSON text frames checked by one zod union, with Yjs bytes in base64.** Rejected: y-websocket's sync and awareness framing, whose messages carry no page or authorization and whose awareness carries names a client sets, a socket per page, past 8 a session with **Open beside**, and binary frames, a second parser. Why: RaccoonVTT's shape and one validation path.
- **D-261222-103. Every check runs before the upgrade, and the tab's session ID comes in `hello`.** Rejected: a ticket in the URL, a credential that proxies log, and the session ID in `Sec-WebSocket-Protocol`. Why: the exact Origin and the `SameSite=Strict` cookie stop hijacking, and `hello` is checked with every other message.
- **D-261222-104, replaced by D-261222-132.** An in-memory access table kept exact by a hold before and a recheck after every write. Round 1 showed opens, rechecks and the 60-second check racing the holds (M5D-OPUS-1, M5D-OPUS-2, M5D-ASTRA-08, M5-CONC-01, M5D-FABLE-4).
- **D-261222-105. An edit is page-wide: its updates to several documents and its row changes apply together or not at all.** Rejected: a message per document, under which **Make secret** could store the body's deletion without its secret. Why: one check, one relay and one store see the page as the DM's one document shows it.
- **D-261222-106, amended by D-261222-134 and D-261222-135. The server checks each edit on a scratch copy, applies its own corrections there, and refuses only what still fails the walk or the bounds.** Rejected: refusing every merge the schema refuses, and relaying first and correcting after. Why: two valid edits can merge into an invalid document, and only the server sees both.
- **D-261222-107, amended by D-261222-145. One process holds the rooms and serves the socket, and each store guards on `body_rev`.** Rejected: rooms across processes through a broker. Why: one writer per page needs no lock between processes.
- **D-261222-108, amended in round 1. A store is today's save run by the room, which runs the corrections again under its lock and writes them into the documents first.** It keeps autosave's 1 and 5 seconds and stores at once for links, images and secrets. Rejected: per-update writes, a log of updates beside the state, and a store that can fail on `link_refused`, `image_refused` or a label (M5D-FABLE-8, M5D-OPUS-16). Why: one function and one lock order for every write of a page, and only the bounds refuse.
- **D-261222-109, amended by D-261222-13 and D-261222-140. A store refused for room keeps its edits in the room and on every writer's device and tries again on the debounce.** Rejected: dropping them, refusing typing past the budget at the edit, and trying at every edit, 10 failing transactions a second. Why: no edit is lost without the person choosing.
- **D-261222-110. The save route, save IDs, `body_save` and `bodyRev` in answers retire in commit 4, and `body_rev` stays as the store's guard.** Rejected: keeping the route as a fallback. Why: a resent Yjs update is a no-op, and D-261222-15 covers resent row changes.
- **D-261222-111, amended in round 1. Each document has its own history ID, new each time the server builds that document from JSON, and nothing made against another history merges.** Rejected: one ID for the page, under which a rewrite or compaction confined to a secret resets every body reader and tells them the page holds hidden text (M5D-ASTRA-13, M5D-OPUS-8, M5D-FABLE-6), and building again into a history clients hold. Why: Yjs merges by IDs, and a history is per document.
- **D-261222-112, amended in round 1. The hide's hold stops the campaign's edits and relays, stores each loaded room once, runs 4c's rewrite, and after it commits every loaded room sets every label from its rows and unstored handles from their targets, before the hold ends.** Rejected: rewriting each state inside the rewrite, past 5 seconds at the bounds (B3-FABLE-3), relabeling only at the next load, which keeps a hidden name at rest, and letting edits run during the rewrite, whose labels read the name before the commit (M5D-FABLE-5, M5D-OPUS-5). Why: no room, state, JSON or message keeps the name, and open editors keep their history.
- **D-261222-113, amended by D-261222-136. Labels, link targets and images are set by the server at the edit and again at each store.** Rejected: at the store alone, which relays a client's label to readers for seconds. Why: D-261206-46 makes labels the server's.
- **D-261222-114, amended in round 1. Documents keep 4c's stored labels, the link map gives each viewer its title, and the per-viewer rewrite stays only for Linked from sentences and hover excerpts.** 4c already retired it for bodies, secrets and pages fields (M5D-FABLE-17, M5D-OPUS-21). Why: every reader receives a document's bytes alike.
- **D-261222-115, reopened and amended by D-261222-137 and D-261222-138. Hoard writes its own binding between one ProseMirror document and the parts' fragments, on y-prosemirror's `updateYFragment` and conversions.** Its first reason, that steps outside ProseMirror's history give a selective undo, was false (M5D-ASTRA-04). Rejected: TipTap's Collaboration extension and y-prosemirror's `ySyncPlugin`, which bind one fragment to an editor, and a nested editor for each secret, which breaks **Make secret** across blocks. Why: the DM keeps 4c's one editor, and readers and writers run one code path.
- **D-261222-116, amended by D-261222-141. Device copies hold Yjs state the server has not stored, in one record a page shared by every tab.** Rejected: `y-indexeddb`, which keeps whole documents, secrets included, and a copy of the whole state. Why: a copy holds what its person reads and the server lacks.
- **D-261222-117, amended in round 1. JSON copies, and differences that cannot merge, meet the conflict words, with Keep my version applying the JSON as one edit under the label rule of D-261222-136.** Rejected: keeping the save route to drain them. Why: no release has shipped, and the words exist.
- **D-261222-118, amended by D-261222-148. The tab lock retires: each tab edits through its own socket.** Rejected: one editing tab per account, which merging no longer needs. Why: a tab is a device, and devices merge.
- **D-261222-119. Every loss of read access closes with `gone`, whatever its cause, Delete now and the purge included.** Rejected: a reason per cause, which tells a reader a hide from a deletion. Why: a hidden page does not exist for a player (exploration.md rule 4).
- **D-261222-120, amended in round 1. An edit on a subscription its viewer may never write closes the socket `4003`, one that crossed a mode change answers `read_only`, and one on a subscription read-only only because of `busy` answers `read_only`.** Rejected: closing for all, which punishes a writer who did nothing wrong (M5D-OPUS-24). Why: the assurance case's "any update it sends ends its subscription", and the mode number tells the cases apart.
- **D-261222-121, amended by D-261222-154. Preview as is live, read-only, outside presence, and closes the tab's own subscriptions first.** Rejected: a static preview. Why: exploration.md rule 7.
- **D-261222-122. Cursors pass only between subscriptions in edit mode on the same document, and readers see names alone.** Rejected: showing a DM's cursor to readers, since one that leaves the body where a secret sits and returns there tells them where it is. Why: mvp.md's cursors are co-editors', and no rule depends on whether a page holds a secret.
- **D-261222-123, amended by D-261222-12. Presence lists members once each, with "reading" or "editing" by their mode, never by activity.** Rejected: "typing", which tells a reader a DM writes what they do not see. Why: mvp.md's "Corin is reading", and a mode every DM shares says nothing about a secret.
- **D-261222-124. Names and colors come from the server: one of 8 colors by account ID, always with the name.** Rejected: colors a client picks. Why: no member appears as another.
- **D-261222-125, amended by D-261222-147. Titles, Other names, fields and true values are not live in this milestone, except that `revealed` makes an open page read itself again.** Rejected: a content-free signal to read again for every change, whose arrival tells a reader that something they cannot read changed. Why: build-plan.md names bodies and secrets, and milestone 6's change feed builds per-viewer events.
- **D-261222-126, amended by D-261222-147. The reveal notice carries a page's ID and the title its member now reads, and nothing for a narrowing.** Rejected: a notice for a hide. Why: mvp.md's "right away, with a notice".
- **D-261222-127, amended by D-261222-143. RaccoonVTT's numbers for the socket**: caps of 8, 16 and 400, 20 edits a second with a burst of 60 a socket and an account, 3 times a rate for 10 seconds closing `4008`, a 30-second ping, back-off from 250 ms to 5 seconds within 30 percent and the banner after 3 seconds. Rejected: new numbers without a measure. Why: they are tested in RaccoonVTT.
- **D-261222-128, amended by D-261222-142 and D-261222-149. Decoded rooms share a budget of 16 MiB of states, and a document compacts past 4 times its JSON plus 16 KiB.** The slack per document drops from 64 KiB, which 101 documents of a page would have made 6.3 MiB. Why: Appendix F measured about 11 times a state's bytes in memory, 2.02 to 2.15 times growth for a body and 4.24 times for a small secret after heavy editing.
- **D-261222-129. Hoard writes its socket layer modeled on RaccoonVTT's, copying no file.** Rejected: copying with headers, which build-plan.md allows only for the image pipeline, and moving it into core first. Why: the rule holds.
- **D-261222-130. Messages, updates, states and cursors are never logged.** Rejected: a debug switch that logs them. Why: the assurance case's rule, and a log is read by whoever runs the server.
- **D-261222-131, replaced by D-261222-132.** Holds before any transaction and rooms never waiting on a hold. Round 1 found two holds that each wait for a store the other forbids (M5D-OPUS-17).
- **D-261222-132. One serial executor per campaign runs every open, close, hold with its write and recheck, 60-second check, edit, store, load and unload.** A task that needs several campaigns takes their executors in ascending ID. Rejected: generation counters on a concurrent table, which every fill, recheck and open must check and test, and a queue a page, which a campaign hold would wait on by the dozen. Why: with nothing interleaved, every race of round 1's group B is gone at once, and a campaign's work is a few writers and a few readers.
- **D-261222-133. A lost COMMIT answer keeps its task until `pg_xact_status()` settles it, and an outcome it cannot settle in 10 seconds closes what the hold covered or resets the room.** Rejected: acting on after-commit callbacks, which run when the outcome is unknown. Why: `stored` and a recheck must follow what the database holds (M5D-ASTRA-16).
- **D-261222-134. The server walks the Yjs structure of every scratch before converting it.** Rejected: checking the converted JSON alone, which drops unknown attributes, roots and subdocuments without a word, so a client could store and relay 100 KB no check read (M5D-FABLE-1, M5D-ASTRA-01, M5D-OPUS-4). Why: the check must read every byte the room keeps.
- **D-261222-135. The room relays only what its own documents emit when they take the corrected scratch's difference in one transaction.** Rejected: a client's bytes, alone or merged with corrections, which keep the corrected name (M5D-ASTRA-02, M5D-OPUS-3), and the scratch encoded against the room's state vector, which carries the whole delete set, 1,474 bytes a keystroke against 26. Why: garbage collection has already removed what the corrections deleted, and the canary test proves it at the byte level.
- **D-261222-136. A mention the server cannot label from its row takes its target's page-wide title when the writer reads the target, and is otherwise removed with Copy my text.** Rejected: turning it into its text, which keeps a name hidden since (M5D-ASTRA-05, M5D-OPUS-6). Why: D-261206-46 and milestone 4's rule that no refused mention becomes plain text.
- **D-261222-137. Undo is a page's stack over one Y.UndoManager a document, tracking the binding's local origin, and ProseMirror's history goes.** Secret steps, anchor moves, renewals and corrections are untracked. Rejected: ProseMirror's history with remote steps outside it, whose undo deletes a collaborator's insertion inside one's own (M5D-ASTRA-04), and one `Y.UndoManager` for all parts, which Yjs binds to one document. Why: the probe showed selective undo, one step over a secret and the body, no secret text back in the body, and renewals that converge.
- **D-261222-138. The binding keeps y-prosemirror's metadata itself, one object a part.** Rejected: new metadata at each call, ten times slower on a full body. Why: `updateYFragment` takes caller-owned metadata, stays correct when it is stale, and costs 0.08 ms a keystroke on 253 KB, and a test pins its behavior since it is marked private.
- **D-261222-139. Make secret and Delete secret go alone with their sender's state vectors, the editor waits for their answer, and they are refused as stale when the room holds items they lack in what they take.** Rejected: naming the merge losses only, since a split during **Make secret** leaves secret text public (M5D-OPUS-23, M5D-FABLE-16), and resending a refused one, which would make the same loss against the newer page. Why: the DM looks again at the page as it is, and nothing is lost or exposed.
- **D-261222-140. An `unstored` message tells writers their edits are accepted but not stored, and why.** Rejected: `refused`, which means an edit was not applied (M5D-ASTRA-14). Why: the status must tell acceptance from storage.
- **D-261222-141. A device copy is one difference a document against the last stored state vectors, with its row changes, and the person's document as JSON beside it.** A tab never sends a copy's steps one by one. Rejected: a list of the person's own updates, which replays intermediate states a DM later made secret, cannot replay after a lost dependency and holds no text for Keep my version (M5D-FABLE-2, M5D-FABLE-3, M5D-ASTRA-03, M5-DATA-02). Why: the difference stands alone against any stored state of its history, and the JSON covers the rest.
- **D-261222-142. The decoded budget has shares: 8 MiB an account, 12 MiB a campaign, 12 MiB for DM pages, and 4 MiB kept for pages with an owner, each owner within their own 2 MiB.** Rejected: one pool, which one DM's tabs fill, and exempting owned pages from accounting. Why: assurance case item 6, and a Player's page is never `busy` because of DM pages, which would tell them when DMs open large pages (M5D-FABLE-15, M5D-OPUS-20).
- **D-261222-143. Outbound bytes are budgeted: RaccoonVTT's snapshot budget for opens and resets, 64 MiB queued across the server, checked before queuing, and an edit over its rate refused `busy` rather than queued.** Rejected: the send buffer alone, which let one account queue about 100 MiB a second (M5D-FABLE-18, M5-RES-05). Why: RaccoonVTT bounds the same path, and a refused edit waits in its tab's copy.
- **D-261222-144. An edit past one frame goes in pieces of 768 KiB, joined to at most 8 MiB before any check.** Rejected: a larger frame for every message, and leaving a long offline session no way back (M5-WIRE-04, M5D-ASTRA-11). Why: 50,000 offline edits measured 1,311 KiB, and joining keeps the edit atomic.
- **D-261222-145. A second process on the same database refuses to start, by a session-level advisory lock, with a switch only the test helpers pass.** Rejected: the guard alone. Why: a deploy overlap would otherwise run rooms in two processes (M5D-OPUS-19).
- **D-261222-146. Every route that changes data declares its hold in the route catalog, the widest its request might need, and takes it only after a short read of its caller's role.** Rejected: holds named in prose alone, and a hold before the role check, which lets a Viewer pause a campaign with a refused call (M5D-FABLE-10). Why: a new route cannot skip the list, and `live.hold()` sees an enclosing transaction through `AsyncLocalStorage`.
- **D-261222-147. `revealed` goes only for an item the member reads after the commit and did not before, and an open page reads itself again.** Rejected: a notice for every widening write, which names a page a Player cannot read (M5D-OPUS-13). Why: a notice is a projection like any other, and a reveal must show at once (M5D-ASTRA-15).
- **D-261222-148. D-261206-42 carries over to live copies, documents and undo stacks on every tab, and property copies merge key by key.** Rejected: keeping a demoted DM's edits read-only (M5D-ASTRA-07, M5D-OPUS-14), and leaving property drafts to the retired tab lock (M5D-FABLE-13). Why: what a DM's device kept goes when they stop being one.
- **D-261222-149. Compaction is per document, counted at every accepted edit, and runs on a live room with a reset each writer rebases over.** Rejected: compaction at load alone, which an open room never reaches (M5-RES-03, M5D-ASTRA-10). Why: everything accepted was relayed before the reset, so the rebase is exact.
- **D-261222-150. Edit mode needs the page outside the trash, and a trashed page opens read-only for its writers.** Rejected: W alone, which opens a room whose every store fails (M5D-OPUS-16). Why: a save refuses a trashed page today.
- **D-261222-151. `finish-restore` sets every history ID to null.** Rejected: keeping them, under which a tab or copy pushes back what the restore removed (M5D-FABLE-12). Why: a restore is a new history for every document.
- **D-261222-152. Each build from JSON uses a client ID drawn at random.** Rejected: 4c's fixed client 1, whose premise that a state never leaves the server ends now. Why: a wrong merge then waits on structs and fails, rather than corrupting.
- **D-261222-153. `deliver()` has three message classes: socket, subscription and member.** Rejected: one rule by the access table, which leaves `welcome`, `closed` and `revealed` no path (M5D-OPUS-11). Why: each class has its own check and its own catalog test.
- **D-261222-154. A preview's subscriptions are opened, rechecked and given facts under the preview's own scope, a campaign hold covers them, and a socket holds one subscription a page.** Rejected: the DM's scope, which gives a preview the DM's titles (M5D-OPUS-12). Why: a preview shows exactly what the player's device receives.
- **D-261222-155. Each part and row change names a document of its subscription's page.** A document never on the page closes the socket `4003`, a secret just deleted is ignored and its removal sent, and an edit for a page with no subscription answers `closed` with `gone` whether or not the page exists. Rejected: a uniqueness rule for secret IDs across pages, which `page_secrets`' key keeps per page. Why: an honest race must not close a socket, and no answer tells whether a page exists.
- **D-261222-156. A body with no public block holds one empty paragraph, and the binding moves an anchor when the parts would not equal the editor.** Rejected: refusing the merge or the step that empties it, which refuses ordinary edits (M5D-ASTRA-12, M5D-FABLE-14). Why: 4c stores the same paragraph.
- **D-261222-157. A refused edit's differences leave the device copy and the person's document stays as kept text.** Rejected: keeping them, which resends the refused edit at every open (M5D-OPUS-7). Why: a refusal is final for those bytes, and **Copy my text** keeps the words.

## Appendix A. Messages

Every message is a JSON object with `t`, checked by a strict zod object per type in `shared/live/messages.ts`. IDs are lowercase version 4 UUIDs, `page` a page ID, and `doc` `"body"` or a secret ID. Yjs bytes, updates, states, state vectors and relative positions, are base64, and strings are `storable()`.

**From the client**

| `t` | Fields | Bounds and rules |
| --- | --- | --- |
| `hello` | `v`, `session`, `tab` | first, once, within 10 seconds |
| `open` | `page`, `preview?` (`"party"` or a Player's ID), `have?` (per `doc`: `history`, `sv`) | at most 4 pages open, `preview` from a DM's socket only (else `closed` with `gone`), `have` entries for documents the viewer does not read ignored |
| `close` | `page` | |
| `edit` | `page`, `n`, `m` (the mode number), `parts` (per `doc`: `history`, `update`), `base?` (per `doc`: `sv`), `links?` (handle to page ID), `secrets?` (`add`: `id`, `anchor`, `order`, `state`, `delete`: IDs, `move`: `id`, `anchor`, `order`), `piece?` (`i`, `of`) | `parts` at most 101, `links` 500, `add` 100, `delete` 200, `move` 100, an anchor at most 64 bytes, `order` the IDs of the secrets the sender holds, in order |
| `here` (5b) | `page`, `cursor?` (`doc`, `anchor`, `head`) | at most 10 a second, a cursor only from edit mode, positions at most 64 bytes, decoded and encoded again |
| `ping` | | |

**From the server**

| `t` | Class | Fields | Sent to |
| --- | --- | --- | --- |
| `welcome` | socket | `v`, `member`, `name`, `color` | the socket |
| `pong` | socket | | the socket |
| `opened` | subscription | `page`, `mode`, `m`, `body` (`history`, `sv`, `state` or a difference, or null), `secrets` (in this viewer's order: `id`, `history`, `sv`, `anchor`, `state` or a difference), `facts` | the opener |
| `update` | subscription | `page`, `parts` (per `doc`: the room's emitted update), `secrets?` (`add` with anchor, state and facts, `remove`, `order` as this socket's list, `anchors`) | every socket on the page, the sender included, each only its documents |
| `stored` | subscription | `page`, `n`, `sv` (per `doc`) | the tab whose edits a confirmed store took |
| `unstored` | subscription | `page`, `why` (`page_space`, `storage_full`, `page_too_big`) | each writer on the page |
| `refused` | subscription, or socket for a page with no subscription | `page`, `n`, `why`, `part?` | the sender |
| `facts` | subscription | `page`, `links?`, `images?`, `labels?` | each socket on the page, projected for it |
| `mode` | subscription | `page`, `mode`, `m`, `why?` (`trashed`, `archived`, `role`) | the socket |
| `reset` | subscription | `page`, `doc`, `history`, `state`, `rebase` | each socket holding the document |
| `closed` | subscription, or socket for a page with no subscription | `page`, `why`, `retry?` | the socket |
| `presence` (5b) | subscription | `page`, `people`, `cursors?` | each socket on the page, under D-261222-12 |
| `revealed` (5b) | member | `page`, `title` | each socket of the member in the campaign |

## Appendix B. Close codes and refusals

**Socket closes**

| Code | When | The client |
| --- | --- | --- |
| `1000` | the tab leaves the campaign or closes | |
| `1009` | a frame past 1 MiB | reconnects with back-off, and sends large edits in pieces |
| `1011` | an error inside the server | reconnects with back-off |
| `1012` | the server restarts | reconnects at once |
| `1013` | its send buffer past 16 MiB for 10 seconds, or a relay past the server's 64 MiB | reconnects with back-off |
| `4000` | the client gave up: no pong, or no `welcome` within 10 seconds (the client's own) | reconnects with back-off |
| `4001` | the session or the membership ended, or `hello` named another session | reads the account and the campaign again, and reconnects only if both answer |
| `4003` | a protocol violation: binary, not JSON, outside the union, before `hello`, no `hello` in 10 seconds, a second `hello`, an edit on a subscription its viewer may never write, a document never on the page | stops, says live editing stopped, offers **Reload** |
| `4005` | `hello`'s version is older than the server's | reloads once nothing is unsaved |
| `4008` | a rate passed 3 times for 10 seconds | reconnects with back-off |
| `4011` | the campaign's executor holds 1,000 waiting tasks | reconnects with back-off capped at a minute |

**Page closes (`closed`)**: `gone` (the viewer may not read the page, for any reason, a page with no subscription, a preview a non-DM asked for), `busy` with `retry` (a share of the decoded budget, the snapshot budget or the send buffer, after which the page shows read-only and opens again), `too_many_pages`.

**Edit refusals (`refused`)**: `invalid` (the walk, a conversion that throws, the schema, a secret on a page with an owner), `too_big` with `part` (`body`, `secret`, `document` or `history`), `stale` (waiting structs or deletions, another history, the merge-loss guard), `read_only` (a mode change crossed, or a `busy` read-only subscription), `busy` (a rate, a piece past its bound).

## Appendix C. Screen states and words

| State | Words |
| --- | --- |
| Connection lost, a writer, after 3 seconds | "Reconnecting… Your changes are kept on this device and sent when the connection is back." |
| Connection lost, a reader | "Reconnecting… This page may be behind until the connection is back." |
| Accepted, not stored | **Not saved** with "The DMs' space is full. Your changes wait on this device until there is room.", "The server is short of space, so your changes wait on this device." or "This page is too big to save. Shorten it to save your changes." |
| Live editing stopped (`4003`) | "Live editing stopped on this page. Reload to keep going." with **Reload** |
| A new version (`4005`) with unsaved edits | "Hoard was updated. Your changes are being saved, then this page reloads." |
| Busy | "This server is busy, so this page is read only for now. It tries again in a minute." |
| An edit refused, too big | "That's too much for one page. Your text is kept: copy it, then keep writing." with **Copy my text** |
| An edit refused, invalid | milestone 3's "Your last changes can't be saved. Copy your text, then reload the page." with **Copy my text** |
| Make secret or Delete secret refused as stale | "Someone changed this part of the page at the same moment. Look again, then try once more." |
| A mention removed | 4c's line for a mention the server cannot keep, with **Copy my text** |
| Turned read-only, an archive or the account's own page | "You can't edit this page any more. Your unsaved changes are kept on this device." with **Copy my text** and **Discard my changes** |
| No longer a DM | D-261206-42's words, the copy deleted |
| A page in the trash under a writer | milestone 3's trashed lines, the page read-only |
| A page gone under a reader | the words a missing page shows today |
| A history that cannot merge | "This page changed somewhere else while you were writing. Your version is kept on this device." with **Keep my version** and **Use the newer page** |
| Presence (5b) | "Corin is reading", "Mira is editing", "Mira is editing, Corin is reading", "Mira, Corin and 3 others are here", and on a phone "Mira and 4 others" |
| The reveal notice (5b) | "New for you: The Sunken Temple" with **Open** |
| The panel's widening line (5b) | "They see it right away, with a notice. You can hide it again, but anyone who read it will remember." |

## Appendix D. Log lines

| Message | Fields |
| --- | --- |
| `socket opened` | `campaignId`, `accountId`, `socketId` |
| `socket closed` | `campaignId`, `accountId`, `socketId`, `code`, `pages` (the most open at once), `edits` (a count) |
| `socket refused` | `reason` (`cross_origin`, `no_session`, `not_found`, `too_many_sockets`), and `campaignId` when known |
| `edit refused` | `campaignId`, `pageId`, `accountId`, `why`, `bytes` |
| `live store unstored` | `campaignId`, `pageId`, `why` (`page_space`, `storage_full`, `page_too_big`), `tries` |
| `live store unloaded` | `campaignId`, `pageId`, `why` (the last refusal, with no writer left) |
| `room reset` | `campaignId`, `pageId`, `why` (`guard`, `save`, `commit_unknown`), `bytes` |
| `document compacted` | `campaignId`, `pageId`, `doc` (`body` or `secret`), `from`, `to` (bytes) |
| `commit settled` | `campaignId`, `task` (`hold` or `store`), `outcome` (`committed`, `aborted`, `unknown`), `tookMs` |
| `socket abuse` | `campaignId`, `accountId`, `socketId`, `rate` (`frames`, `edits`, `here`, `other`) |
| `shutdown: sockets closed` | `sockets`, `cutOff`, `tookMs` |

## Appendix E. The schema's security SQL

```sql
-- Commit 3.
alter table pages add column if not exists ydoc_id uuid;
alter table page_secrets add column if not exists ydoc bytea;
alter table page_secrets add column if not exists ydoc_id uuid;
alter table pages drop constraint if exists pages_history_has_state;
alter table pages add constraint pages_history_has_state check (ydoc_id is null or body_ydoc is not null);
alter table page_secrets drop constraint if exists secrets_history_has_state;
alter table page_secrets add constraint secrets_history_has_state check (ydoc_id is null or ydoc is not null);
create table if not exists page_deleted_secrets (
  campaign_id uuid not null, page_id uuid not null references pages (id) on delete cascade,
  id uuid not null, deleted_at timestamptz not null default now(), primary key (page_id, id));
alter table page_deleted_secrets enable row level security;
-- Read under the page's R and written under its W, as page_secrets' policies are:
--   create policy deleted_read on page_deleted_secrets for select using (exists (select 1 from pages p where p.id = page_id));
--   create policy deleted_make on page_deleted_secrets for insert with check (<the page's W, as secrets_make>);
-- The guarded lz4 step checks and sets page_secrets' ydoc beside its body.
-- The grants, whose revoke-then-grant lists each column the app's role writes, add:
--   ydoc_id to the update list on pages
--   ydoc and ydoc_id to the update list on page_secrets
--   select and insert on page_deleted_secrets
-- hoard_page_bytes() adds coalesce(octet_length(s.ydoc), 0) for each secret and 64 for each deleted secret's row.
-- The hourly cleanup deletes page_deleted_secrets rows older than 90 days, and finish-restore runs:
--   update pages set ydoc_id = null; update page_secrets set ydoc_id = null;
-- Commit 4: body_save leaves the pages update list, then
alter table pages drop column if exists body_save;
```

`pages_change` and the secrets' change policy already let only a writer of the page update these columns, and `pages_read` and `secrets_read` let only readers select them, which they do only through `project.ts`.

## Appendix F. Measured numbers

**First probe, 2026-12-22**, on the design machine with Node 26.14.0, `yjs` 13.6.33 and `y-prosemirror` 1.3.7 as pinned, over Hoard's own `editorSchema` and `checkBody()` at `9737e553`. Each body is that many paragraphs of a bold name and 110 characters, the edit one character typed into the middle paragraph by another client, the check a scratch `Y.Doc` given the room's state, the edit applied, the fragment turned into JSON and `checkBody()` run, each the mean of 10 runs after 2 warm-ups. A reviewer's rerun on the same machine gave the same sizes and heap and whole checks of 0.38, 1.57 and 7.87 ms.

| Paragraphs | Body JSON | State | Scratch copy | Apply | To JSON | `checkBody()` | Whole check |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | 2,306 bytes | 1,995 bytes | 0.27 ms | 0.04 ms | 0.06 ms | 0.28 ms | 0.66 ms |
| 200 | 45,916 bytes | 40,486 bytes | 0.97 ms | 0.05 ms | 0.31 ms | 1.15 ms | 2.47 ms |
| 1,100 | 253,016 bytes | 226,886 bytes | 2.83 ms | 0.03 ms | 0.87 ms | 5.25 ms | 8.99 ms |

Decoded documents took 0.47 MiB of heap for the 40,486-byte state and 2.56 MiB for the 226,886-byte one. The 200-paragraph body's state grew to 2.15 times its JSON after 10,000 edits in 50 sessions, and 2.02 times in the reviewer's run, since a state's size moves with the run's random client IDs.

**What round 1's reviewers showed** with probes on the same packages: a single edit that sets a 50 KB unknown attribute and adds a root `Y.Map` and a second fragment passes `checkBody()` on 90 bytes of JSON while the state grows from 57 to 100,166 bytes, a `Y.Map` as a fragment's child makes the conversion throw a `TypeError` outside its own `try`, `Y.mergeUpdates` of an update and its correction still holds the corrected name, one keystroke is 1,474 bytes as the scratch encoded against the room's state vector and 26 bytes as the room's emitted update, ProseMirror's history undoes a collaborator's insertion inside a local one, an empty body converts to `{"type":"doc"}`, which `checkBody()` refuses, a list item with no paragraph is repaired by the conversion, two DMs each adding a table's 20th column leave 21, which the check refuses, a split during **Make secret** leaves half the block public, and Enter at the end of the block before a secret leaves the anchor before the new block. Each has its rule in section 5 and its row in section 12.

**Second probe, 2026-12-22**, same machine and packages:

- **Undo** with one `Y.UndoManager` a document under a page's step stack, tracking the binding's local origin: local "abc", then a remote "X" inside it, then undo, leaves "start X", and redo gives "start aXbc" again. One step that moves "A clue." from a secret to the body undoes and redoes in both documents. After two typing steps and an untracked **Make secret** of that paragraph, two undos and two redos never put "The butler did it" back in the body, and a tracked deletion inside a block that was then made secret does not come back on undo. A step over the body and a secret undoes the body's part after **Delete secret** drops the secret's. An undo that brings back a handle a remote paste put in a later secret is renewed by the binding and by the server to the same handle, which redo and undo keep. A secret added, typed in and undone keeps one empty paragraph, which `checkBody()` takes.
- **The binding's metadata:** `updateYFragment` on a 253,049-byte body cost 0.08 ms a keystroke with metadata the binding keeps and 0.87 ms with new metadata at each call, both giving the editor's document, and kept metadata made stale by a remote change still gave it. Converting the whole fragment took 0.56 ms.
- **Inbound sizes:** a whole document pasted at once (490 KiB of JSON, a body and 4 secrets) is 437 KiB of updates, 583 KiB in base64. A tab's difference after 10,000 offline edits on a 46 KB body is 243 KiB, 324 KiB in base64, and after 50,000 it is 983 KiB, 1,311 KiB in base64, with a state of 1,069 KiB against 162 KiB of JSON.
- **A small secret:** 15 paragraphs edited 3,000 times in 30 sessions grew from 2,995 to 65,928 bytes against 15,566 bytes of JSON, 4.24 times, 3,664 bytes past 4 times its JSON.
- **A full page:** a 253 KB body and 100 secrets filling the 512 KiB document make 439 KiB of states, decoded to 4.6 MiB of heap, 10.8 times. At the compaction bound the same page holds at most 4 times 512 KiB plus 101 times 16 KiB, about 3.6 MiB of states, so 8 MiB holds two such pages for one account.

The probe scripts and their output are kept outside the repository.

**For the build to measure**, on the CI machine, before the commit that builds each: commit 1, a socket's memory and the upgrade's time with 400 sockets open. Commit 2, an executor's open and recheck in a campaign of 50 members with 4 pages open each. Commit 3, the whole check at the document bounds with 100 secrets, the structure walk's cost, a store of a full document against today's save, three Node clients typing into a 253 KB body at the binding's pace for a minute (the executor's CPU), a room's memory at the document bounds, compaction of a full body, and the hide's rewrite at milestone 4's worst case with 20 loaded rooms. Commit 4, the binding's remote update and undo on a 253 KB body on a mid-range phone's profile. Each As built records them, and a number past this note's bound changes the bound in a decision before the commit lands.

## Appendix G. Departures from RaccoonVTT

| Area | RaccoonVTT | Hoard | Why |
| --- | --- | --- | --- |
| The shared state | A room's snapshot, changed by operations, projected per viewer, with no CRDT | Yjs documents, one a page body and one a secret, sent whole to their readers | Several people edit text at once, and the split keeps secrets |
| The socket's scope | A room, by `?room=` | A campaign, by path, with pages opened inside it | A tab works in one campaign |
| Serial work | One actor queue a room | One executor a campaign, for opens, holds, rechecks, edits and stores | Access changes cross pages (D-261222-132) |
| Messages | Ops a schema checks, applied by an actor | Yjs updates walked and checked on a scratch, corrected, and relayed as the room's own update | A merge can produce what no one sent, and a client's bytes are never relayed |
| Frames | 64 KiB | 1 MiB, with pieces to 8 MiB | One paste of a full document, and long offline sessions |
| The snapshot budget | `DEFAULT_SNAPSHOT_BUDGET`: 20 snapshots and 60 MiB a minute a session, 40 and 120 MiB an address, with `wait` | 30 opens and resets and 64 MiB a minute a session, 60 and 128 MiB an address, answered `busy` with `retry` | A page is smaller than a room, and a tab opens several |
| Ops over budget | Dropped, and `busy` | Refused `busy`, and the tab sends its copy's difference again | A difference is idempotent |
| Access between checks | A grant pushed on revoke, polled every 60 seconds | Holds on the executor around every write that changes access, and the 60-second check | No moment after a commit (D-261222-132) |
| Presence | Member IDs online in a room | Names on a page under D-261222-12, cursors between co-editors on a document | mvp.md section 14 and D-261206-14 |
| Offline | Pending ops resent after a snapshot | A difference a document and a JSON copy, merged | Merging needs no order |
| A second process | No lock | A startup advisory lock | Rooms are one writer a page |
| Files | Its own | Modeled, no file copied | D-261222-129 |

## Appendix H. The assurance case's requirements

| Requirement | Where it is met |
| --- | --- |
| What you can expect 1: nothing outside a viewer's audience reaches their device | Sections 5.2, 5.3, 5.5, 5.9 and 5.15, the Access, Socket twins, Projection and The edit check rows |
| What you can expect 3: a removed or narrowed member loses access at once | Sections 5.2 and 5.9, D-261222-13 |
| What you can expect 6: caps bound what an address, session, account or campaign costs | Section 7, D-261222-142 and D-261222-143 |
| What you can expect 8: co-editing updates validated and bounded before anything is kept | Sections 5.5 and 5.7 |
| What you can expect 9: an exact Origin check on the WebSocket | Section 5.1 |
| Trust boundaries: every WebSocket message and co-editing update | Sections 4, 5.5 and 5.9 |
| Complete mediation: every message and update validated, authorized and only then applied, membership checked every minute and at once on every change | Sections 5.2, 5.5 and 5.9 |
| Presence, per document | Section 5.12 (5b) |
| Who else reads a page: never other readers to a chosen Player | Section 5.12, D-261222-12 |
| The shared document itself: no secret's text or marker in the body | Sections 1, 5.4 and 5.5: anchors are rows sent only to a secret's readers, secrets as each viewer's list, histories per document |
| Rich text: `checkBody()` on every body | Section 5.5, on the scratch of every edit, after the structure walk |
| Live co-editing: one document per body and secret, read checked at subscribe, write on every message | Sections 5.3 and 5.5 |
| Live co-editing: a reader's update ends its subscription | Section 5.5, D-261222-120 |
| Live co-editing: bounded, scratch copy, schema and bounds before applying, storing or relaying | Section 5.5 |
| Live co-editing: audiences, roles and anchors in rows the server writes | Sections 1 and 5.5 |
| Live co-editing: garbage collection on, version history as snapshots | Section 1, version history in v1 |
| Live co-editing: presence checked, bounded, to readers, names and colors from the server | Section 5.12 (5b) |
| Live co-editing: a widening sends, a narrowing ends subscriptions at once and devices drop their copies | Sections 5.9 and 5.11 |
| WebSocket: exact Origin and session cookie | Section 5.1 |
| WebSocket: every message checked by zod and authorized | Sections 4 and 5.5, Appendix A |
| WebSocket: membership every 60 seconds and at once on change | Sections 5.2 and 5.9 |
| WebSocket: 8, 16 and 400 sockets, message size, rate and send buffer | Section 7 |
| Logs: WebSocket messages never logged | Section 9 |
| CWE-352 and CWE-1385 | Section 5.1 |
| A08: updates checked against their schemas and limits before anything is kept | Section 5.5 |
| CWE-400: bounded updates, socket caps, outbound budgets | Section 7 |
| Sessions: closing sockets when a session ends | Section 5.9, D-261222-14 |
| The X-card's tap over the socket | Milestone 7 |

## Appendix I. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Players (milestone 6) | Party pages give Players edit mode through W, and milestone 6 designs what that changes. Mode becomes per document, since a Player writes the body and no secret. A room loads under its opener's scope and may meet a Player first. A store runs as the newest writer, who may be a Player. The corrections read under the editor's scope, so a Player's mention of a page only DMs read is refused for them alone. The merge-loss guard and its `base` must cover a Player's edits next to a DM's secret. Client IDs become an attack surface, since one writer's delete set can name items another writer has yet to make, which the check's refusal of waiting deletions starts to bound. A Player's cursor then reaches the page's other co-editors, and a DM's cursor reaches Players only if milestone 6 decides it can without telling where a secret sits (D-261222-122). **New for you** lists `revealed`'s events from `reveals`. **Recent changes** and titles, fields and true values changing live come from a change feed of per-viewer events, which the member class of `deliver()` can carry (D-261222-125) |
| Sessions (milestone 7) | The live log's entries reach their audiences through `deliver()`, and the X-card's tap travels over the socket, writing no row and no log line. **Open beside** opens a second page on the same socket, within its 4 |
| Search (milestone 8) | Indexes the stored JSON each store writes |
| Export (milestone 10) | Exports the stored JSON, never states |
| Later: the desktop app | Holds the member's documents and sends its edits over the same socket and checks, as a device copy does |
| v1 | Version history per audience as snapshots of stored JSON, push notices from `revealed`'s events |

## Appendix J. Loads, builds and histories

A room loads each document of its page on the executor, under the opener's scope, by this rule.

| Stored state | History ID | Load |
| --- | --- | --- |
| Set | Set | Taken as stored |
| Set | Null | Taken as stored, and a new history ID written at once: a state 4c built at a save, a save of commit 3, or a restore |
| Null | Null | Built from the document's JSON under a new history and a random client ID, and stored at once. A body built again gets each secret's anchor built again from its `at`, as 4c's `buildAnchors()` does, a row change sent only to that secret's readers |
| Null | Set | Refused by the schema's check |

A document's history changes only when the server builds it from JSON: a first open, after the hide's rewrite of a document no room held, at compaction, and after a restore. Each such change sends `reset` for that document alone, to each socket holding it. A reader's subscription takes the new state and needs nothing else, and a writer's tab rebases over it only for a compaction's `reset`, whose `rebase` is true. Other new histories meet the conflict words in a tab that holds unsent changes. A document compacts on the executor after a store, when its counted bytes pass 4 times its JSON plus 16 KiB, when a store is refused for room, and when an accepted edit would pass its room's share.

## Appendix K. The binding and undo

- **Writing the parts.** For each local transaction the binding splits the editor's document into the body and each secret, and for each part that changed calls `updateYFragment(doc, fragment, node, meta)` in one Yjs transaction under the local origin, with the part's kept `meta`. Row changes (new secrets, deletions, moved anchors, new links' targets) go in the same `edit`.
- **Secret changes wait.** Before **Make secret** or **Delete secret**, the binding sends the typing it holds, then the change alone with its `base`, and takes no further change to the page until that edit's `stored`, `unstored` or `refused` arrives. Offline, the change and its `base` wait in the copy.
- **Applying remote updates.** An update for a part rebuilds that part's node with `yXmlFragmentToProseMirrorRootNode()`, the binding finds where it differs from the editor's part, and replaces that range in one transaction marked remote. Every plugin's `filterTransaction` and `appendTransaction` passes such a transaction unchanged, and a property test asserts it for each plugin the editor has.
- **Undo.** `Ctrl+Z` pops the page's last step and calls `undo()` on the manager of each document it touched. Steps group as ProseMirror's did, typing within 500 ms one step. The managers track only the local origin, with `captureTimeout` 0, so the page's stack decides the grouping. The results come back as Yjs transactions under each manager's own origin, which the binding applies to the editor as remote and sends as a local edit. Undo and redo are off in a read-only page and a preview, and every stack clears on a `reset`.
- **Untracked origins.** **Add a secret**, **Make secret**, **Delete secret** and its own **Undo**, anchor moves, renewed handles, the empty body's paragraph and every server correction. So undo never makes or takes a secret, and a tracked step whose items a later **Make secret** took from the body finds them deleted and does nothing there.
- **Renewals after undo.** After any local or undo transaction, the binding applies 4c's renewal plan to the parts, as an untracked change, and the server applies the same plan to its scratch, so both reach the same handle.

## Appendix L. The edit check

In this order, on the executor, for one joined edit:

1. The socket's subscription to the page is open in edit mode with mode number `m`, else `read_only` or `4003` (D-261222-120). Each part's `history` is its document's, else `stale`. Each `parts[].doc`, `delete[]` and `move[].id` is a document of the page: one never on the page closes `4003`, a secret in `page_deleted_secrets` or deleted in this room is ignored and its removal sent, and an `add` of a deleted ID is answered as deleted (D-261222-15).
2. The rates, the bytes waiting a socket and the room's share, else `busy`.
3. Each touched document's scratch: a new `Y.Doc` given the room's state, then the edit's update. A new secret's scratch is its first state alone. `store.pendingStructs` or `store.pendingDs` not null answers `stale`.
4. The walk of each scratch: `doc.share` holds `prosemirror` alone, every type under it is a `Y.XmlElement` or `Y.XmlText`, element names and attribute keys are the schema's, format keys and their attributes are the schema's marks, no item holds `ContentDoc`, `ContentEmbed`, `ContentBinary` or `ContentJSON`, and every struct of the update and every range of its delete set belongs to that fragment or its descendants. Else `invalid`. Each anchor decodes as a relative position into the body's fragment, is encoded again, and resolves to a top-level index of the scratch body, else `invalid`.
5. The corrections, in one transaction a scratch under the server's origin: labels by D-261222-136, refused page links to text, refused images removed, shared handles renewed, the empty body's paragraph.
6. The merge-loss guard, for an edit with **Make secret** or **Delete secret**: every item the room holds that the edit's `base` lacks, in the top-level blocks the edit deletes from the body, in the block on either side of them, or in a deleted secret, answers `stale`.
7. The conversion of each scratch, which deletes nodes the schema refuses inside the scratch, a throw answering `invalid`, then 4c's bounds on the JSON and the counted bytes against the room's share, else `invalid` or `too_big`.
8. The apply: in one transaction a document, the room takes `Y.encodeStateAsUpdate(scratch, roomStateVector)`, and the update each document emits is relayed to every socket on the page that reads it, the sender included, with the row changes each socket may see.
