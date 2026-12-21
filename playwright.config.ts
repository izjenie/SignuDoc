import path from "node:path";

import { defineConfig, devices } from "@playwright/test";

// One end-to-end test that walks the whole product against a real Postgres,
// with files on local disk and emails captured to JSON instead of sent.
//
//   npm run db:start   (once, for a local Postgres)
//   npm run test:e2e
//
// The test database is wiped on every run. It must have "e2e" in its name.
//
// The app is built and started in production mode, so the test sees the same
// headers, bundles and Content Security Policy as a real deployment. Set
// E2E_DEV=1 to run against "next dev" instead, which starts faster.
const port = Number(process.env.E2E_PORT ?? 3100);
const baseURL = `http://localhost:${String(port)}`;

export const e2eDatabaseUrl =
  process.env.E2E_DATABASE_URL ??
  "postgres://signudoc:signudoc@127.0.0.1:5432/signudoc_e2e";
export const e2eDataDir = path.resolve(".data", "e2e");
export const e2eOutboxDir = path.join(e2eDataDir, "outbox");
// First-run setup asks for this, as it does on a deployment that sets one.
export const e2eSetupToken = "e2e-setup-token";
// A stand-in for eID Easy, so the test can sign with a qualified
// certificate in the signer's own name without the real service.
const providerPort = Number(process.env.E2E_PROVIDER_PORT ?? port + 1);
// A stand-in for Peruri's e-Meterai service: no test can reach Peruri or
// use a real e-Meterai. The account is made up.
const peruriPort = Number(process.env.E2E_PERURI_PORT ?? port + 2);
const peruriAccount = {
  password: "e2e-not-a-real-password",
  user: "e2e@example.test",
};

export const e2ePeruriUrl = `http://127.0.0.1:${String(peruriPort)}`;

export default defineConfig({
  expect: { timeout: 20_000 },
  forbidOnly: Boolean(process.env.CI),
  fullyParallel: false,
  globalSetup: "./e2e/global-setup.ts",
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { height: 900, width: 1440 },
      },
    },
  ],
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  retries: process.env.CI ? 1 : 0,
  testDir: "./e2e",
  timeout: 180_000,
  use: {
    baseURL,
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command:
        process.env.E2E_DEV === "1"
          ? `npx next dev --port ${String(port)}`
          : `npx next build && npx next start --port ${String(port)}`,
      env: {
        APP_URL: baseURL,
        BETTER_AUTH_SECRET: "e2e-only-secret-not-used-anywhere-else-0123456789",
        BETTER_AUTH_URL: baseURL,
        DATABASE_URL: e2eDatabaseUrl,
        EMAIL_CAPTURE_DIR: e2eOutboxDir,
        EIDEASY_API_URL: `http://127.0.0.1:${String(providerPort)}/eideasy`,
        EIDEASY_CLIENT_ID: "test-client",
        EIDEASY_SECRET: "test-secret",
        EMAIL_DRIVER: "capture",
        // e-Meterai is on, with every one of the service's addresses
        // pointed at the stand-in on this machine.
        EMETERAI_BASE_BACKEND: `${e2ePeruriUrl}/backend`,
        EMETERAI_BASE_FILEUPLOAD: `${e2ePeruriUrl}/fileupload`,
        EMETERAI_BASE_STAMP: `${e2ePeruriUrl}/stamp`,
        EMETERAI_BASE_STAMPV2: `${e2ePeruriUrl}/stampv2`,
        EMETERAI_PASSWORD: peruriAccount.password,
        EMETERAI_USER: peruriAccount.user,
        NEXT_TELEMETRY_DISABLED: "1",
        // The breach check calls an outside service; the test must not.
        PASSWORD_BREACH_CHECK: "off",
        SETUP_TOKEN: e2eSetupToken,
        // "local" unless E2E_STORAGE_DRIVER says otherwise. With "blob" and a
        // BLOB_READ_WRITE_TOKEN in the environment, the same test runs against
        // a real Vercel Blob store, direct browser upload included.
        STORAGE_DRIVER: process.env.E2E_STORAGE_DRIVER ?? "local",
        STORAGE_LOCAL_DIR: path.join(e2eDataDir, "storage"),
        // The page that frames embedded signing in the test is plain http.
        EMBED_ALLOW_HTTP_ORIGINS: "1",
        // The webhook receiver in the test listens on 127.0.0.1.
        WEBHOOK_ALLOW_PRIVATE_URLS: "1",
      },
      reuseExistingServer: false,
      timeout: 300_000,
      // Playwright starts the server before the test database is prepared:
      // on a first run, as in CI, it has no tables at all, and on later runs
      // it holds the last run's data. So the readiness check must be
      // something that never touches the database. A page would remember for
      // a minute that the site is already set up, and an API route can fail
      // outright for want of tables.
      url: `${baseURL}/icon.svg`,
    },
    {
      command:
        "node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON e2e/support/provider-stand-in.ts",
      env: { E2E_PROVIDER_PORT: String(providerPort) },
      reuseExistingServer: false,
      timeout: 60_000,
      url: `http://127.0.0.1:${String(providerPort)}/health`,
    },
    {
      command:
        "node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON e2e/support/peruri-stand-in.ts",
      env: {
        E2E_PERURI_PASSWORD: peruriAccount.password,
        E2E_PERURI_PORT: String(peruriPort),
        E2E_PERURI_USER: peruriAccount.user,
      },
      reuseExistingServer: false,
      timeout: 60_000,
      url: `${e2ePeruriUrl}/health`,
    },
  ],
  workers: 1,
});
