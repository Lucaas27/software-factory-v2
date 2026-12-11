import { expect, test } from "vitest";
import config from "../next.config.mjs";

test("pages use a referrer policy that lets browsers send the real Origin on same-origin form posts", async () => {
  const rules = await config.headers!();
  const policy = rules
    .flatMap((rule: { headers: { key: string; value: string }[] }) => rule.headers)
    .find((header: { key: string }) => header.key === "Referrer-Policy");

  // "no-referrer" makes browsers send "Origin: null" on form posts, which the sign-in origin check refuses.
  expect(policy?.value).toBe("same-origin");
});
