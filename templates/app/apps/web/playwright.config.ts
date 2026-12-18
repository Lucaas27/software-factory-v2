import { defineConfig } from "@playwright/test";

// Not part of `npm run check`: the workflows run it after a merge to main.
// With BASE_URL set (for example the deployed staging Worker) it tests that address and starts no server.
const baseURL = process.env.BASE_URL ?? "http://localhost:4173";

export default defineConfig({
  testDir: "e2e",
  use: { baseURL },
  webServer: process.env.BASE_URL
    ? undefined
    : {
        command: "npm run build:staging && npm run preview -- --port 4173 --strictPort",
        url: baseURL,
        reuseExistingServer: !process.env.CI,
      },
});
