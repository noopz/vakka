import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseTaskNotifications,
  discoverTasksDir,
  listBashTasks,
  readBashOutput,
} from "../src/manager/task-registry.js";

const SESSION = "41c94756-f620-4900-89dc-e70cb3a655df";
const KEY = "-Users-test-proj";

describe("parseTaskNotifications", () => {
  test("extracts completed + failed notifications", () => {
    const records = [
      {
        type: "queue-operation",
        operation: "enqueue",
        content:
          "<task-notification><task-id>a123</task-id><tool-use-id>toolu_x</tool-use-id>" +
          '<status>completed</status><summary>Agent "Author X" completed</summary>' +
          "<result>All done.</result>" +
          "<usage><subagent_tokens>86952</subagent_tokens><tool_uses>52</tool_uses><duration_ms>592717</duration_ms></usage>" +
          "</task-notification>",
      },
      {
        type: "queue-operation",
        operation: "enqueue",
        content:
          "<task-notification><task-id>b456</task-id><tool-use-id>toolu_y</tool-use-id>" +
          "<status>failed</status><summary>Background command failed</summary></task-notification>",
      },
      { type: "queue-operation", operation: "remove", content: "" },
    ];
    const map = parseTaskNotifications(records);
    expect(map.size).toBe(2);
    const a = map.get("a123")!;
    expect(a.status).toBe("completed");
    expect(a.toolUseId).toBe("toolu_x");
    expect(a.result).toBe("All done.");
    expect(a.usage).toEqual({ tokens: 86952, toolUses: 52, durationMs: 592717 });
    const b = map.get("b456")!;
    expect(b.status).toBe("failed");
    expect(b.usage).toBeNull();
  });

  test("partial <usage> block (missing sub-tag) yields usage null, not fabricated zeros", () => {
    const records = [
      {
        type: "queue-operation",
        content:
          "<task-notification><task-id>a9</task-id><status>completed</status>" +
          "<usage><subagent_tokens>100</subagent_tokens><tool_uses>5</tool_uses></usage>" + // no duration_ms
          "</task-notification>",
      },
    ];
    const map = parseTaskNotifications(records);
    expect(map.get("a9")?.usage).toBeNull();
  });

  test("malformed block is skipped, others kept", () => {
    const records = [
      { type: "queue-operation", content: "<task-notification>garbage no id</task-notification>" },
      {
        type: "queue-operation",
        content: "<task-notification><task-id>a1</task-id><status>completed</status></task-notification>",
      },
    ];
    const map = parseTaskNotifications(records);
    expect(map.size).toBe(1);
    expect(map.get("a1")?.status).toBe("completed");
  });

  test("parseTaskNotifications maps stopped→killed (was dropped entirely)", () => {
    const map = parseTaskNotifications([
      { type: "queue-operation", content: "<task-notification><task-id>w1</task-id><status>stopped</status></task-notification>" },
    ]);
    expect(map.get("w1")?.status).toBe("killed");
  });
});

describe("discoverTasksDir / listBashTasks", () => {
  let root: string; // projectsRoot
  let tmpRoot: string; // tmp root
  let subDir: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "vakka-pr-"));
    tmpRoot = mkdtempSync(join(tmpdir(), "vakka-tmp-"));
    subDir = join(root, KEY, SESSION, "subagents");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "agent-a1.jsonl"), "{}\n");

    // decoy runner whose symlink points elsewhere
    const decoy = join(tmpRoot, KEY, "decoy-runner", "tasks");
    mkdirSync(decoy, { recursive: true });
    symlinkSync("/nowhere/agent-zz.jsonl", join(decoy, "azz.output"));

    // real runner: a* symlink resolves into our session's subagents dir
    const real = join(tmpRoot, KEY, "real-runner", "tasks");
    mkdirSync(real, { recursive: true });
    symlinkSync(join(subDir, "agent-a1.jsonl"), join(real, "a1.output"));
    writeFileSync(join(real, "b1.output"), "stdout line 1\nstdout line 2\n");
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("discovers the runner whose symlinks point at this session", () => {
    const dir = discoverTasksDir(SESSION, KEY, { projectsRoot: root, tmpRoot });
    expect(dir).toBe(join(tmpRoot, KEY, "real-runner", "tasks"));
  });

  test("lists b* bash tasks only", () => {
    const dir = discoverTasksDir(SESSION, KEY, { projectsRoot: root, tmpRoot })!;
    const bash = listBashTasks(dir);
    expect(bash).toHaveLength(1);
    expect(bash[0].taskId).toBe("b1");
    expect(bash[0].byteSize).toBeGreaterThan(0);
  });

  test("reads bash stdout", () => {
    const dir = discoverTasksDir(SESSION, KEY, { projectsRoot: root, tmpRoot })!;
    expect(readBashOutput(dir, "b1")).toContain("stdout line 1");
    expect(readBashOutput(dir, "bnope")).toBeNull();
  });

  test("refuses to follow an a* symlink (would leak agent jsonl as bash output)", () => {
    const dir = discoverTasksDir(SESSION, KEY, { projectsRoot: root, tmpRoot })!;
    // a1.output is a symlink into the subagents dir — must not be read as bash.
    expect(readBashOutput(dir, "a1")).toBeNull();
  });

  test("no tmp root → null, no throw", () => {
    expect(discoverTasksDir(SESSION, KEY, { projectsRoot: root, tmpRoot: "/no/such" })).toBeNull();
  });
});

// Newer claude: the runner dir IS the session id, and a session can have only
// background bash (b*) with no Task subagent — so there is no a* symlink to
// correlate. Discovery must find the tasks dir by direct path regardless.
describe("discoverTasksDir: direct session-id layout (bash-only, no subagent)", () => {
  const S2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  let root2: string;
  let tmp2: string;

  beforeAll(() => {
    root2 = mkdtempSync(join(tmpdir(), "vakka-pr2-"));
    tmp2 = mkdtempSync(join(tmpdir(), "vakka-tmp2-"));
    // <tmpRoot>/<key>/<sessionId>/tasks with ONLY a bash output — no subagents
    // dir, no symlink. The old symlink walk would return null here.
    const tasks = join(tmp2, KEY, S2, "tasks");
    mkdirSync(tasks, { recursive: true });
    writeFileSync(join(tasks, "bxyz.output"), "bash stdout\n");
  });

  afterAll(() => {
    rmSync(root2, { recursive: true, force: true });
    rmSync(tmp2, { recursive: true, force: true });
  });

  test("finds the tasks dir by session-id path and lists the bash task", () => {
    const dir = discoverTasksDir(S2, KEY, { projectsRoot: root2, tmpRoot: tmp2 });
    expect(dir).toBe(join(tmp2, KEY, S2, "tasks"));
    const bash = listBashTasks(dir!);
    expect(bash).toHaveLength(1);
    expect(bash[0].taskId).toBe("bxyz");
  });
});
