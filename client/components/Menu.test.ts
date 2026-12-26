import assert from "node:assert/strict";
import { test } from "node:test";
import { isValidElement, type ReactElement, type ReactNode, type SelectHTMLAttributes } from "react";
import { loadTsx } from "./componentTesting.ts";

const { MenuPick } = await loadTsx<typeof import("./Menu.tsx")>(new URL("./Menu.tsx", import.meta.url));

type Select = ReactElement<SelectHTMLAttributes<HTMLSelectElement>>;

/** The select in what a component drew. */
function selectIn(node: ReactNode): Select | undefined {
  if (Array.isArray(node)) return node.map(selectIn).find((found) => found !== undefined);
  if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
  return node.type === "select" ? (node as Select) : selectIn(node.props.children);
}

test("a list that waits for an answer takes no key of its own, and leaves the browser its shortcuts (LIST-SWALLOWS-SHORTCUTS)", () => {
  const list = selectIn(MenuPick({ sign: "shapes", id: "type", label: "Change type", options: null, waits: true, onChange: () => assert.fail("a choice") }))!;
  const [ctrlKey, metaKey, altKey] = [true, true, true];
  const taken = (press: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }) => {
    let prevented = false;
    list.props.onKeyDown!({ ctrlKey: false, metaKey: false, altKey: false, ...press, preventDefault: () => (prevented = true) } as never);
    return prevented;
  };
  const opens = ["ArrowDown", "ArrowUp", " ", "F4"].flatMap((key) => [{ key }, { key, altKey }, { key, ctrlKey }, { key, metaKey }]);
  const own = [...opens, { key: "Enter" }, { key: "Home" }, { key: "l" }];
  const others = [{ key: "Tab" }, { key: "Escape" }, { key: "r", metaKey }, { key: "r", ctrlKey }, { key: "l", ctrlKey }, { key: "F5" }, { key: "F12" }, { key: "ArrowLeft", altKey }, { key: "ArrowRight", altKey }, { key: "d", altKey }, { key: "Home", altKey }];
  assert.deepEqual(own.filter((press) => !taken(press)), [], "the list's own");
  assert.deepEqual(others.filter(taken), [], "the browser's");
  list.props.onChange!({} as never);
});
