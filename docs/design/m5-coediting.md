# Milestone 5: live co-editing

Status: design, 2026-12-22, for review. It builds on main at `9737e553`, where milestones 3, 4, 4b and 4c are built: pages, the editor and its device copies, audiences, the per-viewer projection, **Preview as**, images, secrets stored apart from the body with their Yjs anchors, alias names and true values. The owner decisions it relies on, D-261222-101 to D-261222-131, are in [section 15](#15-decisions). The scratch check's cost, a decoded document's memory and a state's growth under editing were probed on 2026-12-22 ([Appendix F](#appendix-f-measured-numbers)), and the probe set the edit pacing, the room budget and the compaction rule.

[build-plan.md](build-plan.md) gives the milestone as "Yjs documents for page bodies and secrets, sync over the WebSocket with a permission check on every message, presence, and storage". The features come from [mvp.md section 14](mvp.md#14-collaboration-and-notifications) ("everyone who may edit a page edits it at once, and each person's cursor shows with their name and color", "The people on a page show by name beside **Saved**, such as "Corin is reading", only to others who can read that page", "A secret block syncs only to devices allowed to read it, and a DM's cursor inside a secret shows only to the secret's readers", "A member who may only read a page receives every change live and cannot send one"), its phone rules ("The connection recovers on its own: it reconnects and catches up without a reload, edits made while offline are kept on the device and sent on reconnect, and a banner appears only after a few seconds offline"), section 5's reveal "right away, with a notice", and [exploration.md section 4](exploration.md#4-the-visibility-model)'s rules 1, 2, 7 and 8 and its stack rows ("Fastify 5 with `@fastify/websocket`", "One document per page body and one per secret block, so a connection only syncs documents its viewer may read. The body holds no marker of a secret"). The rules that bind them are the [assurance case](../assurance-case.md)'s What you can expect items 1, 3, 6, 8 and 9, its trust boundaries for WebSocket messages and co-editing updates, Complete mediation, its sections The projection and its side channels (Presence, The shared document itself), Rich text and links, Live co-editing, WebSocket and Logs, its Security decision 1, and its rows for CSRF and WebSocket hijacking (CWE-352, CWE-1385), integrity (A08) and resource exhaustion (CWE-400). [Appendix H](#appendix-h-the-assurance-cases-requirements) maps each to the part of this note that builds it. Milestones 3, 4, 4b and 4c hold unless this note says otherwise, and their hook rows for milestone 5 are each met here: [m3-pages.md Appendix H](m3-pages.md#appendix-h-hooks-for-later-milestones), [m4-audiences.md Appendix H](m4-audiences.md#appendix-h-hooks-for-later-milestones), [m4b-images.md Appendix I](m4b-images.md#appendix-i-hooks-for-later-milestones), and the socket rows of [m1-accounts.md](m1-accounts.md#appendix-g-hooks-for-later-milestones) and [m2-campaigns.md](m2-campaigns.md#appendix-g-hooks-for-later-milestones). RaccoonVTT at `8f2aff5f790f` is the model for the socket: `server/rooms/ws.ts`, `connection.ts` and `budgets.ts`, `server/local/guard.ts`, `client/state/socket.ts` and `timing.ts`, and their tests. It keeps no shared document, since its design notes reject a CRDT that "cannot keep secrets", and [Appendix G](#appendix-g-departures-from-raccoonvtt) lists where Hoard departs from it.

## Scope

- **In, milestone 5a (live documents):** one WebSocket per tab for the open campaign, with the exact Origin check, the session cookie, the member read under the policies, socket caps, rate limits, heartbeats, close codes and reconnects with back-off. A page opened over it, with the body's Yjs document and one document per secret its viewer may read, each placed by its anchor. Edits from writers checked on a scratch copy against the closed schema and the document's bounds, corrected by the server where a merge or a stale label needs it, then applied and relayed to the page's other readers. Readers who may only read receiving every change and sending none. Stores of each page's documents with the work a save does today, links, labels, sentences, images, anchors and counted bytes, which retire the save route. Access kept exact: every write that narrows or widens who reads or writes a page holds the page's relays first and rechecks after it commits, so a viewer who loses a page or a secret gets nothing more of it. **Preview as** live. Device copies as Yjs updates, which merge across devices and tabs, so the tab lock retires. The property, twin and catalog tests grown to every message.
- **In, milestone 5b (presence and notices):** who is on a page, by name beside **Saved**, cursors between co-editors with each person's name and color, and the reveal notice that tells a member at once when something is shared with them, with the panel's widening words "right away, with a notice".
- **Out**, each with its hook in [Appendix I](#appendix-i-hooks-for-later-milestones): titles, Other names, fields and true values changing live (a page shows them from its next read, as today), party pages Players write and the cursors they see (milestone 6), **New for you** and **Recent changes** (milestone 6), the live log and its entries (milestone 7), search over stored text (milestone 8), the desktop app's offline sync (later), version history per audience (v1), and push notices on phones (v1).
- **Fixed by J** (mvp.md sections 5 and 14, exploration.md sections 4, 7 and 12, its decision 4, ux-pass.md rules 3 and 4, and the assurance case): live co-editing ships in the first release, everyone who may edit a page edits it at once, and a member who may only read receives every change live and sends none. One document per page body and one per secret, so a connection syncs only what its viewer may read, and the body holds no marker of a secret. A DM's cursor inside a secret shows only to the secret's readers, and the people on a page show by name only to others who can read it. Audiences, roles and anchors live in rows only the server writes. Every update is validated, bounded and authorized on the server before it is applied, stored or relayed, garbage collection stays on, and messages are never logged. The upgrade needs an exact Origin match and the session cookie, a socket's membership is checked again every 60 seconds and at once on every membership, role or audience change, and sockets are capped at 8 a session, 16 an address and 400 a server, as in RaccoonVTT. One process serves the app, the API and the socket. A reveal reaches each player's device at once with a notice. The connection recovers on its own, offline edits are kept and sent on reconnect, and a banner shows only after a few seconds. Phones first, and color never alone.

## 1. Data model

These go into `db/schema.sql` in commit 3, in the same run, with the grants of section 2 ([Appendix E](#appendix-e-the-schemas-security-sql)). No release has shipped, so the database format stays 1 (D-261206-9).

```sql
alter table page_secrets add column if not exists ydoc bytea;  -- the secret's Yjs state, null until its page is first opened live
alter table pages add column if not exists ydoc_id uuid;        -- the history the page's states belong to, new each time the server builds them from JSON
-- Commit 4, once the save route is gone:
alter table pages drop column if exists body_save;
```

- **The documents.** Each page has one body document and one per secret, each a `Y.Doc` holding one `XmlFragment` named `prosemirror`, as 4c pinned. A page's body state stays in `pages.body_ydoc`, and each secret's in `page_secrets.ydoc`. Garbage collection stays on in every document the server or a client makes, so deleted text does not survive in a stored state, and a source test fails any `gc: false`. The secret's anchor stays a Yjs relative position into the body's state on the secret's row, `assoc` −1, which only the server writes, and `at` stays the index each store resolves it to, which JSON reads use ([m4-audiences.md section 5.9](m4-audiences.md#59-secrets-4c)).
- **The history ID.** `pages.ydoc_id` names the history every state of the page belongs to. The server makes a new one each time it builds the states from JSON: at a page's first live open when it has none, after a write that sets the states to null (the hide's rewrite of a source no room holds, section 5.5), and at compaction (section 7). An edit, a reconnect or a device copy made against another history never merges into it (D-261222-111). A state 4c built at a save keeps its bytes and anchors, and gets an ID at its first live open, since no client ever held it.
- **JSON stays the snapshot.** `body` and each secret's `body` stay the stored JSON every other read uses: page answers, **Linked from**, hover excerpts, **Duplicate**, search and export, as [m3-pages.md section 1](m3-pages.md#1-data-model) planned. Each store writes them from the documents it stores, with the states, in one transaction, so the JSON and the states never disagree at a commit.
- **Revisions.** `body_rev` stays, raised by one at each store, and is the room's guard: a store writes `where body_rev = <the revision the room loaded or last stored>`, so a write the room did not make is caught (section 6). `bodyRev` leaves every answer, and `body_save` and save IDs retire with the save route in commit 4 (D-261222-110).
- **Counted bytes.** `hoard_page_bytes()` adds each secret's state, `coalesce(octet_length(s.ydoc), 0)`, beside the body's state it counts since 4c, so states count against the DMs' budget or an owner's 2 MiB, whose writers read them whole. lz4 compresses `page_secrets.ydoc` where the server has it, as for `body_ydoc`.
- **In memory.** The socket layer keeps, in one process: each socket's session, account, campaign, role and tab, the **access table** of each socket's open pages with the documents and the mode (read or edit) the projection gave it, and the **rooms**, one per page that a writer has open, holding the page's decoded documents, a queue, the unstored edits and the store's timers. Nothing in memory is a source of truth for access: it is filled from the projection and kept exact by section 5.7.

## 2. Row-level security

The policies do not change. A socket reads and writes through the same functions as the routes, in transactions with the socket's account and campaign set by `withScope()`, and its previews through `withReadOnlyScope()` with `hoard.preview` set, so R, W, the secret's own policy and I decide what it opens, as they decide what a route answers.

- The app's role gains `update (ydoc_id)` on `pages` and `update (ydoc)` on `page_secrets`, and loses `update (body_save)` with its column.
- States are read only in `server/pages/project.ts`, as `body_ydoc` is today: `projectSource.test.ts` adds `page_secrets.ydoc` to the columns no other file may select, and the room loads each document through `projectLive()`, under the scope of a viewer who opens it, so a state is only ever read for someone the policies let read it.
- A store runs under the scope of the writer whose accepted edit is newest in it, checked again under the campaign's lock in shared mode as a save is today, and writes nothing a save could not ([Appendix E](#appendix-e-the-schemas-security-sql)).

## 3. Settings

None. The socket's limits are constants in `shared/live/limits.ts`, as RaccoonVTT keeps its own, and `PUBLIC_ORIGIN`, already required in production, is the one origin the upgrade accepts. docs/operations.md gains the front end's part: the reverse proxy or tunnel must pass WebSocket upgrades on the same origin (cloudflared and Caddy do by default, nginx needs the `Upgrade` and `Connection` headers), its idle timeout must be past the 30-second ping, and the operator should know a proxy may log each connection's address.

## 4. Routes and messages

- **`GET /api/campaigns/:id/live`** upgrades to the socket. All checks run in the route's `preHandler` before the upgrade, and a refusal is an HTTP answer, never a socket: the exact Origin (`403 cross_origin`), a session (`401 no_session`), membership read under the policies, an unknown campaign and one the account left answering alike (`404 not_found`), and the socket caps (`429 too_many_sockets`). The everyday limiter counts it, and the preview header is refused on it (`400 previewing`).
- **Messages** are JSON text frames, each checked against a closed zod union with explicit bounds, with Yjs bytes in base64 fields. A binary frame, a frame that does not parse, a type outside the union and any message before `hello` close the socket `4003`. [Appendix A](#appendix-a-messages) gives every message and its bounds.
- **From the client:** `hello` (protocol version, the tab's session ID, a tab ID), `open` and `close` a page (with a preview's viewer, or the history and state vectors the tab already holds), `edit` (a page's updates to its documents and the row changes that go with them, numbered by the tab), `here` (presence and a cursor, 5b) and `ping`.
- **From the server:** `welcome`, `opened` (the documents, their order and anchors, the mode, the history ID and the viewer's facts), `update` (relayed edits and the server's own corrections), `stored` (the tab's edits up to a number are stored), `refused`, `facts` (link, image and label facts projected for the viewer), `mode`, `reset` (a new history), `closed` (a page closed under the viewer), `presence` and `revealed` (5b) and `pong`.
- **Retired:** `POST /api/campaigns/:id/pages/:pageId/body`, with its save IDs, `409 page_changed` and the `bodyRev` of every answer, in commit 4. The route catalog drops it and places the upgrade in `SOCKET_ROUTES`, whose messages the socket twins cover (section 5.13).

## 5. Flows

### 5.1 The socket

A tab opens one socket while a campaign is open and moves it when the campaign changes. The upgrade is checked as section 4 says. The cookie is `SameSite=Strict`, so a cross-site page cannot carry it, and the Origin must equal `PUBLIC_ORIGIN` exactly, a missing Origin and `null` refused, so a page of another site cannot open a socket in a member's name (cross-site WebSocket hijacking). The upgrade is a GET, which the CSRF hook passes, so the `preHandler`'s Origin check is the socket's own gate, as in RaccoonVTT. A browser socket cannot send `x-hoard-session`, so the first message, `hello`, carries the session ID the tab holds, and one that differs from the cookie's closes `4001`, as `409 session_changed` does for a route. `hello` also carries the protocol version, and an older client closes `4005` and reloads once nothing is unsaved.

The server sends a protocol ping every 30 seconds and ends a socket that did not answer the last one. The client pings every 25 seconds and gives up after 10 seconds without a pong. After a close or a lost connection the client reconnects after 250 ms, doubling to 5 seconds, each wait within 30 percent either way, at once when the browser comes back online or the tab becomes visible, and with its cap raised to a minute for `4011`. A banner shows only after 3 seconds without a connection. `4001` reads the account and the campaign again before any reconnect, and `4003` and `4005` never reconnect ([Appendix B](#appendix-b-close-codes-and-refusals)).

Every 60 seconds the server checks each socket again in one transaction: its session, its role in the campaign, and for each open page and secret whether the policies still let it read and write. A difference is handled as section 5.7's recheck handles it, so a change made by another process, such as the admin command's `delete-campaign`, reaches open sockets within a minute. `endSessions()` closes its sessions' sockets `4001` after commit, and `membershipChanged()` closes a removed or departed member's sockets in that campaign `4001` and rechecks a changed role's, as milestones 1 and 2 planned.

### 5.2 Opening a page

`open` reads the page under the viewer's scope through `projectLive()`: R for the page, W and no preview for edit mode, and each secret's policy. An unreadable page answers `closed` with `gone`, as a missing one does. Otherwise the socket joins the access table for the page, the body and each secret the viewer reads, and `opened` carries, per document, the state or, for a tab that sent the history ID and its state vectors, only what it lacks, then the secrets in their order on the page, each with its anchor and never with `place` or a count, the history ID, the mode with its number, and the viewer's link map, image facts and, for a writer, labels, as the page answer gives them. A reader whose page has no state yet gets `state: null` and keeps the JSON it read, until a writer's open builds the state and readers get `reset`.

A writer's open loads the page's room when none is loaded. The room takes the stored states, or builds them from the JSON under a new history ID when there are none, with 4c's `buildAnchors()` for the body and anchors and a new build for each secret, and stores them at once. A writer's tab then answers the server's state vector with what it holds beyond it, its own unstored edits and others' alike, so edits relayed before a restart that no store took come back from any writer who saw them. A reader's tab never sends, and on a reconnect drops its documents and takes the server's.

### 5.3 Documents in the editor

One ProseMirror document still shows a DM the public blocks with the secrets between them, as 4c built it. Hoard's own binding, `client/editor/live.ts`, maps it to the parts: the top-level public blocks to the body's fragment, and each `secret` node's content to that secret's fragment. A local transaction updates each part it touched with y-prosemirror's `updateYFragment`, and a remote update rebuilds the touched part with `yXmlFragmentToProseMirrorRootNode()` and applies only the difference as a step outside history, so ProseMirror's history, the secrets' rule and 4c's renewed handles keep working, and undo takes back only the person's own edits. The secrets sit at their anchors, in the order `opened` and `update` give, so every device of the same viewer lays the page out the same way. y-prosemirror's conversion deletes, inside the document, a node the schema refuses. The server runs the same conversion on each edit's scratch copy, so that deletion reaches every device with the edit, and a writer whose own merge meets it first sends the same deletion, which merges with the server's. Readers get the same binding with editing off, and a reader's tab never sends: a change on a read-only page makes it take the server's documents again.

### 5.4 Edits and the server's check

The binding sends a page's local updates at most every 100 ms as one `edit`, numbered by the tab, carrying its updates to each document of the page and the row changes made with them: new links' targets (`links`, as `newLinks` today), new secrets with their anchors, order and first state, deleted secrets (`Delete secret` only, as 4c's `deleted`), and moved anchors. An edit is applied whole or not at all, so **Make secret** never stores the body's deletion without its secret. The room takes a page's edits one at a time in its queue, and merges a socket's waiting edits for the page into one check.

For each edit, the room checks that the socket's subscription is open in edit mode with the mode number the edit carries, then applies it to a scratch copy of the page's documents, runs the server's corrections on the scratch (section 5.5), and converts each touched part to ProseMirror JSON for 4c's checks: `checkBody()` on the body, each secret's own bounds, and the whole document's 512 KiB and 100 secrets, every string `storable()`. An update that leaves structs waiting for a missing dependency fails the check. Only a checked edit is applied to the room's documents, and then relayed, with its corrections, to each other socket on the page, each receiving only the documents it reads. Nothing a refused edit holds is applied, relayed or stored, so the server stays a peer every other client can trust.

A refused edit answers the tab with `refused`, its number and why ([Appendix B](#appendix-b-close-codes-and-refusals)), and the room drops that subscription's later edits until the tab opens the page again. The tab keeps the person's text in the tab and on the device, closes the page, opens it again with fresh documents, and offers **Copy my text**, as milestone 3's refusals do. A refusal comes only from the bounds, since a well-behaved client checks the same bounds before it sends, so only two pastes at once past a limit or a broken client meets one. An edit made against another history, one in flight across a `reset`, answers `refused` with `stale`, and its tab treats its entries as section 5.9 treats an older history's. An edit that reaches the server after its subscription turned to read mode answers `refused` with `read_only`, and one sent on a subscription that was always read-only, a preview's included, closes the socket `4003`, which ends every subscription it held.

### 5.5 The server's own writes

The server is a peer with its own client ID in each loaded document, new at each load, and writes into a document only inside the room's queue, as corrections on an edit's scratch copy or as an edit of its own, checked like any other and relayed to every reader of the document.

- **Labels.** A new mention's `text` is set to the server's label (`newLabel()`, D-261206-46), read under the editor's scope before the edit is checked, and a client update that changes a stored label is set back to the link row's label, so every stored label is a name every reader of the target may read. The per-viewer rewrite of mention text in `project.ts` (D-261206-35) retires for bodies and secrets, whose bytes every reader receives alike, and stays for **Linked from** sentences, hover excerpts and pages fields, which no document carries, as milestone 4's Appendix H planned.
- **Links and images.** A new handle's target is read under the editor's scope, and a target refused, unreadable, trashed or another campaign's, turns its mention into its text and drops its link mark, as the client's `unlinkHandles()` did on `link_refused`. A handle with no row and no target sent does the same. An image whose ID is not usable from the page's budget is removed, as `removeImages()` did on `image_refused`. A handle held by two secrets, or by a mention and a link, after a merge is renewed in the later secret by 4c's `renewedHandle()`, which moves from `client/editor/` to `shared/editor/` so both ends run it.
- **Structure.** A merge of two edits, each valid alone, can leave a node the schema refuses, such as a table whose rows no longer match. The scratch copy's conversion deletes those nodes, as section 5.3 says, and the deletion is one of the edit's corrections, so the document stays one the schema accepts.
- **The hide's rewrite.** D-261206-43's rewrite holds the campaign's rooms (section 5.7), stores what they hold, then runs as today: every source's JSON rewritten, raising no revision, and on each source whose body or secret it changes, the states of the parts it changed and the page's `ydoc_id` set to null, so no state built from JSON later joins a history a device holds. After it commits, each loaded room whose source it rewrote applies the same labels to its documents as an edit of its own, which every reader receives, and stores its states under its history ID, so the open editors keep their history. A source no room holds gets a new history at its next open. A device copy made against the old history then meets the conflict words, which only a name hidden while that device held unsent edits to a page naming it can bring (D-261222-112).
- **Facts.** After each store, each socket on the page receives `facts` projected under its own scope through `projectLinks()`, `projectImages()` and, for writers, `projectLabels()`, for the handles and images that store added to the documents it reads, so a new link becomes a link on every device that may follow it. An edit that adds a link, an image or a secret is stored at once, so its facts follow within a moment.

### 5.6 Stores

A room stores 1 second after its last accepted edit, at most 5 seconds after its first unstored one, at once for an edit with new links, images or secrets, a deleted secret or a moved anchor, and before it unloads, at shutdown, before a write that holds it (section 5.7) and before **Duplicate** reads the page. `storePage()` is today's `saveBody()` with its inputs taken from the documents: the public body and each secret's JSON, the new links, the deleted secrets and the anchors, then the same steps in the same order, `planSecrets()`, the labels, deletion stamps, `planLinks()` with sentences, `planImages()`, the free-disk check, the page row, secrets, links, uses, stamps, order changes and `storeBytes()`. It writes each part's JSON and state only when it changed, so a secret edit leaves the page's time and its readers' facts alone, and resolves each anchor against the body state for `at`. One transaction stores every dirty document of the page. After it commits, each tab whose edits it took receives `stored` with its highest number, and the tab clears those edits from its device copy.

A store refused for room, `409 page_space` or `507 storage_full`, keeps the edits in the room and on every writer's device, tells the writers ("Not saved" and why, as today), and tries again after 2, 4, 8, then every 30 seconds, and after the next accepted edit, so a writer who shrinks the page or frees the budget stores it. A store whose guard finds another revision, or whose writer no longer writes, logs `live store refused` with its reason, and the room is reset: it loads what is stored again and its sockets get `reset`, after which each writer's unstored edits merge again when the stored history is theirs and meet the conflict words when it is not. A deadlock retries in the queue. Rooms with no writer left unload 60 seconds later, after a store.

### 5.7 Access changes

The access table is the projection's answer at the open, kept exact by every write that changes who reads or writes a page or a secret, and by the 60-second check. Each such write first takes a **hold** on what it changes, in memory and before its transaction begins: a page, a campaign, or an account's sockets. While a hold lasts, the rooms it covers relay nothing to the sockets it covers, and a write that narrows who may write also takes no more edits from the covered sockets and stores what the rooms hold, so every accepted edit is stored under its writer's authority. Then the write runs and commits or rolls back as it does today. After it ends, the server rechecks each covered socket's pages and secrets under its scope in one query a socket, applies the difference, and only then releases the hold and the relays it kept back. A viewer who lost a document therefore receives nothing made after the hold began, and one who gained one receives it with everything since ([Appendix B](#appendix-b-close-codes-and-refusals)).

| Write | Hold | What the recheck does |
| --- | --- | --- |
| A page's audience narrowed, **Hide again** | The page | Each socket that lost the page gets `closed` with `gone` |
| A secret's audience narrowed, **Hide again** | The page | Each socket that lost the secret gets an `update` that removes it, and its tab drops the secret's document |
| A page or secret shared, **Reveal now** | The page | Each socket on the page that gained a secret gets it with its anchor, and 5b's notice reaches the member's sockets |
| Trash, **Delete now**, the purge | The page, the campaign for the purge | Readers get `gone`, writers `closed` with `trashed`, and the room unloads |
| **Restore** | The page | Writers on the page get `mode` edit back |
| A role change, a removal, a leave, a handover | The campaign | A departed account's sockets close `4001`, and a changed role's pages and secrets close, turn read-only with `mode`, or open further |
| An archive and a reopen | The campaign | Every writer gets `mode` read, or edit again |
| A campaign deleted | The campaign | Every socket in it closes `4001` |
| A session ended, an account deleted | The account | Its sockets close `4001` |
| The hide's rewrite of labels | The campaign | Section 5.5's edits and stores, then the relays |
| **Preview as** started or ended | None: the tab's own subscription | The tab closes its own pages and opens them again as the preview, or back |

Every page a socket reads, closed for any reason it cannot read, closes with `gone`, the answer a missing page gives, so a reader cannot tell a hide from a deletion or a role change. A tab that meets `gone` deletes that page's device copy, as a `404` does today. A writer who turns read-only keeps their unstored edits on the device with "You can't edit this page any more. Your unsaved changes are kept on this device.", **Copy my text** and **Discard my changes**.

### 5.8 Preview as

A preview is live, so it shows what the previewed player's device receives as it changes. While it lasts, the tab's pages open with `preview` set to the Player or `party`, which only a DM's socket may send. The server reads them under `withReadOnlyScope()` with `hoard.preview`, as the preview routes do, and the subscription is read-only, sends nothing, takes no presence and appears in none. Starting a preview closes the tab's own subscriptions to its pages before it opens them as the preview, and **Back to DM view** does the reverse, so a DM's documents never reach a preview's screen, and the preview's writes stay held as `held()` holds them today.

### 5.9 Device copies, offline and tabs

A device copy holds the person's own unstored updates, never a whole document: each edit the tab sends is kept under its number in the page's record in `localStorage` before it goes (`hoard.live.<account>.<page>`), with the page's history ID, and leaves when `stored` covers it. Every tab writes the record under milestone 3's short `hoard.storage` lock by reading it, adding its entries and writing it back, so tabs never overwrite each other, and the sign-in epoch, the 20-page bound and the sign-out clearing stay as [m3-pages.md section 5.6](m3-pages.md#56-copies-kept-on-the-device) has them. Offline, a tab keeps editing its documents and keeping its entries. On reconnect it opens the page with its history ID and state vectors, sends what the server lacks, and the merge is Yjs's, so edits made on two devices merge (mvp.md section 14). A tab that starts with entries for a page sends them when it opens the page, or in the background as `sendCopies.ts` does today, once a socket is up.

Entries made against an older history, and the JSON copies milestones 3 and 4 kept, cannot merge, so the page opens with the conflict words milestone 3 has: **Keep my version** applies the copy's text to the current documents as one edit, through `updateYFragment`, and **Use the newer page** deletes it after its confirm step. With merging, the tab lock (`hoard.page.<account>.<page>`), **Edit here** and its handoff retire in commit 5: each tab opens its own socket and edits, within the 8 sockets a session.

### 5.10 Presence and cursors (5b)

The server builds presence from its access table and a member's name and color, never from what a client sends, so nobody appears as someone else. Each socket on a page receives `presence`: the other members on it, each once whatever their tabs, as "Corin is reading" or "Mira is editing" by their mode, never by what they type, and never a preview. A member's color is one of 8 the look defines for light and dark, picked by the account's ID, and always beside the name. `here` carries a cursor, a relative position pair in one document of the page, at most 10 a second. A cursor reaches only sockets in edit mode on that document, so in this milestone DMs see each other's cursors on DM pages and nobody else sees one. A DM's cursor that left the body where a secret sits and came back there would tell a reader where the secret is, so readers see names alone (D-261222-122). A reader's `here` carries no cursor.

### 5.11 The reveal notice (5b)

After a write that widens what a member reads commits, a page shared, a secret, real name or value revealed, each of that member's sockets in the campaign receives `revealed` with the page's ID and the title the member now reads, projected under their scope. The tab shows "New for you: The Sunken Temple" with **Open**, and a page already open shows the revealed secret where it sits. The panel's widening line becomes "They see it right away, with a notice. You can hide it again, but anyone who read it will remember." A reveal that waits for a member with no socket open reaches them at their next read, and milestone 6 lists it under **New for you**.

### 5.12 Many tabs and many people

Two DMs, a DM's phone and laptop, and two tabs on one device each hold a socket and edit at once, and each edit merges. A page's readers count no limit but the server's sockets. A member who opens a page they already have open in another tab sees one presence entry. Concurrent edits merge as Yjs merges them, with one loss to know: text typed into a block in the same moment another DM makes that block a secret is lost, since **Make secret** deletes the block from the body and the secret holds it as the DM who made it saw it.

### 5.13 How a message that skips the projection is caught

Three tests fail it. Every server message is one type of `ServerMessage`, a closed zod union, and the message catalog test fails a type the socket twins do not send to every viewer. Only `server/live/deliver.ts` writes to a socket, and `deliver()` takes the document or page a message concerns and sends only to a socket whose access table holds it, so the source test fails any other `send(`, `.write(` or `.ping(` on a socket under `server/`. States are read only in `project.ts`, which `projectSource.test.ts` keeps true for `body_ydoc` and `page_secrets.ydoc`.

## 6. Locks and races

1. **Order.** In memory first, then the database, never the reverse: a hold, then a room's queue, then milestone 4's order, budget locks, the campaign's lock (shared for a store, exclusive for a role change, removal, leave, archive, deletion and the hide), the cap's lock, then rows, a page's, its images in ID order, the campaign's `history_bytes` row, history rows and the audience's `page_bytes` row. A hold is taken only outside a transaction, which `live.hold()` checks with `inTx()`, and a room's queue never waits on a hold, so no cycle can form. A store waits for the campaign's lock like any save, and while a hold lasts its room starts no store.
2. **A store and the save route** (commit 3 only, while the old client still saves): a save to a page whose room is loaded holds the page, stores the room's edits, then runs, and the room resets from the saved JSON under a new history. A save builds its states as 4c does and sets `ydoc_id` to null, so they start a new history at the next open. Commit 4 retires the route.
3. **The hide's rewrite** holds the campaign, so every loaded room stores first and starts no store until the rewrite ends. Its exclusive lock already keeps saves out, and the rooms' own labels follow it (section 5.5).
4. **Duplicate** stores the source's room first, then copies as today, building the copy's states from its JSON under a history of its own.
5. **Trash and Delete now** hold the page, and the purge its campaign, store, then run. A store after the trash finds `trashed_at` set and is refused as a save is, which cannot happen while the hold keeps the room still. The purge unloads the rooms of what it deleted after commit.
6. **Change type** takes the page's row as today, so it waits for a store or a store for it, and it touches no document.
7. **A reveal and a hide of a secret** take the page's row and the secret's, as today, after the hold, so a store and a reveal never interleave.
8. **A departure and a role change** hold the campaign, store what the departing or narrowed writer's rooms hold, then take the campaign's lock exclusively as today.
9. **The restore of a backup** runs with the server stopped, so no room holds a page.
10. **A second process** serving the same database would hold its own rooms. One process serves the socket (D-261222-107), and each store's guard on `body_rev` catches the other's writes, resets the room and keeps every edit on its writers' devices, so two processes never merge two histories.

The randomized test for section 12's Races row runs edits from several sockets and the server's corrections with stores, reconnects, server restarts, the hide's rewrite, **Duplicate**, trash, **Restore**, **Delete now**, the purge, role changes, removals, leaves, archives, audience changes, reveals and previews, over random delays, and checks after every step that no socket received a document its viewer could not read when it was sent, that nothing reached a socket after the hold of a write that removed its document, that every edit a tab sent is stored or still in its device copy, that once quiet every socket's documents equal the room's and the stored JSON equals the documents, that each page's `text_bytes` equals `hoard_page_bytes()`, and that every anchor resolves to its `at`.

## 7. Limits

| Bound | Value | When reached |
| --- | --- | --- |
| Sockets | 8 a session, 16 an address (an IPv6 /64), 400 a server, as in RaccoonVTT | `429 too_many_sockets` at the upgrade |
| Pages open on a socket | 4 | `closed` with `too_many_pages` |
| A frame | 1 MiB, `ws`'s `maxPayload`, so one paste of a full document fits in base64 | the socket closes `1009` |
| Edits | 20 a second, 60 in a burst, a socket and an account, and 1 MiB a second, 2 MiB in a burst, a socket | an edit over the rate waits in the queue, and 3 times the rate for 10 seconds closes `4008` |
| Other messages | `here` 20 a second, 40 in a burst, and `open`, `close` and `ping` 10 a second, 30 in a burst, a socket | dropped, and 3 times the rate for 10 seconds closes `4008` |
| A document | the body 256 KiB, a secret 64 KiB, the whole document 512 KiB and 100 secrets, 20,000 nodes a part, 500 handles, 100 images, 4c's bounds | `refused` with `too_big` or `invalid` |
| The send buffer | 16 MiB, past the largest `opened` (about 8 MiB at the document bounds) | `1013` after 10 seconds over it |
| Decoded rooms | 16 MiB of states across loaded rooms, about 190 MiB of memory by Appendix F | a writer's open past it reads `closed` with `busy`, the page opens read-only and tries again a minute later |
| A state's history | a state past 4 times its JSON plus 64 KiB, at a room's load | the room builds the states from JSON under a new history (compaction) |
| Device copies | 20 pages, milestone 3's words | the status's words (section 8) |

**Pacing.** Appendix F measured the whole check of one edit, the scratch copy, the conversion and `checkBody()`, at 0.7 ms for a 2 KiB body, 2.5 ms for 46 KiB and 9 ms for 253 KiB. The binding's 100 ms and the room's merge of a socket's waiting edits keep a full body typed into by three DMs under about a third of one core, and the build measures it on the CI machine (Appendix F). **Compaction** runs only at a room's load, when no socket holds the history, so only a device copy made against it meets the conflict words. A state grew to 2.15 times its JSON after 10,000 edits in 50 sessions (Appendix F), so compaction is rare.

## 8. Screens

They follow ux-pass.md section 2 and milestones 3 and 4: phones first, 44 px targets, labels that never wrap, and color never alone. [Appendix C](#appendix-c-screen-states-and-words) gives each state's words.

- **The status beside the title:** **Saved**, **Saving…**, **Offline, saved on this device** and **Not saved** as today, where **Saved** means every edit this tab made is stored, and in 5b the people on the page after it ("Corin is reading", "Mira is editing, Corin is reading", "Mira, Corin and 3 others are here", which opens the list). On a phone it shows the first name and a count, and the list opens as a sheet.
- **The connection banner** under the header, after 3 seconds without a connection, in words, with no button: for a writer "Reconnecting… Your changes are kept on this device and sent when the connection is back.", for a reader "Reconnecting… This page may be behind until the connection is back."
- **Cursors (5b):** a caret and selection in the person's color, with their name above the caret for 3 seconds after it moves and then their initial, at the contrast the look sets for text in light and dark.
- **A page closed under you:** milestone 3's line above the body for a writer ("This page was moved to the trash while you were writing…", "You can't edit this page any more…"), and for a reader the words a missing page shows. A secret closed under a reader leaves the page as if it never held it.
- **Refusals:** a line above the body with **Copy my text**, editing paused for that page until the page opens again by itself.
- **A new history with unsent edits:** milestone 3's conflict line, **Keep my version** and **Use the newer page**.
- **The reveal notice (5b):** a polite status line over the bottom bar on a phone, a toast at the corner from 1,024 px, with **Open**, gone after 10 seconds or on tap.
- **Retired:** "This page is open for editing in another tab.", **Edit here**, **Discard and edit here** and their handoff lines, in commit 5.

The browser tests take each new state at 320, 360, 390 and 768 px and at 1,280 px, with a 40-character display name and five people on a page, and fail on sideways overflow and a wrapped label.

## 9. Logs

A socket's open and close are one info line each with IDs, the close code and counts ([Appendix D](#appendix-d-log-lines)). A refused edit, a store refused, a reset and a socket closed for abuse each write one line with IDs, a reason and sizes. No message body, update, state, cursor, title, label, display name or link target is ever logged, the upgrade's request line keeps milestone 1's shape with no query string, and a store writes no line, as a save writes none. The log canaries send a secret's text, a hidden title, a display name and a label through every message type and find none of them in any line.

## 10. Where the code comes from

- **RaccoonVTT at `8f2aff5f790f`, as a model, copying no file:** the upgrade's order of checks and its `preHandler` (`server/rooms/ws.ts`), the exact Origin policy (`server/local/guard.ts`), close codes and their client handling (`server/rooms/connection.ts`, `client/state/socket.ts`), token buckets, frame budgets, sustained-violation closes and socket caps (`server/rooms/budgets.ts`), back-off and heartbeat timings (`client/state/timing.ts`), the banner's delay (`client/components/ConnectionStatus.tsx`), shutdown's `1012` and grace (`ws.ts`'s `preClose`), and its tests' cases. Hoard writes its own, since build-plan.md lets only the image pipeline be copied before milestone 10, and the budgets are a candidate for core after it (D-261222-129).
- **Dependencies:** `@fastify/websocket` 11.3.7 and `ws` 8.23.0, RaccoonVTT's versions, pinned, and the pinned `yjs` 13.6.33 and `y-prosemirror` 1.3.7, whose `updateYFragment`, `yXmlFragmentToProseMirrorRootNode()` and relative positions the binding uses. y-prosemirror's sync and cursor plugins are the model for the binding and the cursors, not used, since they bind one fragment to an editor. `y-protocols` stays unused on the wire.
- **Hoard:** 4c's `buildAnchors()`, `anchorIndex()`, `splitDocument()` and `spliceDocument()`, `saveBody()` as `storePage()`, milestone 3's device store and epochs, `withScope()` and `withReadOnlyScope()`, `afterCommit()`, `membershipChanged()` and `endSessions()`.

## 11. Hooks for later milestones

[Appendix I](#appendix-i-hooks-for-later-milestones) says where party pages, a Player's cursors, **New for you**, **Recent changes**, live properties, the live log, search, exports, the desktop app's sync, version history and push notices hook into this milestone.

## 12. Tests

Milestones 3, 4, 4b and 4c's suites and file names. Socket tests use real sockets against the app on a test database through `ws` clients in Node with their own `Y.Doc`s, and browser tests run two or three browser contexts at once.

| Requirement | Test | Suite |
| --- | --- | --- |
| Schema | Applies twice to a fresh database and once to milestone 4c's, the format stays 1, the new columns' grants and no others, `hoard_page_bytes()` counting each secret's state, and the source test refusing a select of `page_secrets.ydoc` outside `project.ts` | integration |
| The upgrade | The exact origin passes, and a foreign origin, `null`, a missing Origin, `http` for `https` and another port answer `403` before any upgrade. No cookie, an ended session, a session of another account, a non-member, another campaign and a made-up ID answer as section 4 says, a preview header `400`, the caps at 8, 16 and 400, the everyday limiter counting upgrades, and `hello` with another session ID closing `4001` | integration |
| Messages | Every type at each bound and one past it, a binary frame, JSON that does not parse, an unknown type, a message before `hello` and a second `hello` closing `4003`, a frame past 1 MiB `1009`, each rate dropping or queuing then closing `4008` after 10 seconds at 3 times, a stalled reader closed `1013`, an unanswered ping ending the socket, and shutdown closing `1012` within its grace | integration, unit |
| Sessions and members | Sign-out, signing out all other devices, a password change, an email change and an account deletion closing their sockets `4001`, a removal, a leave, a handover, a role change, an archive and a campaign deletion each acting as section 5.7's table says, and a change made with no hook, a campaign deleted by the admin command's own process, caught by the 60-second check | integration |
| Access | Every viewer, previews included, opening every page and receiving exactly the documents the policies give, with secrets in their order and never `place`. Each write of section 5.7 on two connections, paused between its hold and its commit, finds no relay reaching a covered socket until the recheck, and each lost document closed before any later message. An edit with a stale mode number `refused`, an edit on a read-only or preview subscription `4003` | integration, property |
| Socket twins | Two databases alike but for what a viewer cannot read, with DMs typing in, revealing, hiding and deleting pages and secrets the viewer cannot read in one twin between steps. Each viewer's and each preview's stream of messages, close codes and rate spend equal in both, and no canary in any message or log line | property, integration |
| Projection | Random campaigns, roles, departures, audiences, secrets, trash and previews with random sequences of edits and writes, against an independent model: each message a socket receives concerns only documents its viewer may read at that moment, and the facts each carries equal `projectLinks()`'s and `projectImages()`'s for that viewer | property, integration |
| Catalog and sources | Every `ServerMessage` type sent by the socket twins to every viewer, `deliver()` the only send path under `server/`, the upgrade in `SOCKET_ROUTES`, the save route gone from the catalog in commit 4, and no `gc: false` anywhere | integration, unit |
| Merge | Two to five Node clients typing, formatting, splitting, joining and deleting at once converge to one document equal to the stored JSON. **Make secret** and **Delete secret** with typing at once, a secret moved while the block before it is deleted, and milestone 4's anchor cases on Hoard's schema (OPUS-18): an insert before the anchor, an insert at its index, a run of deleted blocks, an anchor at the start, and a split or change of type of the block before it | integration, property |
| The server's check | A scratch copy that fails each bound refused with nothing applied, relayed or stored, and that subscription's later edits dropped until the tab opens the page again. Corrections: a client-set label set back, a new mention labeled, a refused and a missing link turned to text, an image of another budget removed, a shared handle renewed, and a merge that breaks a table repaired, each relayed to every reader and stored. An update with a missing dependency refused | integration, unit |
| Stores | The debounce and its at-once cases, `stored` numbers, a store's JSON, links, sentences, labels, images, stamps, order changes, anchors' `at` and bytes equal to the save route's on the same documents, a secret-only store leaving the page's time and readers' facts alone, `page_space` and `storage_full` keeping edits and storing after a shrink, the guard resetting a room, unload after 60 seconds, a restart losing no edit a tab still holds, and compaction past its bound | integration |
| Races | Section 6's randomized test, and two-connection tests of a store against the hide's rewrite, **Duplicate**, trash, **Delete now**, a reveal, **Change type**, a role change and a departure, each answered and stored once | integration, property |
| The binding | Random ProseMirror transactions on a DM's document with secrets, mapped to the parts and back, equal the document, remote updates applied outside history so undo takes back only local edits, the secrets' rule holding under remote changes, a merge the schema refuses converging on every device to the server's correction, and a read-only page never sending | unit, property |
| Device copies and tabs | Entries kept before an edit goes and cleared by `stored`, two tabs writing one record without loss, a copy sent on reconnect and from the background, entries of an older history and a JSON copy meeting the conflict words with **Keep my version** applying them, the epoch, sign-out and the 20-page bound as today, and in commit 5 two tabs editing one page at once | unit, property, browser |
| The connection | Back-off from 250 ms to 5 seconds within 30 percent, at once on online and visible, a cap of a minute after `4011`, each close code's handling, the heartbeat, the banner after 3 seconds, and a random sequence of drops, closes, sleeps and refusals keeping one socket per tab and every unstored edit | unit, property |
| Presence (5b) | Names reaching only sockets on the page, once a member, by mode, never a preview, names and colors from the server whatever `here` sends, cursors reaching only edit subscriptions on their document, the rates, and the socket twins grown to `presence` | integration, property |
| Reveal notice (5b) | Each widening of section 5.7 sending `revealed` once to each of the member's sockets with the title they now read, nothing for a narrowing, and the twins grown to it | integration, property |
| Logs | The canaries of section 9 through every message type, and no line holding a message's body | integration |
| Browser protections | The socket opening under the Content Security Policy's `connect-src 'self'` with no violation, and no Trusted Types error through live editing | browser |
| Flows end to end | Two DMs type in one page at once on two browsers and each sees the other's text, and from 5b cursor. A Player reading the page sees every change and no cursor. A DM makes a secret, reveals it to the Player, who sees it appear with the notice, and hides it again, after which it is gone from the Player's screen. A DM edits offline on one device and online on another, and both edits merge. A DM previews as the Player and sees the same page | browser |
| Narrow screens | Every state of Appendix C at the four widths and 1,280 px | browser |

## 13. Build plan

One commit per creation point, each with its tests, FEATURES.md, docs/operations.md and the assurance case's claims it makes true, from "must" to "does", with links. Milestone 5 is two stacks, each its own reviewed pull request: 5a of five commits and 5b of two (D-261222-101).

**Milestone 5a:**

1. `feat(live): open a websocket for a campaign's members, checked at the upgrade`, with the dependencies, `server/live/socket.ts` and `deliver.ts`, the upgrade's checks, `hello`, caps, budgets, heartbeats, close codes, shutdown's `1012`, the 60-second check of sessions and membership, `endSessions()` and `membershipChanged()` closing sockets, the client's connection and banner, Vite's proxy with `ws: true`, docs/operations.md's front end, the integration job sharded in two (CI-INT-SHARD), and the Upgrade, Messages, Sessions and members, The connection and Logs rows.
2. `feat(live): open a page over the websocket and lose it the moment access narrows`, with `open` and `close`, `projectLive()` reading no state yet, the access table, holds and rechecks on every write of section 5.7, `mode` and `closed`, live previews, the socket twins, the message catalog and the source test for `deliver()`, and the Access, Socket twins, Projection and Catalog and sources rows.
3. `feat(live): keep a page's body and secrets as documents the server checks and stores`, with section 1's columns, rooms, the history ID, builds and resets, edits and the scratch check, the server's corrections, `renewedHandle()` moved to `shared/`, relays through `deliver()`, `storePage()` shared with the save route, `stored` and `facts`, the hide's rewrite into loaded rooms, **Duplicate**'s store first, unloads, compaction, and the Schema, Merge, The server's check, Stores and Races rows.
4. `feat(editor): edit a page live with everyone who may edit it`, with the binding, the session's statuses from `stored`, readers live, refusals, resets, device copies as entries, JSON copies' conflict, previews live in the page, the save route, `body_save`, save IDs and `bodyRev` retired, M4-READ-BEFORE-WRITE's audience and cover writes moved into the page store's queue as the page store changes, E2E-FLAKE-SECRETS's wait in the rewritten secrets browser test, and the Binding, Device copies, Browser protections and Flows rows.
5. `feat(editor): edit one page in many tabs at once`, with the tab lock and its handoff retired, tabs sharing one copy record, and the Device copies and tabs row's two-tab cases.

**Milestone 5b:**

6. `feat(live): show who is on a page and each co-editor's cursor`, with `here` and `presence`, the colors, the status's names, cursor decorations, and the Presence row.
7. `feat(live): tell a member at once when something is revealed to them`, with `revealed`, the notice, the panel's widening words, and the Reveal notice row.

## 14. Choices the sources leave open

Where the sources leave room and no owner decision was needed, the design chooses in these places, each explained where it is made: the socket's path under the campaign (4), JSON frames with base64 bytes (4), 100 ms between a tab's edits and a socket's merged check (5.4), the server's client ID new at each load (5.5), 1 second and 5 seconds between stores, kept from autosave (5.6), 60 seconds before an idle room unloads (5.6), 4 pages a socket, 1 MiB a frame, the edit rates and the 16 MiB send buffer (7), the 16 MiB of decoded states and the compaction bound (7), the 8 colors and the 3 seconds a cursor's name shows (8), the notice's 10 seconds (8), and the words (Appendix C).

## 15. Decisions

Decided as the owner would, from the sources and earlier decisions, on 2026-12-22. Each names what it rejected and why.

- **D-261222-101. Milestone 5 is one design note and two stacks: 5a, live documents, in five commits, and 5b, presence and the reveal notice, in two.** Rejected: one stack of seven, whose third and fourth commits are each as large as milestone 3's editor and device copies together, so the review would carry most of a milestone twice over. Also rejected: the brief's example of 5a for bodies and 5b for secrets, since a DM edits one document holding the body and its secrets (4c), a body-only live editor would keep the save route for secrets for a whole milestone, and the store and the hide's rewrite join them. Why: 5a lands the data path whole, and 5b adds message types and screens on its access table and twins without changing them.
- **D-261222-102. One socket per tab, at `GET /api/campaigns/:id/live`, carrying JSON text frames checked by one zod union, with Yjs bytes in base64.** Rejected: y-websocket's binary sync and awareness framing, whose messages carry no page, document or authorization, and whose awareness carries names and colors a client sets. Also rejected: a socket per page, which Open beside and previews would push past 8 a session, and binary frames, a second parser to bound and test. Why: RaccoonVTT's shape, one validation path, and permessage-deflate takes most of base64's third back.
- **D-261222-103. Every check runs before the upgrade, and the tab's session ID comes in `hello`.** Rejected: a ticket in the URL, a credential that proxies and browsers keep in their logs, and the session ID in `Sec-WebSocket-Protocol`, which ties a header meant for protocols to identity. Why: the exact Origin and the `SameSite=Strict` cookie stop hijacking, as in RaccoonVTT, and `hello` is checked with every other message.
- **D-261222-104. Access lives in an in-memory table filled from the projection at each open and kept exact by a hold before and a recheck after every write that changes access, and every message in or out checks the table.** Rejected: a database read for every message, a query per keystroke per reader. Also rejected: RaccoonVTT's close after commit alone, which leaves a moment in which an edit made after a hide reaches a reader who lost the page. Why: complete mediation per message at the cost of a lookup, with the assurance case's 60-second check behind it for any write no hook reaches.
- **D-261222-105. An edit is page-wide: its updates to several documents and its row changes apply together or not at all.** Rejected: a message per document, under which **Make secret**'s deletion from the body could be stored without its secret, losing the text. Why: one check, one relay and one store see the page as the DM's one document shows it.
- **D-261222-106. The server checks each edit on a scratch copy, applies its own corrections there, and refuses only what still fails the bounds.** Rejected: refusing every merge the schema refuses, which punishes a client for an edit it could not see, and relaying first and correcting after, which sends readers content the server refuses. Why: two valid edits can merge into an invalid document, and only the server sees both, while a client that checks its own bounds is never refused.
- **D-261222-107. One process holds each page's room and serves the socket, as in RaccoonVTT, and each store guards on `body_rev`.** Rejected: fanning rooms out across processes through Postgres or another broker, which a self-hosted server does not need and every room would pay for. Why: one writer per page needs no lock between processes, and the guard turns a second process's write into a reset rather than a silent merge.
- **D-261222-108. A store is today's save run by the room.** It keeps autosave's 1 and 5 seconds, stores at once for links, images and secrets, and writes JSON and states in one transaction. Rejected: storing each update as it comes, a transaction a keystroke, and a log of updates beside the state, a second stored form for every read to merge. Why: one function and one lock order for every write of a page, and the JSON every other read uses stays exact.
- **D-261222-109. A refused store keeps its edits in the room and on every writer's device and tries again.** Rejected: dropping them, or refusing typing past the budget at the edit, which needs the campaign's counts at every keystroke. Why: milestone 3's rule that no edit is lost without the person choosing.
- **D-261222-110. The save route, save IDs, `body_save` and `bodyRev` in answers retire in commit 4, and `body_rev` stays as the store's guard.** Rejected: keeping the route as a fallback, a second write path to secure, and keeping `bodyRev` for clients that no longer send it. Why: a resent Yjs update is a no-op, so the socket needs no replay by ID, and the guard catches any write a room did not make.
- **D-261222-111. A page's states share one history ID, new each time the server builds them from JSON, and nothing made against another history merges.** Rejected: building again as client 1 into the history clients hold, under which one ID names two different items and every copy breaks. Why: Yjs merges by IDs, so a history built again is a different document, and the conflict words already say what to do.
- **D-261222-112. The hide's rewrite stays as 4c built it for sources no room holds, setting their states to null, and loaded rooms apply its labels as their own edit after it commits.** Rejected: rewriting each state inside the rewrite, which at the bounds took past 5 seconds under the exclusive lock (B3-FABLE-3), and relabeling only at the next load, which keeps a hidden name in stored states against D-261206-43 and D-261206-47. Why: open editors keep their history, stored bytes stay clean, and only a device holding unsent edits to a page that names the renamed one meets the conflict words.
- **D-261222-113. A writer's labels, link targets and images are set by the server at the edit, not at the store.** Rejected: setting them at the store, which relays a client's label and a refused link to readers for up to 5 seconds. Why: D-261206-46 makes labels the server's, and no reader should receive what the server would refuse.
- **D-261222-114. The per-viewer rewrite of mention text retires for bodies and secrets and stays for sentences, excerpts and fields.** Rejected: keeping it on live documents, which every reader receives alike. Why: milestone 4's Appendix H planned it, and D-261206-43 to D-261206-47 keep every stored label safe for every reader.
- **D-261222-115. Hoard writes its own binding between one ProseMirror document and the parts' fragments, on y-prosemirror's `updateYFragment` and conversions, with remote updates as steps outside history.** Rejected: TipTap's Collaboration extension and y-prosemirror's `ySyncPlugin`, which bind one fragment to an editor and replace ProseMirror's history, which the secrets' rule and renewed handles rely on, with Yjs's, and a nested editor for each secret, which breaks **Make secret** across blocks and a selection across a secret. Why: the DM keeps 4c's one editor, and readers and writers run one code path.
- **D-261222-116. Device copies hold the person's own unstored updates, numbered and cleared by `stored`, in one record a page shared by every tab.** Rejected: `y-indexeddb`, not pinned, which keeps whole documents, secrets included, on the device, and a copy of the whole state, past `localStorage`'s room for 20 pages. Why: a copy holds only what the person typed, as milestone 3 has it, and Yjs merges it wherever it lands.
- **D-261222-117. Milestone 3 and 4's JSON copies meet the conflict words once, with Keep my version applying them as an edit.** Rejected: keeping the save route to drain them. Why: no release has shipped, and the words and both choices exist.
- **D-261222-118. The tab lock retires: each tab edits through its own socket.** Rejected: keeping one editing tab per account, which merging no longer needs and which costs a person their open tab. Why: mvp.md section 14's devices merge, and a tab is a device.
- **D-261222-119. Every loss of read access closes with `gone`, whatever its cause.** Rejected: a reason per cause, which tells a reader a hide from a deletion. Why: a hidden page does not exist for a player (exploration.md rule 4), and `404` answers alike today.
- **D-261222-120. An edit on a read-only subscription closes the socket `4003`, and one that crossed a mode change is refused.** Rejected: closing for both, which punishes a writer whose edit was in flight when their role changed, and refusing both, which lets a reader probe forever. Why: the assurance case's "any update it sends ends its subscription", and the mode number tells the two apart.
- **D-261222-121. Preview as is live, read-only, outside presence, and closes the tab's own subscriptions first.** Rejected: a static preview, which shows less than the player's device receives. Why: exploration.md rule 7, "View as is the real projection".
- **D-261222-122. Cursors pass only between subscriptions in edit mode on the same document, and readers see names alone.** Rejected: showing a DM's cursor to readers, since a cursor that leaves the body where a secret sits and returns there tells them where it is, and so does one that stops while the DM types inside the secret. Why: mvp.md's cursors are co-editors', its secret rule is kept and narrowed, and no rule depends on whether a page holds a secret, which would itself tell.
- **D-261222-123. Presence lists members once each, by name, with "reading" or "editing" by their mode, never by activity.** Rejected: "typing", which tells a reader a DM is writing what they do not see. Why: mvp.md's "Corin is reading", and a mode every DM on the page shares says nothing about a secret.
- **D-261222-124. Names and colors come from the server: one of 8 colors by account ID, always with the name.** Rejected: colors a client picks, which the assurance case forbids, and colors by join order, which change when members leave. Why: no member appears as another, and color never stands alone.
- **D-261222-125. Titles, Other names, fields and true values are not live in this milestone.** Rejected: a content-free signal to read again, whose arrival tells a reader that something they cannot read changed unless each is checked per viewer, which is a design of its own. Why: build-plan.md's milestone 5 names bodies and secrets, and milestone 6's change feed builds per-viewer change events.
- **D-261222-126. The reveal notice carries a page's ID and the title its member now reads, and nothing for a narrowing.** Rejected: a notice for a hide, which tells a player something was taken away. Why: mvp.md's "right away, with a notice", and a narrowing already closes what the member had open.
- **D-261222-127. RaccoonVTT's numbers for the socket**: caps of 8, 16 and 400, 20 edits a second with a burst of 60 a socket and an account, 3 times a rate for 10 seconds closing `4008`, a 30-second ping, back-off from 250 ms to 5 seconds within 30 percent and the banner after 3 seconds. Frames go to 1 MiB and the send buffer to 16 MiB for a full document. Rejected: new numbers without a measure. Why: they are tested in RaccoonVTT, and Hoard's larger frames follow its document bounds.
- **D-261222-128. Decoded rooms share a budget of 16 MiB of states, and a state compacts at load past 4 times its JSON plus 64 KiB.** Rejected: no bound, under which a few large pages open for editing fill a small server's memory, and a hard cap that refuses typing when a history grows. Why: Appendix F measured about 12 times a state's bytes in memory and 2.15 times growth after heavy editing.
- **D-261222-129. Hoard writes its socket layer modeled on RaccoonVTT's, copying no file.** Rejected: copying the files with headers, which build-plan.md allows only for the image pipeline before milestone 10, and moving them into core first, a core tag before this milestone can start. Why: the rule holds, and the shared parts are clear once both apps run them.
- **D-261222-130. Messages, updates, states and cursors are never logged.** Rejected: a debug switch that logs them. Why: the assurance case's rule for the socket, and a log line is read by whoever runs the server.
- **D-261222-131. Holds come before any transaction and rooms never wait on a hold.** Rejected: taking a hold inside a write's transaction, which would wait on a store waiting for the same campaign lock. Why: one order, in memory then the database, with no cycle.

## Appendix A. Messages

Every message is a JSON object with `t`, checked by a strict zod object per type in `shared/live/messages.ts`. IDs are lowercase version 4 UUIDs, `page` a page ID, and `doc` `"body"` or a secret ID. Yjs bytes, updates, states, state vectors and relative positions, are base64 within the frame's 1 MiB, and strings are `storable()`.

**From the client**

| `t` | Fields | Bounds and rules |
| --- | --- | --- |
| `hello` | `v`, `session`, `tab` | first and only once, `v` the protocol version, `session` the tab's session ID, `tab` a random ID per tab load |
| `open` | `page`, `preview?` (`"party"` or a Player's ID), `have?` (`history`, `docs`: a map from `doc` to a state vector) | at most 4 pages open, `preview` from a DM's socket only, `have` at most 101 documents |
| `close` | `page` | |
| `edit` | `page`, `n` (the tab's number), `m` (the mode number), `h` (the history ID it was made against), `parts` (`doc`, `update`), `links?` (handle to page ID), `secrets?` (`add`: `id`, `anchor`, `order`, `state`, `delete`: IDs, `move`: `id`, `anchor`, `order`) | `parts` at most 101, `links` 500, `add` 100, `delete` 200, `move` 100, an anchor at most 64 bytes, `order` the secret's place among the page's secrets as the sender sees them |
| `here` (5b) | `page`, `cursor?` (`doc`, `anchor`, `head`, relative positions of at most 64 bytes) | at most 10 a second from the client, no cursor from a reader |
| `ping` | | |

**From the server**

| `t` | Fields | Sent to |
| --- | --- | --- |
| `welcome` | `v`, `member`, `name`, `color` | the socket |
| `opened` | `page`, `mode`, `m`, `history`, `body` (`state` or a difference, or null), `secrets` (in order: `id`, `anchor`, `state` or a difference), `facts` | the opener, only the secrets it reads |
| `update` | `page`, `parts`, `secrets?` (`add`, `remove`, `order`, `anchors`), `by?` (a member ID, for edit subscriptions only) | every other socket on the page, each only its documents |
| `stored` | `page`, `n` | the tab whose edits a store took |
| `refused` | `page`, `n`, `why`, `part?` | the sender |
| `facts` | `page`, `links?`, `images?`, `labels?` | each socket on the page, projected for it, labels to writers |
| `mode` | `page`, `mode`, `m` | the socket whose mode changed |
| `reset` | `page`, `history`, `body`, `secrets` | every socket on the page |
| `closed` | `page`, `why` | the socket |
| `presence` (5b) | `page`, `people` (`member`, `name`, `color`, `mode`), `cursors?` (`member`, `doc`, `anchor`, `head`) | each socket on the page, cursors to edit subscriptions on their document |
| `revealed` (5b) | `page`, `title` | each socket of the member in the campaign |
| `pong` | | the socket |

## Appendix B. Close codes and refusals

**Socket closes**

| Code | When | The client |
| --- | --- | --- |
| `1000` | the tab leaves the campaign or closes | |
| `1009` | a frame past 1 MiB (`ws`) | reconnects with back-off |
| `1011` | an error inside the server | reconnects with back-off |
| `1012` | the server restarts | reconnects at once |
| `1013` | the send buffer past 16 MiB for 10 seconds | reconnects with back-off |
| `4000` | the client gave up: no pong, or no `welcome` within 10 seconds (the client's own) | reconnects with back-off |
| `4001` | the session or the membership ended, or `hello` named another session | reads the account and the campaign again, and reconnects only if both answer |
| `4003` | a protocol violation: binary, not JSON, outside the union, before `hello`, a second `hello`, an edit from a read-only subscription or a preview | stops, says live editing stopped, offers **Reload** |
| `4005` | `hello`'s version is older than the server's | reloads once nothing is unsaved |
| `4008` | a rate passed 3 times for 10 seconds | reconnects with back-off |
| `4011` | the server is too busy to take the socket | reconnects with back-off capped at a minute |

**Page closes (`closed`)**: `gone` (the viewer may not read the page, for any reason), `trashed` (a writer's page went to the trash), `busy` (no room in the decoded budget, the page shows read-only and opens again after a minute), `too_many_pages` (a fifth page opened on one socket).

**Edit refusals (`refused`)**: `too_big` with `part` (`body`, `secret` or `document`) and `invalid`, from the bounds after corrections, `read_only` (the edit crossed a mode change), and `stale` (an edit against another history, which the tab meets after a `reset` it had not yet seen).

## Appendix C. Screen states and words

| State | Words |
| --- | --- |
| Connection lost, a writer, after 3 seconds | "Reconnecting… Your changes are kept on this device and sent when the connection is back." |
| Connection lost, a reader | "Reconnecting… This page may be behind until the connection is back." |
| Offline, a writer | **Offline, saved on this device** in the status, as today |
| Live editing stopped (`4003`) | "Live editing stopped on this page. Reload to keep going." with **Reload** |
| A new version (`4005`) with unsaved edits | "Hoard was updated. Your changes are being saved, then this page reloads." |
| Busy | "This server is busy, so this page is read only for now. It tries again in a minute." |
| An edit refused, too big | "That's too much for one page. Your text is kept: copy it, then keep writing." with **Copy my text** |
| An edit refused, invalid | milestone 3's "Your last changes can't be saved. Copy your text, then reload the page." with **Copy my text** |
| Turned read-only with unstored edits | "You can't edit this page any more. Your unsaved changes are kept on this device." with **Copy my text** and **Discard my changes**, as today |
| A page in the trash under a writer | milestone 3's trashed lines |
| A page gone under a reader | the words a missing page shows today |
| A new history with unstored edits | "This page changed somewhere else while you were writing. Your version is kept on this device." with **Keep my version** and **Use the newer page**, as today |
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
| `live store refused` | `campaignId`, `pageId`, `why` (`page_space`, `storage_full`, `guard`, `not_writer`), `tries` |
| `room reset` | `campaignId`, `pageId`, `why` (`guard`, `save`, `rewrite`, `compaction`), `bytes` |
| `socket abuse` | `campaignId`, `accountId`, `socketId`, `rate` (`frames`, `edits`, `here`, `other`) |
| `shutdown: sockets closed` | `sockets`, `cutOff`, `tookMs` |

## Appendix E. The schema's security SQL

```sql
-- Commit 3.
alter table page_secrets add column if not exists ydoc bytea;  -- the secret's Yjs state, null until its page is first opened live
alter table pages add column if not exists ydoc_id uuid;        -- the history the page's states belong to, new each time the server builds them from JSON
alter table pages drop constraint if exists pages_history_has_state;
alter table pages add constraint pages_history_has_state check (ydoc_id is null or body_ydoc is not null);
-- The guarded lz4 step checks and sets page_secrets' ydoc beside its body:
--   ... attname in ('body', 'ydoc') ... alter table page_secrets alter column body set compression lz4, alter column ydoc set compression lz4;
-- The grants, whose revoke-then-grant lists each column the app's role writes, add ydoc_id and ydoc:
--   'update (type, title, title_keys, audience, readers, body, body_rev, body_save, body_ydoc, ydoc_id, text_bytes, updated_at, trashed_at, trashed_by) on pages to %I'
--   'grant update (audience, readers, body, anchor, at, place, updated_at, ydoc) on page_secrets to %I'
-- hoard_page_bytes() adds, in its term for each secret:
--   + coalesce(octet_length(s.ydoc), 0)
-- Commit 4: body_save leaves the pages update list, then
alter table pages drop column if exists body_save;
```

No policy changes: `pages_change` and the secrets' change policy already let only a writer of the page update these columns, and `pages_read` and `secrets_read` let only readers select them, which they do only through `project.ts`. A new secret's row is inserted by the store with its state through the insert the app's role already has.

## Appendix F. Measured numbers

**The scratch check and a room's memory**, measured on 2026-12-22 on the design machine with Node 26.14.0, `yjs` 13.6.33 and `y-prosemirror` 1.3.7 as pinned, over Hoard's own `editorSchema` and `checkBody()` at `9737e553`. Each body is that many paragraphs of a bold name and 110 characters. The edit is one character typed into the middle paragraph by another client. The check is a scratch `Y.Doc` given the room's state, the edit applied, the fragment turned into ProseMirror JSON and `checkBody()` run, each the mean of 10 runs after 2 warm-ups.

| Paragraphs | Body JSON | State | Scratch copy | Apply | To JSON | `checkBody()` | Whole check |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | 2,306 bytes | 1,995 bytes | 0.27 ms | 0.04 ms | 0.06 ms | 0.28 ms | 0.66 ms |
| 200 | 45,916 bytes | 40,486 bytes | 0.97 ms | 0.05 ms | 0.31 ms | 1.15 ms | 2.47 ms |
| 1,100 | 253,016 bytes | 226,886 bytes | 2.83 ms | 0.03 ms | 0.87 ms | 5.25 ms | 8.99 ms |

Twenty decoded documents held at once took 0.47 MiB of heap each for the 40,486-byte state and 2.56 MiB each for the 226,886-byte one, about 12 times a state's bytes, so 16 MiB of states is about 190 MiB of memory.

**Growth.** The 200-paragraph body took 10,000 edits in 50 sessions of 200, each session a new client: half inserted a word, three tenths deleted five characters and the rest set italics on five. Its state grew from 40,486 to 336,743 bytes while its JSON grew to 156,655 bytes, 2.15 times, with a state vector of 354 bytes. The probe script and its output are kept outside the repository.

**For the build to measure**, on the CI machine, before the commit that builds each: commit 1, a socket's memory and the upgrade's time with 400 sockets open. Commit 3, the whole check at the document bounds with 100 secrets, a store of a full document against today's save, three Node clients typing into a 253 KiB body at the binding's pace for a minute (the room's CPU), a room's memory at the document bounds, and the hide's rewrite at Appendix A of milestone 4's worst case with 20 loaded rooms. Commit 4, the binding's remote update on a 253 KiB body on a mid-range phone's profile in the browser. Each As built records them, and a number past this note's bound changes the bound in a decision before the commit lands.

## Appendix G. Departures from RaccoonVTT

| Area | RaccoonVTT | Hoard | Why |
| --- | --- | --- | --- |
| The shared state | A room's snapshot, changed by operations, projected per viewer, with no CRDT | Yjs documents a page and a secret, sent whole to their readers, with every secret a document of its own | Hoard's text is edited by several people at once and merged, and the split keeps secrets (exploration.md section 7) |
| The socket's scope | A room, by `?room=` | A campaign, by path, with pages opened inside it | A tab works in one campaign, and the page set changes as it moves |
| Messages | Ops a schema checks, applied by an actor | Yjs updates checked on a scratch copy and corrected by the server, with row changes beside them | A CRDT merge can produce what no one sent |
| Frames | 64 KiB | 1 MiB | One paste of a full document |
| Access between checks | A grant pushed on revoke, polled every 60 seconds | A hold before and a recheck after each write that changes access, and the 60-second check | Closes the moment after a commit (D-261222-104) |
| Presence | Member IDs online in a room | Names on a page, cursors between co-editors on a document | mvp.md section 14 and D-261222-122 |
| Offline | Pending ops resent after a snapshot | Yjs updates kept on the device and merged | Merging needs no order |
| Files | Its own | Modeled, no file copied | D-261222-129 |

## Appendix H. The assurance case's requirements

| Requirement | Where it is met |
| --- | --- |
| What you can expect 1: nothing outside a viewer's audience reaches their device | Sections 5.2, 5.7 and 5.13, the Access, Socket twins and Projection rows |
| What you can expect 3: a removed or narrowed member loses access at once | Section 5.7's holds and rechecks, and the 60-second check |
| What you can expect 6: socket caps bound what an address, session or account costs | Section 7 |
| What you can expect 8: co-editing updates are validated and bounded before anything is kept | Sections 5.4 and 5.5 |
| What you can expect 9: an exact Origin check on the WebSocket | Section 5.1 |
| Trust boundaries: every WebSocket message and co-editing update | Sections 4, 5.4 and 5.7 |
| Complete mediation: every WebSocket message and update validated, authorized and only then applied, membership checked every minute and at once on every change | Sections 5.1, 5.4 and 5.7 |
| Presence, per document | Section 5.10 (5b) |
| The shared document itself: no secret's text or marker in the body | Sections 1, 5.3 and 5.4: the body is a document of its own, anchors are rows sent only to a secret's readers, never `place` or a count |
| Rich text: `checkBody()` on every body | Section 5.4, on the scratch copy of every edit |
| Live co-editing: one document per body and secret, read checked at subscribe, write on every message | Sections 5.2 and 5.4. The assurance case's "one document at a time" becomes "a page and the documents of it its viewer reads" in this milestone's docs commit |
| Live co-editing: a reader's update ends its subscription | Section 5.4, D-261222-120 |
| Live co-editing: bounded, scratch copy, schema and bounds before applying, storing or relaying | Section 5.4 |
| Live co-editing: audiences, roles and anchors in rows the server writes | Sections 1 and 5.4 |
| Live co-editing: garbage collection on, version history as snapshots | Section 1, version history in v1 |
| Live co-editing: presence checked, bounded, to readers, names and colors from the server | Section 5.10 (5b) |
| Live co-editing: a widening sends, a narrowing ends subscriptions at once and devices drop their copies | Section 5.7 |
| WebSocket: exact Origin and session cookie | Section 5.1 |
| WebSocket: every message checked by zod and authorized | Sections 4 and 5.4, Appendix A |
| WebSocket: membership every 60 seconds and at once on change | Section 5.1 and 5.7 |
| WebSocket: 8, 16 and 400 sockets, message size, rate and send buffer | Section 7 |
| Logs: WebSocket messages never logged | Section 9 |
| CWE-352 and CWE-1385 | Section 5.1 |
| A08: co-editing updates checked against their schemas and limits before anything is kept | Section 5.4 |
| CWE-400: bounded co-editing updates and socket caps | Section 7 |
| Sessions: closing sockets when a session ends | Section 5.1, `endSessions()` |
| The X-card's tap over the socket | Milestone 7 |

## Appendix I. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Players (milestone 6) | Party pages give Players edit mode on those pages through W, with no change to the socket. A Player's cursor then reaches the page's other co-editors, and a DM's cursor reaches Players only if milestone 6 decides it can without telling where a secret sits (D-261222-122). **New for you** lists `revealed`'s events from `reveals`. **Recent changes** and titles, fields and true values changing live come from a change feed of per-viewer events, which a socket message can then carry (D-261222-125) |
| Sessions (milestone 7) | The live log's entries reach their audiences through `deliver()`, as documents or as messages of their own, and the X-card's tap travels over the socket, writing no row and no log line. **Open beside** opens a second page on the same socket, within its 4 |
| Search (milestone 8) | Indexes the stored JSON each store writes, so search follows the documents within a store's 5 seconds |
| Export (milestone 10) | Exports the stored JSON, never states |
| Later: the desktop app | Holds the member's documents and sends its edits over the same socket and checks, as a device copy does |
| v1 | Version history per audience as snapshots of stored JSON, push notices from `revealed`'s events |
