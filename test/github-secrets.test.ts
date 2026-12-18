import sodium from "libsodium-wrappers";
import { expect, test } from "vitest";
import { ActionsSecretError, dispatchWorkflow, putActionsSecrets } from "../src/scm/github-secrets.ts";

type Call = { method: string; url: string; authorization: string | null; body: unknown };

const token = "ghs_secret-token-123";
const api = "https://api.github.com/repos/acme/side-quest";
const input = { owner: "acme", name: "side-quest" };

await sodium.ready;
const pair = sodium.crypto_box_keypair();
const keyBase64 = sodium.to_base64(pair.publicKey, sodium.base64_variants.ORIGINAL);

/** A fake GitHub that serves the public key and records every call. */
function fakeGitHub(
  options: { putStatus?: (name: string) => number; keyStatus?: number; offline?: boolean; scopes?: string } = {},
) {
  const calls: Call[] = [];
  const fetcher = (async (request: string | URL | Request, init?: RequestInit) => {
    const url = String(request);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({
      method,
      url,
      authorization: headers.get("authorization"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(headers.get("x-github-api-version")).toBe("2022-11-28");
    expect(headers.get("user-agent")).toBe("software-factory");
    if (options.offline) throw new TypeError(`fetch failed ${token}`);
    const extra: Record<string, string> = options.scopes === undefined ? {} : { "x-oauth-scopes": options.scopes };
    if (method === "GET" && url === `${api}/actions/secrets/public-key`) {
      if (options.keyStatus) return new Response(`refused ${token}`, { status: options.keyStatus, headers: extra });
      return Response.json({ key_id: "key-1", key: keyBase64 });
    }
    if (method === "PUT" && url.startsWith(`${api}/actions/secrets/`)) {
      const status = options.putStatus?.(url.slice(url.lastIndexOf("/") + 1)) ?? 201;
      return new Response(status === 201 || status === 204 ? null : `refused ${token}`, { status, headers: extra });
    }
    if (method === "POST" && url.includes("/actions/workflows/")) return new Response(null, { status: 204 });
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { calls, fetcher };
}

const open = (encrypted: string) =>
  sodium.to_string(
    sodium.crypto_box_seal_open(
      sodium.from_base64(encrypted, sodium.base64_variants.ORIGINAL),
      pair.publicKey,
      pair.privateKey,
    ),
  );

test("each secret is sealed against the repository key and put on its own", async () => {
  const github = fakeGitHub();
  await putActionsSecrets(
    { ...input, secrets: { CLOUDFLARE_API_TOKEN: "cf-value", EXPO_TOKEN: "ex-ü-value" } },
    token,
    github.fetcher,
  );

  expect(github.calls.map((call) => `${call.method} ${call.url.replace(api, "")}`)).toEqual([
    "GET /actions/secrets/public-key",
    "PUT /actions/secrets/CLOUDFLARE_API_TOKEN",
    "PUT /actions/secrets/EXPO_TOKEN",
  ]);
  const puts = github.calls.filter((call) => call.method === "PUT");
  expect(puts.every((call) => call.authorization === `Bearer ${token}`)).toBe(true);
  const [first, second] = puts.map((call) => call.body as { key_id: string; encrypted_value: string });
  expect(first?.key_id).toBe("key-1");
  expect(open(first?.encrypted_value ?? "")).toBe("cf-value");
  expect(open(second?.encrypted_value ?? "")).toBe("ex-ü-value");
  expect(JSON.stringify(github.calls)).not.toContain("cf-value");
});

test("no secrets means no calls", async () => {
  const github = fakeGitHub();
  await putActionsSecrets({ ...input, secrets: {} }, token, github.fetcher);
  expect(github.calls).toEqual([]);
});

test.each([
  ["lowercase", "expo_token"],
  ["a digit first", "1TOKEN"],
  ["a dash", "EXPO-TOKEN"],
  ["a GITHUB_ prefix", "GITHUB_TOKEN"],
  ["more than 100 characters", `A${"B".repeat(100)}`],
  ["empty", ""],
])("a secret name with %s is refused before any call", async (_why, name) => {
  const github = fakeGitHub();
  await expect(
    putActionsSecrets({ ...input, secrets: { GOOD_ONE: "v", [name]: "v" } }, token, github.fetcher),
  ).rejects.toBeInstanceOf(ActionsSecretError);
  expect(github.calls).toEqual([]);
});

test("a name of exactly 100 characters is allowed", async () => {
  const github = fakeGitHub();
  await putActionsSecrets({ ...input, secrets: { [`A${"B".repeat(99)}`]: "v" } }, token, github.fetcher);
  expect(github.calls).toHaveLength(2);
});

test("empty and oversize values are refused before any call, without echoing the value", async () => {
  for (const value of ["", "x".repeat(48 * 1024 + 1), "é".repeat(24 * 1024 + 1)]) {
    const github = fakeGitHub();
    const failure = await putActionsSecrets(
      { ...input, secrets: { A: "fine", B: value } },
      token,
      github.fetcher,
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ActionsSecretError);
    expect((failure as Error).message).toContain("B");
    expect((failure as Error).message.length).toBeLessThan(300);
    expect(github.calls).toEqual([]);
  }
  const github = fakeGitHub();
  await putActionsSecrets({ ...input, secrets: { A: "x".repeat(48 * 1024) } }, token, github.fetcher);
  expect(github.calls).toHaveLength(2);
});

test.each([403, 404])("a %s says to sign in with GitHub again, and leaks nothing", async (status) => {
  const github = fakeGitHub({ putStatus: () => status });
  const failure = await putActionsSecrets(
    { ...input, secrets: { EXPO_TOKEN: "very-secret-value" } },
    token,
    github.fetcher,
  ).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ActionsSecretError);
  const message = (failure as Error).message;
  expect(message).toContain("Sign out, sign in with GitHub again");
  expect(message).not.toContain(token);
  expect(message).not.toContain("very-secret-value");
});

test("the public key being refused is the same plain error, and the granted scopes are exposed", async () => {
  const github = fakeGitHub({ keyStatus: 403, scopes: "read:user, repo" });
  const failure = await putActionsSecrets({ ...input, secrets: { EXPO_TOKEN: "v" } }, token, github.fetcher).catch(
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(ActionsSecretError);
  expect((failure as ActionsSecretError).grantedScopes).toEqual(["read:user", "repo"]);
  expect((failure as Error).message).not.toContain(token);
  expect(github.calls).toHaveLength(1);
});

test("other statuses and an unreachable GitHub give plain errors without the token", async () => {
  const other = fakeGitHub({ putStatus: () => 500 });
  const failure = await putActionsSecrets({ ...input, secrets: { EXPO_TOKEN: "v" } }, token, other.fetcher).catch(
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(ActionsSecretError);
  expect((failure as Error).message).toContain("500");
  expect((failure as Error).message).not.toContain(token);

  const offline = fakeGitHub({ offline: true });
  const unreachable = await putActionsSecrets({ ...input, secrets: { EXPO_TOKEN: "v" } }, token, offline.fetcher).catch(
    (error: unknown) => error,
  );
  expect(unreachable).toBeInstanceOf(ActionsSecretError);
  expect((unreachable as Error).message).not.toContain(token);
});

test("a repository key that is not a key is refused plainly", async () => {
  const fetcher = (async () => Response.json({ key_id: "k", key: "AAAA" })) as unknown as typeof fetch;
  const failure = await putActionsSecrets({ ...input, secrets: { A: "secret-v" } }, token, fetcher).catch(
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(ActionsSecretError);
  expect((failure as Error).message).not.toContain("secret-v");
});

test("a workflow is started with a post of the ref", async () => {
  const github = fakeGitHub();
  await dispatchWorkflow({ ...input, workflow: "setup-staging.yml", ref: "main" }, token, github.fetcher);
  expect(github.calls).toEqual([
    {
      method: "POST",
      url: `${api}/actions/workflows/setup-staging.yml/dispatches`,
      authorization: `Bearer ${token}`,
      body: { ref: "main" },
    },
  ]);
});

test("a workflow name that is not a file name is refused before any call", async () => {
  for (const workflow of ["../x.yml", "a/b.yml", "setup", "setup.yml?x=1", ""]) {
    const github = fakeGitHub();
    await expect(dispatchWorkflow({ ...input, workflow, ref: "main" }, token, github.fetcher)).rejects.toBeInstanceOf(
      ActionsSecretError,
    );
    expect(github.calls).toEqual([]);
  }
});

test("a refused or failed start is a plain error without the token", async () => {
  for (const status of [403, 404, 422]) {
    const fetcher = (async () => new Response(`no ${token}`, { status })) as unknown as typeof fetch;
    const failure = await dispatchWorkflow({ ...input, workflow: "a.yaml", ref: "main" }, token, fetcher).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ActionsSecretError);
    expect((failure as Error).message).not.toContain(token);
  }
});
