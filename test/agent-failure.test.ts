import { expect, test } from "vitest";
import { describeFailure } from "../src/agents/failure.ts";

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

test("says why Copilot refused: the plain Error line after its event stream", () => {
  const stdout =
    line({ type: "session.start", data: { sessionId: "a" } }) +
    line({
      type: "session.warning",
      data: { message: "Third-party MCP servers are disabled by your organization's Copilot policy." },
    }) +
    "Error: Access denied by policy settings (Request ID: E842:24E7B)\n\nYour Copilot CLI policy setting may be preventing access.\n" +
    line({ type: "result", exitCode: 1 });

  expect(describeFailure("copilot", stdout, "")).toBe(
    "Error: Access denied by policy settings (Request ID: E842:24E7B)",
  );
});

test("says why Claude failed from the result event of a failed run", () => {
  const stdout = line({ type: "result", is_error: true, result: "Credit balance is too low" });

  expect(describeFailure("claude", stdout, "")).toBe("Credit balance is too low");
  expect(describeFailure("claude", line({ type: "result", is_error: false, result: "done" }), "")).toBeUndefined();
});

test("says why Codex failed from an error event, in its message or its data", () => {
  expect(describeFailure("codex", line({ type: "error", message: "Not signed in" }), "")).toBe("Not signed in");
  expect(describeFailure("codex", line({ type: "turn.failed", error: { message: "Quota exceeded" } }), "")).toBe(
    "Quota exceeded",
  );
  expect(describeFailure("copilot", line({ type: "session.error", data: { message: "Model not allowed" } }), "")).toBe(
    "Model not allowed",
  );
});

test("falls back to the last line the agent wrote to stderr", () => {
  expect(describeFailure("claude", "", "starting\n\nconnect ECONNREFUSED 1.2.3.4:443\n")).toBe(
    "connect ECONNREFUSED 1.2.3.4:443",
  );
});

test("says nothing when the agent said nothing useful", () => {
  expect(describeFailure("claude", "", "")).toBeUndefined();
  expect(describeFailure("codex", line({ type: "thread.started", thread_id: "x" }), "  \n")).toBeUndefined();
});

test("removes secrets the agent was given and anything shaped like a token", () => {
  // Built here so no token-shaped text sits in the source.
  const github = `${"ghp"}_${"abcdefghijklmnopqrstuvwxyz0123"}`;
  const anthropic = ["sk", "ant", "oat01", "abcdefghijklmnop12"].join("-");
  const message = describeFailure("claude", "", `bad credential my-secret-value-123 and ${github} and ${anthropic}`, [
    "my-secret-value-123",
    "short",
  ]);

  expect(message).toBe("bad credential •••• and •••• and ••••");
});

test("keeps it to one short line without control characters", () => {
  const message = describeFailure("claude", "", `first\u0007 line\twith\u001b[31m codes${"x".repeat(600)}`);

  expect(message).not.toMatch(/[\u0000-\u001f]/);
  expect(message).toHaveLength(300);
  expect(message?.endsWith("…")).toBe(true);
});
