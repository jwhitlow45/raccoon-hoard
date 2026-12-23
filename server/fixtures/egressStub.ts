import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * The internet as the app's ways out reach it, for the fetch's tests and
 * the browser tests (docs/design/m4b-images.md, section 12, Fetch by
 * address): two CONNECT proxies standing in for squid's ports, and one
 * TLS server behind them that answers both the lookups by DNS over HTTPS
 * and the pictures.
 *
 * - The strict proxy tunnels port 443 of the names in `strictHosts`, at
 *   first `cloudflare-dns.com` alone, as squid's strict port does while
 *   fetch by address is on, and answers 403 to anything else.
 * - The public proxy tunnels a CONNECT to an IPv4 literal on 443, as
 *   squid's public port does, to the same TLS server whatever the address,
 *   and answers 403 to a name, so a test sees which address the app
 *   checked and asked for. Addresses in `refused` answer 403 too.
 * - The TLS server's one certificate names `cloudflare-dns.com`,
 *   `*.example.com` and `*.example.net`, so a name outside them, such as
 *   one under `example.org`, fails the app's check of the certificate.
 *   The tests trust it through the app's `tls` option, and a server in a
 *   browser test through `NODE_EXTRA_CA_CERTS`.
 *
 * Never used outside tests, and left out of the image with the rest of
 * server/fixtures.
 */

/** How the stub answers a lookup of a name: its `A` records, or the whole answer as a test writes it. */
export type DnsAnswer = string[] | ((res: ServerResponse) => void);

/** How the stub answers a request for a picture. */
export type PictureAnswer = (req: IncomingMessage, res: ServerResponse) => void;

export type EgressStub = {
  /** The proxies' addresses, as EGRESS_STRICT_PROXY and EGRESS_PUBLIC_PROXY take them. */
  strictProxy: string;
  publicProxy: string;
  /** The certificate the TLS server shows, which the tests trust, as PEM and as a file. */
  ca: string;
  caPath: string;
  /** The TLS server's own port, for a relay that reaches it from a container. */
  tlsPort: number;
  /** The answers to lookups, by name. A name with none answers no record. */
  dns: Map<string, DnsAnswer>;
  /** The answers to requests for pictures, by `host` and path, as `pictures.example.com/a.png`. Any other answers 404. */
  pictures: Map<string, PictureAnswer>;
  /** The names the strict proxy tunnels to. A test adds a sign-in provider's. */
  strictHosts: Set<string>;
  /** Addresses the public proxy refuses, as squid's reserved lists would. */
  refused: Set<string>;
  /** Each tunnel the proxies made or refused, as `strict` or `public` with the CONNECT's target and the answer's status. */
  tunnels: Array<{ port: "strict" | "public"; target: string; status: number }>;
  /** Each lookup asked, with its `type` and `accept`. */
  lookups: Array<{ name: string; type: string | null; accept: string | undefined }>;
  /** Each request for a picture, with its host, path and headers. */
  requests: Array<{ host: string; path: string; headers: IncomingMessage["headers"] }>;
  /** The TLS server name of each connection the TLS server took, in order. */
  servernames: string[];
  /** Answers a picture at `https://host/path` with `bytes` and `type`, as a host would. */
  picture(host: string, path: string, bytes: Buffer, type?: string): string;
  close(): Promise<void>;
};

/** The names the stub's certificate covers. */
const NAMES = ["cloudflare-dns.com", "*.example.com", "*.example.net"];

/** A self-signed certificate for the stub's names, from the openssl command, in a folder of its own. */
function certificate(): { key: string; cert: string; certPath: string; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "hoard-egress-stub-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "2", "-subj", "/CN=hoard egress stub", "-addext", `subjectAltName=${NAMES.map((n) => `DNS:${n}`).join(",")}`],
    { stdio: "ignore" },
  );
  return { key: readFileSync(keyPath, "utf8"), cert: readFileSync(certPath, "utf8"), certPath, dir };
}

