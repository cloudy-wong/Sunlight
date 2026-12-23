import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PAGE_SIZE,
  MAX_FILTER_PREFERENCES,
  MAX_PAGE_SIZE,
  PREFERENCE_SCHEMA_VERSION,
  PreferenceAdapter,
  PreferenceError,
  createDefaultPreferences,
  createDefaultViewPreferences,
  createFilePreferenceStorage,
  createMemoryPreferenceStorage,
  getViewPreferences,
  migratePreferences,
  serializePreferences,
  type PreferenceErrorCode,
  type PreferenceIssue,
  type PreferenceIssueCode,
  type PreferenceStorage,
  type PreferenceStorageKey,
  type SunlightPreferences,
  type ViewPreferences,
} from "../../src/core/prefs";

function withView(
  prefs: SunlightPreferences,
  id: string,
  overrides: Partial<ViewPreferences> = {},
): SunlightPreferences {
  return {
    ...prefs,
    views: {
      ...prefs.views,
      [id]: { ...getViewPreferences(prefs, id), ...overrides },
    },
  };
}

function issueCodes(issues: readonly PreferenceIssue[]): PreferenceIssueCode[] {
  return issues.map((issue) => issue.code);
}

function assertHasIssue(issues: readonly PreferenceIssue[], code: PreferenceIssueCode): void {
  assert.ok(
    issues.some((issue) => issue.code === code),
    `expected issue ${code}, got: ${issueCodes(issues).join(", ")}`,
  );
}

async function expectPreferenceError(
  promise: Promise<unknown>,
  code: PreferenceErrorCode,
): Promise<PreferenceError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof PreferenceError, `expected PreferenceError ${code}`);
  assert.equal(caught.code, code);
  return caught;
}

function createFaultyStorage(initial: Partial<Record<PreferenceStorageKey, string | null>> = {}): {
  storage: PreferenceStorage;
  memory: ReturnType<typeof createMemoryPreferenceStorage>;
  faults: { read: boolean; failWrite: ((key: PreferenceStorageKey) => boolean) | null };
} {
  const memory = createMemoryPreferenceStorage(initial);
  const faults = {
    read: false,
    failWrite: null as ((key: PreferenceStorageKey) => boolean) | null,
  };
  const storage: PreferenceStorage = {
    async read(key) {
      if (faults.read) {
        throw new Error("disk read denied");
      }
      return memory.read(key);
    },
    async write(key, value) {
      if (faults.failWrite?.(key)) {
        throw new Error("disk write denied");
      }
      await memory.write(key, value);
    },
    async remove(key) {
      await memory.remove(key);
    },
  };
  return { storage, memory, faults };
}

test("prefs: defaults are versioned, deeply frozen and neutral per view", () => {
  const prefs = createDefaultPreferences();
  assert.equal(prefs.schemaVersion, PREFERENCE_SCHEMA_VERSION);
  assert.deepEqual(prefs.views, {});
  assert.equal(prefs.customFields.length, 0);
  assert.equal(Object.isFrozen(prefs), true);
  assert.equal(Object.isFrozen(prefs.enums), true);
  assert.equal(Object.isFrozen(prefs.enums.enums), true);
  const enumDefinition = prefs.enums.enums[0];
  assert.ok(enumDefinition !== undefined);
  assert.equal(Object.isFrozen(enumDefinition), true);
  assert.equal(Object.isFrozen(enumDefinition.values[0]), true);

  const firstDefaultView = getViewPreferences(prefs, "tasks");
  const secondDefaultView = getViewPreferences(prefs, "tasks");
  assert.deepEqual(firstDefaultView, createDefaultViewPreferences());
  assert.equal(firstDefaultView.pageSize, DEFAULT_PAGE_SIZE);
  assert.equal(firstDefaultView.sort, null);
  assert.equal(firstDefaultView.filters.length, 0);
  assert.notEqual(firstDefaultView, secondDefaultView);

  const migration = migratePreferences(prefs);
  assert.equal(migration.migrated, false);
  assert.equal(migration.locked, false);
  assert.equal(migration.sourceVersion, PREFERENCE_SCHEMA_VERSION);
  assert.equal(migration.issues.length, 0);
  assert.deepEqual(migration.prefs, prefs);
});

