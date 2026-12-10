import { expect, test } from "vitest";
import { scanLine, scanText } from "../scripts/secret-scan.mjs";

// Built at run time so this file does not contain a credential-shaped string itself.
const githubToken = ["ghp", "_", "a".repeat(36)].join("");
const privateKey = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
const awsKey = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");

test("detects common credential shapes without echoing them", () => {
  expect(scanLine(`token = ${githubToken}`)).toEqual(["GitHub token"]);
  expect(scanLine(privateKey)).toEqual(["private key block"]);
  expect(scanLine(`id: ${awsKey}`)).toEqual(["AWS access key ID"]);

  const findings = scanText(`one\n${githubToken}\n`, "file.txt");

  expect(findings).toEqual([{ where: "file.txt:2", name: "GitHub token" }]);
  expect(JSON.stringify(findings)).not.toContain(githubToken);
});

test("ignores ordinary text and placeholders", () => {
  expect(scanLine("FACTORY_SESSION_SECRET=")).toEqual([]);
  expect(scanLine("ANTHROPIC_API_KEY=")).toEqual([]);
  expect(scanLine("const worker = 'worker_credential'")).toEqual([]);
});
