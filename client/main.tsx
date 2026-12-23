import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { copyStored, dragStored } from "./components/bodyElements.ts";
import { pressEnterOnce } from "./lib/heldKey.ts";
import { captureLinkFragment } from "./lib/linkFragment.ts";
import "./globals.css";

// A link's secret leaves the address bar before the app renders
// (docs/design/m1-accounts.md, section 4.1). A link opened into a page that
// is already showing changes only the hash, so the same check runs on
// hashchange.
const capture = () => captureLinkFragment(location, (url) => history.replaceState(history.state, "", url));
capture();
window.addEventListener("hashchange", capture);

pressEnterOnce();

// A copy or a drag that holds a name drawn live in place of its stored text carries the stored text, wherever its
// selection starts (docs/design/m4-audiences.md, section 5.11, B3-FABLE-18).
document.addEventListener("copy", (event) => copyStored(event, document));
document.addEventListener("dragstart", (event) => dragStored(event, document));

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
