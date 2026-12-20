import { lazy, Suspense } from "react";
import { HomeScreen } from "./features/home/home.screen";
import { LandingScreen } from "./features/landing/landing.screen";
import { appName, bundleId, storeCountry, storeLinks } from "./store-links";

// Vite replaces import.meta.env.MODE at build time, so in a production build this is `null` and
// the dev page chunk is never emitted. Only a literal comparison with the constant is removed.
const DevPage = import.meta.env.MODE !== "production" ? lazy(() => import("./dev/DevPage")) : null;

// Three routes, no router library: `/` sends people to the app, `/home` is the Home feature, and `/dev` is the
// developer page where it exists.
export function App({
  path = window.location.pathname,
  mode = import.meta.env.MODE,
}: {
  path?: string;
  mode?: string;
}) {
  if (path === "/dev" && DevPage && mode !== "production") {
    return (
      <Suspense fallback={null}>
        <DevPage mode={mode} />
      </Suspense>
    );
  }
  if (path === "/home") {
    return <HomeScreen />;
  }
  return <LandingScreen name={appName} bundleId={bundleId} links={storeLinks} country={storeCountry} />;
}
