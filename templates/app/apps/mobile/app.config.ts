import type { ExpoConfig } from "expo/config";

// APP_VARIANT is "staging" or "production" (set by the EAS build profile). Only an explicit
// "staging" gets the staging identity and channel; anything else, unset included, is the
// production-safe choice. The developer screen is dropped from production bundles by metro.config.js.
const variant = process.env.APP_VARIANT;
const staging = variant === "staging";

// The factory fills in these three values. Each sits alone on its own line, and the formatter is told to
// leave it, so a long owner, name or display name cannot make the formatter check fail.
// biome-ignore format: a long name must stay on one line
const displayName = "{{displayName}}";
// biome-ignore format: a long name must stay on one line
const bundleId = "{{bundleId}}";
// biome-ignore format: a long name must stay on one line
const slug = "{{slug}}";
// The release workflow sets APP_VERSION to the release's version. Apple refuses a new build on a version it has approved,
// and anything but x.y.z would be refused too, so a value that does not look like one is ignored. The runtime version
// follows the native fingerprint, which leaves this out, so it never decides which updates a build takes.
const appVersion = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(process.env.APP_VERSION ?? "")
  ? process.env.APP_VERSION
  : "1.0.0";
const appName = staging ? `${displayName} (staging)` : displayName;
const appId = staging ? `${bundleId}.staging` : bundleId;

const config: ExpoConfig = {
  name: appName,
  slug,
  scheme: slug,
  version: appVersion,
  orientation: "portrait",
  userInterfaceStyle: "automatic",
  // The app uses only standard HTTPS, so it declares no non-exempt encryption. Without this Apple holds every build at
  // "Missing Compliance" and it cannot be sent to review.
  ios: { bundleIdentifier: appId, config: { usesNonExemptEncryption: false } },
  android: { package: appId },
  plugins: ["expo-router"],
  // A new native fingerprint means a new build; anything else ships as an update.
  runtimeVersion: { policy: "fingerprint" },
  updates: {
    // The owner creates the Expo project and replaces the placeholder (see "First phone build" in the README).
    url: "https://u.expo.dev/EAS_PROJECT_ID_PLACEHOLDER",
    requestHeaders: { "expo-channel-name": staging ? "staging" : "production" },
  },
  // The running app reads this to decide whether the developer screen is available.
  extra: { appVariant: variant ?? "production" },
};

export default config;
