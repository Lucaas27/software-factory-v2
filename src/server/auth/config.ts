import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { type AuthConfig, parseAuthConfig } from "../../auth/config.ts";

type Environment = Record<string, string | undefined>;

export interface ServerAuthConfig {
  auth: AuthConfig;
  databasePath: string;
}

/**
 * FACTORY_LOCAL_MODE=1 (with FACTORY_DATABASE_PATH only) skips sign-in for requests from this machine. Otherwise
 * required: FACTORY_PUBLIC_ORIGIN, FACTORY_SESSION_SECRET and FACTORY_DATABASE_PATH.
 * GitHub uses FACTORY_GITHUB_CLIENT_ID, FACTORY_GITHUB_CLIENT_SECRET and FACTORY_GITHUB_ALLOWED_USER_ID.
 * OIDC uses FACTORY_OIDC_ISSUER, FACTORY_OIDC_CLIENT_ID, FACTORY_OIDC_CLIENT_SECRET and
 * FACTORY_OIDC_ALLOWED_SUBJECT. FACTORY_OIDC_ADDITIONAL_ENDPOINT_ORIGINS is an optional JSON array.
 * Configure HTTPS at a trusted reverse proxy and restrict outbound DNS/network access to trusted providers.
 * Restart the single control-plane process after changing configuration; never expose these values to clients.
 */
export function readServerAuthConfig(env: Environment): ServerAuthConfig {
  const databasePath = env.FACTORY_DATABASE_PATH;
  if (!databasePath || !isAbsolute(databasePath) || databasePath.length > 4096 || databasePath.includes("\0")) {
    throw new Error("Invalid authentication server configuration");
  }

  // Local mode needs only a database path. Sign-in is skipped for requests that come straight from this machine;
  // the origin and secret below are placeholders that are never used for a cookie.
  if (env.FACTORY_LOCAL_MODE === "1") {
    return {
      databasePath,
      auth: parseAuthConfig({
        local: true,
        publicOrigin: "https://localhost",
        sessionSecret: randomBytes(32).toString("base64url"),
      }),
    };
  }

  const githubKeys = [
    env.FACTORY_GITHUB_CLIENT_ID,
    env.FACTORY_GITHUB_CLIENT_SECRET,
    env.FACTORY_GITHUB_ALLOWED_USER_ID,
  ];
  const oidcKeys = [
    env.FACTORY_OIDC_ISSUER,
    env.FACTORY_OIDC_CLIENT_ID,
    env.FACTORY_OIDC_CLIENT_SECRET,
    env.FACTORY_OIDC_ALLOWED_SUBJECT,
    env.FACTORY_OIDC_ADDITIONAL_ENDPOINT_ORIGINS,
  ];
  let additionalEndpointOrigins: unknown;
  if (env.FACTORY_OIDC_ADDITIONAL_ENDPOINT_ORIGINS !== undefined) {
    try {
      additionalEndpointOrigins = JSON.parse(env.FACTORY_OIDC_ADDITIONAL_ENDPOINT_ORIGINS);
    } catch {
      throw new Error("Invalid authentication server configuration");
    }
  }

  return {
    databasePath,
    auth: parseAuthConfig({
      publicOrigin: env.FACTORY_PUBLIC_ORIGIN,
      sessionSecret: env.FACTORY_SESSION_SECRET,
      github: githubKeys.some((value) => value !== undefined)
        ? {
            clientId: githubKeys[0],
            clientSecret: githubKeys[1],
            allowedUserId: githubKeys[2],
          }
        : undefined,
      oidc: oidcKeys.some((value) => value !== undefined)
        ? {
            issuer: oidcKeys[0],
            clientId: oidcKeys[1],
            clientSecret: oidcKeys[2],
            allowedSubject: oidcKeys[3],
            additionalEndpointOrigins,
          }
        : undefined,
    }),
  };
}