test("prefs: save/load round-trips views, filters, sort, enums and custom fields", async () => {
  const storage = createMemoryPreferenceStorage();
  const adapter = new PreferenceAdapter(storage);
  const initial = await adapter.load();
  assert.equal(initial.status, "defaults");
  assert.equal(initial.persisted, false);
  assert.equal(initial.readOnly, false);
  assert.equal(initial.raw, null);
  assert.deepEqual(initial.prefs, createDefaultPreferences());

  const next = withView(initial.prefs, "tasks", {
    mode: "table",
    columnOrder: ["file.name", "status", "priority"],
    hiddenColumns: ["due"],
    sort: { field: "status", dir: "desc" },
    filters: [
      { field: "status", operator: "=", value: "doing" },
      { field: "priority", operator: "in", value: ["P0", "P1"] },
      { field: "score", operator: ">", value: 3 },
      { field: "note", operator: "contains", value: null },
    ],
    pageSize: 50,
  });
  const combined: SunlightPreferences = {
    ...withView(next, "projects", { mode: "board", pageSize: 80 }),
    customFields: [
      { key: "team", label: "负责团队", type: "string", description: "owner" },
      { key: "estimate", label: "估点", type: "number" },
    ],
  };
  const saved = await adapter.save(combined);
  assert.deepEqual(saved, combined);
  assert.equal(Object.isFrozen(saved), true);
  assert.equal(Object.isFrozen(saved.views.tasks), true);
  assert.equal(Object.isFrozen(saved.views.tasks.filters), true);
  assert.equal(Object.isFrozen(saved.views.tasks.filters[1]?.value), true);

  const raw = storage.snapshot().preferences;
  assert.ok(raw !== null);
  assert.equal(raw, serializePreferences(combined));
  assert.ok(raw.endsWith("\n"));
  assert.equal(storage.snapshot().recovery, null);
  assert.deepEqual(JSON.parse(raw), combined);

  const reloaded = await new PreferenceAdapter(storage).load();
  assert.equal(reloaded.status, "ok");
  assert.equal(reloaded.persisted, true);
  assert.equal(reloaded.readOnly, false);
  assert.equal(reloaded.recoveryArchived, false);
  assert.equal(reloaded.issues.length, 0);
  assert.equal(reloaded.raw, raw);
  assert.deepEqual(reloaded.prefs, combined);
  assert.equal(storage.snapshot().recovery, null);

  assert.throws(
    () => serializePreferences({ ...combined, schemaVersion: 2 as never }),
    (error: unknown) => error instanceof PreferenceError && error.code === "INVALID_PREFERENCES",
  );
  assert.throws(
    () => serializePreferences({ views: {} } as never),
    (error: unknown) => error instanceof PreferenceError && error.code === "INVALID_PREFERENCES",
  );
});

