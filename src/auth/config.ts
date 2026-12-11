import { z } from "zod";

// TLS is the reverse proxy's concern for this app's own address, so its origin may be http or https.
// Identity providers are external and stay https only.
function isWebUrl(value: string, originOnly: boolean, protocols: string[]): boolean {
  try {
    const url = new URL(value);

    return (
      protocols.includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.hostname.includes("*") &&
      !value.includes("?") &&
      !value.includes("#") &&
      (!originOnly || url.pathname === "/")
    );
  } catch {
    return false;
  }
}

function isHttpsUrl(value: string, originOnly: boolean): boolean {
  return isWebUrl(value, originOnly, ["https:"]);
}

function isSessionSecret(value: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) {
    return false;
  }

  const bytes = Buffer.from(value, "base64url");
  return bytes.length === 32 && bytes.toString("base64url") === value;
}

const credential = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => value.trim().length > 0);

const authConfig = z
  .object({
    publicOrigin: z
      .string()
      .max(2048)
      .refine((value) => isWebUrl(value, true, ["https:", "http:"]), {
        message: "Must be an http or https origin without a path, credentials, query or fragment",
      }),
    sessionSecret: z.string().refine(isSessionSecret, {
      message: "Must be a base64url-encoded 32-byte secret",
    }),
    // Local mode: no sign-in for requests that come straight from this machine (see src/server/auth/local.ts).
    local: z.literal(true).optional(),
    github: z
      .object({
        clientId: credential,
        clientSecret: credential,
        allowedUserId: z.string().regex(/^[1-9][0-9]{0,19}$/),
      })
      .strict()
      .optional(),
    oidc: z
      .object({
        issuer: z
          .string()
          .max(2048)
          .refine((value) => isHttpsUrl(value, false), {
            message: "Must be an HTTPS issuer without credentials, query or fragment",
          }),
        // Discovery endpoints default to the issuer origin. Operators may explicitly trust up to 16 additional
        // HTTPS origins (e.g. https://keys.example:8443); each is trusted for every endpoint, including token
        // requests containing the client secret. Trust their operators, DNS and TLS. Origin checks do not prevent
        // DNS rebinding or access to private addresses: enforce an appropriate outbound network policy separately.
        additionalEndpointOrigins: z
          .array(
            z
              .string()
              .max(2048)
              .refine((value) => isHttpsUrl(value, true), {
                message: "Must be an HTTPS origin without a path, credentials, query or fragment",
              }),
          )
          .max(16)
          .optional(),
        clientId: credential,
        clientSecret: credential,
        allowedSubject: z.string().min(1).max(255),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((value) => value.local === true || value.github !== undefined || value.oidc !== undefined, {
    message: "Configure at least one identity provider",
  });

export type AuthConfig = z.infer<typeof authConfig>;

export class AuthConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthConfigurationError";
  }
}

export function parseAuthConfig(input: unknown): AuthConfig {
  const result = authConfig.safeParse(input);

  if (!result.success) {
    const details = result.error.issues.map((issue) => {
      const field = issue.path.length ? issue.path.join(".") : "authentication";
      return `${field}: ${issue.message}`;
    });

    throw new AuthConfigurationError(`Invalid authentication configuration: ${details.join("; ")}`);
  }

  return result.data;
}

export const verifiedIdentity = z.discriminatedUnion("provider", [
  z
    .object({
      provider: z.literal("github"),
      subject: z.string().regex(/^[1-9][0-9]{0,19}$/),
    })
    .strict(),
  z
    .object({
      provider: z.literal("oidc"),
      issuer: z.string().min(1).max(2048),
      subject: z.string().min(1).max(255),
    })
    .strict(),
]);

export type VerifiedIdentity = z.infer<typeof verifiedIdentity>;

/** Call only after the provider's authentication response has been verified. */
export function isAllowedVerifiedIdentity(config: AuthConfig, input: unknown): boolean {
  const identity = verifiedIdentity.safeParse(input);

  if (!identity.success) {
    return false;
  }

  if (identity.data.provider === "github") {
    return config.github?.allowedUserId === identity.data.subject;
  }

  return config.oidc?.issuer === identity.data.issuer && config.oidc.allowedSubject === identity.data.subject;
}
