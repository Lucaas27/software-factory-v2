import assert from "node:assert/strict";
import { test } from "node:test";
import { profileBundleId, withSubmitProfile } from "./submit-profile.mjs";

test("staging sends the staging app, production the store app", () => {
  assert.equal(profileBundleId("co.uk.sidequest", "staging"), "co.uk.sidequest.staging");
  assert.equal(profileBundleId("co.uk.sidequest", "production"), "co.uk.sidequest");
});

test("the submit profile gets the app and the key, and keeps what it had", () => {
  const eas = {
    build: { staging: {} },
    submit: { staging: {}, production: { ios: { metadataPath: "./store.config.json" } } },
  };
  const out = withSubmitProfile(eas, "production", {
    ascAppId: "6740000000",
    keyPath: "/tmp/key.p8",
    keyId: "KEY1",
    issuerId: "issuer",
  });
  assert.deepEqual(out.submit.production.ios, {
    metadataPath: "./store.config.json",
    ascAppId: "6740000000",
    ascApiKeyPath: "/tmp/key.p8",
    ascApiKeyId: "KEY1",
    ascApiKeyIssuerId: "issuer",
  });
  assert.deepEqual(out.submit.staging, {});
  // The input is left alone.
  assert.deepEqual(eas.submit.production.ios, { metadataPath: "./store.config.json" });
});

test("a missing submit profile is made", () => {
  const out = withSubmitProfile({ build: {} }, "staging", {
    ascAppId: "1",
    keyPath: "/k.p8",
    keyId: "K",
    issuerId: "I",
  });
  assert.equal(out.submit.staging.ios.ascAppId, "1");
});