test("prefs: current-schema bad values fall back per field, are reported, archived and normalized", async () => {
  const dirtyRaw = JSON.stringify({
    schemaVersion: 1,
    views: {
      tasks: {
        mode: "Bad Mode",
        columnOrder: ["file.name", "file.name", "bad key", "", "due"],
        hiddenColumns: "due",
        sort: { field: "status", dir: "sideways", extra: 1 },
        filters: [
          { field: "status", operator: "~=", value: "doing" },
          { field: "priority", operator: "in", value: ["P0", 3] },
          { field: "score", operator: ">", value: 2 },
          { field: "note", operator: "contains", value: "hello\u0001" },
          { field: "status", operator: "=" },
          "bad",
          { field: "depends", op: "=", value: "x" },
        ],
        pageSize: MAX_PAGE_SIZE + 1,
        extra: "ignored",
      },
      BadId: { mode: "table" },
      constructor: { mode: "table" },
      empty: { mode: "board" },
    },
    enums: { version: 1, enums: "broken" },
    customFields: [
      { key: "file.name", label: "核心", type: "string" },
      { key: "status", label: "核心状态", type: "string" },
      { key: "team", label: " Team ", type: "string", description: " owner team ", extra: 1 },
      { key: "team", label: "重复", type: "number" },
      { key: "bad key", label: "坏键", type: "string" },
      { key: "custom_label", label: "   ", type: "string" },
      { key: "custom_score", label: "评分", type: "number" },
      { key: "labels", label: "标签集", type: "nope" },
    ],
  });
  const storage = createMemoryPreferenceStorage({ preferences: dirtyRaw });
  const adapter = new PreferenceAdapter(storage);

  const loaded = await adapter.load();
  assert.equal(loaded.status, "recovered");
  assert.equal(loaded.readOnly, false);
  assert.equal(loaded.persisted, true);
  assert.equal(loaded.recoveryArchived, true);
  assert.equal(loaded.sourceVersion, 1);
  assert.ok(loaded.raw === dirtyRaw);
  assert.equal(storage.snapshot().recovery, dirtyRaw);
  assert.notEqual(storage.snapshot().preferences, dirtyRaw);

  const tasks = loaded.prefs.views.tasks;
  assert.ok(tasks !== undefined);
  assert.equal(tasks.mode, "default");
  assert.deepEqual(tasks.columnOrder, ["file.name", "due"]);
  assert.deepEqual(tasks.hiddenColumns, []);
  assert.deepEqual(tasks.sort, { field: "status", dir: "asc" });
  assert.equal(tasks.filters.length, 1);
  assert.deepEqual(tasks.filters[0], { field: "score", operator: ">", value: 2 });
  assert.equal(tasks.pageSize, DEFAULT_PAGE_SIZE);
  assert.equal(loaded.prefs.views.BadId, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(loaded.prefs.views, "constructor"), false);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.deepEqual(loaded.prefs.views.empty, { ...createDefaultViewPreferences(), mode: "board" });
  assert.deepEqual(
    loaded.prefs.customFields.map((field) => field.key),
    ["team", "custom_score"],
  );
  assert.equal(loaded.prefs.customFields[0]?.label, "Team");
  assert.equal(loaded.prefs.customFields[0]?.description, "owner team");

  for (const code of [
    "UNKNOWN_FIELD",
    "INVALID_VIEW_MODE",
    "INVALID_COLUMN_LIST",
    "DUPLICATE_COLUMN",
    "INVALID_COLUMN_ID",
    "INVALID_SORT_DIRECTION",
    "INVALID_FILTER_OPERATOR",
    "INVALID_FILTER_VALUE",
    "INVALID_FILTER",
    "INVALID_VIEW_ID",
    "INVALID_PAGE_SIZE",
    "INVALID_ENUMS",
    "DUPLICATE_CUSTOM_FIELD",
    "INVALID_CUSTOM_FIELD_KEY",
    "INVALID_CUSTOM_FIELD_LABEL",
    "INVALID_CUSTOM_FIELD_TYPE",
  ] as const) {
    assertHasIssue(loaded.issues, code);
  }

  const normalized = JSON.parse(storage.snapshot().preferences ?? "null") as unknown;
  const pure = migratePreferences(JSON.parse(dirtyRaw));
  assert.deepEqual(loaded.prefs, pure.prefs);
  assert.deepEqual(normalized, loaded.prefs);
  const again = migratePreferences(loaded.prefs);
  assert.equal(again.migrated, false);
  assert.equal(again.issues.length, 0);
  assert.deepEqual(again.prefs, loaded.prefs);

  const secondLoad = await adapter.load();
  assert.equal(secondLoad.status, "ok");
  assert.equal(secondLoad.issues.length, 0);
  assert.deepEqual(secondLoad.prefs, loaded.prefs);
  assert.equal(storage.snapshot().recovery, dirtyRaw);
});

test("prefs: partial current schema fills missing fields, preserves valid ones and persists normalized form", async () => {
  const partialRaw = JSON.stringify({
    schemaVersion: 1,
    views: {
      tasks: {
        mode: "board",
        sort: { field: "file.name", dir: "desc" },
        pageSize: 1,
      },
    },
  });
  const migration = migratePreferences(JSON.parse(partialRaw));
  assert.equal(migration.locked, false);
  assert.equal(migration.migrated, false);
  assert.equal(migration.sourceVersion, 1);
  for (const field of ["columnOrder", "hiddenColumns", "filters"]) {
    assertHasIssue(
      migration.issues.filter((issue) => issue.path === `preferences.views.tasks.${field}`),
      "MISSING_FIELD",
    );
  }
  assert.ok(migration.issues.some((issue) => issue.path === "preferences.enums" && issue.code === "MISSING_FIELD"));
  assert.ok(
    migration.issues.some((issue) => issue.path === "preferences.customFields" && issue.code === "MISSING_FIELD"),
  );
  assert.deepEqual(migration.prefs.views.tasks, {
    ...createDefaultViewPreferences(),
    mode: "board",
    sort: { field: "file.name", dir: "desc" },
    pageSize: 1,
  });

  const storage = createMemoryPreferenceStorage({ preferences: partialRaw });
  const adapter = new PreferenceAdapter(storage);
  const loaded = await adapter.load();
  assert.equal(loaded.status, "recovered");
  assert.equal(loaded.persisted, true);
  assert.equal(loaded.recoveryArchived, true);
  assert.equal(storage.snapshot().recovery, partialRaw);
  assert.deepEqual(loaded.prefs, migration.prefs);
  assert.deepEqual(JSON.parse(storage.snapshot().preferences ?? "null"), migration.prefs);
  const reloaded = await adapter.load();
  assert.equal(reloaded.status, "ok");
  assert.equal(reloaded.issues.length, 0);
});

