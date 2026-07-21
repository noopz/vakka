import { expect, test } from "bun:test";
import { initDatabase } from "../src/db/schema.js";
import { createSession, updateSessionStatus, getSession } from "../src/db/queries.js";

test("killed is a persistable SessionStatus", () => {
  const db = initDatabase(":memory:");
  createSession(db, { id: "s1", project_path: "/p", model: "opus" });
  updateSessionStatus(db, "s1", "killed");
  expect(getSession(db, "s1")?.status).toBe("killed");
});
