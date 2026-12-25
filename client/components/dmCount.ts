import { createContext, useContext } from "react";

/**
 * How many DMs the campaign shown has, which words the label of whatever
 * only they read (`onlyDmsLabel()`). Such a label stands deep in a page: on
 * a secret in the text, over a value, on the menu's row that makes a page.
 */
export const DmCount = createContext(1);

export const useDmCount = (): number => useContext(DmCount);