const DOTTED = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** `host` is where the TLS server listens: this machine's loopback, or where a container reaches it on Linux. */
export async function startEgressStub(opts: { host?: string } = {}): Promise<EgressStub> {
  const made = certificate();
  const dns = new Map<string, DnsAnswer>();
  const pictures = new Map<string, PictureAnswer>();
  const strictHosts = new Set(["cloudflare-dns.com"]);
  const refused = new Set<string>();
  const tunnels: EgressStub["tunnels"] = [];
  const lookups: EgressStub["lookups"] = [];
  const requests: EgressStub["requests"] = [];
  const servernames: string[] = [];
  const sockets = new Set<net.Socket>();

  const server = https.createServer({ key: made.key, cert: made.cert }, (req, res) => {
    const host = (req.headers.host ?? "").replace(/:443$/, "");
    const url = new URL(req.url ?? "/", `https://${host}`);
    if (host === "cloudflare-dns.com" && url.pathname === "/dns-query") {
      const name = url.searchParams.get("name") ?? "";
      lookups.push({ name, type: url.searchParams.get("type"), accept: req.headers.accept });
      const answer = dns.get(name) ?? [];
      if (typeof answer === "function") return answer(res);
      res.writeHead(200, { "content-type": "application/dns-json" });
      res.end(JSON.stringify({ Status: 0, TC: false, RD: true, RA: true, Question: [{ name, type: 1 }], Answer: answer.map((data) => ({ name, type: 1, TTL: 60, data })) }));
      return;
    }
    requests.push({ host, path: url.pathname, headers: req.headers });
    const answer = pictures.get(`${host}${url.pathname}`);
    if (answer === undefined) {
      res.writeHead(404).end();
      return;
    }
    answer(req, res);
  });
  server.on("secureConnection", (socket) => servernames.push((socket as unknown as { servername?: string }).servername ?? ""));
  server.on("connection", (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const tlsHost = opts.host ?? "127.0.0.1";
  await new Promise<void>((resolve) => server.listen(0, tlsHost, resolve));
  const tlsPort = (server.address() as net.AddressInfo).port;

  /** A CONNECT proxy whose `allow` decides each target, piping an allowed one to the TLS server. */
  async function proxy(port: "strict" | "public", allow: (target: string) => boolean): Promise<net.Server> {
    const listener = net.createServer((client) => {
      sockets.add(client);
      client.on("close", () => sockets.delete(client));
      client.on("error", () => undefined);
      let head = "";
      const onData = (chunk: Buffer) => {
        head += chunk.toString("latin1");
        const end = head.indexOf("\r\n\r\n");
        if (end === -1) {
          if (head.length > 16 * 1024) client.destroy();
          return;
        }
        client.off("data", onData);
        const [method, target] = head.slice(0, head.indexOf("\r\n")).split(" ");
        const ok = method === "CONNECT" && target !== undefined && allow(target);
        tunnels.push({ port, target: target ?? "", status: ok ? 200 : 403 });
        if (!ok) {
          client.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
          return;
        }
        const upstream = net.connect(tlsPort, tlsHost, () => {
          client.write("HTTP/1.1 200 Connection established\r\n\r\n");
          const rest = Buffer.from(head.slice(end + 4), "latin1");
          if (rest.length > 0) upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        sockets.add(upstream);
        upstream.on("close", () => {
          sockets.delete(upstream);
          client.destroy();
        });
        upstream.on("error", () => client.destroy());
        client.on("close", () => upstream.destroy());
      };
      client.on("data", onData);
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    return listener;
  }

  const strict = await proxy("strict", (target) => target.endsWith(":443") && strictHosts.has(target.slice(0, -4)));
  const pub = await proxy("public", (target) => {
    const [address, port] = target.split(":");
    return port === "443" && address !== undefined && DOTTED.test(address) && !refused.has(address);
  });
  const portOf = (s: net.Server) => (s.address() as net.AddressInfo).port;

  return {
    strictProxy: `http://127.0.0.1:${portOf(strict)}`,
    publicProxy: `http://127.0.0.1:${portOf(pub)}`,
    ca: made.cert,
    caPath: made.certPath,
    tlsPort,
    dns,
    pictures,
    strictHosts,
    refused,
    tunnels,
    lookups,
    requests,
    servernames,
    picture(host, pathname, bytes, type = "image/png") {
      pictures.set(`${host}${pathname}`, (_req, res) => {
        res.writeHead(200, { "content-type": type, "content-length": String(bytes.length) });
        res.end(bytes);
      });
      return `https://${host}${pathname}`;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await Promise.all([strict, pub, server].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
      rmSync(made.dir, { recursive: true, force: true });
    },
  };
}
