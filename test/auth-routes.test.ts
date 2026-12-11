import { beforeEach, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  login: vi.fn(),
  callback: vi.fn(),
  logout: vi.fn(),
  get: vi.fn(),
}));

vi.mock("../src/server/auth/singleton.ts", () => ({
  getAuthHttp: mocks.get,
  authUnavailable: () => new Response("Authentication unavailable", { status: 503 }),
}));

import { GET as callback } from "../src/app/auth/callback/[provider]/route.ts";
import { POST as login } from "../src/app/auth/login/[provider]/route.ts";
import { POST as logout } from "../src/app/auth/logout/route.ts";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.get.mockReturnValue(mocks);
});

test("route handlers await provider parameters and delegate to the shared runtime", async () => {
  const loginRequest = new Request("https://factory.example/auth/login/github", { method: "POST" });
  const callbackRequest = new Request("https://factory.example/auth/callback/oidc");
  const logoutRequest = new Request("https://factory.example/auth/logout", { method: "POST" });
  mocks.login.mockResolvedValue(new Response(null, { status: 303 }));
  mocks.callback.mockResolvedValue(new Response(null, { status: 303 }));
  mocks.logout.mockReturnValue(new Response(null, { status: 303 }));

  expect((await login(loginRequest, { params: Promise.resolve({ provider: "github" }) })).status).toBe(303);
  expect((await callback(callbackRequest, { params: Promise.resolve({ provider: "oidc" }) })).status).toBe(303);
  expect(logout(logoutRequest).status).toBe(303);
  expect(mocks.login).toHaveBeenCalledWith(loginRequest, "github");
  expect(mocks.callback).toHaveBeenCalledWith(callbackRequest, "oidc");
  expect(mocks.logout).toHaveBeenCalledWith(logoutRequest);
});

test("configuration errors fail closed without leaking details", async () => {
  mocks.get.mockImplementation(() => {
    throw new Error("sensitive settings");
  });
  const result = await login(new Request("https://factory.example/auth/login/github", { method: "POST" }), {
    params: Promise.resolve({ provider: "github" }),
  });
  expect(result.status).toBe(503);
  expect(await result.text()).toBe("Authentication unavailable");
});
