import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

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
  plugins: [react()],
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    sourcemap: true,
  },
  server: {
    port: 5180,
    strictPort: true,
    proxy: {
      "/api": `http://${api}`,
      "/healthz": `http://${api}`,
    },
  },
});
