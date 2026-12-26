import assert from "node:assert/strict";
import { test } from "node:test";
import { drawElement } from "./drawnElement.ts";
import { drawn, kinds } from "./kinds.ts";
import { color } from "./theme.ts";

test("an element that React doesn't draw has its kind's marks and look, each length in px and the weight as it is", () => {
  const marks: Record<string, string> = {};
  const look: Record<string, string> = {};
  drawElement({ setAttribute: (name: string, value: string) => void (marks[name] = value), style: { setProperty: (name: string, value: string) => void (look[name] = value) } } as unknown as HTMLElement, drawn(kinds.leave, "rest", { WebkitAppearance: "none", opacity: undefined }));
  assert.deepEqual(marks, { "data-kind": "leave", "data-at-rest": "" });
  assert.deepEqual([look["min-height"], look["padding-inline"], look["border-color"], look.color, look["font-weight"]], ["44px", "11px", "transparent", color.text, "600"]);
  assert.equal(look["--kind-hover-fill"], color.surfaceRaised);
  assert.equal(look["-webkit-appearance"], "none");
  assert.ok(!("opacity" in look), "what isn't set is left alone");
});
