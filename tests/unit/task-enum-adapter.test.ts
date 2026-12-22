import assert from "node:assert/strict";
import test from "node:test";
import { EnumCatalog, resolveEnumSymbol } from "../../src/core/enums";
import { VaultIndex, type VaultIndexSource } from "../../src/core/index/vault-index";
import { evaluateQuery } from "../../src/core/query/evaluate";
import {
  TASK_PRIORITY_VALUES,
  TASK_STATUS_VALUES,
  emptyTaskFrontmatter,
  isTaskPriority,
  isTaskStatus,
  validateTaskFrontmatter,
} from "../../src/features/tasks/schema";
import { planTaskWrite } from "../../src/features/tasks/migrate";
import { validateCellValue } from "../../src/features/tasks/table/edit-cell";

function task(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...emptyTaskFrontmatter(), ...overrides };
}

test("不注入枚举目录时，任务校验与旧硬编码值域完全一致", () => {
  for (const status of TASK_STATUS_VALUES) {
    assert.equal(validateTaskFrontmatter(task({ status })).ok, true);
    assert.equal(isTaskStatus(status), true);
  }
  for (const priority of TASK_PRIORITY_VALUES) {
    assert.equal(validateTaskFrontmatter(task({ priority })).ok, true);
    assert.equal(isTaskPriority(priority), true);
  }
  const unknownStatus = validateTaskFrontmatter(task({ status: "archived" }));
  assert.equal(unknownStatus.ok, false);
  if (!unknownStatus.ok) {
    assert.deepEqual(unknownStatus.errors, [{ field: "status", reason: "unknown-enum" }]);
  }
  const unknownPriority = validateTaskFrontmatter(task({ priority: "P9" }));
  assert.equal(unknownPriority.ok, false);
  if (!unknownPriority.ok) {
    assert.deepEqual(unknownPriority.errors, [{ field: "priority", reason: "unknown-enum" }]);
  }
  assert.equal(validateTaskFrontmatter(task({ status: 3 })).ok, false);
  assert.equal(isTaskStatus("archived"), false);
  assert.equal(isTaskPriority("P4"), false);

  // 默认种子目录与原硬编码兼容。
  const defaultCatalog = EnumCatalog.default();
  assert.equal(validateTaskFrontmatter(task(), { enumCatalog: defaultCatalog }).ok, true);
  assert.equal(validateTaskFrontmatter(task({ status: "wip" }), { enumCatalog: defaultCatalog }).ok, false);
});

test("注入目录后任务校验接受新增值并拒绝未配置值，默认旧数据仍可校验", () => {
  const catalog = EnumCatalog.default()
    .addValue("status", { value: "archived", label: "已归档" })
    .addValue("priority", { value: "P4", label: "最低" });
  assert.equal(validateTaskFrontmatter(task({ status: "archived" }), { enumCatalog: catalog }).ok, true);
  assert.equal(validateTaskFrontmatter(task({ priority: "P4" }), { enumCatalog: catalog }).ok, true);
  assert.equal(validateTaskFrontmatter(task({ status: "wip" }), { enumCatalog: catalog }).ok, false);
  assert.equal(validateTaskFrontmatter(task({ priority: "P9" }), { enumCatalog: catalog }).ok, false);

  // 删除在用值只改配置：带目录校验会报 unknown-enum，但不传目录的旧校验与任务对象不变。
  const edited = EnumCatalog.default().removeValue("status", "done");
  const doneTask = task({ status: "done" });
  const snapshot = JSON.stringify(doneTask);
  const withLock = validateTaskFrontmatter(doneTask, { enumCatalog: edited });
  assert.equal(withLock.ok, false);
  if (!withLock.ok) {
    assert.deepEqual(withLock.errors, [{ field: "status", reason: "unknown-enum" }]);
  }
  assert.equal(validateTaskFrontmatter(doneTask).ok, true);
  assert.equal(JSON.stringify(doneTask), snapshot);
  // 配置了的状态仍被接受；移除的值不被强制补成默认值。
  assert.equal(validateTaskFrontmatter(task({ status: "doing" }), { enumCatalog: edited }).ok, true);
});

