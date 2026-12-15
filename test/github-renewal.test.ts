import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { GithubRenewal, parseGithubGrant } from "../src/server/github-renewal.ts";
import { TokenStore } from "../src/storage/tokens.ts";

const key = randomBytes(32);
const hour = 60 * 60 * 1000;
const client = { clientId: "client", clientSecret: "client-secret" };

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

async function withRenewal(
  fetcher: typeof fetch,
  run: (renewal: GithubRenewal, tokens: TokenStore, clock: { now: number; path: string }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "factory-renewal-"));
  const path = join(dir, "factory.sqlite");
  const clock = { now: 1_000_000, path };
  const tokens = new TokenStore(path, { secretKey: key });
  const renewal = new GithubRenewal(path, { secretKey: key, ...client, fetcher, now: () => clock.now });

  try {
    await run(renewal, tokens, clock);
  } finally {
    renewal.close();
    tokens.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const never: typeof fetch = async () => {
  throw new Error("no request expected");
};

test("reads GitHub's token answer, and refuses an answer that carries an error", () => {
  expect(parseGithubGrant({ access_token: "a", scope: "repo" })).toEqual({ accessToken: "a" });
  expect(
    parseGithubGrant({ access_token: "a", refresh_token: "r", expires_in: 28800, refresh_token_expires_in: 15897600 }),
  ).toEqual({ accessToken: "a", refreshToken: "r", expiresInSeconds: 28800, refreshExpiresInSeconds: 15897600 });
  expect(() => parseGithubGrant({ error: "bad_refresh_token" })).toThrow(/bad_refresh_token/);
  expect(() => parseGithubGrant({})).toThrow();
});

test("a token that does not expire is kept as before and nothing is renewed", async () => {
  await withRenewal(never, async (renewal, tokens) => {
    renewal.keep({ accessToken: "gho_plain" });

    expect(tokens.read("github_publish")).toBe("gho_plain");
    expect(await renewal.renewIfDue()).toBe("none");
  });
});

test("an expiring token is left alone until it is close to running out", async () => {
  await withRenewal(never, async (renewal, tokens, clock) => {
    renewal.keep({ accessToken: "gho_first", refreshToken: "ghr_first", expiresInSeconds: 8 * 3600 });
    clock.now += 7 * hour;

    expect(await renewal.renewIfDue()).toBe("fresh");
    expect(tokens.read("github_publish")).toBe("gho_first");
  });
});

test("a token close to running out is swapped for a new one, and the new refresh token replaces the old", async () => {
  const bodies: URLSearchParams[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    expect(String(input)).toBe("https://github.com/login/oauth/access_token");
    bodies.push(init?.body as URLSearchParams);
    return json({ access_token: "gho_second", refresh_token: "ghr_second", expires_in: 28800 });
  };

  await withRenewal(fetcher, async (renewal, tokens, clock) => {
    renewal.keep({ accessToken: "gho_first", refreshToken: "ghr_first", expiresInSeconds: 8 * 3600 });
    clock.now += 7.8 * hour;

    expect(await renewal.renewIfDue()).toBe("renewed");
    expect(tokens.read("github_publish")).toBe("gho_second");
    expect(Object.fromEntries(bodies[0])).toEqual({
      client_id: "client",
      client_secret: "client-secret",
      grant_type: "refresh_token",
      refresh_token: "ghr_first",
    });

    // The new token has its own eight hours, and the next renewal uses the new refresh token.
    expect(await renewal.renewIfDue()).toBe("fresh");
    clock.now += 7.8 * hour;
    await renewal.renewIfDue();
    expect(bodies[1].get("refresh_token")).toBe("ghr_second");
  });
});

test("a token that has already run out is renewed too", async () => {
  const fetcher: typeof fetch = async () =>
    json({ access_token: "gho_late", refresh_token: "ghr_late", expires_in: 28800 });

  await withRenewal(fetcher, async (renewal, tokens, clock) => {
    renewal.keep({ accessToken: "gho_first", refreshToken: "ghr_first", expiresInSeconds: 8 * 3600 });
    clock.now += 3 * 24 * hour;

    expect(await renewal.renewIfDue()).toBe("renewed");
    expect(tokens.read("github_publish")).toBe("gho_late");
  });
});

test("a refused renewal says to sign in again and stops trying", async () => {
  let asked = 0;
  const fetcher: typeof fetch = async () => {
    asked++;
    return json({ error: "bad_refresh_token", error_description: "The refresh token passed is incorrect or expired." });
  };

  await withRenewal(fetcher, async (renewal, _tokens, clock) => {
    renewal.keep({ accessToken: "gho_first", refreshToken: "ghr_first", expiresInSeconds: 8 * 3600 });
    clock.now += 8 * hour;

    expect(await renewal.renewIfDue()).toBe("sign-in-needed");
    expect(await renewal.renewIfDue()).toBe("none");
    expect(asked).toBe(1);
  });
});

test("a network failure keeps what is saved and tries again next time", async () => {
  let fail = true;
  const fetcher: typeof fetch = async () => {
    if (fail) {
      throw new TypeError("fetch failed");
    }
    return json({ access_token: "gho_second", refresh_token: "ghr_second", expires_in: 28800 });
  };

  await withRenewal(fetcher, async (renewal, tokens, clock) => {
    renewal.keep({ accessToken: "gho_first", refreshToken: "ghr_first", expiresInSeconds: 8 * 3600 });
    clock.now += 8 * hour;

    expect(await renewal.renewIfDue()).toBe("failed");
    expect(tokens.read("github_publish")).toBe("gho_first");

    fail = false;
    expect(await renewal.renewIfDue()).toBe("renewed");
    expect(tokens.read("github_publish")).toBe("gho_second");
  });
});

test("signing in again with a token that does not expire drops the old renewal", async () => {
  await withRenewal(never, async (renewal, tokens, clock) => {
    renewal.keep({ accessToken: "gho_first", refreshToken: "ghr_first", expiresInSeconds: 8 * 3600 });
    renewal.keep({ accessToken: "gho_plain" });
    clock.now += 8 * hour;

    expect(await renewal.renewIfDue()).toBe("none");
    expect(tokens.read("github_publish")).toBe("gho_plain");
  });
});

test("the refresh token is sealed, never stored as written", async () => {
  await withRenewal(never, async (renewal, _tokens, { path }) => {
    renewal.keep({ accessToken: "gho_first", refreshToken: "ghr_plainly_visible", expiresInSeconds: 8 * 3600 });
    const db = new DatabaseSync(path, { readOnly: true });
    const stored = JSON.stringify(db.prepare("SELECT * FROM github_renewal").all());
    db.close();

    expect(stored).toContain("sealed");
    expect(stored).not.toContain("ghr_plainly_visible");
  });
});
