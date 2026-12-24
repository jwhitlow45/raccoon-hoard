import assert from "node:assert/strict";
import { test } from "node:test";
import { editsRead, later, mergeProps, newEdit, withoutEdits, withoutOlder, type Edit } from "./typedEdits.ts";

const at = (id: string, at: number): Edit => ({ id, at });

test("an edit made here is later than every one this tab made or read, though the device's clock was set back since", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 9_000_000 });
  const first = newEdit();
  t.mock.timers.setTime(1_000);
  const second = newEdit();
  assert.ok(later(second, first));
  const read = at("another tab's", 20_000_000);
  editsRead({ title: read });
  assert.ok(later(newEdit(), read));
  assert.notEqual(first.id, second.id);
});

test("of two edits the later typed stands, a value with no edit is older than any, and one time has one order for every tab", () => {
  assert.ok(later(at("a", 2), at("b", 1)) && !later(at("b", 1), at("a", 2)));
  assert.ok(later(at("a", 1), undefined) && !later(undefined, at("a", 1)) && !later(undefined, undefined));
  assert.ok(later(at("b", 1), at("a", 1)) !== later(at("a", 1), at("b", 1)));
});

test("the later title takes its own base and what its screen showed along, and an older one leaves neither behind", () => {
  const older = { title: "Birch", sawAlias: true, base: { title: ["Oak"] }, typed: { title: at("a", 1) } };
  const newer = { title: "Ash", fields: { class: "Ranger" }, typed: { title: at("b", 2), class: at("c", 1) } };
  assert.deepEqual(mergeProps(older, newer), newer);
  assert.deepEqual(mergeProps(newer, older), newer);
  assert.deepEqual(withoutOlder({ props: older }, { title: at("b", 2) }), { props: null });
  const drafts = { fields: { title: "Birch", class: "Ranger" }, sawAlias: true, base: { title: ["Oak"] }, typed: { title: at("a", 1), class: at("c", 3) } };
  assert.deepEqual(withoutOlder({ props: null, drafts }, { title: at("b", 2), class: at("d", 2) }), { props: null, drafts: { fields: { class: "Ranger" }, typed: { class: at("c", 3) } } });
});

test("an answer settles its own edit, never another of the same words, nor one with no edit", () => {
  const held = { props: { title: "Birch", typed: { title: at("b", 2) } }, drafts: { fields: { title: "Birch" } } };
  assert.equal(withoutEdits(held, { title: at("a", 1) }), held);
  assert.deepEqual(withoutEdits(held, { title: at("b", 2) }), { props: null, drafts: held.drafts });
});
