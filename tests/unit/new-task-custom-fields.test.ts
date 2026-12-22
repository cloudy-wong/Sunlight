import assert from "node:assert/strict";
import test from "node:test";
import type { CustomFieldPreference } from "../../src/core/prefs/schema";
import { newTask, taskNoteText, type NewTaskHost } from "../../src/features/tasks/new-task-command";

const definitions: CustomFieldPreference[] = [
  { key: "t34_points", label: "T34 得分", type: "number", description: "分数" },
  { key: "t34_skills", label: "T34 技能", type: "string[]", description: "技能" },
];

function memoryHost(): { files: Map<string, string>; host: NewTaskHost } {
  const files = new Map<string, string>();
  return {
    files,
    host: {
      exists: async (path) => files.has(path),
      read: async (path) => files.get(path) ?? "",
      write: async (path, text) => {
        files.set(path, text);
      },
    },
  };
}

test("taskNoteText 保留必备键并在其后写入自定义字段 YAML", () => {
  const text = taskNoteText("AAA", [
    { key: "t34_points", value: 7 },
    { key: "t34_skills", value: ["alpha", "beta"] },
  ]);
  assert.match(text, /^---\ntype: task\n/);
  assert.match(text, /t34_points: 7\n/);
  assert.match(text, /t34_skills:\n  - alpha\n  - beta\n/);
  assert.match(text, /---\n\n# AAA\n$/);
  assert.match(text, /status: todo\n/);
});

test("newTask 用偏好定义校验并写入自定义字段值", async () => {
  const { files, host } = memoryHost();
  const result = await newTask(host, "With Custom", "tasks", {
    definitions,
    values: { t34_points: "9", t34_skills: "one, two" },
  });
  assert.equal(result.ok, true);
  assert.equal(result.written, 1);
  assert.equal(result.code, "");
  const written = files.get("tasks/With Custom.md") ?? "";
  assert.match(written, /t34_points: 9\n/);
  assert.match(written, /t34_skills:\n  - one\n  - two\n/);
  assert.equal(/legacyUnknown/.test(written), false);
});

test("newTask 空自定义值不写键；非法数字拒绝且不创建文件", async () => {
  const okCase = memoryHost();
  const ok = await newTask(okCase.host, "Empty Custom", "tasks", {
    definitions,
    values: { t34_points: "  " },
  });
  assert.equal(ok.ok, true);
  assert.equal(/t34_points/.test(okCase.files.get("tasks/Empty Custom.md") ?? ""), false);

  const badCase = memoryHost();
  const bad = await newTask(badCase.host, "Bad Custom", "tasks", {
    definitions,
    values: { t34_points: "abc" },
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "F9_CUSTOM_INVALID");
  assert.equal(bad.written, 0);
  assert.equal(badCase.files.size, 0);
});

test("newTask 同名冲突仍拒绝（与自定义字段无关）", async () => {
  const { files, host } = memoryHost();
  files.set("tasks/Exists.md", "---\ntype: task\n---\n");
  const result = await newTask(host, "Exists", "tasks", {
    definitions,
    values: { t34_points: "5" },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "F9_FILE_EXISTS");
  assert.equal(result.written, 0);
});
