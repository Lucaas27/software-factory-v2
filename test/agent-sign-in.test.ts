import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, test } from "vitest";
import { AgentSignIns, parseDevicePrompt, SignInError } from "../src/agents/sign-in.ts";

// What `codex login --device-auth` and `copilot login --device-code` print, as seen from the real tools.
const codexPrompt = [
  "",
  "Welcome to Codex [v\u001b[90m0.177.1\u001b[0m]",
  "",
  "1. Open this link in your browser and sign in to your account",
  "   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m",
  "",
  "2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m",
  "   \u001b[94mAB12-CD345\u001b[0m",
  "",
].join("\n");
const copilotPrompt =
  "To authenticate, visit https://github.com/login/device and enter code 1A2B-3C4D\nWaiting for authorization...\n";

function setup(bodies: { codex?: string; copilot?: string }) {
  const root = mkdtempSync(join(tmpdir(), "factory-sign-in-"));
  const bin = join(root, "bin");
  mkdirSync(bin);

  for (const [name, body] of Object.entries(bodies)) {
    writeFileSync(
      join(bin, name),
      `#!${process.execPath}\nconst fs = require("fs"); const args = process.argv.slice(2).join(" ");\n${body}`,
    );
    chmodSync(join(bin, name), 0o755);
  }

  return {
    root,
    signIns: new AgentSignIns({
      homes: join(root, "home"),
      path: [bin, "/usr/bin", "/bin"].join(delimiter),
      promptTimeoutMs: 15_000,
    }),
  };
}

// Signed in once `approved` exists, which stands for the person entering the code.
const codex = (approved: string) => `
  const done = require("path").join(process.env.CODEX_HOME, "auth.json");
  if (args === "login status") process.exit(fs.existsSync(done) ? 0 : 1);
  if (args === "logout") { fs.rmSync(done, { force: true }); process.exit(0); }
  if (args !== "login --device-auth") process.exit(2);
  process.stdout.write(${JSON.stringify(codexPrompt)});
  setInterval(() => { if (fs.existsSync(${JSON.stringify(approved)})) { fs.writeFileSync(done, "{}"); process.exit(0); } }, 20);
`;

const until = async (done: () => Promise<boolean>) => {
  for (let i = 0; i < 400 && !(await done()); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

test("the link and code are read from what each tool prints", () => {
  expect(parseDevicePrompt("codex", codexPrompt)).toEqual({
    url: "https://auth.openai.com/codex/device",
    code: "AB12-CD345",
  });
  expect(parseDevicePrompt("copilot", copilotPrompt)).toEqual({
    url: "https://github.com/login/device",
    code: "1A2B-3C4D",
  });
  expect(parseDevicePrompt("codex", "Welcome to Codex")).toBeNull();
});

test("signing in shows the code, then shows signed in once the person has entered it", async () => {
  const approved = join(mkdtempSync(join(tmpdir(), "factory-approve-")), "yes");
  const { signIns } = setup({ codex: codex(approved) });
  expect(await signIns.status("codex")).toMatchObject({ installed: true, signedIn: false, pending: null });

  const pending = await signIns.start("codex");

  expect(pending).toMatchObject({ url: "https://auth.openai.com/codex/device", code: "AB12-CD345" });
  expect((await signIns.status("codex")).pending?.code).toBe("AB12-CD345");
  // Asking again while one is waiting gives the same code, not a second process.
  expect((await signIns.start("codex")).code).toBe("AB12-CD345");
  writeFileSync(approved, "");
  await until(async () => (await signIns.status("codex")).signedIn);
  expect(await signIns.status("codex")).toMatchObject({ signedIn: true, pending: null, error: null });

  await signIns.signOut("codex");
  expect((await signIns.status("codex")).signedIn).toBe(false);
});

test("Copilot is told to keep its login in the factory's folder, and is signed in when its command succeeds", async () => {
  const { signIns, root } = setup({
    copilot: `
      if (args !== "login --device-code") process.exit(2);
      const settings = JSON.parse(fs.readFileSync(require("path").join(process.env.COPILOT_HOME, "settings.json"), "utf8"));
      if (!settings.storeTokenPlaintext) process.exit(3);
      process.stdout.write(${JSON.stringify(copilotPrompt)});
      setTimeout(() => process.exit(0), 100);
    `,
  });

  await signIns.start("copilot");
  await until(async () => (await signIns.status("copilot")).signedIn);

  const home = join(root, "home", "copilot");
  expect(existsSync(join(home, ".factory-signed-in"))).toBe(true);
  expect(JSON.parse(readFileSync(join(home, ".copilot", "settings.json"), "utf8"))).toMatchObject({
    storeTokenPlaintext: true,
  });
  await signIns.signOut("copilot");
  expect((await signIns.status("copilot")).signedIn).toBe(false);
});

test("a sign-in that fails says why, and a cancelled one is gone", async () => {
  const { signIns } = setup({
    codex: `if (args === "login status") process.exit(1);
      process.stderr.write("Error logging in with device code: device code login is not enabled for your account\\n");
      process.exit(1);`,
    copilot: `process.stdout.write(${JSON.stringify(copilotPrompt)}); setInterval(() => {}, 1000);`,
  });

  await expect(signIns.start("codex")).rejects.toThrow("not enabled for your account");
  await signIns.start("copilot");
  await signIns.cancel("copilot");
  expect(await signIns.status("copilot")).toMatchObject({ signedIn: false, pending: null, error: null });
});

test("a tool that is not installed cannot be signed in", async () => {
  const { signIns } = setup({});

  expect(await signIns.status("codex")).toMatchObject({ installed: false, signedIn: false });
  await expect(signIns.start("codex")).rejects.toBeInstanceOf(SignInError);
});

test("a worker asks only for jobs of agents that are signed in at that moment", async () => {
  const { runWorker } = await import("../src/workers/bootstrap.ts");
  const root = mkdtempSync(join(tmpdir(), "factory-ready-"));
  const credentialFile = join(root, "credential");
  writeFileSync(credentialFile, `worker_${"a".repeat(43)}\n`, { mode: 0o600 });
  const runner = (name: string) => {
    mkdirSync(join(root, name), { mode: 0o700 });
    return { executable: process.execPath, args: [], home: join(root, name), timeoutMs: 60_000, maxOutputBytes: 1024 };
  };
  const controller = new AbortController();
  const asked: string[][] = [];
  let ready: ("claude" | "codex")[] = ["claude"];
  mkdirSync(join(root, "tmp"));
  const verifier = runner("verifier");

  await runWorker(
    {
      apiUrl: "http://127.0.0.1:1",
      credentialFile,
      poll: { minimumDelayMs: 100, maximumDelayMs: 100 },
      environment: { path: "/usr/bin:/bin", tempDirectory: join(root, "tmp") },
      repositories: [],
      runners: { claude: runner("claude"), codex: runner("codex") },
      verification: {
        executable: process.execPath,
        args: [],
        home: verifier.home,
        timeoutMs: 60_000,
        maxOutputBytes: 1024,
      },
      httpTimeoutMs: 1_000,
      safetyMarginMs: 500,
    } as never,
    {
      signal: controller.signal,
      readyProviders: () => ready,
      wait: async () => {},
      execute: async (options) => {
        asked.push([...(options.supportedProviders ?? [])]);
        ready = ["claude", "codex"];

        if (asked.length === 2) {
          controller.abort();
        }

        return { status: "empty" };
      },
    },
  );

  expect(asked).toEqual([["claude"], ["claude", "codex"]]);
});
