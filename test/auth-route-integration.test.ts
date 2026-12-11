import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../src/storage/sessions.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/storage/sessions.ts")>();
  return {
    ...original,
    SessionStore: class extends original.SessionStore {
      constructor() {
        super(":memory:");
      }
    },
  };
});

import { GET as callback } from "../src/app/auth/callback/[provider]/route.ts";
import { POST as login } from "../src/app/auth/login/[provider]/route.ts";
import { POST as logout } from "../src/app/auth/logout/route.ts";
import { getAuthHttp } from "../src/server/auth/singleton.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(globalThis, Symbol.for("software-factory.auth-http"));
});

test("real route handlers share a configured runtime and complete a verified login", async () => {
  vi.stubEnv("FACTORY_PUBLIC_ORIGIN", "https://factory.example");
  vi.stubEnv("FACTORY_DATABASE_PATH", join(tmpdir(), "factory.sqlite"));
  vi.stubEnv("FACTORY_SESSION_SECRET", randomBytes(32).toString("base64url"));
  vi.stubEnv("FACTORY_GITHUB_CLIENT_ID", "client");
  vi.stubEnv("FACTORY_GITHUB_CLIENT_SECRET", "secret");
  vi.stubEnv("FACTORY_GITHUB_ALLOWED_USER_ID", "12345");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      return String(input).endsWith("access_token")
        ? Response.json({ access_token: "token" })
        : Response.json({ id: 12345 });
    }),
  );
  const context = { params: Promise.resolve({ provider: "github" }) };
  const start = await login(
    new Request("https://factory.example/auth/login/github", {
      method: "POST",
      headers: { origin: "https://factory.example" },
    }),
    context,
  );
  expect(start.status).toBe(303);
  const binding = start.headers.getSetCookie()[0].split(";")[0];
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  const result = await callback(
    new Request(`https://factory.example/auth/callback/github?state=${state}&code=abc`, {
      headers: { cookie: binding },
    }),
    context,
  );
  expect(result.status).toBe(303);
  const session = result.headers
    .getSetCookie()
    .find((value) => value.startsWith("__Host-factory_session="))!
    .split(";")[0];
  const authenticated = new Request("https://factory.example/", { headers: { cookie: session } });
  expect(getAuthHttp().authenticate(authenticated)).toEqual({ provider: "github", subject: "12345" });
  expect(
    logout(
      new Request("https://factory.example/auth/logout", {
        method: "POST",
        headers: { cookie: session, origin: "https://factory.example" },
      }),
    ).status,
  ).toBe(303);
  expect(getAuthHttp().authenticate(authenticated)).toBeNull();
});
