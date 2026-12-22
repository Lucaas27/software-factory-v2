#!/usr/bin/env node
// Checks, inside the built image, that every agent starts and lists its models the way the factory reads them. It needs
// no sign-in and runs no model. Run it with:
//   docker compose exec -T worker node scripts/check-agents.mjs
const { listClaudeModels, listCodexModels, listCopilotModels } = await import("../src/agents/models.ts");

// Only what an agent needs to start, and a home it may write to.
const options = { cwd: "/agent/work", env: { PATH: process.env.PATH, HOME: "/home/agent" }, timeoutMs: 60_000 };
let failed = 0;

for (const [agent, list] of Object.entries({
  claude: listClaudeModels,
  codex: listCodexModels,
  copilot: listCopilotModels,
})) {
  try {
    const models = await list({ ...options, executable: agent });

    // "Default" alone would mean the list changed its shape and the real models were left out.
    if (!models.some((model) => model.value !== "default")) {
      throw new Error("it listed no models");
    }

    console.log(`ok   ${agent}: ${models.map((model) => model.label).join(", ")}`);
  } catch (error) {
    console.log(`FAIL ${agent}: ${String(error?.message ?? error).slice(0, 500)}`);
    failed += 1;
  }
}

process.exit(failed ? 1 : 0);