test("prefs: legacy v0 migrates idempotently, including op alias and symbol modes", async () => {
  const defaults = createDefaultPreferences();
  const legacy = {
    mode: "table",
    columnOrder: ["due", "file.name"],
    hiddenColumns: ["priority"],
    sort: { field: "due", dir: "desc" },
    filters: [
      { field: "status", op: "=", value: "doing" },
      { field: "priority", operator: "in", value: ["P0", "P1"] },
    ],
    pageSize: 25,
    enums: defaults.enums,
    symbols: { status: "emoji", priority: "icon" },
    customFields: [{ key: "team", label: "Team", type: "string", description: "team owner" }],
    legacyUnknown: true,
  };
  const migration = migratePreferences(legacy);
  assert.equal(migration.sourceVersion, 0);
  assert.equal(migration.migrated, true);
  assert.equal(migration.locked, false);
  assert.equal(migration.prefs.schemaVersion, 1);
  assertHasIssue(migration.issues, "UNKNOWN_FIELD");

  const tasks = migration.prefs.views.tasks;
  assert.ok(tasks !== undefined);
  assert.equal(tasks.mode, "table");
  assert.deepEqual(tasks.columnOrder, ["due", "file.name"]);
  assert.deepEqual(tasks.hiddenColumns, ["priority"]);
  assert.deepEqual(tasks.sort, { field: "due", dir: "desc" });
  assert.deepEqual(tasks.filters, [
    { field: "status", operator: "=", value: "doing" },
    { field: "priority", operator: "in", value: ["P0", "P1"] },
  ]);
  assert.equal(tasks.pageSize, 25);
  assert.equal(migration.prefs.enums.enums.find((item) => item.id === "status")?.displayMode, "emoji");
  assert.equal(migration.prefs.enums.enums.find((item) => item.id === "priority")?.displayMode, "icon");
  assert.deepEqual(migration.prefs.customFields, [
    { key: "team", label: "Team", type: "string", description: "team owner" },
  ]);

  const again = migratePreferences(migration.prefs);
  assert.equal(again.migrated, false);
  assert.equal(again.sourceVersion, 1);
  assert.equal(again.locked, false);
  assert.equal(again.issues.length, 0);
  assert.deepEqual(again.prefs, migration.prefs);

  const numbered = migratePreferences({ ...legacy, schemaVersion: 0 });
  assert.equal(numbered.sourceVersion, 0);
  assert.equal(numbered.migrated, true);
  assert.deepEqual(numbered.prefs, migration.prefs);

  const rawLegacy = JSON.stringify(legacy);
  const storage = createMemoryPreferenceStorage({ preferences: rawLegacy });
  const adapter = new PreferenceAdapter(storage);
  const loaded = await adapter.load();
  assert.equal(loaded.status, "migrated");
  assert.equal(loaded.readOnly, false);
  assert.equal(loaded.persisted, true);
  assert.equal(loaded.recoveryArchived, true);
  assert.equal(loaded.sourceVersion, 0);
  assert.deepEqual(loaded.prefs, migration.prefs);
  assert.equal(storage.snapshot().recovery, rawLegacy);
  assert.deepEqual(JSON.parse(storage.snapshot().preferences ?? "null"), migration.prefs);

  const reloaded = await adapter.load();
  assert.equal(reloaded.status, "ok");
  assert.equal(reloaded.issues.length, 0);
  assert.deepEqual(reloaded.prefs, migration.prefs);
  assert.equal(storage.snapshot().recovery, rawLegacy);
});

test("prefs: legacy invalid symbols/enums fall back safely without dropping other legacy fields", () => {
  const migration = migratePreferences({
    mode: "board",
    pageSize: 40,
    enums: "broken",
    symbols: { status: "bogus", priority: "icon", other: "emoji" },
  });
  assert.equal(migration.migrated, true);
  assert.equal(migration.locked, false);
  assertHasIssue(migration.issues, "INVALID_ENUMS");
  assertHasIssue(migration.issues, "INVALID_SYMBOL_MODE");
  assertHasIssue(migration.issues, "UNKNOWN_FIELD");
  assert.equal(migration.prefs.views.tasks?.mode, "board");
  assert.equal(migration.prefs.views.tasks?.pageSize, 40);
  assert.equal(migration.prefs.enums.enums.find((item) => item.id === "status")?.displayMode, "text");
  assert.equal(migration.prefs.enums.enums.find((item) => item.id === "priority")?.displayMode, "icon");
  assert.equal(migratePreferences(migration.prefs).issues.length, 0);
});

