import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * CREDITS.md in the build, beside the code it credits. The icons' ISC
 * license asks for its notice in every copy, as the fonts' OFL does, and
 * dist/ is the copy the image ships and the server serves.
 */
function credits(): Plugin {
  return {
    name: "hoard-credits",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "CREDITS.md", source: readFileSync(new URL("./CREDITS.md", import.meta.url), "utf8") });
    },
  };
}

/**
 * The SPA lives in client/, but public/ and the build output sit at the repo
 * root, where the server and the Dockerfile expect them. Vite resolves both
 * relative to `root`, so they are spelled out here or the fonts would
 * silently never reach dist/.
 *
 * In development the API runs in its own Node process (scripts/dev.ts), and
 * these proxies make the browser see one origin, the same shape as
 * production. That matters because the CSRF check compares Origin exactly.
 *
 * The proxies follow PORT, the variable the server listens on, since
 * scripts/dev.ts hands the server and Vite the same environment. The ports
 * differ from RaccoonVTT's (3000 and 5173), so both apps can run in
 * development on one machine.
 */
const api = `127.0.0.1:${process.env.PORT ?? 3010}`;

export default defineConfig({
  root: "client",
  publicDir: "../public",
  plugins: [react(), credits()],
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    sourcemap: true,
    // The app, and the widget page that Turnstile moves to if Cloudflare's
    // script fails under the app's Trusted Types (client/turnstileFrame.ts).
    rolldownOptions: {
      input: {
        index: fileURLToPath(new URL("./client/index.html", import.meta.url)),
        turnstile: fileURLToPath(new URL("./client/turnstile.html", import.meta.url)),
      },
    },
    // The licenses of every package bundled into the client, such as
    // React's MIT notice, which minifying drops from the code itself.
    license: { fileName: "LICENSES.md" },
  },
  server: {
    port: 5180,
    strictPort: true,
    proxy: {
      // ws: the live socket's upgrade goes through too, under /api, so the page keeps one origin (docs/design/m5-coediting.md, section 5.1).
      "/api": { target: `http://${api}`, ws: true },
      "/healthz": `http://${api}`,
    },
  },
});
