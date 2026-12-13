const args = process.argv.slice(2);
const provider = process.env.FAKE_PROVIDER;
const sessionId = "11111111-1111-4111-8111-111111111111";

function startTree(mode) {
  const { spawn } = require("node:child_process");
  const { writeFileSync } = require("node:fs");
  const escaped = mode === "tree-escape";
  const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: escaped ? "inherit" : "ignore",
    detached: escaped,
  });
  descendant.once("spawn", () => {
    writeFileSync(process.env.FAKE_MARKER, JSON.stringify({
      cli: process.pid,
      descendant: descendant.pid,
      supervisor: process.ppid,
    }));
    if (mode === "tree-large") {
      process.stdout.write("x".repeat(4096));
    } else if (mode === "tree-exit") {
      process.exit(0);
    }
  });
}

if (args.includes("--help")) {
  if (process.env.FAKE_HELP_WAIT) {
    startTree("tree-wait");
  } else {
    let help = "--print --output-format --permission-mode --resume --json --cd --prompt --session-id --approve-for-me --allow-all-tools --assisted-approval --no-ask-user --secret-env-vars --usage-output-file --add-dir --reasoning-effort --model --mcp-config --strict-mcp-config --allowedTools --additional-mcp-config --allow-tool resume SESSION_ID PROMPT";
    if (!process.env.FAKE_NO_STDIN) {
      help += "\nRun the prompt in fleet mode; combine with -i, -p, or piped stdin";
    }
    process.stdout.write(process.env.FAKE_NO_CAPABILITY ? "no options" : help);
    process.exit(0);
  }
}

if (!args.includes("--help") && process.env.FAKE_RUN_MARKER) {
  require("node:fs").writeFileSync(process.env.FAKE_RUN_MARKER, "started");
}

if (args.includes("--help") && process.env.FAKE_HELP_WAIT) {
  // The pending descendant keeps this help invocation alive.
} else if (process.env.FAKE_MODE === "wait") {
  setInterval(() => {}, 1000);
} else if (process.env.FAKE_MODE?.startsWith("tree-")) {
  startTree(process.env.FAKE_MODE);
} else if (process.env.FAKE_MODE === "large") {
  process.stdout.write("x".repeat(4096));
} else if (process.env.FAKE_MODE === "fail") {
  process.exitCode = 2;
} else if (process.env.FAKE_MODE === "no-read") {
  process.exit(0);
} else {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { input += chunk; });
  process.stdin.on("end", () => {
    const id = process.env.FAKE_MODE === "different" ? "22222222-2222-4222-8222-222222222222" : sessionId;
    if (process.env.FAKE_MODE === "chatty" && provider === "codex") {
      const line = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
      line({ type: "thread.started", thread_id: id });
      for (let index = 0; index < 50; index++) {
        line({ type: "item.completed", item: { type: "command_execution", aggregated_output: "noise".repeat(200) } });
      }
      line({ type: "item.completed", item: { type: "agent_message", text: "Working on it." } });
      line({ type: "item.completed", item: { type: "agent_message", text: "All done." } });
      line({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 } });
    } else if (process.env.FAKE_MODE === "chatty" && provider === "copilot") {
      const line = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
      line({ type: "session.start", data: { sessionId: id } });
      for (let index = 0; index < 50; index++) {
        line({ type: "assistant.message_delta", data: { deltaContent: "noise".repeat(200) } });
      }
      line({ type: "assistant.message", data: { content: "All done." } });
      line({ type: "assistant.message", data: { content: "" } });
      line({ type: "result", sessionId: id, exitCode: 0 });
      const file = args.find((value) => value.startsWith("--usage-output-file=")).slice("--usage-output-file=".length);
      require("node:fs").writeFileSync(file, JSON.stringify({ modelMetrics: {
        one: { usage: { inputTokens: 90, outputTokens: 6, cacheReadTokens: 30, cacheWriteTokens: 5 } },
        two: { usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 10, cacheWriteTokens: 0 } },
      } }));
    } else if (provider === "claude") {
      process.stdout.write(JSON.stringify({ session_id: id, is_error: process.env.FAKE_MODE === "bad", args, input }));
    } else if (provider === "codex") {
      process.stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: id, args, input })}\n`);
      process.stdout.write(`${JSON.stringify({ type: process.env.FAKE_MODE === "bad" ? "turn.failed" : "turn.completed" })}\n`);
    } else {
      process.stdout.write(JSON.stringify({ args, input, disableResumeAutoCd: process.env.COPILOT_DISABLE_RESUME_AUTO_CD }));
    }
  });
}
