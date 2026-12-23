# Milestone 7: the queue's rules, each taken out alone

This table goes with [m7-queue-model.ts](m7-queue-model.ts), the model of section 5.7 of [m7-sessions.md](m7-sessions.md). Commit 4 ports both into the property test and takes them out of docs.

Each row takes one rule of section 5.7 out of the model, with `MUTATE=<name>`, and runs the fixed orders, 100,000 random orders on each of seeds 7 and 99, and 100,000 at the harsher rates (`STRESS=1`) on seed 7:

```sh
MUTATE=share-sent-again node docs/design/m7-queue-model.ts 100000 7
```

The runs on this form of the model are pending, so the last three columns say so until they end. Orders failed counts the random orders that fail a check, over the three runs, leaving out the two orders known to fail check 4 in words alone, which fail with every rule. Check 4 is judged last in each run, so those orders hide no other check. Checks failed names the checks of Appendix F that those orders and fixed orders fail. A rule no order fails would not be a rule of the note, so every row must fail at least one.

Round 5 took eight rules out:

- the two for the device's own earlier words, with the hashes they needed,
- four for the share that waited in the queue, which went with it: a share moving up past its device's own stored request, a refusal that stored nothing ending a waiting share, a refusal ending the share tapped with the text, and a share dropped with words setting the guard,
- the number of each tap of **Make DM only**, which only the queued share needed, since the menu offers no second one while one waits,
- an add's answer kept as a form of its own, which the newest form read covers, and which no order failed without.

Round 7 took one out: a `log` taken at once outdating one kept while something waited. Every reader of the kept `log` compares its revision with the one held, and no order failed without it in 300,000.

"A share never moves up on a conflict" became "a share is never sent again". Twenty-eight rules came in:

- sixteen with the round's rulings,
- two with orders the model's runs found: words sent with no answer may be stored, a change back lost on its way included, and of two forms read at one revision the device keeps the narrower readers,
- four with round 6's findings: the tap writes a share's mark before the request goes, other changes of the entry wait behind a share on its way, **Make DM only** goes past a share on its way, and a change with no words leaves no sent words,
- three in round 7: the store keeps the guard of waiting words over a reload, a refused deletion of an entry a `log` or read showed deleted leaves it gone, which the model's runs found, and a change back ended by an answer that shows nothing is kept while other words sent had no answer,
- three in round 8: words sent with no answer stay maybe stored until an answer or a read shows the entry above the revision they named, which the model's runs found, words an answer ended never go again by themselves, and the device reads the log again after an answer ends its words while other words had no answer.

No check can fail without four rules, only an assertion in a fixed order:

- **Make DM only** going past a share on its way: taken out, a hide that waits for the share's answer ends DM only all the same, only later. Three fixed orders assert that the hide goes at once.
- a change with no words leaving no sent words: taken out, words already stored read as waiting, which shows two DMs "Your change isn't sent yet." on them. No check reads words, so the fixed order "empty settling change lost" asserts them.
- words an answer ended never going again by themselves: taken out, a `400` or a refusing state is sent again without end. The model's refusals do not repeat, so fixed orders assert that nothing goes.
- the read after an answer ends the words: taken out, the screen shows words the server no longer holds until a `log` comes, and once one comes check 13 sees nothing. The fixed order "astra 49, read again with no log" drops the `log` and asserts the screen.

The rows with no random order failed are the rules that fixed orders alone hold. So 54 rules became 73.

