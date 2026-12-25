# Milestone 7: the queue's rules, each taken out alone

This table goes with [m7-queue-model.ts](m7-queue-model.ts), the model of section 5.7 of [m7-sessions.md](m7-sessions.md). Commit 4b ports both into the property test and takes them out of docs.

Each row takes one rule of section 5.7 out of the model, with `MUTATE=<name>`, and runs the fixed orders, 100,000 random orders on each of seeds 7 and 99, and 100,000 on seed 7 at each of the harsher rates (`STRESS=1`) and the rates aimed at a person's own words (`WORDS=1`):

```sh
MUTATE=share-sent-again node docs/design/m7-queue-model.ts 100000 7
```

Orders failed counts the random orders that fail a check, over the four runs, leaving out the two orders known to fail check 4 in words alone, which fail with every rule. Check 4 is judged last in each run, so those orders hide no other check. Checks failed names the checks of Appendix F that those orders and fixed orders fail. A rule no order fails would not be a rule of the note, so every row must fail at least one.

Round 5 took eight rules out:

- the two for the device's own earlier words, with the hashes they needed,
- four for the share that waited in the queue, which went with it: a share moving up past its device's own stored request, a refusal that stored nothing ending a waiting share, a refusal ending the share tapped with the text, and a share dropped with words setting the guard,
- the number of each tap of **Make DM only**, which only the queued share needed, since the menu offers no second one while one waits,
- an add's answer kept as a form of its own, which the newest form read covers, and which no order failed without.

Round 7 took one out: a `log` taken at once outdating one kept while something waited. Every reader of the kept `log` compares its revision with the one held, and no order failed without it in 300,000. Round 9 took one out: round 8's read of the log after an answer ended the words, which never holds an entry older than the newest page and leaves the words maybe stored for good. The settling change of words took its place.

"A share never moves up on a conflict" became "a share is never sent again". Thirty-two rules came in:

- sixteen with the round's rulings,
- two with orders the model's runs found: words sent with no answer may be stored, a change back lost on its way included, and of two forms read at one revision the device keeps the narrower readers,
- four with round 6's findings: the tap writes a share's mark before the request goes, other changes of the entry wait behind a share on its way, **Make DM only** goes past a share on its way, and a change with no words leaves no sent words,
- three in round 7: the store keeps the guard of waiting words over a reload, a refused deletion of an entry a `log` or read showed deleted leaves it gone, which the model's runs found, and a change back ended by an answer that shows nothing is kept while a send with words had no answer,
- three in round 8: words sent with no answer stay maybe stored until an answer or a read shows the entry above the revision they named, which the model's runs found, held-back words never go again by themselves, and the device reads the log again after an answer ends its words while other words had no answer,
- four in round 9: the settling change of words, an empty change at the revision held while a send with words and no answer can still land and the copy shows held-back words, no settling change once a `log` or read showed the entry deleted, and the guard of new words starting anew only while the copy shows the words of the newest form read, which the model's runs found: while a settling change is on its way a co-DM's share moves the readers shown over words they never read, and a `409` below a later `log` judging the words it ends against that `log`'s, which the model's runs found too: a change back to the words a slow `409` shows, typed after a `log` showed a co-DM's, was not kept.

No check can fail without three rules, only an assertion in a fixed order:

- **Make DM only** going past a share on its way: taken out, a hide that waits for the share's answer ends DM only all the same, only later. Three fixed orders assert that the hide goes at once.
- a change with no words leaving no sent words: taken out, words already stored read as waiting, which shows two DMs "Your change isn't sent yet." on them. No check reads words, so the fixed order "empty settling change lost" asserts them.
- the settling change of words: taken out, the screen shows words the server no longer holds until a `log` comes, and once one comes check 13 sees nothing. The fixed order "astra 49, settled with no log" drops the `log` and asserts the screen, and "guard while the settling change is out" asserts that the change goes.

**No settling change once the entry is seen deleted** is the rule that is easiest to build wrong. Taken out, the device's own deletion that landed late, after its resend was refused by the state and the read with the entry as its cursor found it gone, meets the settling change, and the screen says the entry was deleted somewhere else. That is the second order section 5.7 knows, which random orders reach 32 to 46 times in 100,000 at `STRESS=1` on seeds 7 and 31337 whether the rule is in or not, so they cannot show the rule. The fixed order "no settling change once the entry is seen deleted" fails check 4 without it.

**Check 2 narrowed twice in round 10**, each time to drop a false alarm, and every rule the old wording caught, the new one catches too:

- On A's side, a form read before a revision that held the words saved no longer counts as other words. Those words were stored above it by a send of A's own, so only a co-DM who read them can have replaced them. With every rule in, the old wording failed 1 order in 100,000 at the default rates and none at `STRESS=1` on seed 31337. `ended-change-back-unkept` fails 11 fixed orders by check 2's A side under both wordings.
- On B's side, a panel that types over words an earlier panel of the person's typed over B's, having shown them or opened after the device read them, no longer counts as typing over B's words unseen. With every rule in, the old wording failed 4 orders in 100,000 at `WORDS=1` on seed 31337. `save-skips-compare` fails its fixed order by check 2's B side under both wordings, and 95 orders in 40,000 under the new one against 102 under the old.

