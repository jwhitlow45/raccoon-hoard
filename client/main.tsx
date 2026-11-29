import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { captureLinkFragment } from "./lib/linkFragment.ts";
import "./globals.css";

// A link's secret leaves the address bar before the app renders
// (docs/design/m1-accounts.md, section 4.1). A link opened into a page that
// is already showing changes only the hash, so the same check runs on
// hashchange.
const capture = () => captureLinkFragment(location, (url) => history.replaceState(history.state, "", url));
capture();
window.addEventListener("hashchange", capture);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
