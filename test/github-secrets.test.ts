import sodium from "libsodium-wrappers";
import { expect, test } from "vitest";
import {
  ActionsSecretError,
  branchHead,
  dispatchWorkflow,
  latestWorkflowRun,
  listActionsSecretNames,
  putActionsSecrets,
  WorkflowNotFoundError,
} from "../src/scm/github-secrets.ts";

type Call = {
  method: string;
  url: string;
  authorization: string | null;
  body: unknown;
  redirect: unknown;
  hasTimeout: boolean;
  apiVersion: string | null;
  userAgent: string | null;
};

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
      redirect: init?.redirect,
      hasTimeout: init?.signal instanceof AbortSignal,
      apiVersion: headers.get("x-github-api-version"),
      userAgent: headers.get("user-agent"),
    });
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
  expect(github.calls.every((call) => call.redirect === "error" && call.hasTimeout)).toBe(true);
  expect(github.calls.every((call) => call.apiVersion === "2022-11-28" && call.userAgent === "software-factory")).toBe(
    true,
  );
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
      redirect: "error",
      hasTimeout: true,
      apiVersion: "2022-11-28",
      userAgent: "software-factory",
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

test.each(["..", ".", "a/b", "a?x", "a#b", "", "a b"])(
  "owner or repository name %j is refused before any call",
  async (bad) => {
    for (const target of [
      { owner: bad, name: "side-quest" },
      { owner: "acme", name: bad },
    ]) {
      const github = fakeGitHub();
      await expect(putActionsSecrets({ ...target, secrets: { A: "v" } }, token, github.fetcher)).rejects.toBeInstanceOf(
        ActionsSecretError,
      );
      await expect(
        dispatchWorkflow({ ...target, workflow: "a.yml", ref: "main" }, token, github.fetcher),
      ).rejects.toBeInstanceOf(ActionsSecretError);
      expect(github.calls).toEqual([]);
    }
  },
);

