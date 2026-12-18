import { Redirect } from "expo-router";
import { DevScreen } from "../src/dev/dev.screen";
import { devEnabled } from "../src/dev/dev-enabled";

// Production bundles do not contain this file (metro.config.js blocks it). The check below is a
// second guard for builds where the file is present, such as the local dev server and staging.
export default function DevRoute() {
  if (!devEnabled()) return <Redirect href="/" />;
  return <DevScreen />;
}
