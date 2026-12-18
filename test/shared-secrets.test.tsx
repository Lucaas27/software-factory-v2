import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { SharedSecretList } from "../src/components/settings/tokens-card";
import {
  missingSharedSecrets,
  requiredSharedSecrets,
  sharedSecretLabel,
  sharedSecretNames,
  TokenStore,
} from "../src/storage/tokens.ts";

const key = randomBytes(32);

function withStore(run: (tokens: TokenStore) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "factory-shared-"));
  const tokens = new TokenStore(join(dir, "factory.sqlite"), { secretKey: key });

  try {
    run(tokens);
  } finally {
    tokens.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("each shared secret stores, reads back and shows only its last four characters", () =>
  withStore((tokens) => {
    expect(sharedSecretNames).toHaveLength(6);

    for (const name of sharedSecretNames) {
      expect(tokens.set(name, "secretvalue-wxyz")).toMatchObject({ name, source: "settings", hint: "wxyz" });
      expect(tokens.read(name)).toBe("secretvalue-wxyz");
    }

    expect(JSON.stringify(tokens.list())).not.toContain("secretvalue");
  }));

test("the App Store Connect key takes 3,000 characters and other tokens refuse 2,000", () =>
  withStore((tokens) => {
    const long = "A".repeat(3_000);

    expect(tokens.set("app_store_connect_key", long).hint).toBe("AAAA");
    expect(tokens.read("app_store_connect_key")).toBe(long);
    expect(() => tokens.set("app_store_connect_key", "A".repeat(4_097))).toThrow();
    expect(() => tokens.set("cloudflare", "A".repeat(2_000))).toThrow();
    expect(() => tokens.set("expo", "has a space")).toThrow();
  }));

test("missingSharedSecrets lists the required ones that are unset", () =>
  withStore((tokens) => {
    expect(requiredSharedSecrets).toEqual(["cloudflare", "expo"]);
    expect(missingSharedSecrets(tokens)).toEqual(["cloudflare", "expo"]);
    tokens.set("cloudflare", "cloudflare-token-1");
    expect(missingSharedSecrets(tokens)).toEqual(["expo"]);
    expect(missingSharedSecrets(tokens, ["resend", "expo"])).toEqual(["resend", "expo"]);
    tokens.set("expo", "expo-token-1234");
    expect(missingSharedSecrets(tokens)).toEqual([]);
  }));

test("labels are plain words", () => {
  expect(sharedSecretNames.map(sharedSecretLabel)).toEqual([
    "Cloudflare token",
    "Expo token",
    "Resend key",
    "App Store Connect key",
    "App Store Connect key ID",
    "App Store Connect issuer ID",
  ]);
});

test("a database from before these names accepts them", () =>
  withStore((tokens) => {
    expect(tokens.set("app_store_connect_issuer", "issuer-id-12345").source).toBe("settings");
    expect(tokens.remove("app_store_connect_issuer").source).toBeNull();
  }));

test("Settings shows the group, marks the required two and never a value", () => {
  const status = (name: string, set: boolean) => ({
    name: name as never,
    source: set ? ("settings" as const) : null,
    hint: set ? "wxyz" : null,
    updatedAt: set ? 1 : null,
  });
  const output = renderToStaticMarkup(
    <SharedSecretList tokens={sharedSecretNames.map((name) => status(name, name === "expo"))} onChanged={() => {}} />,
  );

  expect(output).toContain("Shared by every app");
  for (const label of sharedSecretNames.map(sharedSecretLabel)) {
    expect(output).toContain(label);
  }
  expect(output.match(/Required/g)).toHaveLength(2);
  expect(output).toContain("Saved, ends in wxyz");
  expect(output).toContain("base64 -i AuthKey_XXXX.p8");
  expect(output).toContain("Users and Access");
  expect(output).toContain("Apple Developer Program");
});
