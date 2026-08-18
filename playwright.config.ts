import { defineConfig } from "@playwright/test";
// e2e for the Agents/Swarm UI. The fixture server builds public/ then serves the
// real frontend + deterministic /api (no manager/broker). Run: `bun run test:e2e`
// (first time: `bunx playwright install chromium`).
export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "**/*.e2e.ts",
  use: { baseURL: "http://localhost:8791" },
  webServer: {
    command: "bun run build:frontend && PORT=8791 bun run tests/e2e/agents-fixture-server.ts",
    port: 8791,
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
