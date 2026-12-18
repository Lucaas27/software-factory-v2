import { Redirect } from "expo-router";
import { DevScreen } from "../src/dev/dev.screen";
import { devEnabled } from "../src/dev/dev-enabled";

// This route stays in every bundle but is inert in production: with APP_VARIANT=production
// devEnabled() is false and the route redirects home, so the developer screen never renders.
export default function DevRoute() {
  if (!devEnabled()) return <Redirect href="/" />;
  return <DevScreen />;
}
