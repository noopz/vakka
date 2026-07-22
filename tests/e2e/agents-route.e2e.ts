import { test, expect } from "@playwright/test";
import { FIX_ID } from "./agents-fixture-server.js";

// Auth: App.tsx trusts a legacy bearer token in sessionStorage (no verify flow).
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("vakka-token", "e2e");
    localStorage.removeItem("vakka-device-id");
    localStorage.removeItem("vakka-device-secret");
  });
  await page.goto(`/agents/${FIX_ID}`);
});

test("swarm view is the default for a session with a run", async ({ page }) => {
  await expect(page.locator(".swarm-col")).toHaveCount(3);
  await expect(page.locator(".swarm-step")).toHaveCount(3);
  await expect(page.locator(".agent-card")).toHaveCount(3);
  await expect(page.locator(".swarm-iter-badge").first()).toBeVisible(); // round-2 badge
  await expect(page.getByText(/peak/i).first()).toBeVisible();
});

test("run picker lists both runs and defaults to the most recent", async ({ page }) => {
  const sel = page.locator("select");
  await expect(sel.locator("option")).toHaveCount(2);
  await expect(sel).toHaveValue(/wf_live-002/); // most recent
});

test("session-list swarm chip is shown", async ({ page }) => {
  await expect(page.locator(".swarm-chip").first()).toBeVisible();
});

test("Tree toggle renders the nested tree", async ({ page }) => {
  await page.getByRole("button", { name: "Tree", exact: true }).click();
  await expect(page.locator(".agent-card")).toHaveCount(0);
  await expect(page.locator(".agent-row")).toHaveCount(8); // session+2wf+3agents+nested+bash
});

test("HONESTY: session root has Interrupt+Kill; agents are observe-only; bash is best-effort", async ({ page }) => {
  await page.getByRole("button", { name: "Tree", exact: true }).click();
  const insp = page.locator(".agents-inspector");

  // session root → real controls
  await page.locator(".agent-row", { hasText: "session —" }).click();
  await expect(insp.getByRole("button", { name: /interrupt/i })).toBeVisible();
  await expect(insp.getByRole("button", { name: /^kill$/i })).toBeVisible();

  // agent node → observe-only, NO per-agent kill/interrupt
  await page.locator(".agent-row", { hasText: "Verify: pty-lock" }).click();
  await expect(insp.getByText(/in-process|observe-only|no per-agent/i)).toBeVisible();
  await expect(insp.getByRole("button", { name: /^kill$/i })).toHaveCount(0);
  await expect(insp.getByRole("button", { name: /interrupt/i })).toHaveCount(0);

  // bash node → best-effort request-stop only
  await page.locator(".agent-row", { hasText: "bun test --watch" }).click();
  await expect(insp.getByRole("button", { name: /request stop/i })).toBeVisible();
  await expect(insp.getByRole("button", { name: /^kill$/i })).toHaveCount(0);
});
