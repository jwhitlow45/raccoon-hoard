import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { startConnectProxy } from "../server/fixtures/smtpStub.ts";

/**
 * Stand-ins for the services the strict egress port reaches, for the
 * browser tests: Cloudflare's siteverify, served over HTTPS on this
 * machine. The server reaches them through a CONNECT proxy, as it reaches
 * the real ones through squid, and trusts their certificate through
 * NODE_EXTRA_CA_CERTS, which `serverEnv` sets. Never used outside tests.
 *
 * Siteverify passes a token that starts with `solved`, refuses one with
 * `refused`, and answers 502 to one with `down`.
 */
export type Services = {
  /** The settings that send the server's strict calls here. */
  serverEnv: Record<string, string>;
  /** Each siteverify call: the token and the visitor's address. */
  siteverify: Array<{ token: string | null; ip: string | null }>;
  close(): Promise<void>;
};

/** A certificate for the services' names, from the openssl command, as the mail tests make theirs. */
function certificate(dir: string): { key: string; cert: string; certPath: string } {
  mkdirSync(dir, { recursive: true });
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "2", "-subj", "/CN=challenges.cloudflare.com", "-addext", "subjectAltName=DNS:challenges.cloudflare.com"],
    { stdio: "ignore" },
  );
  return { key: readFileSync(keyPath, "utf8"), cert: readFileSync(certPath, "utf8"), certPath };
}

export async function startServices(dir: string): Promise<Services> {
  const tls = certificate(dir);
  const siteverify: Services["siteverify"] = [];
  const stub = https.createServer(tls, (req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      const host = req.headers.host ?? "";
      if (host.startsWith("challenges.cloudflare.com") && req.method === "POST" && req.url === "/turnstile/v0/siteverify") {
        const form = new URLSearchParams(body);
        const token = form.get("response");
        siteverify.push({ token, ip: form.get("remoteip") });
        if (token?.startsWith("down")) return void res.writeHead(502).end();
        return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ success: token?.startsWith("solved") === true, hostname: "localhost" }));
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const proxy = await startConnectProxy({ host: "127.0.0.1", port: (stub.address() as AddressInfo).port });
  return {
    serverEnv: { EGRESS_STRICT_PROXY: proxy.url, NODE_EXTRA_CA_CERTS: tls.certPath },
    siteverify,
    async close() {
      await proxy.close();
      await new Promise<void>((resolve) => stub.close(() => resolve()));
    },
  };
}
