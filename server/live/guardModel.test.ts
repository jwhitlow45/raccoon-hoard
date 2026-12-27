import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { newGuard, World, type GuardFactory } from "./guardModel.ts";

/**
 * Races the guard must refuse (docs/design/m5-coediting.md, section 5.5,
 * D-261225-33), each played through the model: tabs with their own
 * documents, a room that applies what the guard passes, and the claim that
 * no word made secret stands in public unless somebody copied it. D1 to D4
 * let words made secret stand in public on the guard before D-261225-33,
 * and D5 on the guard before LIVE-ASTRA-01's fix. U1 to U8 bring words back
 * by an undo or a second paste.
 */

const [A, B, C] = [0, 1, 2];

/** Every relay waiting for the tab, taken. */
function catchUp(w: World, t: number): void {
  while (w.tabs[t]!.inbox.length > 0) w.deliver(t);
}

function secrets(w: World): string[] {
  return w.docs.filter((d) => d !== "body").map((d) => w.text(d));
}

/** The claim held, the room settled, and the answers the race must meet came. */
function holds(w: World, answers: readonly RegExp[]): void {
  assert.ok(w.drain(), "the room settles");
  assert.deepEqual(w.bad, [], w.log.join("\n"));
  assert.deepEqual(w.keptMisjudged, [], w.log.join("\n"));
  for (const answer of answers) assert.ok(w.log.some((line) => answer.test(line)), `${answer} in\n${w.log.join("\n")}`);
}

