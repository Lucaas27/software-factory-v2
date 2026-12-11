import { randomBytes } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { parseAuthConfig } from "../src/auth/config.ts";
import { AuthProviders } from "../src/auth/providers.ts";
import { AuthHttp } from "../src/server/auth/http.ts";
import { SessionStore } from "../src/storage/sessions.ts";

const state = vi.hoisted(() => ({
  cookie: "",
  auth: null as AuthHttp | null,
  configuration: null as unknown,
}));

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ cookie: state.cookie }),
}));

vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ push: () => {} }) }));

vi.mock("../src/server/auth/singleton", () => ({
  getAuthHttp: () => state.auth,
}));

vi.mock("../src/server/auth/config", () => ({
  readServerAuthConfig: () => state.configuration,
}));

import AppLayout from "../src/app/(app)/layout.tsx";

const HomePage = () => AppLayout({ children: <p>Factory content</p> });

test("dashboard is rendered only for a valid authenticated session", async () => {
  const config = parseAuthConfig({
    publicOrigin: "https://factory.example",
    sessionSecret: randomBytes(32).toString("base64url"),
    github: {
      clientId: "test-client",
      clientSecret: "test-secret",
      allowedUserId: "12345",
    },
  });
  const sessions = new SessionStore(":memory:");

  try {
    state.auth = new AuthHttp(config, new AuthProviders(config, sessions), sessions);
    state.configuration = { auth: config };
    state.cookie = "";
    const anonymous = renderToStaticMarkup(await HomePage());
    expect(anonymous).toContain("Continue with GitHub");
    expect(anonymous).not.toContain("Factory content");

    const session = sessions.createForVerifiedIdentity(config, { provider: "github", subject: "12345" });
    state.cookie = `__Host-factory_session=${session.token}`;
    const authenticated = renderToStaticMarkup(await HomePage());
    expect(authenticated).toContain("Factory content");
    expect(authenticated).toContain("Sign out");

    sessions.revoke(session.token);
    expect(renderToStaticMarkup(await HomePage())).toContain("Continue with GitHub");
  } finally {
    state.cookie = "";
    state.auth = null;
    state.configuration = null;
    sessions.close();
  }
});
