// Fills in the eas.json submit profile before a phone build that sends itself to TestFlight.
//
// Run without a terminal, Expo's submit needs the App Store Connect app's ID and the API key in the submit profile;
// otherwise it stops and asks. The ID is looked up from Apple by bundle ID, so nothing is kept in the repository.
// Prints the Apple team ID for EXPO_APPLE_TEAM_ID, which Expo uses to set up TestFlight testing.
//
// Run from the repository root: node scripts/submit-profile.mjs staging|production
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { configBundleId, teamIdOf } from "./ios-signing.mjs";
import { appStoreToken, findApp, makeApi } from "./store-submit.mjs";

// Matches apps/mobile/app.config.ts: staging builds are a separate app with ".staging" on the end.
export function profileBundleId(bundleId, profile) {
  return profile === "staging" ? `${bundleId}.staging` : bundleId;
}

export function withSubmitProfile(eas, profile, { ascAppId, keyPath, keyId, issuerId }) {
  const submit = eas.submit ?? {};
  const current = submit[profile] ?? {};
  return {
    ...eas,
    submit: {
      ...submit,
      [profile]: {
        ...current,
        ios: {
          ...(current.ios ?? {}),
          ascAppId,
          ascApiKeyPath: keyPath,
          ascApiKeyId: keyId,
          ascApiKeyIssuerId: issuerId,
        },
      },
    },
  };
}

async function main() {
  const profile = process.argv[2];
  if (profile !== "staging" && profile !== "production") throw new Error("Say staging or production.");
  const {
    APP_STORE_CONNECT_KEY: key,
    APP_STORE_CONNECT_KEY_ID: keyId,
    APP_STORE_CONNECT_ISSUER: issuerId,
    EXPO_ASC_API_KEY_PATH: keyPath,
  } = process.env;
  if (!key || !keyId || !issuerId || !keyPath) throw new Error("The App Store Connect key is missing.");
  const bundleId = configBundleId(readFileSync("apps/mobile/app.config.ts", "utf8"));
  if (!bundleId) throw new Error("apps/mobile/app.config.ts names no bundle ID.");

  // The secret holds the .p8 file in base64.
  const privateKeyPem = Buffer.from(key, "base64").toString("utf8");
  const api = makeApi(fetch, appStoreToken({ keyId, issuerId, privateKeyPem, now: Date.now() }));
  const target = profileBundleId(bundleId, profile);
  const app = await findApp(api, target).catch((error) => {
    if (!/was not found/.test(error.message)) throw error;
    // Apple's API cannot make an app, so a person has to, once.
    throw new Error(`${error.message} Create it in App Store Connect (Apps → New App) with the bundle ID ${target}.`);
  });
  const team = await teamIdOf(api, target);

  const path = "apps/mobile/eas.json";
  const eas = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(
    path,
    `${JSON.stringify(withSubmitProfile(eas, profile, { ascAppId: app.id, keyPath, keyId, issuerId }), null, 2)}\n`,
  );
  console.log(team);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
