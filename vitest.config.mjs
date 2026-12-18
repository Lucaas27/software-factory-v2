import { configDefaults, defineConfig } from "vitest/config";

// The app template has its own checks; the factory's tests must not pick up its files.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, "templates/**"] },
});