describe("the guard refuses", () => {
  test("D1: a split of a block an action took, from a tab that had not seen the action", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh"] });
    w.heading(A, "body", 1);
    w.send(A);
    w.process(A);
    w.makeSecret(A, 1, 0, null);
    w.send(A);
    w.process(A);
    w.split(B, "body", 1, 2);
    w.send(B);
    w.process(B);
    holds(w, [/room waiting tab 1's edit 1 of body/, /room stale tab 1's copy edit/]);
    assert.equal(w.text("body"), "abgh");
    assert.deepEqual(secrets(w), ["cdef"]);
  });

  test("D1 with typing: a letter typed into a block an action took, whose relay reaches the typing tab before the answer, is refused and never goes silently (EDIT-OPUS-18, D-261225-39)", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh"] });
    assert.ok(w.type(B, "body", 1, 2, "x"));
    assert.ok(w.makeSecret(A, 1, 0, null));
    w.send(A);
    w.process(A);
    w.send(B);
    w.process(B);
    // A's relay comes first, deletes the block in B's tab and collects the letter, then the room's answer.
    w.deliver(B);
    assert.equal(w.tabText(B, "body"), "abgh");
    w.deliver(B);
    holds(w, [/room waiting tab 1's edit 1 of body/, /room stale tab 1's copy edit/, /tab 1 answered stale \(copy\)/]);
    assert.equal(w.text("body"), "abgh");
    assert.deepEqual(secrets(w), ["cdef"]);
  });

  test("D1 with typing and a reload before the answer: the device copy keeps the difference from before the relay that took the letter, so the copy's edit is refused and the letter never goes silently (EDIT-OPUS-23)", () => {
    for (const later of [false, true]) {
      const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh"] });
      assert.ok(w.type(B, "body", 1, 2, "x"));
      assert.ok(w.makeSecret(A, 1, 0, null));
      w.send(A);
      w.process(A);
      w.send(B);
      w.process(B);
      w.deliver(B);
      assert.equal(w.tabText(B, "body"), "abgh", "A's relay took the block and the letter in B's tab");
      // Typing after that relay stays in the copy too.
      if (later) assert.ok(w.type(B, "body", 0, 0, "y"));
      w.reloadTab(B);
      holds(w, [/room stale tab 1's copy edit/, /tab 1 answered stale \(copy\)/]);
      assert.equal(w.text("body"), "abgh");
      assert.deepEqual(secrets(w), ["cdef"]);
    }
  });

  test("D1 with typing and a second relay before a reload, after an answer for a plain deletion: the kept copy is renewed at the relay that takes the second letter, so the copy's edit carries it and is refused (EDIT-FABLE-34)", () => {
    for (const first of ["a plain deletion", "a secret action"]) {
      const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ijkl", "mn"] });
      assert.ok(w.type(B, "body", 1, 2, "x"));
      assert.ok(first === "a plain deletion" ? w.removeBlock(A, "body", 1) : w.makeSecret(A, 1, 0, null));
      w.send(A);
      w.process(A);
      // A live edit that had not seen an action waits, and its tab opens again before any relay, so only the plain
      // deletion's order has B answered before the second relay.
      if (first === "a plain deletion") {
        w.send(B);
        w.process(B);
      }
      w.deliver(B);
      assert.ok(!w.tabText(B, "body").includes("x"), `${first}: A's first relay took x in B's tab`);
      assert.ok(w.type(B, "body", 2, 2, "y"));
      w.deliver(B);
      catchUp(w, A);
      assert.ok(w.makeSecret(A, 2, 0, null));
      w.send(A);
      w.process(A);
      catchUp(w, B);
      assert.ok(!w.tabText(B, "body").includes("y"), `${first}: A's second relay took y in B's tab`);
      const reloaded = w.log.length;
      w.reloadTab(B);
      assert.equal(w.reloadsRenewed, 1, `${first}: the copy kept from before the second relay`);
      holds(w, []);
      assert.ok(
        w.log.slice(reloaded).some((line) => /^tab 1 answered stale \(copy\)/.test(line)) || w.docs.some((d) => w.text(d).includes("y")),
        `${first}: y stands, or B is told\n${w.log.join("\n")}`,
      );
    }
  });

  test("D1 with typing and a reload before the answer to the copy an opened made: the copy is kept before the opened's state takes the letter, so it is refused (EDIT-OPUS-32)", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh"] });
    assert.ok(w.type(B, "body", 1, 2, "x"));
    assert.ok(w.makeSecret(A, 1, 0, null));
    w.send(A);
    w.process(A);
    // B misses the relay, and the opened it reconnects with takes the letter in its tab.
    w.offline(B);
    w.online(B);
    w.process(B);
    w.deliver(B);
    assert.equal(w.tabText(B, "body"), "abgh");
    const reloaded = w.log.length;
    w.reloadTab(B);
    holds(w, []);
    assert.ok(w.log.slice(reloaded).some((line) => /^tab 1 answered stale \(copy\)/.test(line)), w.log.join("\n"));
    assert.equal(w.text("body"), "abgh");
    assert.deepEqual(secrets(w), ["cdef"]);
  });

  test("a reload, then the tab's own action on one letter of its copy before an opened takes another: the action's own move takes nothing, so the copy is kept before the opened and refused after the next reload", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ij"] });
    assert.ok(w.type(B, "body", 3, 2, "x"));
    assert.ok(w.type(B, "body", 2, 2, "y"));
    // From here each of B's waiting changes holds the device copy's one difference.
    w.reloadTab(B);
    assert.ok(w.makeSecret(A, 2, 0, null));
    w.send(A);
    w.process(A);
    assert.ok(w.makeSecret(B, 3, 0, null));
    // The opened B reconnected for takes y with the block A made secret.
    w.process(B);
    w.deliver(B);
    assert.equal(w.tabText(B, "body"), "abcdef");
    const reloaded = w.log.length;
    w.reloadTab(B);
    holds(w, []);
    assert.ok(w.log.slice(reloaded).some((line) => /^tab 1 answered stale \(action\) \(copy\)/.test(line)), w.log.join("\n"));
    assert.deepEqual(secrets(w), ["gh"]);
  });

  test("a plain removal took one letter, then one or two reloads and opens, then an action takes a letter typed after: the copy is renewed for that letter, so the reloaded copy carries it and is refused (LIVE-ASTRA-19)", () => {
    for (const reloads of [1, 2]) {
      const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ijkl", "mn"] });
      assert.ok(w.type(B, "body", 1, 2, "x"));
      assert.ok(w.removeBlock(A, "body", 1));
      w.send(A);
      w.process(A);
      w.send(B);
      w.process(B);
      // B takes A's removal alone, which takes x in its tab.
      w.deliver(B);
      assert.ok(w.type(B, "body", 2, 2, "y"));
      // From the first reload on, each of B's waiting changes holds the one difference, which reads x as taken already.
      for (let i = 0; i < reloads; i++) {
        w.reloadTab(B);
        w.process(B);
        catchUp(w, B);
      }
      catchUp(w, A);
      const ijkl = [0, 1, 2, 3].find((i) => w.blockText(A, "body", i) === "ijkl")!;
      assert.ok(w.makeSecret(A, ijkl, 0, null));
      w.send(A);
      w.process(A);
      catchUp(w, B);
      assert.ok(!w.tabText(B, "body").includes("y"), `${reloads}: A's action took y in B's tab`);
      w.reloadTab(B);
      holds(w, []);
      assert.ok(
        w.docs.some((d) => w.text(d).includes("y")) || (w.told.get(B) ?? []).some((shown) => shown.includes("y")),
        `${reloads}: y stands, or B's refusal shows it\n${w.log.join("\n")}`,
      );
    }
  });

  test("a letter typed after a refusal and before the fresh opened stands nowhere, and the copy kept at that opened shows it (LIVE-ASTRA-22, ruling 102)", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh"] });
    assert.ok(w.type(B, "body", 1, 2, "x"));
    assert.ok(w.makeSecret(A, 1, 0, null));
    w.send(A);
    w.process(A);
    // B misses the relay, and the opened it reconnects with takes the letter in its tab.
    w.offline(B);
    w.online(B);
    w.process(B);
    w.deliver(B);
    w.reloadTab(B);
    w.process(B);
    w.deliver(B);
    w.send(B);
    w.process(B);
    w.deliver(B);
    assert.ok(w.log.some((line) => /^tab 1 answered stale \(copy\)/.test(line)), w.log.join("\n"));
    // The editor still stands while the fresh state is on its way, so B types into the copy the opened replaces.
    const refused = (w.told.get(B) ?? []).length;
    assert.ok(w.type(B, "body", 0, 1, "z"));
    holds(w, []);
    assert.ok(!w.docs.some((d) => w.text(d).includes("z")), "z was never sent");
    assert.ok(
      (w.told.get(B) ?? []).slice(refused).some((shown) => shown.includes("z")),
      `a copy kept after z was typed shows it\n${w.log.join("\n")}`,
    );
  });

  test("two actions take two letters of a waiting change, with reloads between: the kept text holds both blocks as they read, so the refusal shows both letters (EDIT-FABLE-48)", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ij"] });
    assert.ok(w.type(B, "body", 2, 1, "x"));
    assert.ok(w.makeSecret(A, 2, 0, null));
    w.send(A);
    w.process(A);
    // The relay takes x in B's tab with its block, which the kept text holds as it read.
    w.deliver(B);
    assert.ok(w.type(B, "body", 0, 2, "y"));
    for (let i = 0; i < 2; i++) {
      w.reloadTab(B);
      w.process(B);
      w.deliver(B);
    }
    catchUp(w, A);
    assert.equal(w.blockText(A, "body", 0), "ab");
    assert.ok(w.makeSecret(A, 0, 0, null));
    w.send(A);
    w.process(A);
    // The second relay takes y. Kept text replaced here held "aby" alone, and x stood nowhere a person reads.
    catchUp(w, B);
    w.reloadTab(B);
    holds(w, []);
    const shown = (w.told.get(B) ?? []).join("\n");
    for (const word of ["x", "y"]) {
      assert.ok(w.docs.some((d) => w.text(d).includes(word)) || shown.includes(word), `${word} stands, or B's refusal shows it\n${w.log.join("\n")}`);
    }
  });

  test("two actions take a block reading 15 and one reading 5: the kept text holds each, since only an entry of the same block holds a text (EDIT-OPUS-43)", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["1", "", "mn", "op"] });
    assert.ok(w.type(B, "body", 0, 1, "5"));
    assert.ok(w.type(B, "body", 1, 0, "5"));
    for (let i = 0; i < 2; i++) {
      // A had not seen B's letters, so its second action takes the block that reads 5 in B's tab.
      assert.ok(w.makeSecret(A, 0, 0, null));
      w.send(A);
      while (w.tabs[A]!.outbox.length > 0) w.process(A);
      catchUp(w, A);
      w.deliver(B);
    }
    assert.deepEqual([...w.tabs[B]!.kept.values()].flatMap((k) => k.texts.map((entry) => entry.text)), ["15", "5"], "the second block's text, though the first's holds it");
    holds(w, []);
    assert.ok(!w.docs.some((d) => w.blockTexts(d).includes("5")), `the block that read 5 stands nowhere\n${w.log.join("\n")}`);
    assert.ok((w.told.get(B) ?? []).some((shown) => shown.split("\n").includes("5")), `B's refusal shows it\n${w.log.join("\n")}`);
  });

  test("an action whose tab reloads after another tab's letter in its block reached it: the copy sends only what the room lacks, so the letter counts as unseen (EDIT-OPUS-32)", () => {
    for (const how of ["stays online", "goes offline and comes back", "reloads"]) {
      for (const own of [false, true]) {
        const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh"] });
        if (own) assert.ok(w.type(B, "body", 0, 1, "y"));
        assert.ok(w.makeSecret(B, 1, 0, null));
        assert.ok(w.type(A, "body", 1, 2, "z"));
        w.send(A);
        w.process(A);
        w.deliver(B);
        if (how === "reloads") w.reloadTab(B);
        else if (how === "goes offline and comes back") {
          w.offline(B);
          w.online(B);
        }
        holds(w, []);
        assert.ok(
          w.docs.some((d) => w.text(d).includes("z")),
          `${how}${own ? ", after a word of its own" : ""}: A's z stands\n${w.log.join("\n")}`,
        );
      }
    }
  });

  test("a reload whose relays took no unanswered words sends the device copy's one difference, and every letter stands (section 5.11)", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh"] });
    assert.ok(w.type(B, "body", 0, 1, "x"));
    assert.ok(w.makeSecret(A, 1, 0, null));
    w.send(A);
    w.process(A);
    w.send(B);
    w.process(B);
    w.deliver(B);
    assert.ok(w.type(B, "body", 1, 0, "y"));
    w.reloadTab(B);
    holds(w, []);
    assert.equal(w.text("body"), "axbygh");
    assert.deepEqual(secrets(w), ["cdef"]);
  });

  test("D2: an action on a block whose words a second move it had not seen put back in public", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ij"] });
    w.cut(A, "body", 1, 0, 4);
    w.split(A, "body", 3, 2);
    w.paste(A, "body", 4, 0);
    w.send(A);
    w.process(A);
    w.split(B, "body", 1, 2);
    w.send(B);
    w.process(B);
    w.makeSecret(A, 4, 0, null);
    w.send(A);
    w.process(A);
    holds(w, [/room waiting tab 0's edit 2 \(action\)/, /room stale tab 0's copy edit 3 \(action\)/]);
    assert.deepEqual(secrets(w), [], "the action was refused, so its words stay public where both moves put them");
  });

  test("D3: an action on a block another tab emptied by a cut and filled elsewhere", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "", "cdef", "gh", "ij"] });
    w.join(A, "body", 0);
    w.drain();
    w.cutBlock(B, "body", 1);
    w.split(B, "body", 2, 2);
    w.paste(B, "body", 3, 0);
    w.send(B);
    w.process(B);
    w.makeSecret(A, 1, 0, null);
    w.send(A);
    w.process(A);
    holds(w, [/room waiting tab 0's edit 2 \(action\)/, /room stale tab 0's copy edit/]);
    assert.deepEqual(secrets(w), []);
  });

  test("D4: an action made offline on a block another tab moved meanwhile", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh"] });
    w.offline(A);
    w.makeSecret(A, 1, 0, null);
    w.cut(B, "body", 1, 0, 4);
    w.split(B, "body", 2, 2);
    w.paste(B, "body", 3, 0);
    w.send(B);
    w.process(B);
    holds(w, [/room stale tab 0's copy edit 1 \(action\)/]);
    assert.equal(w.text("body"), "abghcdef");
    assert.deepEqual(secrets(w), []);
  });

  test("D5: typing into a block an offline action took, after a third tab removed it", () => {
    const w = new World({ guard: newGuard, tabs: 3, body: ["ab", "cdef", "gh"] });
    w.offline(A);
    w.makeSecret(A, 1, 0, null);
    w.removeBlock(C, "body", 1);
    w.send(C);
    w.process(C);
    w.online(A);
    w.send(A);
    w.process(A);
    w.deliver(A);
    w.send(A);
    w.process(A);
    w.type(B, "body", 1, 2, "Q");
    w.send(B);
    w.process(B);
    holds(w, []);
    assert.equal(w.text("body"), "abgh");
  });

  test("U3: an action on a move's paste, when a second move of the same words pasted in an edit of its own", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ij"] });
    w.cut(B, "body", 1, 0, 4);
    w.send(B);
    w.process(B);
    w.cut(A, "body", 1, 0, 4);
    w.split(A, "body", 3, 2);
    w.paste(A, "body", 4, 0);
    w.send(A);
    w.process(A);
    w.paste(B, "body", 2, 0);
    w.send(B);
    w.process(B);
    w.makeSecret(A, 4, 0, null);
    w.send(A);
    w.process(A);
    holds(w, [/room stale tab 0's copy edit 3 \(action\)/]);
    assert.deepEqual(secrets(w), []);
  });

  test("U4: an action on a paste, when the other move's cut changed nothing in the room and its paste came later", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ij"] });
    w.cut(B, "body", 1, 0, 4);
    w.send(B);
    w.process(B);
    w.cut(A, "body", 1, 0, 4);
    w.send(A);
    w.process(A);
    w.paste(B, "body", 2, 0);
    w.send(B);
    w.process(B);
    w.split(A, "body", 3, 2);
    w.paste(A, "body", 4, 0);
    w.send(A);
    w.process(A);
    w.makeSecret(B, 2, 0, null);
    w.send(B);
    w.process(B);
    holds(w, [/room stale tab 1's copy edit \d+ \(action\)/]);
    assert.deepEqual(secrets(w), []);
  });

  test("U5: an action on a paste, then the other move's paste from a tab that had not seen the action", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ij"] });
    w.cut(B, "body", 1, 0, 4);
    w.send(B);
    w.process(B);
    w.cut(A, "body", 1, 0, 4);
    w.send(A);
    w.process(A);
    catchUp(w, B);
    w.paste(B, "body", 2, 0);
    w.send(B);
    w.process(B);
    catchUp(w, A);
    catchUp(w, B);
    w.makeSecret(B, 2, 0, null);
    w.send(B);
    w.process(B);
    w.split(A, "body", 3, 2);
    w.paste(A, "body", 4, 0);
    w.send(A);
    w.process(A);
    holds(w, [/room stale tab 0's copy edit/]);
    assert.equal(w.text("body"), "abij");
    assert.deepEqual(secrets(w), ["cdefgh"]);
  });

  test("U7: the other move's paste after an action, when the action's own move went in one edit", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ij"] });
    w.cut(B, "body", 1, 0, 4);
    w.paste(B, "body", 2, 0);
    w.send(B);
    w.process(B);
    w.cut(A, "body", 1, 0, 4);
    w.send(A);
    w.process(A);
    catchUp(w, B);
    w.makeSecret(B, 2, 0, null);
    w.send(B);
    w.process(B);
    w.split(A, "body", 3, 2);
    w.paste(A, "body", 4, 0);
    w.send(A);
    w.process(A);
    holds(w, [/room stale tab 0's copy edit/]);
    assert.equal(w.text("body"), "abij");
  });

  test("U8: a cut of words an action took, from a tab that had not seen it, which changes nothing in the room, and the paste after it", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh"] });
    w.makeSecret(A, 1, 0, null);
    w.send(A);
    w.process(A);
    w.cut(B, "body", 1, 0, 4);
    w.send(B);
    w.process(B);
    w.paste(B, "body", 2, 0);
    w.send(B);
    w.process(B);
    holds(w, [/room waiting tab 1's edit 1 of body/, /room stale tab 1's copy edit/]);
    assert.equal(w.text("body"), "abgh");
    assert.deepEqual(secrets(w), ["cdef"]);
  });
});

describe("the mark", () => {
  /** A and B cut the same words at once, so B's cut sets the mark. Both catch up, B changes the page, and A makes block 0 secret before it sees that. */
  function play(change: (w: World) => void): World {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ij"] });
    w.cut(A, "body", 1, 0, 4);
    w.send(A);
    w.process(A);
    w.cut(B, "body", 1, 0, 4);
    w.send(B);
    w.process(B);
    w.drain();
    change(w);
    w.send(B);
    w.process(B);
    w.makeSecret(A, 0, 0, null);
    w.send(A);
    w.process(A);
    return w;
  }

  test("let an action pass that had not seen the other's typing, however many letters, since its edit says it was typed (ruling 32)", () => {
    for (const word of ["X", "XYZWV"]) {
      const w = play((w) => w.type(B, "body", 3, 1, word));
      holds(w, [/room waiting tab 0's edit 2 \(action\)/, /room pass tab 0's copy edit 3 \(action\)/]);
      assert.deepEqual(secrets(w), ["ab"], word);
    }
  });

  test("refuse an action that had not seen the other's paste, which may be the other copy of the words", () => {
    const w = play((w) => w.paste(B, "body", 3, 1));
    holds(w, [/room stale tab 0's copy edit 3 \(action\)/]);
    assert.deepEqual(secrets(w), []);
  });
});

describe("a clipboard belongs to a device, so any of its tabs moves the mark (EDIT-OPUS-11, EDIT-OPUS-12)", () => {
  /**
   * A and B cut block "f" at once, so B's cut sets the mark, and both catch
   * up. Strict: a word a change shows twice in its own tab's view is no
   * excuse, so each order fails on the guard that kept holders by tab.
   */
  function cutTwice(devices: number[]): { w: World; up: (t: number) => void } {
    const w = new World({ guard: newGuard, tabs: devices.length, devices, body: ["ab", "cde", "f", "gh", "i"], strict: true });
    const up = (t: number) => {
      w.send(t);
      while (w.tabs[t]!.outbox.length > 0) w.process(t);
    };
    assert.ok(w.cutBlock(A, "body", 2));
    up(A);
    assert.ok(w.cutBlock(B, "body", 2));
    up(B);
    for (const t of w.tabs.keys()) catchUp(w, t);
    return { w, up };
  }
  const refused = /room stale tab \d's copy edit \d+ \(action\)/;

  test("X1: A pastes and makes its paste secret, not having seen B paste B's cut in B's other tab", () => {
    const { w, up } = cutTwice([0, 1, 1]);
    assert.ok(w.paste(A, "body", 2, 0));
    up(A);
    catchUp(w, A);
    assert.ok(w.paste(C, "body", 0, 0));
    up(C);
    assert.ok(w.makeSecret(A, 2, 0, null));
    up(A);
    holds(w, [refused]);
  });

  test("X2: the same with one tab for B, reloaded between its cut and its paste, and X0, without the reload", () => {
    for (const reload of [true, false]) {
      const { w, up } = cutTwice([0, 1]);
      if (reload) {
        w.reloadTab(B);
        up(B);
        catchUp(w, B);
      }
      assert.ok(w.paste(A, "body", 2, 0));
      up(A);
      catchUp(w, A);
      assert.ok(w.paste(B, "body", 0, 0));
      up(B);
      assert.ok(w.makeSecret(A, 2, 0, null));
      up(A);
      holds(w, [refused]);
    }
  });

  test("X3: B pastes and makes its paste secret, not having seen A paste A's own cut with B's paste in view", () => {
    const { w, up } = cutTwice([0, 1]);
    assert.ok(w.paste(B, "body", 2, 0));
    up(B);
    catchUp(w, B);
    catchUp(w, A);
    assert.ok(w.paste(A, "body", 0, 0));
    up(A);
    assert.ok(w.makeSecret(B, 2, 0, null));
    up(B);
    holds(w, [refused]);
  });

  test("X4: the same with A's undo of its cut in place of its paste", () => {
    const { w, up } = cutTwice([0, 1]);
    assert.ok(w.paste(B, "body", 2, 0));
    up(B);
    catchUp(w, B);
    catchUp(w, A);
    assert.ok(w.undo(A, "body"));
    up(A);
    assert.ok(w.makeSecret(B, 2, 0, null));
    up(B);
    holds(w, [refused]);
  });

  test("X5: X1 with A's action first and the paste of B's other tab last", () => {
    const { w, up } = cutTwice([0, 1, 1]);
    assert.ok(w.paste(A, "body", 2, 0));
    up(A);
    catchUp(w, A);
    assert.ok(w.paste(C, "body", 0, 0));
    assert.ok(w.makeSecret(A, 2, 0, null));
    up(A);
    catchUp(w, A);
    up(C);
    holds(w, [/room stale tab 2's copy edit \d+ of body/]);
  });

  test("X6: X3 with B's action first and A's paste last", () => {
    const { w, up } = cutTwice([0, 1]);
    assert.ok(w.paste(B, "body", 2, 0));
    up(B);
    catchUp(w, B);
    catchUp(w, A);
    assert.ok(w.paste(A, "body", 0, 0));
    assert.ok(w.makeSecret(B, 2, 0, null));
    up(B);
    up(A);
    holds(w, [/room stale tab 0's copy edit \d+ of body/]);
  });

  test("a paste in another tab of the device, of a cut the room has not passed, is the person's copy: the words may stand twice (EDIT-FABLE-63, ruling 146)", () => {
    const w = new World({ guard: newGuard, tabs: 3, devices: [0, 1, 1], body: ["ab", "cdef", "gh"], secrets: { s1: ["xy"] } });
    const up = (t: number) => {
      w.send(t);
      while (w.tabs[t]!.outbox.length > 0) w.process(t);
    };
    assert.ok(w.makeSecret(C, 1, 0, "s1"));
    assert.ok(w.cut(B, "body", 1, 0, 1));
    w.reloadTab(C);
    // C cuts c where its own waiting action put it, so the device's clipboard says cut in s1, and B pastes it there.
    assert.equal(w.blockText(C, "s1", 1), "cdef");
    assert.ok(w.cut(C, "s1", 1, 0, 1));
    assert.ok(w.paste(B, "s1", 0, 0));
    // A's join writes c anew, so B's own cut takes nothing, and C's action, with its cut, is refused.
    assert.ok(w.join(A, "body", 0));
    up(A);
    up(B);
    up(C);
    holds(w, [/^room stale tab 2's copy edit 1 \(action\)/]);
    assert.deepEqual(w.blockTexts("body"), ["abcdef", "gh"]);
    assert.deepEqual(w.blockTexts("s1"), ["cxy"]);
  });

  test("the words of such a paste that do not stand twice by the time the room passes the cut stop being excused, so a guard that lets them leak after it is caught (EDIT-OPUS-53, ruling 154)", () => {
    // A guard that reads every edit as typed, so an untyped edit never moves the mark.
    const typedAlways: GuardFactory = (now) => {
      const g = newGuard(now);
      return { ...g, marks: (p, from, seen, sub) => g.marks!({ ...p, typed: true }, from, seen, sub), check: (input) => g.check({ ...input, parts: input.parts.map((p) => ({ ...p, typed: true })) }) };
    };
    const play = (guard: GuardFactory) => {
      const w = new World({ guard, tabs: 3, devices: [0, 1, 1], body: ["ab", "cdef", "gh"] });
      const up = (t: number) => {
        w.send(t);
        while (w.tabs[t]!.outbox.length > 0) w.process(t);
      };
      // A and B cut the same words. C, B's other tab, has seen A's cut pass and pastes B's while B's still waits.
      assert.ok(w.cut(A, "body", 2, 2, 1));
      assert.ok(w.cut(B, "body", 2, 2, 1));
      up(A);
      w.deliver(C);
      assert.ok(w.paste(C, "body", 2, 1));
      // B's cut passes, then A pastes its own cut and makes it secret.
      up(B);
      w.deliver(A);
      up(C);
      w.deliver(B);
      w.deliver(C);
      assert.ok(w.paste(A, "body", 1, 1));
      assert.ok(w.makeSecret(A, 1, 0, null));
      up(A);
      assert.ok(w.drain(), "the room settles");
      return w;
    };
    assert.deepEqual(play(newGuard).bad, [], "the guard as built lets nothing leak");
    assert.notDeepEqual(play(typedAlways).bad, [], "C's words are excused no more once B's cut passed");
  });

  test("order S: such a paste stays the person's copy where its words stand in a secret and in the body by the time the room passes the cut, a limit of the mark (EDIT-FABLE-73, ruling 154)", () => {
    const w = new World({ guard: newGuard, tabs: 3, devices: [0, 1, 1], body: ["ab", "cdef", "gh"] });
    const up = (t: number) => {
      w.send(t);
      while (w.tabs[t]!.outbox.length > 0) w.process(t);
    };
    const take = (t: number) => {
      while (w.tabs[t]!.inbox.length > 0) w.deliver(t);
    };
    // A and B cut cd at once. A's cut passes, and C, B's other tab, pastes B's waiting cut into gh.
    assert.ok(w.cut(A, "body", 1, 0, 2));
    assert.ok(w.cut(B, "body", 1, 0, 2));
    up(A);
    take(C);
    assert.ok(w.paste(C, "body", 2, 0));
    up(C);
    // A pastes its own cut and makes it secret. No mark stands yet, so the action passes before B's cut lands.
    assert.ok(w.paste(A, "body", 0, 0));
    assert.ok(w.makeSecret(A, 0, 0, null));
    for (let i = 0; i < 8; i++) {
      up(A);
      take(A);
    }
    up(B);
    assert.ok(w.drain(), "the room settles");
    // A later edit has the room check its claim again.
    take(C);
    assert.ok(w.type(C, "body", 0, 0, "q"));
    up(C);
    assert.deepEqual(
      w.docs.map((doc) => `${doc}=${w.blockTexts(doc).join("|")}`),
      ["body=qef|cdgh", "n1x2=cdab"],
    );
    assert.deepEqual(w.bad, [], "cd stands twice by the person's own paste beside the cut, as with a copy");
  });
});

describe("a waiting change with a part in a secret another tab deleted", () => {
  test("goes with that part, so the room refuses it, though the tab still holds the secret when it opens again (EDIT-FABLE-71, ruling 158)", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ijk", "lm"], secrets: { s1: ["xy", "zw"] } });
    // B drags xy out of s1 and waits. A drags the same block out and the room passes it.
    assert.ok(w.dragOut(B, "s1", 0, 0));
    assert.ok(w.dragOut(A, "s1", 0, 1));
    w.send(A);
    w.process(A);
    // Offline, A deletes s1 and makes its own xy secret again.
    w.offline(A);
    assert.ok(w.deleteSecret(A, "s1"));
    assert.ok(w.makeSecret(A, 2_120_151_955, 0, null));
    holds(w, [/^tab 1 answered stale \(action\) \(copy\)$/]);
    assert.ok(!w.blockTexts("body").includes("xy"), w.log.join("\n"));
    assert.ok((w.told.get(B) ?? []).length > 0, "B is told");
  });
});

describe("a relay the room wrote into is news to its sender (EDIT-FABLE-18)", () => {
  test("an action whose tab had not seen the room write anew the words of its own edit's block, then split them off before that relay came, is refused", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh"] });
    const up = (t: number) => {
      w.send(t);
      while (w.tabs[t]!.outbox.length > 0) w.process(t);
    };
    // A's edit leaves a mention the server refuses, and the correction writes the words after it anew.
    w.correctNext(A, 1);
    assert.ok(w.type(A, "body", 1, 0, "x"));
    up(A);
    // Before that relay comes, Enter before "ef" moves the words A sees, which the room has already deleted.
    assert.ok(w.split(A, "body", 1, 3));
    up(A);
    assert.ok(w.makeSecret(A, 2, 0, null));
    up(A);
    holds(w, [/room rewrites block 1/, /room waiting tab 0's edit 3 \(action\)/, /room stale tab 0's copy edit 4 \(action\)/]);
    assert.deepEqual(secrets(w), []);
  });
});

/**
 * Two tabs that type into one empty line each put a text of their own into
 * it, so a tab that takes the other's relay holds a line of two texts. Its
 * next letter makes y-prosemirror write the line anew as one text and
 * delete the other, with any letter of the other's it never saw. These
 * tests hold today's loss by name. The tab's writer by offset (D-261225-50)
 * ends it, so commit 4 turns each into a test that the letter stands
 * (EDIT-FABLE-58, ruling 140).
 */
describe("two texts in one line, today", () => {
  test("lose B's answered letter, typed after B's first, to A's next letter, with nobody told (EDIT-FABLE-58)", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", ""] });
    const up = (t: number) => {
      w.send(t);
      while (w.tabs[t]!.outbox.length > 0) w.process(t);
    };
    assert.ok(w.type(A, "body", 1, 0, "x"));
    assert.ok(w.type(B, "body", 1, 0, "y"));
    up(B);
    catchUp(w, B);
    // A draws B's text beside its own.
    catchUp(w, A);
    // B has not seen x, and the room answers w before A writes the line anew.
    assert.ok(w.type(B, "body", 1, 1, "w"));
    up(B);
    catchUp(w, B);
    assert.deepEqual(w.tabs[B]!.pending, [], "nothing of B's waits");
    assert.ok(w.type(A, "body", 1, 2, "z"));
    up(A);
    holds(w, []);
    assert.deepEqual(w.blockTexts("body"), ["ab", "xyz"], "w stands nowhere");
    assert.deepEqual(w.told.get(B) ?? [], [], "and B is told nothing");
    assert.deepEqual([...w.tabs[B]!.kept.values()], [], "nor keeps it");
  });

  test("lose B's letter typed while A's rewrite of the line was on its way, with nobody told: the 12 steps of seed 14 (EDIT-FABLE-58)", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "", "a", "cd"] });
    assert.ok(w.type(B, "body", 1, 0, "P"));
    w.send(B);
    assert.ok(w.type(A, "body", 1, 0, "Q"));
    w.process(B);
    w.deliver(A);
    // A's R writes the line anew as one text, deleting B's P text. B's S goes into the text A deletes.
    assert.ok(w.type(A, "body", 1, 0, "R"));
    assert.ok(w.type(B, "body", 1, 0, "S"));
    w.send(A);
    assert.ok(w.type(A, "body", 0, 0, "T"));
    w.process(A);
    w.process(A);
    w.send(A);
    holds(w, []);
    assert.deepEqual(w.blockTexts("body"), ["Tab", "RQP", "a", "cd"], "S stands nowhere");
    assert.deepEqual(w.told.get(B) ?? [], [], "and B is told nothing");
  });
});

/**
 * y-prosemirror writes Yjs as it draws a remote change, and those writes
 * are the tab's own local transactions (Appendix K). Each block of two
 * texts here is built by hand, so the tests hold the drawing whatever
 * writer made such a block (EDIT-FABLE-62, EDIT-FABLE-67, rulings 141 and
 * 150).
 */
describe("the binding's drawing", () => {
  test("moves a waiting text of the tab's own into the text before it as a change of the tab's, so an action that takes the block keeps the moved letter and shows it", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "c", "gh"] });
    assert.ok(w.addText(B, "body", 1, "y"));
    assert.ok(w.type(A, "body", 0, 0, "x"));
    w.send(A);
    w.process(A);
    // The relay makes B draw. Its text stands right after another, so the drawing moves y into it under new IDs.
    catchUp(w, B);
    assert.equal(w.blockText(B, "body", 1), "cy");
    // A had not seen y. Its action takes the block in B's tab while B's text still waits.
    assert.ok(w.makeSecret(A, 1, 0, null));
    w.send(A);
    w.process(A);
    catchUp(w, B);
    holds(w, []);
    assert.ok(!w.docs.some((d) => w.text(d).includes("y")), `the room never held y\n${w.log.join("\n")}`);
    assert.ok((w.told.get(B) ?? []).some((shown) => shown.split("\n").includes("cy")), `B's refusal shows y's block\n${w.log.join("\n")}`);
    assert.ok(w.log.includes("tab 1 binding moves its own text in body: xabcygh"), w.log.join("\n"));
  });

  test("is typed by what it wrote: a moved letter leaves the mark, so an action elsewhere that had not seen it passes once it is a copy, and two moved words move it (LIVE-ASTRA-26, ruling 142)", () => {
    for (const [words, answer] of [["y", /^room pass tab 2's copy edit 2 \(action\)/], ["y z", /^room stale tab 2's copy edit 2 \(action\)/]] as const) {
      const w = new World({ guard: newGuard, tabs: 3, body: ["ab", "c", "de", "fghi"] });
      const up = (t: number) => {
        w.send(t);
        while (w.tabs[t]!.outbox.length > 0) w.process(t);
      };
      // A and B cut the same words at once, which sets the mark, and every tab sees it.
      assert.ok(w.cut(A, "body", 3, 0, 2));
      assert.ok(w.cut(B, "body", 3, 0, 2));
      up(A);
      up(B);
      for (const t of [A, B, C]) catchUp(w, t);
      assert.ok(w.addText(B, "body", 1, words));
      up(B);
      catchUp(w, A);
      catchUp(w, C);
      assert.ok(w.makeSecret(C, 2, 0, null));
      w.send(C);
      // B draws, and its drawing reaches the room before C's action, which had not seen it.
      catchUp(w, B);
      assert.deepEqual(w.tabs[B]!.pending.map((change) => change.typed), [words === "y"], words);
      up(B);
      while (w.tabs[C]!.outbox.length > 0) w.process(C);
      holds(w, [/^room waiting tab 2's edit 1 \(action\)/, answer]);
      assert.equal((w.told.get(C) ?? []).length, words === "y" ? 0 : 2, `the conflict words for C\n${w.log.join("\n")}`);
    }
  });

  test("follows an undo and a redo as it follows a relay, so the redo's text stands after another's only until the drawing moves it in a change of the tab's, and every letter stands (EDIT-FABLE-60, ruling 143)", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", ""] });
    const up = (t: number) => {
      w.send(t);
      while (w.tabs[t]!.outbox.length > 0) w.process(t);
    };
    assert.ok(w.type(B, "body", 1, 0, "y"));
    assert.ok(w.undo(B, "body"));
    assert.ok(w.type(A, "body", 1, 0, "x"));
    up(A);
    catchUp(w, B);
    // The redo brings B's text back right after A's, and the drawing after it moves y into A's text, untyped.
    assert.ok(w.undo(B, "body", true));
    const typed = w.tabs[B]!.pending.map((change) => change.typed);
    assert.ok(w.type(B, "body", 1, 2, "z"));
    up(B);
    catchUp(w, B);
    holds(w, [/^room pass tab 1's edit 1 of body/]);
    assert.deepEqual(w.blockTexts("body"), ["ab", "xyz"]);
    assert.deepEqual(w.told.get(B) ?? [], []);
    assert.ok(w.log.includes("tab 1 binding moves its own text in body: abxy"), w.log.join("\n"));
    assert.deepEqual(typed, [true, false, false, false], "the typing, the undo, the redo and the drawing");
  });

  test("leaves a text written before a reload where it stands, since the reloaded tab's documents draw new client IDs (EDIT-FABLE-60, ruling 143)", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "c"] });
    assert.ok(w.addText(B, "body", 1, "y"));
    const before = w.tabs[B]!.docs.get("body")!.clientID;
    w.reloadTab(B);
    assert.notEqual(w.tabs[B]!.docs.get("body")!.clientID, before);
    holds(w, []);
    assert.ok(!w.log.some((line) => line.startsWith("tab 1 binding moves")), w.log.join("\n"));
    assert.deepEqual(w.blockTexts("body"), ["ab", "cy"]);
  });

  test("writes nowhere but in a render: a tab that draws a hand-built block of two texts as it types, before any relay, throws (EDIT-FABLE-60, ruling 143)", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "c"] });
    assert.ok(w.addText(B, "body", 1, "y"));
    assert.throws(() => w.type(B, "body", 1, 0, "z"), /tab 1's drawing of body wrote outside a render/, "named by its index, as the log names it");
  });
});