test("owner and repository names with dots, dashes and underscores are allowed", async () => {
  const github = fakeGitHub();
  const url = "https://api.github.com/repos/a-b/my.repo_x-1/actions/workflows/a.yml/dispatches";
  const fetcher = (async (request: string | URL | Request) => {
    expect(String(request)).toBe(url);
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  await dispatchWorkflow({ owner: "a-b", name: "my.repo_x-1", workflow: "a.yml", ref: "main" }, token, fetcher);
  expect(github.calls).toEqual([]);
});

test("a failure on the third put stops there and says which secrets were saved", async () => {
  const github = fakeGitHub({ putStatus: (name) => (name === "C" ? 500 : 201) });
  const secrets = { A: "va-secret", B: "vb-secret", C: "vc-secret", D: "vd-secret", E: "ve-secret", F: "vf-secret" };
  const failure = await putActionsSecrets({ ...input, secrets }, token, github.fetcher).catch(
    (error: unknown) => error,
  );

  expect(failure).toBeInstanceOf(ActionsSecretError);
  expect((failure as ActionsSecretError).saved).toEqual(["A", "B"]);
  expect(github.calls.filter((call) => call.method === "PUT").map((call) => call.url.slice(-1))).toEqual([
    "A",
    "B",
    "C",
  ]);
  for (const text of [token, ...Object.values(secrets)]) expect((failure as Error).message).not.toContain(text);

  const retry = fakeGitHub();
  await putActionsSecrets({ ...input, secrets }, token, retry.fetcher);
  expect(retry.calls.filter((call) => call.method === "PUT")).toHaveLength(6);
});

test("nothing saved yet gives an empty list", async () => {
  const github = fakeGitHub({ keyStatus: 403 });
  const failure = await putActionsSecrets({ ...input, secrets: { A: "v" } }, token, github.fetcher).catch(
    (error: unknown) => error,
  );
  expect((failure as ActionsSecretError).saved).toEqual([]);
});

test("the granted scopes survive a 4xx on a later put", async () => {
  const github = fakeGitHub({ putStatus: (name) => (name === "B" ? 403 : 201), scopes: "read:user, repo" });
  const failure = await putActionsSecrets({ ...input, secrets: { A: "v", B: "v" } }, token, github.fetcher).catch(
    (error: unknown) => error,
  );
  expect((failure as ActionsSecretError).grantedScopes).toEqual(["read:user", "repo"]);
  expect((failure as ActionsSecretError).saved).toEqual(["A"]);
});

test("a missing workflow file or branch is not a sign-in problem", async () => {
  const messages: Record<number, string> = {};
  for (const status of [404, 422, 500]) {
    const fetcher = (async () => new Response(`no ${token}`, { status })) as unknown as typeof fetch;
    const failure = await dispatchWorkflow({ ...input, workflow: "a.yml", ref: "main" }, token, fetcher).catch(
      (error: unknown) => error,
    );
    messages[status] = (failure as Error).message;
    expect(messages[status]).not.toContain(token);
  }
  for (const status of [404, 422]) {
    expect(messages[status]).toContain("a.yml");
    expect(messages[status]).toContain("branch");
    expect(messages[status]).not.toContain("sign in with GitHub again");
  }
  expect(messages[404]).not.toBe(messages[422]);
  // Only a 404 can mean GitHub has not seen a just-committed workflow yet, so only it is worth trying again.
  const failure = async (status: number) =>
    dispatchWorkflow(
      { ...input, workflow: "a.yml", ref: "main" },
      token,
      (async () => new Response(null, { status })) as unknown as typeof fetch,
    ).catch((error: unknown) => error);
  expect(await failure(404)).toBeInstanceOf(WorkflowNotFoundError);
  expect(await failure(422)).not.toBeInstanceOf(WorkflowNotFoundError);
  expect(messages[500]).toContain("500");
  expect(messages[500]).not.toContain("branch");
});

test("a refused start (403) still says to sign in again", async () => {
  const fetcher = (async () => new Response(null, { status: 403 })) as unknown as typeof fetch;
  await expect(dispatchWorkflow({ ...input, workflow: "a.yml", ref: "main" }, token, fetcher)).rejects.toThrow(
    "sign in with GitHub again",
  );
});

test.each([
  ["a network error", () => new TypeError(`fetch failed ${token}`)],
  ["a timeout", () => new DOMException(`timed out ${token}`, "TimeoutError")],
  ["an abort", () => new DOMException("aborted", "AbortError")],
])("%s on the third put still says which secrets were saved", async (_why, thrown) => {
  const github = fakeGitHub();
  const secrets = { A: "va-secret", B: "vb-secret", C: "vc-secret", D: "vd-secret" };
  const fetcher = (async (request: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "PUT" && String(request).endsWith("/C")) {
      github.calls.push({ method: "PUT", url: String(request) } as never);
      throw thrown();
    }
    return github.fetcher(request, init);
  }) as typeof fetch;
  const failure = await putActionsSecrets({ ...input, secrets }, token, fetcher).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(ActionsSecretError);
  expect((failure as ActionsSecretError).saved).toEqual(["A", "B"]);
  expect(github.calls.filter((call) => call.method === "PUT").map((call) => call.url.slice(-1))).toEqual([
    "A",
    "B",
    "C",
  ]);
  for (const text of [token, ...Object.values(secrets)]) expect((failure as Error).message).not.toContain(text);
});

test("a workflow is started with its inputs in the body", async () => {
  const github = fakeGitHub();
  await dispatchWorkflow(
    { ...input, workflow: "release.yml", ref: "main", inputs: { sha: "a".repeat(40), version: "1.2.0" } },
    token,
    github.fetcher,
  );
  expect(github.calls[0]?.body).toEqual({ ref: "main", inputs: { sha: "a".repeat(40), version: "1.2.0" } });
});

test("an input with a bad key, a long value or a value that is not a string is refused before any call", async () => {
  const bad: unknown[] = [
    { "Bad-Key": "x" },
    { "": "x" },
    { [`${"a".repeat(33)}`]: "x" },
    { sha: "x".repeat(201) },
    { sha: 1 },
  ];
  for (const inputs of bad) {
    const github = fakeGitHub();
    await expect(
      dispatchWorkflow(
        { ...input, workflow: "release.yml", ref: "main", inputs: inputs as Record<string, string> },
        token,
        github.fetcher,
      ),
    ).rejects.toBeInstanceOf(ActionsSecretError);
    expect(github.calls).toEqual([]);
  }
});

test("the newest commit of a branch is read with the sign-in token", async () => {
  const head = "b".repeat(40);
  const urls: string[] = [];
  const fetcher = (async (request: string | URL | Request, init?: RequestInit) => {
    urls.push(`${init?.method} ${String(request)}`);
    return Response.json({ sha: head });
  }) as typeof fetch;
  await expect(branchHead({ ...input, branch: "main" }, token, fetcher)).resolves.toBe(head);
  expect(urls).toEqual([`GET ${api}/commits/main`]);
  const odd = (async () => Response.json({ sha: "nope" })) as unknown as typeof fetch;
  await expect(branchHead({ ...input, branch: "main" }, token, odd)).rejects.toBeInstanceOf(ActionsSecretError);
});

test("listing secrets reads names only, from the list and never a single secret", async () => {
  const urls: string[] = [];
  const fetcher = (async (request: string | URL | Request) => {
    urls.push(String(request));
    return Response.json({
      total_count: 2,
      secrets: [
        { name: "EXPO_TOKEN", created_at: "x", value: "should-never-be-kept" },
        { name: "CLOUDFLARE_API_TOKEN", created_at: "x" },
      ],
    });
  }) as typeof fetch;

  const names = await listActionsSecretNames(input, token, fetcher);

  expect(names).toEqual(["EXPO_TOKEN", "CLOUDFLARE_API_TOKEN"]);
  expect(JSON.stringify(names)).not.toContain("should-never");
  expect(urls).toEqual([`${api}/actions/secrets?per_page=100&page=1`]);
  await expect(
    listActionsSecretNames(input, token, (async () => new Response("no", { status: 403 })) as typeof fetch),
  ).rejects.toBeInstanceOf(ActionsSecretError);
});

test("the newest run of a workflow is read, and none is null", async () => {
  const answer = (runs: unknown[]) => (async () => Response.json({ workflow_runs: runs })) as typeof fetch;

  expect(
    await latestWorkflowRun(
      { ...input, workflow: "setup-staging.yml" },
      token,
      answer([{ status: "completed", conclusion: "success", id: 1 }]),
    ),
  ).toEqual({ status: "completed", conclusion: "success" });
  expect(await latestWorkflowRun({ ...input, workflow: "setup-staging.yml" }, token, answer([]))).toBeNull();
  await expect(latestWorkflowRun({ ...input, workflow: "../x" }, token, answer([]))).rejects.toBeInstanceOf(
    ActionsSecretError,
  );
});
