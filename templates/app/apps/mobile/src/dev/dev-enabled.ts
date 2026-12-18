import Constants from "expo-constants";

// app.config.ts copies APP_VARIANT into extra, so the running app can read it.
function runningVariant(): string | undefined {
  const extra = Constants.expoConfig?.extra as { appVariant?: string } | undefined;
  return extra?.appVariant;
}

// The developer screen and jump-to-state are for every build except production.
export function devEnabled(variant: string | undefined = runningVariant()): boolean {
  return variant !== "production";
}
