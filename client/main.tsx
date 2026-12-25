import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { copyStored, dragStored } from "./components/bodyElements.ts";
import { pressEnterOnce } from "./lib/heldKey.ts";
import { captureLinkFragment } from "./lib/linkFragment.ts";
import { pageScreen, startLook } from "./lib/look.ts";
import { lookHeard } from "./lib/lookSave.ts";
import { leftForProvider, openTrip, takeReturn } from "./lib/ssoTrip.ts";
import { guardTyped, watchFields } from "./live/tabReload.ts";
import "./globals.css";

// A link's secret leaves the address bar before the app renders
// (docs/design/m1-accounts.md, section 4.1). A link opened into a page that
// is already showing changes only the hash, so the same check runs on
// hashchange.
const replace = (url: string) => history.replaceState(history.state, "", url);
const capture = () => captureLinkFragment(location, replace);
capture();
window.addEventListener("hashchange", capture);

pressEnterOnce();

// So does what the sign-in provider sent back (docs/design/sso.md, section 3), pasted into an open page too. A page the
// browser shows again as it was, on Back from the provider, still waits to leave, or asks a question whose answer would
// expire, so it loads afresh.
openTrip(location, replace);
window.addEventListener("hashchange", () => void takeReturn(location, replace));
window.addEventListener("pageshow", (event) => {
  if (event.persisted && leftForProvider()) location.reload();
});

// A copy or a drag that holds a name drawn live in place of its stored text carries the stored text, wherever its
// selection starts (docs/design/m4-audiences.md, section 5.11, B3-FABLE-18).
document.addEventListener("copy", (event) => copyStored(event, document));
document.addEventListener("dragstart", (event) => dragStored(event, document));

// Before the first render, so nothing draws at one size and then at another (docs/design/m6-players.md, section 5.12).
const root = document.getElementById("root")!;
startLook(pageScreen(root));
window.addEventListener("storage", lookHeard);

// **Reload** in the live banner asks first while a field the person changed still differs from its value before, so
// the fields are watched from before anything is typed (client/live/reload.ts).
watchFields(document);
guardTyped(window);

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
