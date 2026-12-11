import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { AgentsView, waitingForAgent } from "../src/components/settings/agents-card";

const agent = (provider: "claude" | "codex" | "copilot", change: Record<string, unknown> = {}) => ({
  provider,
  canSignIn: provider !== "claude",
  installed: true,
  ready: false,
  method: null,
  pending: null,
  error: null,
  ...change,
});
const view = (agents: ReturnType<typeof agent>[]) =>
  renderToStaticMarkup(<AgentsView agents={agents} onSignIn={() => {}} onCancel={() => {}} onSignOut={() => {}} />);

test("an agent that is not connected can be signed in", () => {
  const output = view([agent("codex"), agent("copilot")]);

  expect(output).toContain("Sign in");
  expect(output).toContain("Not connected");
  // Codex needs a switch turned on in ChatGPT first.
  expect(output).toContain("device code");
});

test("a waiting sign-in shows the link and the code to type", () => {
  const output = view([
    agent("copilot", {
      pending: { url: "https://github.com/login/device", code: "1A2B-3C4D", expiresAt: 1 },
    }),
  ]);

  expect(output).toContain('href="https://github.com/login/device"');
  expect(output).toContain("1A2B-3C4D");
  expect(output).toContain("Cancel");
});

test("a connected agent says how, and a failed sign-in says why", () => {
  expect(view([agent("codex", { ready: true, method: "sign-in" })])).toContain("Sign out");
  expect(view([agent("copilot", { ready: true, method: "token" })])).toContain("Using a saved token");
  expect(view([agent("codex", { error: "device code login is not enabled" })])).toContain("not enabled");
});

test("a queued job of an agent that is not connected says what it is waiting for", () => {
  const agents = [agent("claude", { ready: true, method: "token" }), agent("codex")];

  expect(waitingForAgent({ state: "queued", provider: "codex" }, agents)).toBe("Waiting: connect Codex in Settings");
  expect(waitingForAgent({ state: "queued", provider: "claude" }, agents)).toBeNull();
  expect(waitingForAgent({ state: "done", provider: "codex" }, agents)).toBeNull();
});
