// Names a connection cannot have, because an agent CLI already means something by them. Copilot reads `--allow-tool`
// with one of the first five as a rule for its own tools: `shell` would let every command run unscreened.
export const reservedNames: ReadonlySet<string> = new Set([
  "shell",
  "write",
  "read",
  "url",
  "memory",
  // Copilot's built-in servers.
  "github-mcp-server",
  "githubiq",
]);