test("prefs: filter limits, value types and strict-save rejection", async () => {
  const tooManyFilters = Array.from({ length: MAX_FILTER_PREFERENCES + 3 }, (_, index) => ({
    field: "status",
    operator: "=",
    value: `v${index}`,
  }));
  const raw = {
    schemaVersion: 1,
    views: {
      tasks: {
        ...createDefaultViewPreferences(),
        filters: [
          ...tooManyFilters,
        ],
      },
    },
    enums: createDefaultPreferences().enums,
    customFields: [],
  };
  const migration = migratePreferences(raw);
  assertHasIssue(migration.issues, "TOO_MANY_FILTERS");
  assert.equal(migration.prefs.views.tasks?.filters.length, MAX_FILTER_PREFERENCES);
  assert.equal(migratePreferences(migration.prefs).issues.length, 0);

  const valueChecks = migratePreferences({
    ...createDefaultPreferences(),
    views: {
      tasks: {
        ...createDefaultViewPreferences(),
        filters: [
          { field: "a", operator: "=", value: Number.NaN },
          { field: "b", operator: "=", value: Number.POSITIVE_INFINITY },
          { field: "c", operator: "=", value: ["x", 1] },
          { field: "d", operator: "=", value: ["x", "y"] },
          { field: "e", operator: "=", value: [1, 2] },
          { field: "f", operator: "=", value: true },
          { field: "g", operator: "=", value: null },
        ],
      },
    },
  });
  assert.deepEqual(
    issueCodes(valueChecks.issues).filter((code) => code === "INVALID_FILTER_VALUE").length,
    3,
  );
  assert.deepEqual(
    valueChecks.prefs.views.tasks?.filters.map((filter) => filter.field),
    ["d", "e", "f", "g"],
  );

  const storage = createMemoryPreferenceStorage();
  const adapter = new PreferenceAdapter(storage);
  await expectPreferenceError(adapter.save(raw as never), "INVALID_PREFERENCES");
  assert.equal(storage.snapshot().preferences, null);
  await expectPreferenceError(
    adapter.save({ ...createDefaultPreferences(), views: { tasks: { ...createDefaultViewPreferences(), mode: "Bad Mode" } } }),
    "INVALID_PREFERENCES",
  );
  assert.equal(storage.snapshot().preferences, null);
  await expectPreferenceError(adapter.save({ ...createDefaultPreferences(), schemaVersion: 0 } as never), "INVALID_PREFERENCES");
  await expectPreferenceError(
    adapter.save({ ...createDefaultPreferences(), views: { ["__proto__"]: createDefaultViewPreferences() } } as never),
    "INVALID_PREFERENCES",
  );
});

test("prefs: future version is read-only, preserved, and blocks overwrite until explicit reset", async () => {
  const futureRaw = JSON.stringify({ schemaVersion: 2, views: { tasks: { mode: "future" } }, note: "keep" });
  const storage = createMemoryPreferenceStorage({ preferences: futureRaw, recovery: "last-good" });
  const adapter = new PreferenceAdapter(storage);
  const loaded = await adapter.load();
  assert.equal(loaded.status, "recovered");
  assert.equal(loaded.readOnly, true);
  assert.equal(loaded.persisted, false);
  assert.equal(loaded.sourceVersion, 2);
  assert.deepEqual(loaded.prefs, createDefaultPreferences());
  assertHasIssue(loaded.issues, "FUTURE_SCHEMA_VERSION");
  assert.equal(loaded.recoveryArchived, false);
  assert.equal(storage.snapshot().preferences, futureRaw);
  assert.equal(storage.snapshot().recovery, "last-good");

  await expectPreferenceError(adapter.update((current) => current), "PREFERENCE_READ_ONLY");
  await expectPreferenceError(adapter.save(createDefaultPreferences()), "PREFERENCE_READ_ONLY");
  assert.equal(storage.snapshot().preferences, futureRaw);
  assert.equal(storage.snapshot().recovery, "last-good");

  await expectPreferenceError(adapter.reset(), "CONFIRMATION_REQUIRED");
  await expectPreferenceError(adapter.reset({ confirm: false }), "CONFIRMATION_REQUIRED");
  assert.equal(storage.snapshot().preferences, futureRaw);

  const reset = await adapter.reset({ confirm: true });
  assert.equal(reset.archived, true);
  assert.deepEqual(reset.prefs, createDefaultPreferences());
  assert.equal(storage.snapshot().preferences, serializePreferences(createDefaultPreferences()));
  assert.equal(storage.snapshot().recovery, futureRaw);
  const restored = await adapter.load();
  assert.equal(restored.status, "ok");
  assert.deepEqual(restored.prefs, createDefaultPreferences());
  assert.equal(await adapter.readRecovery(), futureRaw);
  await expectPreferenceError(adapter.restoreRecovery(), "INVALID_RECOVERY");
  assert.equal(storage.snapshot().preferences, serializePreferences(createDefaultPreferences()));
});

