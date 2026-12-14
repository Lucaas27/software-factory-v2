import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { type AddressInfo, createServer as createTcpServer, connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TLSSocket, connect as tlsConnect } from "node:tls";
import { afterEach, expect, test } from "vitest";
import { authorityCertificate, ensureAuthority } from "../src/gateway/authority.ts";
import { jobPass } from "../src/gateway/pass.ts";
import { createProxy } from "../src/gateway/proxy.ts";
import { startGateway } from "../src/gateway/server.ts";
import { standInFor } from "../src/secrets/stand-in.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { ConnectionStore } from "../src/storage/connections.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { ProtectedStore } from "../src/storage/protected.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { RepositorySecretStore } from "../src/storage/repository-secrets.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const key = randomBytes(32);
const real = "cf_abcdefghij0123456789ABCDEFGHIJ012345";
const host = "api.cloudflare.com";
const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

type Seen = { url: string; headers: IncomingHttpHeaders; body: string };
type Reply = (seen: Seen, write: (status: number, headers: Record<string, string>, chunks: string[]) => void) => void;

const listen = (server: import("node:net").Server) =>
  new Promise<number>((done) => server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port)));

// `raw` has the service answer with exactly these bytes.
async function setup(options: { inBody?: boolean; reply?: Reply; realNetwork?: boolean; raw?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factory-proxy-"));
  const path = join(dir, "factory.sqlite");
  const authority = join(dir, "proxy");
  ensureAuthority(authority);

  const repositories = new RepositoryStore(path);
  const jobs = new JobStore(path, { secretKey: key });
  const claims = new ClaimStore(path, { secretKey: key });
  const secrets = new RepositorySecretStore(path, { secretKey: key });
  const connections = new ConnectionStore(path, { secretKey: key });
  const workers = new WorkerCredentialStore(path);
  const store = new ProtectedStore(path, { secretKey: key });
  const app = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  secrets.set(app.id, "CLOUDFLARE_API_TOKEN", real, { hosts: [host], inBody: options.inBody ?? false });
  const { credential } = workers.redeemEnrollment(workers.issueEnrollment({ name: "w", providers: ["claude"] }).token);
  const job = jobs.create({
    repositoryId: app.id,
    title: "J",
    description: "",
    provider: "claude",
    workerId: null,
  }).job;
  const lease = claims.claimForCredential(credential, randomUUID())!;
  const standIn = standInFor(key, lease.attemptId, "CLOUDFLARE_API_TOKEN", real);

  const seen: Seen[] = [];
  const reply: Reply = options.reply ?? ((_seen, write) => write(200, {}, ["ok"]));
  const service = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const item = { url: incoming.url!, headers: incoming.headers, body: Buffer.concat(chunks).toString() };
      seen.push(item);
      reply(item, (status, headers, parts) => {
        outgoing.writeHead(status, headers);
        const next = (at: number) =>
          at === parts.length ? outgoing.end() : outgoing.write(parts[at], () => setTimeout(() => next(at + 1), 10));
        next(0);
      });
    });
  });
  const raw = createTcpServer((socket) => socket.once("data", () => socket.end(options.raw!)));
  const servicePort = await listen(options.raw ? raw : service);
  // A service of another name: what a tunnel reaches.
  const echo = createTcpServer((socket) => socket.pipe(socket));
  const echoPort = await listen(echo);

  let now = Date.now();
  const proxy = createProxy({
    store,
    secretKey: key,
    authorityDirectory: authority,
    now: () => now,
    ...(options.realNetwork
      ? {}
      : {
          connect: () => tcpConnect(echoPort, "127.0.0.1"),
          request: ((given: object, answer: never) =>
            httpRequest({ ...given, protocol: "http:", host: "127.0.0.1", port: servicePort }, answer)) as never,
        }),
  });
  const port = await listen(proxy);

  cleanup.push(() => {
    proxy.closeAllConnections();
    proxy.close();
    service.closeAllConnections();
    service.close();
    raw.close();
    echo.close();
    for (const item of [jobs, claims, secrets, connections, store]) item.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    port,
    seen,
    standIn,
    store,
    pass: jobPass(key, lease.attemptId),
    certificate: authorityCertificate(authority)!,
    connections,
    job,
    expire: () => {
      now += 24 * 60 * 60 * 1000;
    },
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

function open(f: Setup, target: string, pass: string | null = f.pass) {
  return new Promise<{ status: number; socket: import("node:net").Socket }>((done, fail) => {
    const request = httpRequest({
      method: "CONNECT",
      host: "127.0.0.1",
      port: f.port,
      path: target,
      headers: pass ? { "proxy-authorization": `Basic ${Buffer.from(`job:${pass}`).toString("base64")}` } : {},
    });
    request.on("connect", (response, socket) => {
      cleanup.push(() => socket.destroy());
      done({ status: response.statusCode!, socket });
    });
    request.on("error", fail);
    request.end();
  });
}

async function secureSocket(f: Setup, name = host): Promise<TLSSocket> {
  const { status, socket } = await open(f, `${name}:443`);
  expect(status).toBe(200);
  const secure = tlsConnect({ socket, servername: name, ca: f.certificate });
  await new Promise((done, fail) => secure.once("secureConnect", done).once("error", fail));
  return secure;
}

function send(
  socket: TLSSocket,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {},
) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((done, fail) => {
    const request = httpRequest({
      createConnection: () => socket,
      method: options.method ?? "GET",
      path: options.path ?? "/client/v4/user?secret=in-query",
      headers: { host, connection: "keep-alive", ...options.headers },
    });
    request.on("response", (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        done({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks).toString() }),
      );
    });
    request.on("error", fail);
    request.end(options.body);
  });
}

