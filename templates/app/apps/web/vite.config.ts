import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Modes: `vite build` is production, `vite build --mode staging` is the staging deploy.
// The /dev page exists in every mode except production (see src/App.tsx).
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  build: { sourcemap: mode === "staging" },
  test: {
    environment: "jsdom",
    setupFiles: ["src/test-setup.ts"],
    include: ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.ts"],
    // The bundle test runs a real build.
    testTimeout: 60_000,
  },
}));
