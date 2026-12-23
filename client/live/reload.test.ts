import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { RELOAD_INDEX_MS, RELOAD_SETTLE_MS } from "#shared/live/limits.ts";
import { addUnsaved, FieldChanges, ReloadPress, settleSources, sourcesUnsaved, type FieldReader, type PressView } from "./reload.ts";
import { FakeClock, settle } from "./testing.ts";

/**
 * **Reload** in the live banner (client/live/reload.ts): the press, its
 * question and the field check, with a fake clock, index and page. The
 * browser test holds them in the app (e2e/live.e2e.ts).
 */

type Page = {
  settle: () => Promise<unknown>;
  unsaved: () => boolean;
  reachable: (signal: AbortSignal) => Promise<boolean>;
};

function pressing(page: Partial<Page> = {}) {
  const clock = new FakeClock();
  const calls = { settle: 0, unsaved: 0, reachable: 0, reload: 0 };
  const signals: AbortSignal[] = [];
  const views: PressView[] = [];
  const press = new ReloadPress({
    settle: () => {
      calls.settle++;
      return page.settle?.() ?? Promise.resolve();
    },
    unsaved: () => {
      calls.unsaved++;
      return page.unsaved?.() ?? false;
    },
    reachable: (signal) => {
      calls.reachable++;
      signals.push(signal);
      return page.reachable?.(signal) ?? Promise.resolve(true);
    },
    reload: () => calls.reload++,
    schedule: (run, ms) => {
      const handle = clock.setTimeout(run, ms);
      return () => clock.clearTimeout(handle);
    },
  });
  press.subscribe(() => views.push(press.view()));
  return { press, clock, calls, signals, views };
}

/** A promise that never settles, as a save or a request that never answers. */
const never = <T>() => new Promise<T>(() => undefined);

