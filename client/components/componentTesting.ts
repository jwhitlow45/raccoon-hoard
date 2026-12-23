import { fileURLToPath } from "node:url";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { runnerImport } from "vite";

/**
 * A component's file, for a unit test. Node strips types and does not
 * transform JSX, so vite loads the file as it builds the app, and React
 * stays the one Node loads for the test.
 *
 *     const { Add } = await loadTsx<typeof import("./Add.tsx")>(new URL("./Add.tsx", import.meta.url));
 */
export async function loadTsx<Module>(file: URL): Promise<Module> {
  const { module } = await runnerImport<Module>(fileURLToPath(file), { configFile: false, root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "error" });
  return module;
}

/** The HTML a component draws first, before any effect runs. */
export function html<Props extends object>(component: ComponentType<Props>, props: Omit<Props, "children"> & { children?: ReactNode }): string {
  return renderToStaticMarkup(createElement(component, props as Props));
}

/** One element of some HTML: its attributes, its inline style by property, and the text it holds. */
export type DrawnTag = { attributes: Record<string, string>; style: Record<string, string>; words: string };

/** Every element of `tag` in some HTML, in order, none of which holds another of its tag. */
export function tags(markup: string, tag: string): DrawnTag[] {
  return [...markup.matchAll(new RegExp(`<${tag}\\b([^>]*)>(.*?)</${tag}>`, "gs"))].map((found) => {
    const attributes = Object.fromEntries([...found[1]!.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, name, value]) => [name!, value ?? ""]));
    const style = Object.fromEntries((attributes.style ?? "").split(";").filter(Boolean).map((rule) => [rule.slice(0, rule.indexOf(":")), rule.slice(rule.indexOf(":") + 1)]));
    return { attributes, style, words: found[2]!.replace(/<[^>]*>/g, "").trim() };
  });
}