test("the stand-in becomes the real value only for the secret's host", async () => {
  const f = await setup();

  expect((await send(await secureSocket(f), { headers: { authorization: `Bearer ${f.standIn}` } })).body).toBe("ok");
  expect(f.seen[0]!.headers.authorization).toBe(`Bearer ${real}`);
  expect(f.seen[0]!.headers["accept-encoding"]).toBe("identity");

  // Another host is tunnelled: whatever is sent arrives as it was sent.
  const { status, socket } = await open(f, "other.example.com:443");
  expect(status).toBe(200);
  const back = new Promise<string>((done) => socket.once("data", (data) => done(data.toString())));
  socket.write(`hello ${f.standIn}`);
  expect(await back).toBe(`hello ${f.standIn}`);
});

test("basic authentication is swapped too", async () => {
  const f = await setup();
  const basic = Buffer.from(`user:${f.standIn}`).toString("base64");

  await send(await secureSocket(f), { headers: { authorization: `Basic ${basic}` } });

  const sent = f.seen[0]!.headers.authorization!.slice("Basic ".length);
  expect(Buffer.from(sent, "base64").toString()).toBe(`user:${real}`);
});

test.each([
  { inBody: false, label: "left alone" },
  { inBody: true, label: "swapped" },
])("a body is $label when inBody is $inBody", async ({ inBody }) => {
  const f = await setup({ inBody });
  const body = JSON.stringify({ text: f.standIn });

  await send(await secureSocket(f), { method: "POST", body, headers: { "content-length": String(body.length) } });

  expect(f.seen[0]!.body).toBe(JSON.stringify({ text: inBody ? real : f.standIn }));
});

test("an echoed real value comes back as the stand-in, even split across chunks", async () => {
  const f = await setup({
    reply: (seen, write) =>
      write(200, { "x-echo": seen.headers.authorization! }, ["token=", real.slice(0, 5), real.slice(5), "."]),
  });

  const answer = await send(await secureSocket(f), { headers: { authorization: `Bearer ${f.standIn}` } });

  expect(answer.body).toBe(`token=${f.standIn}.`);
  expect(answer.headers["x-echo"]).toBe(`Bearer ${f.standIn}`);
});

test("an encoded answer is not passed on, as it cannot be searched", async () => {
  const f = await setup({ reply: (_seen, write) => write(200, { "content-encoding": "gzip" }, ["x"]) });

  expect((await send(await secureSocket(f))).status).toBe(502);
});

