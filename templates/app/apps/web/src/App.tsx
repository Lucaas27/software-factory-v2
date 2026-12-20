import { lazy, type ReactNode, Suspense } from "react";
import { HomeScreen } from "./features/home/home.screen";
// phone-start
import { LandingScreen } from "./features/landing/landing.screen";
import { appName, bundleId, storeCountry, storeLinks } from "./store-links";

// phone-end

// Vite replaces import.meta.env.MODE at build time, so in a production build this is `null` and
// the dev page chunk is never emitted. Only a literal comparison with the constant is removed.
const DevPage = import.meta.env.MODE !== "production" ? lazy(() => import("./dev/DevPage")) : null;

// Three routes, no router library: `/home` is the Home feature and `/dev` is the developer page where it exists. With
// a phone app, `/` is the front page that sends people to it; otherwise every other address shows the Home feature.
// phone-start
const pages: Record<string, () => ReactNode> = {
  "/": () => <LandingScreen name={appName} bundleId={bundleId} links={storeLinks} country={storeCountry} />,
};

// phone-end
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
  // phone-start
  const page = path === "/home" ? undefined : pages[path];
  if (page) {
    return page();
  }
  // phone-end
  return <HomeScreen />;
}
