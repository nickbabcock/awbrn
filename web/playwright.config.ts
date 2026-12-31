import { randomBytes } from "node:crypto";
import { defineConfig } from "@playwright/test";

const SITE = "http://localhost:4173";

/**
 * Opens the production build in Chrome, as `mise run preview:web` serves it.
 * Both use the local database, so each run leaves one test account there.
 */
export default defineConfig({
  testDir: "browser",
  outputDir: "node_modules/.playwright",
  forbidOnly: Boolean(process.env.CI),
  timeout: 60_000,
  expect: { timeout: 20_000 },
  use: {
    baseURL: SITE,
    // The installed Chrome, so nothing is downloaded.
    channel: "chrome",
    // The board needs WebGL2, which a machine without a GPU draws in software.
    launchOptions: { args: ["--enable-unsafe-swiftshader"] },
    trace: "retain-on-failure",
  },
  webServer: {
    command: "pnpm run db:migrate && pnpm run preview",
    env: { AUTH_SECRET: randomBytes(32).toString("base64") },
    url: SITE,
    timeout: 180_000,
  },
});
