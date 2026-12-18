import Constants from "expo-constants";

// app.config.ts copies APP_VARIANT into extra, so the running app can read it.
function runningVariant(): string | undefined {
  const extra = Constants.expoConfig?.extra as { appVariant?: string } | undefined;
  return extra?.appVariant;
}

// Fails closed: only staging, development or the local dev server (__DEV__) turn it on,
// so a release build with no variant has no developer screen.
export function devEnabled(variant: string | undefined = runningVariant(), isDev: boolean = __DEV__): boolean {
  return isDev || variant === "staging" || variant === "development";
}