test("prefs: invalid roots, invalid versions and corrupt JSON are recoverable and never crash load", async () => {
  for (const [raw, code] of [
    [JSON.stringify("nope"), "INVALID_ROOT"],
    [JSON.stringify([1, 2]), "INVALID_ROOT"],
    [JSON.stringify(null), "INVALID_ROOT"],
    [JSON.stringify({ schemaVersion: -1, views: {} }), "INVALID_SCHEMA_VERSION"],
    [JSON.stringify({ schemaVersion: "1", views: {} }), "INVALID_SCHEMA_VERSION"],
  ] as const) {
    const storage = createMemoryPreferenceStorage({ preferences: raw });
    const adapter = new PreferenceAdapter(storage);
    const loaded = await adapter.load();
    assert.equal(loaded.status, "recovered");
    assert.equal(loaded.readOnly, true);
    assert.equal(loaded.persisted, false);
    assert.deepEqual(loaded.prefs, createDefaultPreferences());
    assertHasIssue(loaded.issues, code);
    assert.equal(loaded.recoveryArchived, true);
    assert.equal(storage.snapshot().recovery, raw);
    assert.equal(storage.snapshot().preferences, raw);
    await expectPreferenceError(adapter.update((current) => current), "PREFERENCE_READ_ONLY");
    await expectPreferenceError(adapter.save(createDefaultPreferences()), "PREFERENCE_READ_ONLY");
  }

  const corruptRaw = "{broken json";
  const storage = createMemoryPreferenceStorage({ preferences: corruptRaw });
  const adapter = new PreferenceAdapter(storage);
  const loaded = await adapter.load();
  assert.equal(loaded.status, "recovered");
  assert.equal(loaded.readOnly, false);
  assert.equal(loaded.persisted, false);
  assert.equal(loaded.raw, corruptRaw);
  assertHasIssue(loaded.issues, "INVALID_JSON");
  assert.equal(loaded.recoveryArchived, true);
  assert.equal(storage.snapshot().recovery, corruptRaw);
  assert.equal(storage.snapshot().preferences, corruptRaw);

  const updated = await adapter.update((current) => withView(current, "tasks", { pageSize: 77 }));
  assert.equal(updated.views.tasks?.pageSize, 77);
  assert.equal(storage.snapshot().recovery, corruptRaw);
  assert.deepEqual(JSON.parse(storage.snapshot().preferences ?? "null"), updated);
  const restored = await adapter.load();
  assert.equal(restored.status, "ok");
  assert.deepEqual(restored.prefs, updated);
});

test("prefs: reset archives old preferences requiring confirmation, and restore recovers them", async () => {
  const storage = createMemoryPreferenceStorage();
  const adapter = new PreferenceAdapter(storage);
  const first = await adapter.save(
    withView(createDefaultPreferences(), "tasks", { mode: "table", pageSize: 33 }),
  );
  const second = await adapter.save(withView(first, "projects", { mode: "board", pageSize: 44 }));

  await expectPreferenceError(adapter.reset(), "CONFIRMATION_REQUIRED");
  assert.deepEqual(JSON.parse(storage.snapshot().preferences ?? "null"), second);

  const reset = await adapter.reset({ confirm: true });
  assert.equal(reset.archived, true);
  assert.deepEqual(reset.prefs, createDefaultPreferences());
  const archivedRaw = serializePreferences(second);
  assert.equal(storage.snapshot().recovery, archivedRaw);
  assert.equal(storage.snapshot().preferences, serializePreferences(createDefaultPreferences()));
  const afterReset = await adapter.load();
  assert.equal(afterReset.status, "ok");
  assert.deepEqual(afterReset.prefs, createDefaultPreferences());

  const restore = await adapter.restoreRecovery();
  assert.deepEqual(restore.prefs, second);
  assert.equal(restore.issues.length, 0);
  assert.equal(storage.snapshot().preferences, archivedRaw);
  assert.equal(storage.snapshot().recovery, archivedRaw);
  const reloaded = await adapter.load();
  assert.equal(reloaded.status, "ok");
  assert.deepEqual(reloaded.prefs, second);
});

test("prefs: reset/restore handles missing recovery, invalid recovery and locked recovery", async () => {
  const empty = new PreferenceAdapter(createMemoryPreferenceStorage());
  await expectPreferenceError(empty.restoreRecovery(), "NO_RECOVERY");
  assert.equal(await empty.readRecovery(), null);

  const defaultsRaw = serializePreferences(createDefaultPreferences());
  for (const [recovery, code] of [
    ["{broken", "INVALID_RECOVERY"],
    [JSON.stringify({ schemaVersion: 9 }), "INVALID_RECOVERY"],
    [JSON.stringify("root"), "INVALID_RECOVERY"],
  ] as const) {
    const storage = createMemoryPreferenceStorage({ preferences: defaultsRaw, recovery });
    const adapter = new PreferenceAdapter(storage);
    await expectPreferenceError(adapter.restoreRecovery(), code);
    assert.equal(storage.snapshot().preferences, defaultsRaw);
  }

  const partialRecovery = JSON.stringify({
    schemaVersion: 1,
    views: { tasks: { mode: "table", pageSize: 64 } },
  });
  const partialStorage = createMemoryPreferenceStorage({
    preferences: defaultsRaw,
    recovery: partialRecovery,
  });
  const partialAdapter = new PreferenceAdapter(partialStorage);
  const restored = await partialAdapter.restoreRecovery();
  assert.equal(restored.prefs.views.tasks?.mode, "table");
  assert.equal(restored.prefs.views.tasks?.pageSize, 64);
  assertHasIssue(restored.issues, "MISSING_FIELD");
  assert.deepEqual(JSON.parse(partialStorage.snapshot().preferences ?? "null"), restored.prefs);
  assert.equal(partialStorage.snapshot().recovery, partialRecovery);
});

