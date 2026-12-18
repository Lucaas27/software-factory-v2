import Constants from "expo-constants";
import { ErrorBoundary as DefaultErrorBoundary, type ErrorBoundaryProps, Stack } from "expo-router";
import * as Updates from "expo-updates";
import { useEffect } from "react";
import { installErrorReporting, reportError } from "../src/errors/report";

// The workflows set this when they publish an update. It is absent in development and in a store build
// that has not had an update yet, and then nothing is reported.
const apiUrl = process.env.EXPO_PUBLIC_API_URL;
const version = Constants.expoConfig?.version ?? "unknown";

if (apiUrl) installErrorReporting({ apiUrl, version, updateId: Updates.updateId });

// Expo Router shows this for an error in any screen. It reports once per error, then shows the default fallback.
export function ErrorBoundary(props: ErrorBoundaryProps) {
  useEffect(() => {
    if (apiUrl) void reportError(props.error, { apiUrl, fatal: false, version, updateId: Updates.updateId });
  }, [props.error]);
  return <DefaultErrorBoundary {...props} />;
}

export default function RootLayout() {
  return <Stack />;
}
