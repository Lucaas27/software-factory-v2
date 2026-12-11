import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { parseAuthConfig } from "../src/auth/config.ts";
import { AuthProviders } from "../src/auth/providers.ts";
import { openDatabase } from "../src/storage/database.ts";
import { SessionStore } from "../src/storage/sessions.ts";
import { TokenStore } from "../src/storage/tokens.ts";

const config = parseAuthConfig({
  publicOrigin: "https://factory.example",
  sessionSecret: randomBytes(32).toString("base64url"),
  github: { clientId: "github-id", clientSecret: "github-secret", allowedUserId: "12345" },
});
const accessToken = "gho_zzqqSignInToken9876";

/** Signs in as `userId`, with GitHub granting `scope`, and returns the tokens handed over for repository work. */
async function signIn(options: { userId?: number; scope?: string; keep?: boolean; failing?: boolean }) {
  const kept: string[] = [];
  const fetcher: typeof fetch = async (input) =>
    Response.json(
      String(input).includes("access_token")
        ? { access_token: accessToken, scope: options.scope ?? "read:user,repo,workflow" }
        : { id: options.userId ?? 12345 },
    );
  const sessions = new SessionStore(":memory:");

  try {
    const auth = new AuthProviders(
      config,
      sessions,
      fetcher,
      Date.now,
      options.keep === false
        ? undefined
        : (token) => {
            if (options.failing) {
              throw new Error("disk full");
            }

            kept.push(token);
          },
    );
    const start = await auth.start("github");
    const url = new URL(start.authorizationUrl);
    let signedIn = true;
    await auth
      .complete("github", {
        state: url.searchParams.get("state")!,
        code: "code",
        browserBinding: start.browserBinding,
      })
      .catch(() => {
        signedIn = false;
      });

    return { kept, signedIn, scope: url.searchParams.get("scope") };
  } finally {
    sessions.close();
  }
}

test("signing in asks for repository access and keeps the token", async () => {
  expect(await signIn({})).toEqual({ kept: [accessToken], signedIn: true, scope: "read:user repo workflow" });
});

test("without somewhere to keep it, signing in asks for no more than before", async () => {
  expect(await signIn({ keep: false })).toEqual({ kept: [], signedIn: true, scope: "read:user" });
});

test("the token of someone who may not sign in is never kept, nor one without repository access", async () => {
  expect(await signIn({ userId: 999 })).toMatchObject({ kept: [], signedIn: false });
  expect(await signIn({ scope: "read:user" })).toMatchObject({ kept: [], signedIn: true });
});

test("failing to keep the token does not lock you out", async () => {
  expect(await signIn({ failing: true })).toMatchObject({ signedIn: true });
});

test("the sign-in token serves both GitHub uses until a token is saved for one", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-signin-token-"));

  try {
    const tokens = new TokenStore(join(dir, "factory.sqlite"), { secretKey: randomBytes(32), environment: {} });

    try {
      tokens.set("github_account", accessToken);
      const source = (name: string) => tokens.list().find((token) => token.name === name)!.source;

      expect(tokens.read("github_read")).toBe(accessToken);
      expect(tokens.read("github_publish")).toBe(accessToken);
      expect(tokens.read("bitbucket_publish")).toBeUndefined();
      expect([source("github_read"), source("github_publish")]).toEqual(["sign-in", "sign-in"]);
      expect(JSON.stringify(tokens.list())).not.toContain(accessToken);

      tokens.set("github_publish", "ghp_savedByHand1234");
      expect(tokens.read("github_publish")).toBe("ghp_savedByHand1234");
      expect(source("github_publish")).toBe("settings");

      tokens.remove("github_account");
      expect(tokens.read("github_read")).toBeUndefined();
    } finally {
      tokens.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("connecting by signing in deletes the GitHub tokens saved by hand", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-signin-replace-"));

  try {
    const tokens = new TokenStore(join(dir, "factory.sqlite"), { secretKey: randomBytes(32), environment: {} });

    try {
      tokens.set("github_read", "ghp_oldReadToken1111");
      tokens.set("github_publish", "ghp_oldPublishToken2222");
      tokens.set("bitbucket_publish", "bitbucket-token-3333");
      tokens.set("github_account", accessToken);

      expect(tokens.read("github_publish")).toBe(accessToken);
      expect(tokens.read("github_read")).toBe(accessToken);
      expect(tokens.read("bitbucket_publish")).toBe("bitbucket-token-3333");
    } finally {
      tokens.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tokens saved before the upgrade survive it", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-signin-upgrade-"));
  const path = join(dir, "factory.sqlite");
  const key = randomBytes(32);

  try {
    openDatabase(path).close();
    const old = new DatabaseSync(path);
    old.exec(`
      DROP TABLE stored_tokens;
      CREATE TABLE stored_tokens (
        name TEXT PRIMARY KEY CHECK (name IN ('claude_oauth', 'github_read', 'github_publish', 'bitbucket_publish')),
        sealed TEXT NOT NULL, hint TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO stored_tokens VALUES ('claude_oauth', 'sealed-value', 'abcd', 1);
      PRAGMA user_version = 33;
    `);
    old.close();

    const tokens = new TokenStore(path, { secretKey: key, environment: {} });

    try {
      tokens.set("github_account", accessToken);
      expect(tokens.list().find((token) => token.name === "claude_oauth")).toMatchObject({ hint: "abcd" });
    } finally {
      tokens.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
