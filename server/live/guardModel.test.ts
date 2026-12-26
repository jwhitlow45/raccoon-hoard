import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { newGuard, World } from "./guardModel.ts";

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

describe("the mark's holders", () => {
  /** A and B cut the same words at once, so B holds them. Both catch up, B types `word`, and A makes block 0 secret before it sees that. */
  function play(word: string): World {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cdef", "gh", "ij"] });
    w.cut(A, "body", 1, 0, 4);
    w.send(A);
    w.process(A);
    w.cut(B, "body", 1, 0, 4);
    w.send(B);
    w.process(B);
    w.drain();
    w.type(B, "body", 3, 1, word);
    w.send(B);
    w.process(B);
    w.makeSecret(A, 0, 0, null);
    w.send(A);
    w.process(A);
    return w;
  }

  test("let an action pass that had not seen a holder type one letter, which brings no words", () => {
    const w = play("X");
    holds(w, [/room waiting tab 0's edit 2 \(action\)/, /room pass tab 0's copy edit 3 \(action\)/]);
    assert.deepEqual(secrets(w), ["ab"]);
  });

  test("refuse an action that had not seen a holder add three letters, which may be the other copy of the words", () => {
    const w = play("XYZ");
    holds(w, [/room stale tab 0's copy edit 3 \(action\)/]);
    assert.deepEqual(secrets(w), []);
  });
});

describe("words somebody copied stay public by their choice", () => {
  test("U1: a cut undone after another tab moved the same words brings them back where the undoing tab sees both", () => {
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
    holds(w, [/room pass tab 0's copy edit 3 \(action\)/]);
    assert.equal(w.text("body"), "abcdefghij", "the undone cut's words, which tab 1 saw twice when it undid");
    assert.deepEqual(secrets(w), ["cdef"]);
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
