import { lazy, Suspense } from "react";
import { HomeScreen } from "./features/home/home.screen";

// Vite replaces import.meta.env.MODE at build time, so in a production build this is `null` and
// the dev page chunk is never emitted. Only a literal comparison with the constant is removed.
const DevPage = import.meta.env.MODE !== "production" ? lazy(() => import("./dev/DevPage")) : null;

// Two routes, no router library: `/` is Home, `/dev` is the developer page where it exists.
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
  return <HomeScreen />;
}
