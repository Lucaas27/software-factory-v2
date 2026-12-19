import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createDeployHook } from "../src/server/deploy-hook.ts";

const secret = "s".repeat(48);
const sha = "60de6eb4bb460fcfee7fb77e84634fb147c4e552";
const now = Date.parse("2026-12-19T10:00:00.000Z");
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-deploy-hook-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function signed(body: string, key = secret): string {
  return `sha256=${createHmac("sha256", key).update(body).digest("hex")}`;
}

function request(body: string, signature: string | null = signed(body), method = "POST"): Request {
  return new Request("https://factory.example/api/v1/deploy", {
    method,
    headers: { "content-type": "application/json", ...(signature ? { "x-factory-signature": signature } : {}) },
    ...(method === "POST" ? { body } : {}),
  });
}

const body = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ sha, ref: "refs/heads/main", at: "2026-12-19T09:59:30.000Z", ...fields });
const requested = () => join(dir, "deploy", "request.json");

test("a signed request for main is accepted and leaves a request for the server to pick up", async () => {
  const hook = createDeployHook({ secret, dataDir: dir, now: () => now });
  const response = await hook(request(body()));

  expect(response.status).toBe(202);
  expect(JSON.parse(readFileSync(requested(), "utf8"))).toEqual({
    sha,
    at: "2026-12-19T09:59:30.000Z",
    receivedAt: "2026-12-19T10:00:00.000Z",
  });
  // Written whole and then moved into place, so the server never reads half a file.
  expect(readdirSync(join(dir, "deploy"))).toEqual(["request.json"]);
});

test("a second merge before the deploy starts replaces the first request", async () => {
  const hook = createDeployHook({ secret, dataDir: dir, now: () => now });
  const newer = "1111111111111111111111111111111111111111";

  expect((await hook(request(body()))).status).toBe(202);
  expect((await hook(request(body({ sha: newer })))).status).toBe(202);
  expect(JSON.parse(readFileSync(requested(), "utf8")).sha).toBe(newer);
});

test("without a secret the address does not exist", async () => {
  const hook = createDeployHook({ secret: undefined, dataDir: dir, now: () => now });

  expect((await hook(request(body()))).status).toBe(404);
  expect(existsSync(requested())).toBe(false);
});

test("a short secret is treated as none, so a guessable one never deploys", async () => {
  const hook = createDeployHook({ secret: "short", dataDir: dir, now: () => now });

  expect((await hook(request(body(), signed(body(), "short")))).status).toBe(404);
});

test.each([
  ["no signature", null],
  ["a signature made with another secret", signed(body(), "o".repeat(48))],
  ["a signature that is not hex", "sha256=zz"],
  ["a signature without its prefix", createHmac("sha256", secret).update(body()).digest("hex")],
])("%s is refused and nothing is written", async (_name, signature) => {
  const hook = createDeployHook({ secret, dataDir: dir, now: () => now });

  expect((await hook(request(body(), signature))).status).toBe(401);
  expect(existsSync(requested())).toBe(false);
});

test("a body changed after signing is refused", async () => {
  const hook = createDeployHook({ secret, dataDir: dir, now: () => now });

  expect((await hook(request(body({ sha: "1".repeat(40) }), signed(body())))).status).toBe(401);
});

test("an old signed request cannot be sent again later", async () => {
  const hook = createDeployHook({ secret, dataDir: dir, now: () => now });

  expect((await hook(request(body({ at: "2026-12-19T09:54:59.000Z" })))).status).toBe(401);
  expect((await hook(request(body({ at: "2026-12-19T10:05:01.000Z" })))).status).toBe(401);
  expect(existsSync(requested())).toBe(false);
});

test.each([
  ["another branch", { ref: "refs/heads/feature" }],
  ["a short commit", { sha: "60de6eb" }],
  ["extra fields", { extra: 1 }],
])("a signed request for %s is refused", async (_name, fields) => {
  const hook = createDeployHook({ secret, dataDir: dir, now: () => now });

  expect((await hook(request(body(fields)))).status).toBe(400);
  expect(existsSync(requested())).toBe(false);
});

test("only POST is answered, and a large body is refused before it is read in full", async () => {
  const hook = createDeployHook({ secret, dataDir: dir, now: () => now });
  const large = JSON.stringify({ padding: "x".repeat(5000) });

  expect((await hook(request("", null, "GET"))).status).toBe(405);
  expect((await hook(request(large))).status).toBe(413);
});
