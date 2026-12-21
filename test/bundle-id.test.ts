import { expect, test } from "vitest";
import { configBundleId } from "../src/releases/bundle-id.ts";

const config = (line: string) =>
  `const staging = true;\n// biome-ignore format: a long name\n${line}\nconst slug = "x";\n`;

test("it reads the bundle ID the app's config names", () => {
  expect(configBundleId(config('const bundleId = "co.uk.sidequest";'))).toBe("co.uk.sidequest");
});

test("anything that is not a plain bundle ID, or no such line, reads as none", () => {
  expect(configBundleId(config('const bundleId = "{{bundleId}}";'))).toBeNull();
  expect(configBundleId(config('const bundleId = "a b";'))).toBeNull();
  expect(configBundleId(config('const bundleId = "<!channel>";'))).toBeNull();
  expect(configBundleId(config("const bundleId = process.env.X;"))).toBeNull();
  expect(configBundleId("")).toBeNull();
});