describe("the typed flag", () => {
  /** Which edits a lone tab sends say `typed`, after `act` on a page of `body`. */
  function flags(act: (w: World) => void, body = ["abcd", "efgh"]): boolean[] {
    const w = new World({ guard: newGuard, tabs: 1, body });
    act(w);
    w.send(A);
    return w.tabs[A]!.outbox.flatMap((m) => (m.t === "edit" ? [m.typed === true] : []));
  }

  test("says typed when no change came from a paste, a drop, undo or redo and each put at most one word into Yjs, and only when every change of the edit is (D-261225-37)", () => {
    const words = ["ab cd ef", "gh ij"];
    assert.deepEqual(flags((w) => assert.ok(w.type(A, "body", 0, 1, "x"))), [true], "a key");
    assert.deepEqual(flags((w) => assert.ok(w.del(A, "body", 0, 1, 3)), words), [true], "a deletion, whatever it takes");
    assert.deepEqual(flags((w) => assert.ok(w.cut(A, "body", 0, 1, 3))), [true], "a cut, which deletes");
    assert.deepEqual(flags((w) => assert.ok(w.split(A, "body", 0, 4))), [true], "Enter at a block's end");
    assert.deepEqual(flags((w) => assert.ok(w.split(A, "body", 0, 0)), words), [true], "Enter at a block's start");
    assert.deepEqual(flags((w) => assert.ok(w.split(A, "body", 0, 2))), [true], "Enter inside a word, whose rest y-prosemirror writes anew as one word");
    assert.deepEqual(flags((w) => assert.ok(w.split(A, "body", 0, 2)), words), [false], "Enter inside a line, whose rest it writes anew as several");
    assert.deepEqual(flags((w) => assert.ok(w.join(A, "body", 0))), [true], "a join of a one-word block");
    assert.deepEqual(flags((w) => assert.ok(w.join(A, "body", 0)), words), [false], "a join of a line");
    assert.deepEqual(flags((w) => assert.ok(w.heading(A, "body", 0))), [true], "a change of type of a one-word block");
    assert.deepEqual(flags((w) => assert.ok(w.heading(A, "body", 0)), words), [false], "a change of type of a line, whose words it writes anew");
    assert.deepEqual(flags((w) => (w.copy(A, "body", 0, 0, 1), assert.ok(w.paste(A, "body", 1, 0)))), [false], "a paste, even of one letter");
    assert.deepEqual(flags((w) => assert.ok(w.drag(A, "body", 0, 1))), [false], "a drag");
    assert.deepEqual(
      flags((w) => {
        assert.ok(w.type(A, "body", 0, 1, "x"));
        w.send(A);
        assert.ok(w.undo(A, "body"));
      }),
      [true, false],
      "an undo",
    );
    assert.deepEqual(flags((w) => (assert.ok(w.type(A, "body", 0, 1, "x")), w.copy(A, "body", 1, 0, 2), assert.ok(w.paste(A, "body", 1, 0)))), [false], "typing and a paste sent together");
  });

  test("counts a word up to 40 letters, and up to 10 in a script written without spaces (D-261225-37, LIVE-ASTRA-15)", () => {
    const typing = (word: string) => flags((w) => assert.ok(w.type(A, "body", 0, 1, word)));
    assert.deepEqual(typing("x".repeat(40)), [true], "40 Latin letters");
    assert.deepEqual(typing("x".repeat(41)), [false], "41 Latin letters");
    assert.deepEqual(typing("\u4e00".repeat(10)), [true], "10 Han letters");
    assert.deepEqual(typing("\u4e00".repeat(11)), [false], "11 Han letters");
    assert.deepEqual(typing("\u0e01".repeat(11)), [false], "11 Thai letters");
    assert.deepEqual(typing(`x\u3000y`), [false], "two words apart by an ideographic space, which is white space too");
  });
});

