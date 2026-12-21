// A stand-in for Peruri's e-Meterai service, for the end-to-end test. The
// app under test is pointed at it with the EMETERAI_BASE_* settings, so no
// test can reach Peruri or use a real e-Meterai. Runs until stopped.
//
// A test changes what it does (the quota left, a step that fails) by
// posting to /control; see e2e/support/peruri.ts.

import { startPeruriStandIn } from "../../src/lib/services/emeterai/test-support.ts";

const standIn = await startPeruriStandIn({
  account: {
    password: process.env.E2E_PERURI_PASSWORD ?? "",
    user: process.env.E2E_PERURI_USER ?? "",
  },
  port: Number(process.env.E2E_PERURI_PORT ?? 3102),
});

console.log(`[peruri stand-in] e-Meterai at ${standIn.url}`);

async function stop() {
  await standIn.close();
  process.exit(0);
}

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
