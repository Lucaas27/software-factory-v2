import { AuthProviders, type RepositoryTokenRenewal } from "../../auth/providers.ts";
import { parseSecretKey } from "../../secrets/crypto.ts";
import { SessionStore } from "../../storage/sessions.ts";
import { GithubRenewal } from "../github-renewal.ts";
import { readServerAuthConfig } from "./config.ts";
import { AuthHttp } from "./http.ts";

const singletonKey = Symbol.for("software-factory.auth-http");

// Only the built-in worker uses stored GitHub tokens, and only a secret key lets one be stored.
function repositoryTokenKeeper(
  databasePath: string,
): ((accessToken: string, renewal?: RepositoryTokenRenewal) => void) | undefined {
  const secretKey = parseSecretKey(process.env.FACTORY_SECRET_KEY);

  if (process.env.FACTORY_BUILTIN_WORKER !== "1" || !secretKey) {
    return undefined;
  }

  return (accessToken, renewal) => {
    const saved = new GithubRenewal(databasePath, { secretKey });

    try {
      saved.keep({ accessToken, ...(renewal ?? {}) });
    } finally {
      saved.close();
    }
  };
}

export function getAuthHttp(): AuthHttp {
  const state = globalThis as typeof globalThis & { [singletonKey]?: AuthHttp };
  if (!state[singletonKey]) {
    const { auth, databasePath } = readServerAuthConfig(process.env);
    const sessions = new SessionStore(databasePath);
    try {
      state[singletonKey] = new AuthHttp(
        auth,
        new AuthProviders(auth, sessions, fetch, Date.now, repositoryTokenKeeper(databasePath)),
        sessions,
      );
      setInterval(
        () => {
          try {
            sessions.pruneExpired();
          } catch {
            console.error("Authentication session cleanup failed");
          }
        },
        60 * 60 * 1000,
      ).unref();
    } catch (error) {
      sessions.close();
      throw error;
    }
  }
  return state[singletonKey];
}

export function authUnavailable(): Response {
  return new Response("Authentication unavailable", {
    status: 503,
    headers: {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}