test("planTaskWrite 可选注入枚举目录，坏值仍不产生可写计划", () => {
  const catalog = EnumCatalog.default().addValue("status", { value: "review", label: "评审中" });
  const customTask = task({ status: "review" });
  const customInput = JSON.stringify(customTask);

  const defaultPlan = planTaskWrite(customTask);
  assert.equal(defaultPlan.ok, false);
  if (!defaultPlan.ok) {
    assert.equal(defaultPlan.reason, "invalid-frontmatter");
  }
  assert.equal(JSON.stringify(customTask), customInput);

  const allowed = planTaskWrite(customTask, { enumCatalog: catalog });
  assert.equal(allowed.ok, true);
  if (allowed.ok) {
    assert.equal(allowed.frontmatter.status, "review");
    assert.deepEqual(allowed.validation, { ok: true });
  }
  assert.equal(JSON.stringify(customTask), customInput);

  const rejected = planTaskWrite(task({ status: "not-configured" }), { enumCatalog: catalog });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.reason, "invalid-frontmatter");
    assert.deepEqual("errors" in rejected ? rejected.errors : [], [{ field: "status", reason: "unknown-enum" }]);
  }

  const future = planTaskWrite(task({ schemaVersion: 3 }), { enumCatalog: catalog });
  assert.equal(future.ok, false);
  if (!future.ok) {
    assert.equal(future.reason, "future-version");
  }
});

test("validateCellValue 不传目录保持旧行为，传目录使用自定义值域", () => {
  assert.deepEqual(validateCellValue("status", "todo"), { ok: true, value: "todo" });
  const oldStatus = validateCellValue("status", "review");
  assert.equal(oldStatus.ok, false);
  if (!oldStatus.ok) {
    assert.equal(oldStatus.code, "EDIT-STATUS-ENUM");
  }
  assert.deepEqual(validateCellValue("priority", "P1"), { ok: true, value: "P1" });
  assert.equal(validateCellValue("priority", "P4").ok, false);
  assert.equal(validateCellValue("due", "2026-02-28").ok, true);
  assert.equal(validateCellValue("due", "2026-02-30").ok, false);

  const catalog = EnumCatalog.default()
    .addValue("status", { value: "review", label: "评审中" })
    .addValue("priority", { value: "P4", label: "最低" })
    .removeValue("status", "todo");
  assert.deepEqual(validateCellValue("status", " review ", catalog), { ok: true, value: "review" });
  assert.deepEqual(validateCellValue("priority", "P4", catalog), { ok: true, value: "P4" });
  // 已删除的定义不再接受写入；但旧任务值本身没有被改动，也不是默认值补写。
  const removed = validateCellValue("status", "todo", catalog);
  assert.equal(removed.ok, false);
  if (!removed.ok) {
    assert.equal(removed.code, "EDIT-STATUS-ENUM");
  }
  assert.equal(validateCellValue("status", "wip", catalog).ok, false);
  assert.equal(validateCellValue("priority", "P9", catalog).ok, false);
  // 目录缺少对应枚举时回退旧值域，不把全部编辑锁死。
  assert.deepEqual(validateCellValue("status", "todo", EnumCatalog.default().withoutEnum("status")), {
    ok: true,
    value: "todo",
  });
});

test("已删除或未知的在用值仍可筛选、可见，并可改为当前配置值", () => {
  const edited = EnumCatalog.default().removeValue("status", "done");
  const snapshots: Record<string, Record<string, unknown>> = {
    "tasks/legacy.md": { status: "wip", title: "旧值任务" },
    "tasks/removed.md": { status: "done", title: "已删除定义的在用值" },
    "tasks/current.md": { status: "doing", title: "当前值" },
  };
  const before = JSON.stringify(snapshots);
  const source: VaultIndexSource = {
    listPaths: () => Object.keys(snapshots),
    load: (path) => {
      const frontmatter = snapshots[path];
      return frontmatter === undefined ? null : { frontmatter, bad: false };
    },
  };
  const index = new VaultIndex({ source });
  index.rebuild();

  for (const legacy of ["wip", "done"]) {
    const result = evaluateQuery(`from "tasks"\nwhere status = "${legacy}"`, index);
    assert.equal(result.error, undefined);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.frontmatter?.status, legacy);
  }
  assert.deepEqual(
    edited.options("status", ["wip", "done"]).filter((item) => !item.configured).map((item) => item.value),
    ["wip", "done"],
  );
  assert.equal(resolveEnumSymbol(edited.get("status")!, "wip", { mode: "emoji" }).accessibleLabel, "状态：wip");
  // 可修：把旧值改为当前配置值通过编辑校验；任务对象本身没有被查询或配置改写。
  assert.deepEqual(validateCellValue("status", "doing", edited), { ok: true, value: "doing" });
  assert.equal(JSON.stringify(snapshots), before);
});