test("a part of an answer cannot be asked for", async () => {
  const f = await setup();

  await send(await secureSocket(f), { headers: { range: "bytes=0-5" } });

  expect(f.seen[0]!.headers.range).toBeUndefined();
});

test("no pass or a wrong pass is refused, and an ended attempt loses its open connection", async () => {
  const f = await setup();
  expect((await open(f, `${host}:443`, null)).status).toBe(407);
  expect((await open(f, `${host}:443`, "nobody.nothing")).status).toBe(407);

  const socket = await secureSocket(f);
  expect((await send(socket)).status).toBe(200);
  f.expire();
  expect((await send(socket, { headers: { authorization: `Bearer ${f.standIn}` } })).status).toBe(403);
  expect(f.seen).toHaveLength(1);
});

test("private and local addresses and other ports are refused", async () => {
  const f = await setup({ realNetwork: true });

  for (const target of [
    "127.0.0.1:443",
    "169.254.169.254:443",
    "[::1]:443",
    "localhost:443",
    "factory:3000",
    "example.com:80",
  ]) {
    expect((await open(f, target)).status, target).toBe(403);
  }
});

test("a request cannot name another site", async () => {
  const f = await setup();
  const socket = await secureSocket(f);

  await send(socket, { headers: { host: "evil.example.com" } });
  expect(f.seen[0]!.headers.host).toBe(host);
  expect((await send(socket, { path: "https://evil.example.com/" })).status).toBe(400);
  expect(f.seen).toHaveLength(1);
});

test("a use through basic authentication is logged under the secret that was swapped", async () => {
  const f = await setup();
  const basic = Buffer.from(`user:${f.standIn}`).toString("base64");

  await send(await secureSocket(f), { headers: { authorization: `Basic ${basic}` } });

  expect(f.connections.calls(f.job.id).map((call) => call.connection)).toEqual(["CLOUDFLARE_API_TOKEN"]);
});

test("each use is logged without values or paths, apart from the job's connection calls", async () => {
  const f = await setup();
  const socket = await secureSocket(f);

  await send(socket);
  await send(socket, { headers: { authorization: `Bearer ${f.standIn}` } });

  expect(f.connections.calls(f.job.id).map(({ connection, tool, status }) => ({ connection, tool, status }))).toEqual([
    { connection: "CLOUDFLARE_API_TOKEN", tool: `GET ${host}`, status: "ok" },
  ]);
  expect(f.connections.callsMade(f.job.id, 1)).toBe(0);
});

test("the gateway serves the proxy beside the connections, and closes both", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-both-"));
  const free = async () => {
    const probe = createTcpServer();
    const port = await listen(probe);
    await new Promise((done) => probe.close(done));
    return port;
  };
  const [port, proxyPort] = [await free(), await free()];
  const gateway = startGateway({
    databasePath: join(dir, "factory.sqlite"),
    secretKey: key,
    host: "127.0.0.1",
    port,
    proxyPort,
    authorityDirectory: join(dir, "proxy"),
  });
  await new Promise((done) => gateway.once("listening", done));
  const status = () =>
    new Promise<number>((done, fail) => {
      httpRequest({ host: "127.0.0.1", port: proxyPort, path: "http://example.com/", agent: false }, (response) => {
        response.resume();
        done(response.statusCode!);
      })
        .on("error", fail)
        .end();
    });
  await expect.poll(() => status().catch(() => 0)).toBe(403);

  await new Promise((done) => {
    gateway.close(done);
    gateway.closeAllConnections();
  });
  await expect(status()).rejects.toThrow();
  rmSync(dir, { recursive: true, force: true });
});

test("an answer that cannot be passed on fails that call only", async () => {
  const f = await setup({ raw: "HTTP/1.1 099 Odd\r\ncontent-length: 0\r\n\r\n" });

  expect((await send(await secureSocket(f), { headers: { authorization: `Bearer ${f.standIn}` } })).status).toBe(502);
});

test("a use that cannot be logged does not stop the call or the gateway", async () => {
  const f = await setup();
  f.store.log = () => {
    throw new Error("database is locked");
  };

  expect((await send(await secureSocket(f), { headers: { authorization: `Bearer ${f.standIn}` } })).status).toBe(200);
});
