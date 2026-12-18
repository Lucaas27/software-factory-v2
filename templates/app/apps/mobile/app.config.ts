import type { ExpoConfig } from "expo/config";

// APP_VARIANT is "staging" or "production" (set by the EAS build profile). Only an explicit
// "staging" gets the staging identity and channel; anything else, unset included, is the
// production-safe choice. The developer screen is dropped from production bundles by metro.config.js.
const variant = process.env.APP_VARIANT;
const staging = variant === "staging";

const config: ExpoConfig = {
  name: staging ? "{{displayName}} (staging)" : "{{displayName}}",
  slug: "{{slug}}",
  scheme: "{{slug}}",
  version: "1.0.0",
  orientation: "portrait",
  userInterfaceStyle: "automatic",
  ios: { bundleIdentifier: staging ? "{{bundleId}}.staging" : "{{bundleId}}" },
  android: { package: staging ? "{{bundleId}}.staging" : "{{bundleId}}" },
  plugins: ["expo-router"],
  // A new native fingerprint means a new build; anything else ships as an update.
  runtimeVersion: { policy: "fingerprint" },
  updates: {
    // TODO: the setup workflow creates the EAS project and fills in this URL.
    url: "https://u.expo.dev/EAS_PROJECT_ID_PLACEHOLDER",
    requestHeaders: { "expo-channel-name": staging ? "staging" : "production" },
  },
  // The running app reads this to decide whether the developer screen is available.
  extra: { appVariant: variant ?? "production" },
};

export default config;