describe("a press of Reload", () => {
  test("with nothing unsaved lands the saves, asks for the index and reloads, asking nothing", async () => {
    const { press, calls, views } = pressing();
    void press.press();
    await settle();
    assert.deepEqual(calls, { settle: 1, unsaved: 1, reachable: 1, reload: 1 });
    assert.deepEqual(views, ["busy", "reloading"]);
  });

  test("with something unsaved asks, and Keep editing leaves the page as it was", async () => {
    const { press, calls, views } = pressing({ unsaved: () => true });
    void press.press();
    await settle();
    assert.equal(press.view(), "asking");
    void press.answer(false);
    await settle();
    assert.equal(press.view(), "idle");
    assert.equal(calls.reload, 0);
    assert.deepEqual(views, ["busy", "asking", "idle"]);
  });

  test("Reload in the question reloads once the index answers again, whatever the page became meanwhile", async () => {
    let unsaved = true;
    const { press, calls } = pressing({ unsaved: () => unsaved });
    void press.press();
    await settle();
    unsaved = false;
    void press.answer(true);
    await settle();
    assert.equal(calls.reload, 1);
    assert.equal(calls.unsaved, 1, "the person decided, so nothing is checked again");
    assert.equal(calls.reachable, 2, "the index is asked for again just before the reload");
  });

  test("waits at most its bound for saves that never land, then asks", async () => {
    const { press, clock, calls } = pressing({ settle: never, unsaved: () => true });
    void press.press();
    await settle();
    clock.advance(RELOAD_SETTLE_MS - 1);
    await settle();
    assert.equal(calls.reachable, 0, "the saves still have their moment");
    assert.equal(press.view(), "busy");
    clock.advance(1);
    await settle();
    assert.equal(calls.reachable, 1);
    assert.equal(press.view(), "asking");
  });

  test("goes on as soon as the saves land", async () => {
    let land = () => undefined as void;
    const { press, calls } = pressing({ settle: () => new Promise<void>((resolve) => (land = resolve)) });
    void press.press();
    await settle();
    assert.equal(calls.reachable, 0);
    land();
    await settle();
    assert.equal(calls.reload, 1);
  });

  test("a settle that fails or throws at once is one that ended", async () => {
    const throws = (): Promise<unknown> => {
      throw new Error("broken");
    };
    for (const failing of [() => Promise.reject(new Error("refused")), throws]) {
      const { press, calls } = pressing({ settle: failing });
      void press.press();
      await settle();
      assert.equal(calls.reload, 1);
    }
  });

  test("stays and says so when the index answers no 200, fails or doesn't answer in time", async () => {
    for (const reachable of [() => Promise.resolve(false), () => Promise.reject(new TypeError("offline"))]) {
      const { press, calls } = pressing({ reachable });
      void press.press();
      await settle();
      assert.equal(press.view(), "unreachable");
      assert.equal(calls.unsaved, 0, "nothing is asked of a page that stays");
      assert.equal(calls.reload, 0);
    }
    const { press, clock, calls, signals } = pressing({ reachable: never });
    void press.press();
    await settle();
    clock.advance(RELOAD_INDEX_MS - 1);
    await settle();
    assert.equal(press.view(), "busy");
    assert.equal(signals[0]!.aborted, false);
    clock.advance(1);
    await settle();
    assert.equal(press.view(), "unreachable");
    assert.equal(signals[0]!.aborted, true, "the request past its bound goes");
    assert.equal(calls.reload, 0);
  });

  test("after Can't reach Hoard, the next press tries again", async () => {
    let up = false;
    const { press, calls } = pressing({ reachable: () => Promise.resolve(up) });
    void press.press();
    await settle();
    assert.equal(press.view(), "unreachable");
    up = true;
    void press.press();
    await settle();
    assert.equal(calls.reload, 1);
  });

  test("Reload in the question stays when the index can't be reached by then", async () => {
    let up = true;
    const { press, calls } = pressing({ unsaved: () => true, reachable: () => Promise.resolve(up) });
    void press.press();
    await settle();
    up = false;
    void press.answer(true);
    await settle();
    assert.equal(press.view(), "unreachable");
    assert.equal(calls.reload, 0);
  });

  test("a press while one runs, asks or reloads does nothing, and an answer with no question does nothing", async () => {
    const { press, calls } = pressing({ settle: never, unsaved: () => true });
    void press.answer(true);
    void press.press();
    void press.press();
    await settle();
    assert.equal(calls.settle, 1);
    assert.equal(press.view(), "busy");

    const asked = pressing({ unsaved: () => true });
    void asked.press.press();
    await settle();
    void asked.press.press();
    await settle();
    assert.equal(asked.calls.settle, 1);
    assert.equal(asked.press.view(), "asking");

    const reloading = pressing();
    void reloading.press.press();
    await settle();
    void reloading.press.press();
    await settle();
    assert.equal(reloading.calls.reload, 1);
  });

  test("a check that throws counts as unsaved, so the person is asked", async () => {
    const { press, calls } = pressing({
      unsaved: () => {
        throw new Error("broken");
      },
    });
    void press.press();
    await settle();
    assert.equal(press.view(), "asking");
    assert.equal(calls.reload, 0);
  });
});

describe("the parts of the page counted for Reload", () => {
  test("any source holding something counts, and one whose check throws counts too", () => {
    const stops = [addUnsaved({ unsaved: () => false })];
    try {
      assert.equal(sourcesUnsaved(), false);
      const holding = addUnsaved({ unsaved: () => true });
      assert.equal(sourcesUnsaved(), true);
      holding();
      assert.equal(sourcesUnsaved(), false);
      stops.push(
        addUnsaved({
          unsaved: () => {
            throw new Error("broken");
          },
        }),
      );
      assert.equal(sourcesUnsaved(), true);
    } finally {
      for (const stop of stops) stop();
    }
  });

  test("settling sends each source's saves and answers once each did, failed or threw", async () => {
    const sent: string[] = [];
    const stops = [
      addUnsaved({ unsaved: () => false, settle: () => (sent.push("store"), Promise.resolve(true)) }),
      addUnsaved({ unsaved: () => false, settle: () => (sent.push("refused"), Promise.reject(new Error("refused"))) }),
      addUnsaved({
        unsaved: () => false,
        settle: () => {
          sent.push("broken");
          throw new Error("broken");
        },
      }),
      addUnsaved({ unsaved: () => false }),
    ];
    try {
      await settleSources();
      assert.deepEqual(sent.sort(), ["broken", "refused", "store"]);
    } finally {
      for (const stop of stops) stop();
    }
  });
});

