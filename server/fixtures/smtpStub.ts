import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";

/**
 * A small SMTP server for the mail tests: TLS from the start (port 465's
 * way) or STARTTLS (587's), AUTH PLAIN, and whatever it is told to refuse.
 * It keeps every message, login and TLS server name it saw, so a test can
 * check what nodemailer sent and how. Never used outside tests, and left
 * out of the image with the rest of server/fixtures.
 */

export type Certificate = { key: string; cert: string; certPath: string; drop(): void };

/** A self-signed certificate for `name`, from the openssl command, in a folder of its own. */
export function makeCertificate(name: string): Certificate {
  const dir = mkdtempSync(path.join(tmpdir(), "hoard-smtp-cert-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "2", "-subj", `/CN=${name}`, "-addext", `subjectAltName=DNS:${name}`],
    { stdio: "ignore" },
  );
  return { key: readFileSync(keyPath, "utf8"), cert: readFileSync(certPath, "utf8"), certPath, drop: () => rmSync(dir, { recursive: true, force: true }) };
}

export type StubMessage = { from: string; to: string[]; data: string };

export type SmtpStub = {
  port: number;
  /** Every message taken, in order. */
  messages: StubMessage[];
  /** Every login tried, as user and password. */
  logins: Array<{ user: string; pass: string }>;
  /** The name each TLS client asked for (SNI). */
  servernames: string[];
  /** Whether any command arrived before TLS was up. */
  plaintextCommands: string[];
  close(): Promise<void>;
};

export type StubOptions = {
  certificate: Pick<Certificate, "key" | "cert">;
  /**
   * `implicit` is TLS from the first byte, as on 465. `starttls` greets in
   * the clear and upgrades, as on 587. `none` never offers TLS, as a relay
   * stripped of STARTTLS by someone in the path would look.
   */
  tlsMode: "implicit" | "starttls" | "none";
  /** The address to listen on. */
  host?: string;
  /** Answer AUTH with 535. */
  refuseLogin?: boolean;
  /** Answer RCPT with 550, quoting the address, as some relays do. */
  refuseRecipient?: boolean;
  /** Take a message but never answer the end of its DATA, as a stuck relay would. */
  hangOnData?: boolean;
};

export async function startSmtpStub(opts: StubOptions): Promise<SmtpStub> {
  const stub: Omit<SmtpStub, "port" | "close"> = { messages: [], logins: [], servernames: [], plaintextCommands: [] };
  const context = tls.createSecureContext({ key: opts.certificate.key, cert: opts.certificate.cert });
  const sni = (name: string, cb: (err: Error | null, ctx?: tls.SecureContext) => void) => {
    stub.servernames.push(name);
    cb(null, context);
  };
  const sockets = new Set<net.Socket>();

  const serve = (socket: net.Socket, secure: boolean): void => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffer = "";
    let inData = false;
    let from = "";
    let to: string[] = [];
    let isSecure = secure;
    const say = (line: string) => socket.write(`${line}\r\n`);
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) return;
          const data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          stub.messages.push({ from, to, data });
          if (!opts.hangOnData) say("250 2.0.0 OK queued");
          continue;
        }
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (!isSecure) stub.plaintextCommands.push(line.split(" ")[0] ?? "");
        const verb = (line.split(" ")[0] ?? "").toUpperCase();
        if (verb === "EHLO" || verb === "HELO") {
          const extensions = isSecure ? ["AUTH PLAIN"] : opts.tlsMode === "starttls" ? ["STARTTLS"] : ["AUTH PLAIN"];
          for (const ext of extensions) say(`250-${ext}`);
          say("250 stub.hoard.test");
        } else if (verb === "STARTTLS" && !isSecure && opts.tlsMode === "starttls") {
          say("220 2.0.0 ready for TLS");
          socket.removeListener("data", onData);
          const secured = new tls.TLSSocket(socket, { isServer: true, secureContext: context, SNICallback: sni });
          secured.on("error", () => undefined);
          isSecure = true;
          buffer = "";
          secured.on("data", onData);
          socket = secured;
        } else if (verb === "AUTH") {
          const [, , initial = ""] = line.split(" ");
          const [, user = "", pass = ""] = Buffer.from(initial, "base64").toString("utf8").split("\0");
          stub.logins.push({ user, pass });
          say(opts.refuseLogin ? "535 5.7.8 Authentication credentials invalid" : "235 2.7.0 Authentication successful");
        } else if (verb === "MAIL") {
          from = /<([^>]*)>/.exec(line)?.[1] ?? "";
          to = [];
          say("250 2.1.0 OK");
        } else if (verb === "RCPT") {
          const address = /<([^>]*)>/.exec(line)?.[1] ?? "";
          if (opts.refuseRecipient) say(`550 5.1.1 <${address}>: Recipient address rejected`);
          else {
            to.push(address);
            say("250 2.1.5 OK");
          }
        } else if (verb === "DATA") {
          inData = true;
          say("354 end with <CRLF>.<CRLF>");
        } else if (verb === "RSET") {
          say("250 2.0.0 OK");
        } else if (verb === "QUIT") {
          say("221 2.0.0 bye");
          socket.end();
        } else {
          say("502 5.5.2 not implemented");
        }
      }
    };
    socket.on("data", onData);
    say("220 stub.hoard.test ESMTP");
  };

  const server =
    opts.tlsMode === "implicit"
      ? tls.createServer({ key: opts.certificate.key, cert: opts.certificate.cert, SNICallback: sni }, (socket) => serve(socket, true))
      : net.createServer((socket) => serve(socket, false));
  await new Promise<void>((resolve) => server.listen(0, opts.host ?? "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    ...stub,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/**
 * An HTTP CONNECT proxy for the tests that need no squid: it records each
 * CONNECT line and tunnels it to `target`, whatever name it asked for, so
 * a name that resolves nowhere still reaches the stub.
 */
export type ConnectProxy = { url: string; connects: string[]; close(): Promise<void> };

export async function startConnectProxy(target: { host: string; port: number }, opts: { refuse?: boolean } = {}): Promise<ConnectProxy> {
  const connects: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => undefined);
    let head = "";
    const onData = (chunk: Buffer) => {
      head += chunk.toString("latin1");
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      client.removeListener("data", onData);
      connects.push(head.split("\r\n")[0] ?? "");
      if (opts.refuse) {
        client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const upstream = net.connect(target.port, target.host, () => {
        client.write("HTTP/1.1 200 Connection established\r\n\r\n");
        const rest = Buffer.from(head.slice(end + 4), "latin1");
        if (rest.length > 0) upstream.write(rest);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      sockets.add(upstream);
      upstream.on("close", () => sockets.delete(upstream));
      upstream.on("error", () => client.destroy());
    };
    client.on("data", onData);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    connects,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