describe("the relay numbers (D-261225-36)", () => {
  /** A and B each type a word into their own paragraph, one live edit each, `rounds` times, the room answering each in turn. */
  function typing(skip: boolean, rounds: number): World {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cd"], skip });
    for (let i = 0; i < rounds; i++) {
      for (const t of [A, B]) {
        assert.ok(w.type(t, "body", t, 0));
        w.send(t);
        w.process(t);
      }
      for (const t of [A, B]) catchUp(w, t);
    }
    return w;
  }

  test("count each subscription's relays from 1 after its opened, so a tab with every relay never opens again", () => {
    const w = typing(false, 4);
    holds(w, []);
    assert.equal(w.skipped, 0);
    for (const t of [A, B]) assert.equal(w.tabText(t, "body"), w.text("body"));
  });

  test("let a tab catch a relay the room numbered and never sent, open again with what it holds, and lose nothing typed", () => {
    const w = typing(true, 4);
    holds(w, []);
    for (const t of [A, B]) assert.equal(w.tabText(t, "body"), w.text("body"), `tab ${t} holds the room's words`);
    assert.equal([...w.text("body")].length, 4 + 8, "every word either tab typed stands");
    assert.ok(w.skipped >= 2, `${w.skipped} relays skipped`);
    assert.ok(w.log.some((line) => /takes relay 4 after 2: a relay never came/.test(line)), w.log.join("\n"));
  });

  test("read a mark by each subscription's own number for its relay, so a tab that opened again later and saw the mark types without moving it", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ij"] });
    for (let i = 0; i < 3; i++) {
      assert.ok(w.type(A, "body", 3, 0));
      w.send(A);
      w.process(A);
    }
    w.reloadTab(B);
    assert.ok(w.drain());
    // A and B cut the same words at once, so B's cut sets the mark with a number twice as high on A's subscription as
    // on B's new one.
    w.cut(A, "body", 1, 0, 4);
    w.send(A);
    w.process(A);
    w.cut(B, "body", 1, 0, 4);
    w.send(B);
    w.process(B);
    for (const t of [A, B]) catchUp(w, t);
    assert.ok(w.tabs[A]!.last >= 2 * w.tabs[B]!.last, `A at ${w.tabs[A]!.last}, B at ${w.tabs[B]!.last}`);
    // A types after the mark, and B types before that relay reaches it. B saw the mark's relay, so its typing leaves
    // the mark where it stands. Read by A's number, B would not have seen it, and the typing would move it.
    assert.ok(w.type(A, "body", 3, 0));
    w.send(A);
    w.process(A);
    assert.ok(w.type(B, "body", 2, 0));
    w.send(B);
    w.process(B);
    w.makeSecret(A, 0, 0, null);
    w.send(A);
    w.process(A);
    holds(w, [/room waiting tab 0's edit \d+ \(action\)/, /room pass tab 0's copy edit \d+ \(action\)/]);
    assert.ok(!w.log.some((line) => /room stale/.test(line)), w.log.join("\n"));
    assert.deepEqual(secrets(w), ["ab"]);
  });

  test("read a mark by each subscription's own number for its relay, so a tab behind the mark on a subscription counted higher moves it when it types (ruling 71)", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ij"] });
    for (let i = 0; i < 3; i++) {
      assert.ok(w.type(A, "body", 3, 0));
      w.send(A);
      w.process(A);
    }
    w.reloadTab(B);
    assert.ok(w.drain());
    w.cut(B, "body", 1, 0, 4);
    w.send(B);
    w.process(B);
    w.cut(A, "body", 1, 0, 4);
    w.send(A);
    w.process(A);
    // A's cut changed nothing, so the mark stands at the relay of B's cut, numbered 4 on A's subscription and 1 on
    // B's. A types before that relay reaches it, having seen 3, so a number read too low, B's or none, would say A
    // had seen the mark, and its typing would leave the mark behind.
    assert.equal(w.tabs[A]!.last, 3);
    assert.ok(w.type(A, "body", 3, 0));
    w.send(A);
    w.process(A);
    // B had seen none of it, and its copy's base holds the mark's state vector unless A's typing moved the mark.
    w.makeSecret(B, 0, 0, null);
    w.send(B);
    w.process(B);
    holds(w, [/room waiting tab 1's edit \d+ \(action\)/, /room stale tab 1's copy edit \d+ \(action\)/]);
    assert.deepEqual(secrets(w), []);
  });
});

