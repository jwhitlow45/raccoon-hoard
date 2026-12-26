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
  /** A and B cut the same words at once, so B holds them. Both catch up, B changes the page, and A makes block 0 secret before it sees that. */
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

  test("let an action pass that had not seen a holder's typing, however many letters, since its edit says it was typed (ruling 32)", () => {
    for (const word of ["X", "XYZWV"]) {
      const w = play((w) => w.type(B, "body", 3, 1, word));
      holds(w, [/room waiting tab 0's edit 2 \(action\)/, /room pass tab 0's copy edit 3 \(action\)/]);
      assert.deepEqual(secrets(w), ["ab"], word);
    }
  });

  test("refuse an action that had not seen a holder's paste, which may be the other copy of the words", () => {
    const w = play((w) => w.paste(B, "body", 3, 1));
    holds(w, [/room stale tab 0's copy edit 3 \(action\)/]);
    assert.deepEqual(secrets(w), []);
  });
});

describe("the typed flag", () => {
  /** Which edits a lone tab sends say `typed`, after `act` on a page of two blocks. */
  function flags(act: (w: World) => void): boolean[] {
    const w = new World({ guard: newGuard, tabs: 1, body: ["abcd", "efgh"] });
    act(w);
    w.send(A);
    return w.tabs[A]!.outbox.flatMap((m) => (m.t === "edit" ? [m.typed === true] : []));
  }

  test("says typed only for typing a word, deleting inside a block and Enter at a block's edge, and only when every change of the edit is (ruling 32)", () => {
    assert.deepEqual(flags((w) => assert.ok(w.type(A, "body", 0, 1, "x"))), [true], "a key");
    assert.deepEqual(flags((w) => assert.ok(w.del(A, "body", 0, 1, 3))), [true], "a deletion");
    assert.deepEqual(flags((w) => assert.ok(w.cut(A, "body", 0, 1, 3))), [true], "a cut, which deletes");
    assert.deepEqual(flags((w) => assert.ok(w.split(A, "body", 0, 4))), [true], "Enter at a block's end");
    assert.deepEqual(flags((w) => assert.ok(w.split(A, "body", 0, 0))), [true], "Enter at a block's start");
    assert.deepEqual(flags((w) => assert.ok(w.split(A, "body", 0, 2))), [false], "Enter inside a block, whose words y-prosemirror writes anew");
    assert.deepEqual(flags((w) => (w.copy(A, "body", 0, 0, 2), assert.ok(w.paste(A, "body", 1, 0)))), [false], "a paste");
    assert.deepEqual(flags((w) => assert.ok(w.heading(A, "body", 0))), [false], "a change of type");
    assert.deepEqual(flags((w) => assert.ok(w.join(A, "body", 0))), [false], "a join");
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
});

describe("an evening of two people on one page", () => {
  /**
   * A and B delete the same words at once, so whichever reaches the room
   * second holds the mark. Then B types a letter every 200 ms in another
   * paragraph for a minute, one live edit each, while A makes 20 blocks
   * secret, one every 3 s, every message `late` ms on its way each way.
   * With `pastes`, B also pastes words it copied every 10 s. Counts the
   * times each tab met the conflict words.
   */
  function evening(late: number, holder: number, pastes = false): { a: number; b: number; secrets: number } {
    const w = new World({ guard: newGuard, tabs: 2, body: ["ab", "cd", ...Array.from({ length: 20 }, (_, i) => `${String.fromCharCode(65 + i)}${String.fromCharCode(97 + i)}`)] });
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
      if (now >= 500 && now <= 60_500 && now % 200 === 0) w.type(B, "body", 1, 0, "x");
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

  test("never meet the conflict words though both once deleted the same words, while one types and the other makes 20 blocks secret, either holding the mark (ruling 32)", () => {
    for (const holder of [B, A]) assert.deepEqual(evening(250, holder), { a: 0, b: 0, secrets: 20 }, `tab ${holder} holds the mark`);
  });

  test("meet them at most once for each of a holder's pastes: for an action that had not seen it, or for the paste once it lands after the action", () => {
    // 4 actions and 2 pastes when this was written.
    const met = evening(250, B, true);
    assert.ok(met.a + met.b <= 6 && met.secrets === 20 - met.a, JSON.stringify(met));
    assert.deepEqual(evening(250, A, true), { a: 0, b: 0, secrets: 20 }, "the typing tab's pastes never move a mark it does not hold, once it had seen it");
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
