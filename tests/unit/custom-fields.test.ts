import assert from "node:assert/strict";
import test from "node:test";
import { createFieldRegistry } from "../../src/core/fields";
import { createDefaultPreferences, getViewPreferences, type SunlightPreferences } from "../../src/core/prefs";
import {
  addCustomField,
  removeCustomField,
  updateCustomField,
  validateCustomFieldValue,
} from "../../src/features/tasks/custom-fields";
import { commitCustomFieldEdit, type CellEditHost } from "../../src/features/tasks/table/edit-cell";

function draft(overrides: Partial<{ key: string; label: string; type: string; description: string }> = {}) {
  return {
    key: "estimate",
    label: "预估",
    type: "number" as const,
    ...overrides,
  };
}

test("addCustomField 校验 key、显示名、类型与上限", () => {
  const base = createDefaultPreferences();
  const ok = addCustomField(base, draft());
  assert.equal(ok.ok, true);
  assert.equal(base.customFields.length, 0, "不修改输入偏好对象");
  if (!ok.ok) return;
  assert.equal(ok.preferences.customFields[0]?.key, "estimate");
  assert.equal(ok.preferences.customFields[0]?.label, "预估");
  assert.equal(ok.preferences.customFields[0]?.type, "number");

  const cases: Array<[Parameters<typeof addCustomField>[1], string]> = [
    [draft({ key: "has space" }), "INVALID_KEY"],
    [draft({ key: "where" }), "RESERVED_KEY"],
    [draft({ key: "estimate" }), "DUPLICATE_KEY"],
    [draft({ key: "status" }), "DUPLICATE_KEY"],
    [draft({ key: "label-empty", label: "   " }), "EMPTY_LABEL"],
    [draft({ key: "bad-type", type: "boolean" as unknown as "string" }), "INVALID_TYPE"],
    [draft({ key: "too-long", label: "x".repeat(121) }), "LABEL_TOO_LONG"],
    [draft({ key: "too-long-desc", description: "x".repeat(501) }), "DESCRIPTION_TOO_LONG"],
  ];
  for (const [input, code] of cases) {
    const result = addCustomField(ok.preferences, input);
    assert.equal(result.ok, false, `应拒绝 ${String(input.key)}`);
    if (!result.ok) assert.equal(result.code, code);
  }
});

test("addCustomField 达到 64 个上限后拒绝", () => {
  let prefs: SunlightPreferences = createDefaultPreferences();
  for (let index = 0; index < 64; index += 1) {
    const result = addCustomField(prefs, draft({ key: `field${index}`, label: `字段${index}`, type: "string" }));
    assert.equal(result.ok, true);
    if (result.ok) prefs = result.preferences;
  }
  const overflow = addCustomField(prefs, draft({ key: "field64", label: "溢出", type: "string" }));
  assert.equal(overflow.ok, false);
  if (!overflow.ok) assert.equal(overflow.code, "LIMIT_REACHED");
});

test("updateCustomField 保留 key、禁止改 key", () => {
  const added = addCustomField(createDefaultPreferences(), draft({ description: "初始" }));
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const renamed = updateCustomField(added.preferences, "estimate", {
    key: "estimate",
    label: "工时预估",
    type: "string",
    description: "更新说明",
  });
  assert.equal(renamed.ok, true);
  if (!renamed.ok) return;
  const field = renamed.preferences.customFields[0];
  assert.equal(field?.key, "estimate");
  assert.equal(field?.label, "工时预估");
  assert.equal(field?.type, "string");
  assert.equal(field?.description, "更新说明");

  const immutable = updateCustomField(renamed.preferences, "estimate", draft({ key: "other", label: "改名" }));
  assert.equal(immutable.ok, false);
  if (!immutable.ok) assert.equal(immutable.code, "KEY_IMMUTABLE");

  const missing = updateCustomField(renamed.preferences, "missing", draft({ key: "missing", label: "x" }));
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, "NOT_FOUND");
});