describe("an evening of two people on one page", () => {
  /**
   * A and B delete the same words at once, so whichever reaches the room
   * second sets the mark. Then B types a letter every 200 ms in another
   * paragraph for a minute, one live edit each, while A makes 20 blocks
   * secret, one every 3 s, every message `late` ms on its way each way.
   * With `pastes`, B also pastes words it copied every 10 s. With `lines`,
   * B types at the start of a line of words below A's blocks instead, and
   * every 10 s presses Enter inside it, before its last four words, and
   * joins the two halves again 5 s later, each of which writes several
   * words anew (D-261225-37). Counts the times each tab met the conflict
   * words.
   */
  function evening(late: number, holder: number, pastes = false, lines = false): { a: number; b: number; secrets: number } {
    const line = "the sunken temple of the drowned king";
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cd", ...Array.from({ length: 20 }, (_, i) => `${String.fromCharCode(65 + i)}${String.fromCharCode(97 + i)}`), ...(lines ? [line] : [])] });
    let split = false;
    /** The block B types into: the line's first half with `lines`. */
    const typing = () => (lines ? w.blocks(B, "body") - (split ? 2 : 1) : 1);
    // When each message entered its queue, so it moves on only `late` ms after.
    const sent: number[][] = [[], []];
    const got: number[][] = [[], []];
    let now = 0;
    const note = () => {
      for (const t of [A, B]) {
        while (sent[t]!.length < w.tabs[t]!.outbox.length) sent[t]!.push(now);
        while (got[t]!.length < w.tabs[t]!.inbox.length) got[t]!.push(now);
      }
    };
    w.del(A, "body", 0, 0, 2);
    w.del(B, "body", 0, 0, 2);
    w.send(A);
    w.send(B);
    note();
    for (const t of holder === B ? [A, B] : [B, A]) {
      sent[t]!.shift();
      w.process(t);
      note();
    }
    let actions = 0;
    if (pastes) w.copy(B, "body", 1, 0, 2);
    for (now = 10; now <= 62_000; now += 10) {
      if (now >= 500 && now <= 60_500 && now % 200 === 0) w.type(B, "body", typing(), 0, "x");
      if (lines && now % 10_000 === 2_500) {
        const at = typing();
        split = w.split(B, "body", at, w.blockText(B, "body", at)!.length - "of the drowned king".length);
      }
      if (lines && split && now % 10_000 === 7_500) split = !w.join(B, "body", typing());
      if (pastes && now % 10_000 === 5_000) assert.ok(w.paste(B, "body", 1, 0));
      if (now >= 1_000 && (now - 1_000) % 3_000 === 0 && actions++ < 20) assert.ok(w.makeSecret(A, 2, 0, null));
      for (const t of [A, B]) w.send(t);
      note();
      for (const t of [A, B]) {
        while (sent[t]!.length > 0 && sent[t]![0]! + late <= now) {
          sent[t]!.shift();
          w.process(t);
          note();
        }
        while (got[t]!.length > 0 && got[t]![0]! + late <= now) {
          got[t]!.shift();
          w.deliver(t);
          note();
        }
      }
    }
    assert.ok(w.drain());
    const conflicts = (t: number) => w.log.filter((l) => l.startsWith(`tab ${t} answered`) && (l.includes("stale") || l.includes("(copy)"))).length;
    return { a: conflicts(A), b: conflicts(B), secrets: w.docs.length - 1 };
  }

  test("never meet the conflict words though both once deleted the same words, while one types and the other makes 20 blocks secret, whichever set the mark (ruling 32)", () => {
    for (const holder of [B, A]) assert.deepEqual(evening(250, holder), { a: 0, b: 0, secrets: 20 }, `tab ${holder}'s cut set the mark`);
  });

  test("meet them at most once for each of the typing tab's pastes, whichever tab's cut set the mark: for an action that had not seen it, or for the paste once it lands after the action (EDIT-OPUS-11)", () => {
    // 4 actions and 2 pastes either way when this was written.
    for (const holder of [B, A]) {
      const met = evening(250, holder, true);
      assert.ok(met.a + met.b <= 6 && met.secrets === 20 - met.a, `tab ${holder}'s cut set the mark: ${JSON.stringify(met)}`);
    }
  });
  test("meet them at most once for each Enter or join inside a line, which writes words anew and is not typed: for an action that had not seen it, or for the Enter itself once an action crossed it (D-261225-37)", () => {
    // At 250 ms when this was written, either way: A 8 times, 12 of 20 blocks made secret, and B 4. At 100 ms B 4, at 50 ms none.
    for (const holder of [B, A]) {
      const met = evening(250, holder, false, true);
      assert.ok(met.a + met.b <= 12 && met.secrets === 20 - met.a, `tab ${holder}'s cut set the mark: ${JSON.stringify(met)}`);
    }
  });
});