test("prefs: write/read failures preserve main preferences and surface typed errors", async () => {
  // load migration: recovery archive fails -> main stays raw, warning only; later update retries.
  const partialRaw = JSON.stringify({ schemaVersion: 1, views: { tasks: { mode: "table" } } });
  const migrationFaults = createFaultyStorage({ preferences: partialRaw });
  migrationFaults.faults.failWrite = (key) => key === "recovery";
  const migrationAdapter = new PreferenceAdapter(migrationFaults.storage);
  const loaded = await migrationAdapter.load();
  assert.equal(loaded.status, "recovered");
  assert.equal(loaded.persisted, false);
  assert.equal(loaded.recoveryArchived, false);
  assert.ok(loaded.storageWarnings.length >= 1);
  assert.equal(migrationFaults.memory.snapshot().preferences, partialRaw);
  assert.equal(migrationFaults.memory.snapshot().recovery, null);
  await expectPreferenceError(migrationAdapter.update((current) => current), "RECOVERY_WRITE_FAILED");
  assert.equal(migrationFaults.memory.snapshot().preferences, partialRaw);

  migrationFaults.faults.failWrite = null;
  const updated = await migrationAdapter.update((current) => withView(current, "tasks", { pageSize: 77 }));
  assert.equal(updated.views.tasks?.pageSize, 77);
  assert.equal(migrationFaults.memory.snapshot().recovery, partialRaw);
  assert.deepEqual(JSON.parse(migrationFaults.memory.snapshot().preferences ?? "null"), updated);

  // save: recovery write fails -> main unchanged.
  const base = createDefaultPreferences();
  const saveFaults = createFaultyStorage({ preferences: serializePreferences(base) });
  const saveAdapter = new PreferenceAdapter(saveFaults.storage);
  const next = withView(base, "tasks", { pageSize: 88 });
  saveFaults.faults.failWrite = (key) => key === "recovery";
  await expectPreferenceError(saveAdapter.save(next), "RECOVERY_WRITE_FAILED");
  assert.equal(saveFaults.memory.snapshot().preferences, serializePreferences(base));
  assert.equal(saveFaults.memory.snapshot().recovery, null);

  // save: recovery archived, then main write fails -> main old remains, recoverable archive present.
  saveFaults.faults.failWrite = (key) => key === "preferences";
  await expectPreferenceError(saveAdapter.save(next), "STORAGE_WRITE_FAILED");
  assert.equal(saveFaults.memory.snapshot().preferences, serializePreferences(base));
  assert.equal(saveFaults.memory.snapshot().recovery, serializePreferences(base));

  // reset: archive failure blocks main overwrite.
  const resetFaults = createFaultyStorage({ preferences: serializePreferences(next) });
  const resetAdapter = new PreferenceAdapter(resetFaults.storage);
  resetFaults.faults.failWrite = (key) => key === "recovery";
  await expectPreferenceError(resetAdapter.reset({ confirm: true }), "RECOVERY_WRITE_FAILED");
  assert.equal(resetFaults.memory.snapshot().preferences, serializePreferences(next));

  // reset: archive succeeds, default write fails -> main old remains.
  resetFaults.faults.failWrite = (key) => key === "preferences";
  await expectPreferenceError(resetAdapter.reset({ confirm: true }), "STORAGE_WRITE_FAILED");
  assert.equal(resetFaults.memory.snapshot().preferences, serializePreferences(next));
  assert.equal(resetFaults.memory.snapshot().recovery, serializePreferences(next));

  // restore: main write fails -> main unchanged.
  const restoreFaults = createFaultyStorage({
    preferences: serializePreferences(createDefaultPreferences()),
    recovery: serializePreferences(next),
  });
  const restoreAdapter = new PreferenceAdapter(restoreFaults.storage);
  restoreFaults.faults.failWrite = (key) => key === "preferences";
  await expectPreferenceError(restoreAdapter.restoreRecovery(), "STORAGE_WRITE_FAILED");
  assert.equal(restoreFaults.memory.snapshot().preferences, serializePreferences(createDefaultPreferences()));
  assert.equal(restoreFaults.memory.snapshot().recovery, serializePreferences(next));

  // read failure surfaces typed error and does not write.
  const readFaults = createFaultyStorage({ preferences: serializePreferences(base) });
  const readAdapter = new PreferenceAdapter(readFaults.storage);
  readFaults.faults.read = true;
  await expectPreferenceError(readAdapter.load(), "STORAGE_READ_FAILED");
  await expectPreferenceError(readAdapter.readRecovery(), "STORAGE_READ_FAILED");
  await expectPreferenceError(readAdapter.update((current) => current), "STORAGE_READ_FAILED");
  await expectPreferenceError(readAdapter.restoreRecovery(), "STORAGE_READ_FAILED");
  assert.equal(readFaults.memory.snapshot().preferences, serializePreferences(base));
});