| Rule taken out | `MUTATE` | Orders failed | Fixed orders failed | Checks failed |
| --- | --- | --- | --- | --- |
| an add answered above revision 1 with changes waiting holds revision 1 | `add-takes-later-rev` | pending | pending | pending |
| words an add carried that its answer does not show still wait | `add-words-unstored-dropped` | pending | pending | pending |
| only an answer to a request that carries it ends a tapped **Make DM only** | `any-answer-clears-narrow` | pending | pending | pending |
| words sent with no answer stay maybe stored until an answer or a read shows the entry above the revision they named | `any-answer-ends-unanswered` | pending | pending | pending |
| an add without `withdraw` never changes a stored entry | `any-dms-add-withdraws` | pending | pending | pending |
| a change back to the words held goes when a `log` showed others | `change-back-stays` | pending | pending | pending |
| a waiting change names the revision held, never the newest form's | `change-names-newest` | pending | pending | pending |
| every other change of the entry but a hide or a deletion waits behind a share on its way | `change-passes-share` | pending | pending | pending |
| a change back made while the first change was out goes after a conflict | `conflict-drops-change-back` | pending | pending | pending |
| a deletion takes only what its person had read or sent before the tap, else hides | `delete-any-rev` | pending | pending | pending |
| the same, and deletes only at its own revision instead | `delete-at-rev-only` | pending | pending | pending |
| a deletion takes content at or before the revision named | `delete-ignores-rev` | pending | pending | pending |
| a deletion takes this queue's content numbered below its own | `delete-ignores-seq` | pending | pending | pending |
| a deletion names the revision held, never the newest form's | `delete-names-newest` | pending | pending | pending |
| the deletion's question compares the words, time and mark with the store at **Delete** | `delete-question-skips-compare` | pending | pending | pending |
| a read at the revision a share named settles nothing | `doubt-ends-at-same-rev` | pending | pending | pending |
| a change with no words leaves no sent words | `empty-change-leaves-words` | pending | pending | pending |
| a change back ended by an answer that shows nothing is kept while other words sent had no answer | `ended-change-back-unkept` | pending | pending | pending |
| after an answer ends the words while other words had no answer, the device reads the log again | `ended-change-back-unread` | pending | pending | pending |
| words an answer ended never go again by themselves, only after their person saves | `ended-words-sent-again` | pending | pending | pending |
| the audience text would land in counts a hide still waiting | `guard-ignores-queued-hide` | pending | pending | pending |
| the guard is the narrower of the readers the panel showed and those every tab shows at **Save** | `guard-is-panel` | pending | pending | pending |
| while words wait, their guard only narrows, whatever is saved | `guard-widens-while-waiting` | pending | pending | pending |
| a hide sets the guard to the DMs alone | `hide-leaves-guard` | pending | pending | pending |
| **Make DM only** goes at once, past a share on its way | `hide-waits-for-share` | pending | pending | pending |
| a late answer is ignored | `late-answer-whole` | pending | pending | pending |
| a `log` below the revision held is ignored | `log-goes-back` | pending | pending | pending |
| a `log` moves the readers shown while something waits | `log-leaves-readers` | pending | pending | pending |
| nothing moves the revision while a request waits | `log-moves-while-waiting` | pending | pending | pending |
| the end of a refused lone hide ends the words that waited under it | `lone-hide-end-keeps-words` | pending | pending | pending |
| words sent with no answer may be stored, so a change back sent and lost in its turn still waits | `lost-change-back-stored` | pending | pending | pending |
| the tap writes a share's mark in the store before the request goes | `mark-after-wait` | pending | pending | pending |
| a change at the current revision raises `rev` even when it alters nothing | `no-bump` | pending | pending | pending |
| every tab says "Players may already read this." while a share is in doubt | `no-doubt-shown` | pending | pending | pending |
| a share's `from` is checked | `no-from-check` | pending | pending | pending |
| the audience guard on text sent again | `no-guard` | pending | pending | pending |
| once nothing waits, the device takes the newest form read meanwhile | `no-later-log` | pending | pending | pending |
| a narrowing that meets a conflict is stored | `no-narrow-on-conflict` | pending | pending | pending |
| the device reads `unseen` | `no-unseen` | pending | pending | pending |
| an add with `withdraw` makes a stored entry DM only | `no-withdraw` | pending | pending | pending |
| the device sends `withdraw` on an add after **Make DM only** | `no-withdraw-mark` | pending | pending | pending |
| a refusal that stored nothing leaves a tapped **Make DM only** to go on | `nothing-refusal-ends-tap` | pending | pending | pending |
| a deletion that does not apply makes the entry DM only | `old-delete-keeps-audience` | pending | pending | pending |
| a refusal of the rest leaves a tapped **Make DM only** or deletion to go on | `refusal-ends-entry` | pending | pending | pending |
| after a refusal of its own words, an open panel compares with the stored words | `refusal-keeps-panel` | pending | pending | pending |
| a refusal of the rest commits the narrowing | `refusal-rolls-back-narrowing` | pending | pending | pending |
| a refused deletion of an entry a `log` or read showed deleted leaves it gone | `refused-deletion-ignores-removal` | pending | pending | pending |
| a refused deletion shows the newest form read meanwhile | `refused-deletion-shows-old` | pending | pending | pending |
| a refused deletion shows the entry again | `refused-deletion-stays-gone` | pending | pending | pending |
| the store keeps the guard of waiting words over a reload | `reload-drops-guard` | pending | pending | pending |
| a removal applies once nothing waits and no panel is open | `removal-forgotten` | pending | pending | pending |
| of two forms read at one revision, the device keeps the narrower readers | `same-rev-takes-last` | pending | pending | pending |
| **Save** compares the audience | `save-ignores-audience` | pending | pending | pending |
| **Save** compares the words, time and mark | `save-ignores-content` | pending | pending | pending |
| **Save** compares with the store | `save-skips-compare` | pending | pending | pending |
| a removal or a newer form applies whenever nothing waits, not only at an answer | `settle-only-on-answer` | pending | pending | pending |
| a share's answer never ends a tapped **Make DM only** | `share-answer-ends-hide` | pending | pending | pending |
| a share is never sent again, only the change that settles it | `share-sent-again` | pending | pending | pending |
| a share with no answer is settled by a change at its revision, not by a read | `share-settled-by-read` | pending | pending | pending |
| a share compares exactly what its tab showed with the store | `share-skips-compare` | pending | pending | pending |
| **Share with the party** is off while anything of the entry waits | `share-while-waiting` | pending | pending | pending |
| an entry's add counts as answered once a `log` or read showed the entry | `unanswered-ignores-log` | pending | pending | pending |
| a refused deletion of an entry whose add was never answered brings back what waited before the deletion | `unanswered-refusal-drops-waiting` | pending | pending | pending |
| a refused deletion of an entry whose add was never answered brings it back as it was before the deletion, not as the add sent it | `unanswered-refusal-shows-sent` | pending | pending | pending |
| a refused deletion of an entry whose add was never answered sends the add again before anything else of the entry | `unanswered-refusal-skips-add` | pending | pending | pending |
| answers change the copy a deletion not yet sent keeps for **Undo** | `undo-copy-frozen` | pending | pending | pending |
| **Undo** before the send puts back what waited | `undo-drops-waiting` | pending | pending | pending |
| **Undo** after the send takes the deletion's answer's audience | `undo-ignores-answer` | pending | pending | pending |
| **Undo** after the send obeys the guard of words that waited, which are any but those of the newest form read | `undo-ignores-guard` | pending | pending | pending |
| **Undo** before the deletion's answer brings the entry back DM only | `undo-unanswered-uses-copy` | pending | pending | pending |
| an answer the queue does not know keeps a hide or a deletion queued | `unknown-ends-hide` | pending | pending | pending |
| `unseen` reads `content_by` | `unseen-ignores-by` | pending | pending | pending |
| every withdrawal raises `rev`, even one that changes nothing | `withdrawal-only-when-changed` | pending | pending | pending |