test("removeCustomField 清理视图中的列/筛选/排序引用但保留其它列", () => {
  const added = addCustomField(createDefaultPreferences(), draft());
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const view = getViewPreferences(added.preferences, "tasks");
  const withRefs: SunlightPreferences = {
    ...added.preferences,
    views: {
      ...added.preferences.views,
      tasks: {
        ...view,
        columnOrder: ["title", "custom:estimate", "due"],
        hiddenColumns: ["custom:estimate", "owner"],
        filters: [
          { field: "estimate", operator: "contains", value: "1" },
          { field: "status", operator: "is", value: "todo" },
        ],
        sort: { field: "estimate", dir: "desc" },
      },
    },
  };
  const removed = removeCustomField(withRefs, "estimate");
  assert.equal(removed.ok, true);
  if (!removed.ok) return;
  assert.equal(removed.preferences.customFields.length, 0);
  const next = getViewPreferences(removed.preferences, "tasks");
  assert.deepEqual(next.columnOrder, ["title", "due"]);
  assert.deepEqual(next.hiddenColumns, ["owner"]);
  assert.equal(next.filters.length, 1);
  assert.equal(next.filters[0]?.field, "status");
  assert.equal(next.sort, null);

  const missing = removeCustomField(removed.preferences, "estimate");
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, "NOT_FOUND");
});

test("validateCustomFieldValue 解析空值、数字、日期与列表", () => {
  const empty = validateCustomFieldValue("string", "   ");
  assert.deepEqual(empty, { ok: true, value: undefined, after: "" });

  const text = validateCustomFieldValue("string", "  hi ");
  assert.deepEqual(text, { ok: true, value: "hi", after: "hi" });

  const number = validateCustomFieldValue("number", " 12.5 ");
  assert.deepEqual(number, { ok: true, value: 12.5, after: "12.5" });
  const badNumber = validateCustomFieldValue("number", "abc");
  assert.equal(badNumber.ok, false);
  if (!badNumber.ok) assert.equal(badNumber.code, "EDIT-CUSTOM-NUMBER");

  const date = validateCustomFieldValue("date", "2026-02-28");
  assert.deepEqual(date, { ok: true, value: "2026-02-28", after: "2026-02-28" });
  for (const invalid of ["2026-02-30", "2026-2-3", "2026-13-01", "today"]) {
    const result = validateCustomFieldValue("date", invalid);
    assert.equal(result.ok, false, `应拒绝日期 ${invalid}`);
    if (!result.ok) assert.equal(result.code, "EDIT-CUSTOM-DATE");
  }

  const list = validateCustomFieldValue("string[]", "a， b, ,c ");
  assert.deepEqual(list, { ok: true, value: ["a", "b", "c"], after: "a, b, c" });
  const numbers = validateCustomFieldValue("number[]", "1, 2.5，-3");
  assert.deepEqual(numbers, { ok: true, value: [1, 2.5, -3], after: "1, 2.5, -3" });
  const badList = validateCustomFieldValue("number[]", "1, x");
  assert.equal(badList.ok, false);
  if (!badList.ok) assert.equal(badList.code, "EDIT-CUSTOM-NUMBER");
});

test("字段注册表为自定义字段开放列/筛选/排序/卡片/编辑", () => {
  const added = addCustomField(createDefaultPreferences(), draft());
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const registry = createFieldRegistry({ definitions: added.preferences.customFields });
  const definition = registry.get("estimate");
  assert.ok(definition !== undefined);
  assert.equal(definition.custom, true);
  assert.equal(definition.capabilities.edit, true);
  assert.equal(definition.capabilities.column, true);
  assert.equal(definition.capabilities.filter, true);
  assert.equal(definition.capabilities.sort, true);
  assert.equal(definition.capabilities.card, true);
  assert.equal(definition.capabilities.sum, true);

});

test("commitCustomFieldEdit 拒绝未声明 key 与非法值，且不触碰宿主", async () => {
  let touched = false;
  const host: CellEditHost = {
    vault: {
      read: async () => {
        touched = true;
        return "";
      },
      process: async () => {
        touched = true;
        return "";
      },
    },
    fileManager: {
      processFrontMatter: async () => {
        touched = true;
      },
    },
  };
  const undeclared = await commitCustomFieldEdit(host, "tasks/a.md", "estimate", "1");
  assert.equal(undeclared.ok, false);
  if (!undeclared.ok) assert.equal(undeclared.code, "EDIT-FIELD-UNSUPPORTED");

  const invalid = await commitCustomFieldEdit(
    { ...host, customFields: [{ key: "estimate", label: "预估", type: "number" }] },
    "tasks/a.md",
    "estimate",
    "abc",
  );
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.code, "EDIT-CUSTOM-NUMBER");
  assert.equal(touched, false);
});
