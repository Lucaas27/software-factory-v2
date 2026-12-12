import { readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import { expect, test } from "vitest";

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

test("the image build leaves out every file that holds settings or secrets", () => {
  const ignored = read(".dockerignore").split("\n").filter(Boolean);
  // What Compose reads as an env file, and the marker deploy.sh writes beside it.
  const files = [...read("compose.yaml").matchAll(/(?:env_file|path): ([\w.-]*env)\b/g)].map((match) => match[1]);
  expect(files).toEqual(expect.arrayContaining([".env", "tunnel.env"]));

  for (const file of [...files, ".worker-commit"]) {
    expect(
      ignored.some((pattern) => matchesGlob(file, pattern)),
      `${file} must be in .dockerignore`,
    ).toBe(true);
  }
});
