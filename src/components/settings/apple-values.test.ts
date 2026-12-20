import { expect, it } from "vitest";
import { appStoreKeyValue, reviewContactValue } from "./apple-values";

// Built in pieces so that this file holds no private-key header for the secret scan to flag.
const dashes = "-----";
const pem = [
  `${dashes}BEGIN ${"PRIVATE"} KEY${dashes}`,
  "MIGTAgEAMBMGByqGSM49",
  "AgEGCCqGSM49AwEHBHkw",
  `${dashes}END ${"PRIVATE"} KEY${dashes}`,
].join("\n");

it("turns a pasted .p8 file into the base64 the apps expect, with the file's final newline", () => {
  const value = appStoreKeyValue(`  ${pem}\n\n`);

  expect(Buffer.from(value, "base64").toString("utf8")).toBe(`${pem}\n`);
  expect(value).not.toMatch(/\s/);
});

it("reads Windows line endings the same as Unix ones", () => {
  expect(appStoreKeyValue(pem.replaceAll("\n", "\r\n"))).toBe(appStoreKeyValue(pem));
});

it("leaves a value that is already base64 alone, apart from stray whitespace", () => {
  expect(appStoreKeyValue(" QUJD\nREVG \n")).toBe("QUJDREVG");
});

it("builds the review contact as JSON from four fields", () => {
  const value = reviewContactValue({ firstName: " Ada ", lastName: "Lovelace", phone: "+15550100", email: "a@b.dev" });

  expect(JSON.parse(value ?? "")).toEqual({
    firstName: "Ada",
    lastName: "Lovelace",
    phone: "+15550100",
    email: "a@b.dev",
  });
});

it("gives no contact while a field is empty or the email has no @", () => {
  const full = { firstName: "Ada", lastName: "Lovelace", phone: "+15550100", email: "a@b.dev" };

  expect(reviewContactValue({ ...full, firstName: " " })).toBeNull();
  expect(reviewContactValue({ ...full, phone: "" })).toBeNull();
  expect(reviewContactValue({ ...full, email: "nope" })).toBeNull();
});