Over all 76 rules, with the fixed orders and 20,000 orders at each of the default and harsher rates on seed 4242, four rules fail check 2 under the old wording of A's side and not under the new one, each by one order, as often as the false alarm comes with every rule in, and other checks fail each of the four.

The rows with no random order failed are the rules that fixed orders alone hold. So 54 rules became 76.

| Rule taken out | `MUTATE` | Orders failed | Fixed orders failed | Checks failed |
| --- | --- | --- | --- | --- |
| an add answered above revision 1 with changes waiting holds revision 1 | `add-takes-later-rev` | 7,457 | two | 2, 9 |
| words an add carried that its answer does not show still wait | `add-words-unstored-dropped` | 5,113 | two | 2, 9 |
| only an answer to a request that carries it ends a tapped **Make DM only** | `any-answer-clears-narrow` | 3 | two | 1 |
| words sent with no answer stay maybe stored until an answer or a read shows the entry above the revision they named | `any-answer-ends-unanswered` | 72 | four | 2 |
| an add without `withdraw` never changes a stored entry | `any-dms-add-withdraws` | 8,783 | one | 7 |
| a change back to the words held goes when a `log` showed others | `change-back-stays` | 81 | three | 2 |
| a waiting change names the revision held, never the newest form's | `change-names-newest` | 21,833 | seven | 2, 9 |
| every other change of the entry but a hide or a deletion waits behind a share on its way | `change-passes-share` | 1 | one | 10 |
| a change back made while the first change was out goes after a conflict | `conflict-drops-change-back` | 158 | three | 2 |
| a deletion takes only what its person had read or sent before the tap, else hides | `delete-any-rev` | 12,689 | three | 2 |
| the same, and deletes only at its own revision instead | `delete-at-rev-only` | 3,379 | five | 4, 8 |
| a deletion takes content at or before the revision named | `delete-ignores-rev` | 12,025 | three | 8 |
| a deletion takes this queue's content numbered below its own | `delete-ignores-seq` | 1,527 | two | 4, 8 |
| a deletion names the revision held, never the newest form's | `delete-names-newest` | 1,193 | one | 2 |
| the deletion's question compares the words, time and mark with the store at **Delete** | `delete-question-skips-compare` | 357 | one | 2 |
| a read at the revision a share named settles nothing | `doubt-ends-at-same-rev` | 2,709 | two | 11, 14 |
| a change with no words leaves no sent words | `empty-change-leaves-words` | 0 | one | its fixed order's own check |
| a change back ended by an answer that shows nothing is kept while a send with words had no answer | `ended-change-back-unkept` | 16 | 11 | 2 |
| while a send with words and no answer can still land, and the copy shows held-back words, an empty change settles the doubt at the revision held | `doubt-unsettled` | 0 | two | its fixed orders' own checks |
| no settling change of words goes once a `log` or read showed the entry deleted | `settle-after-deletion-seen` | 0 | one | 4 |
| the guard of new words starts anew only while the copy shows the words of the newest form read | `guard-anew-over-later-log` | 0 | one | 9 |
| a `409` below a later `log` judges the words it ends against that `log`'s, which the copy takes next | `conflict-below-later-log` | 0 | one | 2 |
| held-back words never go again by themselves, only after their person saves | `ended-words-sent-again` | 0 | eight | 4 |
| the audience text would land in counts a hide still waiting | `guard-ignores-queued-hide` | 15 | one | 11 |
| the guard is the narrower of the readers the panel showed and those every tab shows at **Save** | `guard-is-panel` | 1,004 | six | 9 |
| while words wait, their guard only narrows, whatever is saved | `guard-widens-while-waiting` | 905 | five | 9 |
| a hide sets the guard to the DMs alone | `hide-leaves-guard` | 18 | two | 9 |
| **Make DM only** goes at once, past a share on its way | `hide-waits-for-share` | 0 | three | its fixed orders' own checks |
| a late answer is ignored | `late-answer-whole` | 1,615 | none | 1, 2, 8, 11, 13, 14 |
| a `log` below the revision held is ignored | `log-goes-back` | 37 | none | 2, 9, 10 |
| a `log` moves the readers shown while something waits | `log-leaves-readers` | 28,882 | 12 | 14 |
| nothing moves the revision while a request waits | `log-moves-while-waiting` | 14,321 | seven | 2, 9, 13 |
| the end of a refused lone hide ends the words that waited under it | `lone-hide-end-keeps-words` | 24 | one | 9 |
| words sent with no answer may be stored, so a change back sent and lost in its turn still waits | `lost-change-back-stored` | 132 | 15 | 2 |
| the tap writes a share's mark in the store before the request goes | `mark-after-wait` | 795 | one | 14 |
| a change at the current revision raises `rev` even when it alters nothing | `no-bump` | 61,871 | seven | 1, 3 |
| every tab says "Players may already read this." while a share is in doubt | `no-doubt-shown` | 210 | 11 | 11 |
| a share's `from` is checked | `no-from-check` | 46 | none | 5 |
| the audience guard on text sent again | `no-guard` | 8,464 | nine | 9 |
| once nothing waits, the device takes the newest form read meanwhile | `no-later-log` | 2,751 | five | 2, 9, 12, 13 |
| a narrowing that meets a conflict is stored | `no-narrow-on-conflict` | 677 | one | 1 |
| the device reads `unseen` | `no-unseen` | 17,502 | three | 2 |
| an add with `withdraw` makes a stored entry DM only | `no-withdraw` | 108 | one | 1 |
| the device sends `withdraw` on an add after **Make DM only** | `no-withdraw-mark` | 91 | one | 1 |
| a refusal that stored nothing leaves a tapped **Make DM only** to go on | `nothing-refusal-ends-tap` | 4,622 | two | 1, 14 |
| a deletion that does not apply makes the entry DM only | `old-delete-keeps-audience` | 3,015 | none | 1 |
| a refusal of the rest leaves a tapped **Make DM only** or deletion to go on | `refusal-ends-entry` | 27 | one | 1 |
| after a refusal of its own words, an open panel compares with the stored words | `refusal-keeps-panel` | 0 | one | 4 |
| a refusal of the rest commits the narrowing | `refusal-rolls-back-narrowing` | 9 | one | 1 |
| a refused deletion of an entry a `log` or read showed deleted leaves it gone | `refused-deletion-ignores-removal` | 93 | one | 2 |
| a refused deletion shows the newest form read meanwhile | `refused-deletion-shows-old` | 435 | none | 2, 13, 14 |
| a refused deletion shows the entry again | `refused-deletion-stays-gone` | 17,669 | six | 1, 2, 8, 13 |
| the store keeps the guard of waiting words over a reload | `reload-drops-guard` | 51 | one | 9 |
| a removal applies once nothing waits and no panel is open | `removal-forgotten` | 3,497 | two | 13 |
| of two forms read at one revision, the device keeps the narrower readers | `same-rev-takes-last` | 255 | one | 14 |
| **Save** compares the audience | `save-ignores-audience` | 2,753 | five | 9 |
| **Save** compares the words, time and mark | `save-ignores-content` | 953 | four | 2 |
| **Save** compares with the store | `save-skips-compare` | 5,129 | nine | 2, 9 |
| a removal or a newer form applies whenever nothing waits, not only at an answer | `settle-only-on-answer` | 172 | four | 12, 13 |
| a share's answer never ends a tapped **Make DM only** | `share-answer-ends-hide` | 120 | one | 1, 9, 11, 14 |
| a share is never sent again, only the change that settles it | `share-sent-again` | 4,087 | six | 12 |
| a share with no answer is settled by a change at its revision, not by a read | `share-settled-by-read` | 1,515 | four | 14 |
| a share compares exactly what its tab showed with the store | `share-skips-compare` | 2,729 | one | 12 |
| **Share with the party** is off while anything of the entry waits | `share-while-waiting` | 32,988 | two | 1, 6, 9, 10, 11, 12, 14 |
| an entry's add counts as answered once a `log` or read showed the entry | `unanswered-ignores-log` | 429 | none | 14 |
| a refused deletion of an entry whose add was never answered brings back what waited before the deletion | `unanswered-refusal-drops-waiting` | 400 | two | 1, 2, 9 |
| a refused deletion of an entry whose add was never answered brings it back as it was before the deletion, not as the add sent it | `unanswered-refusal-shows-sent` | 383 | three | 1, 2, 3, 6, 8, 12, 13 |
| a refused deletion of an entry whose add was never answered sends the add again before anything else of the entry | `unanswered-refusal-skips-add` | 357 | one | 1, 2, 3, 8, 12, 13 |
| answers change the copy a deletion not yet sent keeps for **Undo** | `undo-copy-frozen` | 90 | none | 2, 9 |
| **Undo** before the send puts back what waited | `undo-drops-waiting` | 6,450 | one | 1, 2, 9, 11 |
| **Undo** after the send takes the deletion's answer's audience | `undo-ignores-answer` | 710 | one | 1, 9 |
| **Undo** after the send obeys the guard of words that waited, which are any but those of the newest form read | `undo-ignores-guard` | 171 | three | 9 |
| **Undo** before the deletion's answer brings the entry back DM only | `undo-unanswered-uses-copy` | 755 | none | 1, 9 |
| an answer the queue does not know keeps a hide or a deletion queued | `unknown-ends-hide` | 2,153 | two | 1, 8, 13, 14 |
| `unseen` reads `content_by` | `unseen-ignores-by` | 1,853 | three | 2, 4, 11 |
| every withdrawal raises `rev`, even one that changes nothing | `withdrawal-only-when-changed` | 29 | one | 1 |