test("prefs: updates are immutable per view and concurrent updates are serialized without lost data", async () => {
  const storage = createMemoryPreferenceStorage();
  const adapter = new PreferenceAdapter(storage);
  const base = await adapter.save(withView(createDefaultPreferences(), "tasks", { pageSize: 200 }));
  const currentTasks = base.views.tasks;
  assert.ok(currentTasks !== undefined);
  const beforeProjects = getViewPreferences(base, "projects");
  const changed = await adapter.update((current) =>
    withView(current, "tasks", { ...getViewPreferences(current, "tasks"), pageSize: 201 }),
  );
  assert.equal(changed.views.tasks?.pageSize, 201);
  assert.deepEqual(getViewPreferences(changed, "projects"), beforeProjects);
  assert.equal(Object.isFrozen(currentTasks), true);
  assert.equal(currentTasks.pageSize, 200);
  assert.throws(() => {
    (changed.views.tasks as { pageSize: number }).pageSize = 999;
  }, TypeError);

  const first = adapter.update(async (current) => {
    await new Promise((resolve) => setTimeout(resolve, 25));
    return withView(current, "tasks", { pageSize: 202 });
  });
  const second = adapter.update((current) => withView(current, "projects", { mode: "board" }));
  const third = adapter.save(withView(await adapter.load().then((result) => result.prefs), "notes", { mode: "cards" }));
  await Promise.all([first, second, third]);
  const loaded = await adapter.load();
  assert.equal(loaded.prefs.views.tasks?.pageSize, 202);
  assert.equal(loaded.prefs.views.projects?.mode, "board");
  assert.equal(loaded.prefs.views.notes?.mode, "cards");
  const orderedKeys = (storage.snapshot().preferences ?? "").match(/"tasks"|"projects"|"notes"/g);
  assert.deepEqual(
    orderedKeys?.map((token) => token.slice(1, -1)),
    ["notes", "projects", "tasks"],
  );
});

test("prefs: file storage helper only touches configured preference and recovery paths", async () => {
  const files = new Map<string, string>();
  const fileAdapter = {
    async exists(path: string): Promise<boolean> {
      return files.has(path);
    },
    async read(path: string): Promise<string> {
      const value = files.get(path);
      if (value === undefined) {
        throw new Error("missing file");
      }
      return value;
    },
    async write(path: string, data: string): Promise<void> {
      files.set(path, data);
    },
    async remove(path: string): Promise<void> {
      files.delete(path);
    },
  };
  const defaultPreferencesPath = ".obsidian/plugins/sunlight/preferences.json";
  const defaultRecoveryPath = ".obsidian/plugins/sunlight/preferences.recovery.txt";
  const storage = createFilePreferenceStorage(fileAdapter, { configDir: ".obsidian" });
  assert.equal(await storage.read("preferences"), null);
  assert.equal(await storage.read("recovery"), null);
  await storage.write("preferences", "prefs");
  await storage.write("recovery", "backup");
  assert.deepEqual([...files.keys()].sort(), [defaultPreferencesPath, defaultRecoveryPath].sort());
  assert.equal(files.get(defaultPreferencesPath), "prefs");
  assert.equal(files.get(defaultRecoveryPath), "backup");
  await storage.remove("recovery");
  assert.equal(await storage.read("recovery"), null);

  const custom = createFilePreferenceStorage(fileAdapter, {
    preferencesPath: ".obsidian/plugins/sunlight/custom-prefs.json",
    recoveryPath: ".obsidian/plugins/sunlight/custom-recovery.txt",
  });
  await custom.write("preferences", "custom");
  assert.equal(files.get(".obsidian/plugins/sunlight/custom-prefs.json"), "custom");
  assert.equal(files.size, 2);
});
