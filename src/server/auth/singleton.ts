import { AuthProviders } from "../../auth/providers.ts";
import { SessionStore } from "../../storage/sessions.ts";
import { readServerAuthConfig } from "./config.ts";
import { AuthHttp } from "./http.ts";

const singletonKey = Symbol.for("software-factory.auth-http");

export function getAuthHttp(): AuthHttp {
  const state = globalThis as typeof globalThis & { [singletonKey]?: AuthHttp };
  if (!state[singletonKey]) {
    const { auth, databasePath } = readServerAuthConfig(process.env);
    const sessions = new SessionStore(databasePath);
    try {
      state[singletonKey] = new AuthHttp(auth, new AuthProviders(auth, sessions), sessions);
      setInterval(() => {
        try {
          sessions.pruneExpired();
        } catch {
          console.error("Authentication session cleanup failed");
        }
      }, 60 * 60 * 1000).unref();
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