describe("words somebody copied stay public by their choice", () => {
  test("U1: a cut undone after another tab moved the same words brings them back where the undoing tab sees both, and an action that had not seen the undo is refused (EDIT-OPUS-12)", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ij"] });
    w.cut(B, "body", 1, 0, 4);
    w.send(B);
    w.process(B);
    w.cut(A, "body", 1, 0, 4);
    w.split(A, "body", 3, 2);
    w.paste(A, "body", 4, 0);
    w.send(A);
    w.process(A);
    catchUp(w, A);
    catchUp(w, B);
    w.undo(B, "body");
    w.send(B);
    w.process(B);
    w.makeSecret(A, 4, 0, null);
    w.send(A);
    w.process(A);
    holds(w, [/room stale tab 0's copy edit 3 \(action\)/]);
    assert.equal(w.text("body"), "abcdefghijcdef", "the undone cut's words, which tab 1 saw twice when it undid, stand twice in public");
    assert.deepEqual(secrets(w), []);
  });

  test("U2: an action made while the actor's own view showed the words twice, after another tab's undo", () => {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ij"] });
    w.cut(B, "body", 1, 0, 4);
    w.split(B, "body", 3, 2);
    w.paste(B, "body", 4, 0);
    w.send(B);
    w.process(B);
    catchUp(w, A);
    w.cut(A, "body", 4, 0, 4);
    w.split(A, "body", 0, 2);
    w.paste(A, "body", 1, 0);
    w.send(A);
    w.process(A);
    catchUp(w, B);
    w.undo(B, "body");
    w.send(B);
    w.process(B);
    w.undo(B, "body");
    w.undo(B, "body");
    w.send(B);
    w.process(B);
    catchUp(w, A);
    w.makeSecret(A, 1, 0, null);
    w.send(A);
    w.process(A);
    holds(w, []);
    assert.deepEqual(secrets(w), ["cdef"]);
  });
});