/** A field as the check reads it: a value, a kind, a radio group's name, and whether it is on the page. */
type Field = { value: string; kind: "text" | "select" | "checkbox" | "radio" | "saves"; group?: string; shown: boolean };

function fieldsOf(all: Field[]) {
  const reader: FieldReader<Field> = {
    value: (f) => (f.kind === "saves" ? null : f.value),
    guess: (f) => (f.kind === "select" ? null : f.kind === "checkbox" ? String(f.value !== "true") : f.kind === "radio" ? "false" : ""),
    group: (f) => (f.group === undefined ? [f] : all.filter((other) => other.group === f.group)),
    shown: (f) => f.shown,
  };
  return new FieldChanges(reader);
}

describe("a field the person changed", () => {
  test("counts until it is back at its value from before, measured from its focus", () => {
    const name: Field = { value: "Mira", kind: "text", shown: true };
    const fields = fieldsOf([name]);
    fields.touching(name);
    name.value = "Mira Vell";
    fields.changed(name);
    assert.equal(fields.any(), true);
    name.value = "";
    fields.changed(name);
    assert.equal(fields.any(), true, "a field that started with text and was emptied counts");
    name.value = "Mira";
    fields.changed(name);
    assert.equal(fields.any(), false);
  });

  test("goes with its field: one that left the page counts no more", () => {
    const name: Field = { value: "", kind: "text", shown: true };
    const fields = fieldsOf([name]);
    fields.touching(name);
    name.value = "Mira Vell";
    fields.changed(name);
    name.shown = false;
    assert.equal(fields.any(), false);
  });

  test("a field the code set after an earlier focus measures from the value at the next", () => {
    const name: Field = { value: "", kind: "text", shown: true };
    const fields = fieldsOf([name]);
    fields.touching(name);
    name.value = "Read meanwhile";
    fields.touching(name);
    name.value = "Read meanwhile, then typed";
    fields.changed(name);
    name.value = "Read meanwhile";
    assert.equal(fields.any(), false);
  });

  test("the code emptying a field after it was sent leaves nothing counted", () => {
    const address: Field = { value: "", kind: "text", shown: true };
    const fields = fieldsOf([address]);
    fields.touching(address);
    address.value = "mira@example.com";
    fields.changed(address);
    assert.equal(fields.any(), true);
    address.value = "";
    assert.equal(fields.any(), false);
  });

  test("a field that saves itself is never counted", () => {
    const title: Field = { value: "The Hidden Vault", kind: "saves", shown: true };
    const fields = fieldsOf([title]);
    fields.touching(title);
    title.value = "The Open Vault";
    fields.changed(title);
    assert.equal(fields.any(), false);
  });

  test("a change no focus came before measures from an untouched field of its kind, and a select from nothing", () => {
    const text: Field = { value: "Typed", kind: "text", shown: true };
    const empty: Field = { value: "", kind: "text", shown: true };
    const box: Field = { value: "true", kind: "checkbox", shown: true };
    const choice: Field = { value: "dead", kind: "select", shown: true };
    const fields = fieldsOf([text, empty, box, choice]);
    fields.changed(empty);
    assert.equal(fields.any(), false, "an empty field measured from empty");
    fields.changed(box);
    assert.equal(fields.any(), true, "a ticked box was unticked before");
    box.value = "false";
    assert.equal(fields.any(), false);
    fields.changed(choice);
    assert.equal(fields.any(), true, "a select with no value read first counts while it shows");
    choice.shown = false;
    fields.changed(text);
    assert.equal(fields.any(), true);
  });

  test("a radio's group moves together, so picking one and then the first again counts nothing", () => {
    const dms: Field = { value: "true", kind: "radio", group: "audience", shown: true };
    const party: Field = { value: "false", kind: "radio", group: "audience", shown: true };
    const fields = fieldsOf([dms, party]);
    fields.touching(party);
    dms.value = "false";
    party.value = "true";
    fields.changed(party);
    assert.equal(fields.any(), true);
    fields.touching(dms);
    dms.value = "true";
    party.value = "false";
    fields.changed(dms);
    assert.equal(fields.any(), false);
  });
});
