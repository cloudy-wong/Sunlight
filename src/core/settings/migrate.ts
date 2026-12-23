import { stringifyUnknown } from "../util/stringify";
// Sunlight · 设置迁移（C-03 §4 / §5）
// 规则：缺什么补什么，不覆盖用户已写值；v0（无 schemaVersion）→ 1；前向版本只读；幂等。
import {
  DEFAULT_FLAGS,
  DOMAIN_FLAGS,
  SETTINGS_SCHEMA_VERSION,
  createDefaultSettings,
  type AppliedRecord,
  type DomainFlag,
  type LedgerAmountRange,
  type LedgerRule,
  type SunlightSettings,
} from "./schema";

export type SettingsErrorCode = "SL-SET-001" | "SL-SET-002";

export interface MigrateResult {
  settings: SunlightSettings;
  changed: boolean;
  warnings: string[];
  code?: SettingsErrorCode;
}

export interface SettingsStore {
  loadData(): Promise<unknown>;
  saveData(data: unknown): Promise<void>;
}

export interface LoadSettingsResult extends MigrateResult {
  persisted: boolean;
}

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const KNOWN_TOP_KEYS = new Set([
  "schemaVersion",
  "flags",
  "capture",
  "tasks",
  "automation",
  "privacy",
  "journal",
  "ledger",
]);

/** B2：C-03 §1 的 ledger 五键；嵌套未识别键按 ST03 丢弃并计 warning。 */
const KNOWN_LEDGER_KEYS = new Set(["rules", "amountRanges", "defaultCategory", "accounts", "budgetCurrency"]);

/** P-35：C-08 §1 的 automation 四键；嵌套未识别键按 ST03 丢弃并计 warning。 */
const KNOWN_AUTOMATION_KEYS = new Set(["folderTemplates", "formatOnSave", "updateLastModified", "lastApplied"]);

const AUTOMATION_ID_RE = /^au-[0-9a-f]{16}$/;
const ISO_WITH_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/;

const isDomainFlag = (value: string): value is DomainFlag =>
  (DOMAIN_FLAGS as readonly string[]).includes(value);

const isSafeFolder = (value: string): boolean =>
  value.length > 0 && value.length <= 128 && !value.startsWith("/") && !value.includes("..");

/** B2：单行文本长度校验（C-03 §1 的 `match`/`category`/`accounts` 上限）。 */
const isOneLineText = (value: unknown, maxCodeUnits: number): value is string =>
  typeof value === "string" && !/[\r\n]/.test(value) && value.length <= maxCodeUnits;

/**
 * 纯函数：同一输入连续调用两次，第二次 changed=false，且 settings 深度相等。
 * 不写盘；写回由 loadSettings() 负责。
 */
export function migrateSettings(raw: unknown): MigrateResult {
  const warnings: string[] = [];
  let changed = false;

  if (!isRecord(raw)) {
    return {
      settings: createDefaultSettings(),
      changed: true,
      warnings: ["ST03 data.json 不是对象，按 v0 全量补默认"],
    };
  }

  const version = raw.schemaVersion;
  if (typeof version === "number" && version > SETTINGS_SCHEMA_VERSION) {
    // 不降级不覆盖：默认值只读运行，SL-SET-002 只进日志与 UI，不写 data.json。
    return {
      settings: createDefaultSettings(),
      changed: false,
      warnings: [`SL-SET-002 schemaVersion=${version} 高于 ${SETTINGS_SCHEMA_VERSION}，只读运行且不回写`],
      code: "SL-SET-002",
    };
  }
  if (version !== SETTINGS_SCHEMA_VERSION) {
    changed = true;
    if (version !== undefined) {
      warnings.push(`ST02 schemaVersion=${stringifyUnknown(version)} 非法，回写 ${SETTINGS_SCHEMA_VERSION}`);
    }
  }

  for (const key of Object.keys(raw)) {
    if (!KNOWN_TOP_KEYS.has(key)) {
      changed = true;
      warnings.push(`ST03 丢弃未识别键 ${key}`);
    }
  }

  const boolField = (value: unknown, fallback: boolean, path: string): boolean => {
    if (typeof value === "boolean") {
      return value;
    }
    changed = true;
    if (value !== undefined) {
      warnings.push(`ST02 ${path} 不是布尔值，回默认 ${String(fallback)}`);
    }
    return fallback;
  };

  // 迁移只负责「缺键补默认 + 类型纠正」；数值值域（如 tablePageSize 50…1000）由设置页控件约束。
  // 卡 A2 会在 Obsidian 关闭时把 tablePageSize 手改为 25，重开必须原样读回，故此处不做范围回退。
  const intField = (value: unknown, fallback: number, path: string): number => {
    if (typeof value === "number" && Number.isInteger(value)) {
      return value;
    }
    changed = true;
    if (value !== undefined) {
      warnings.push(`ST02 ${path} 不是整数，回默认 ${fallback}`);
    }
    return fallback;
  };

  const rawFlags = isRecord(raw.flags) ? raw.flags : {};
  if (raw.flags !== undefined && !isRecord(raw.flags)) {
    changed = true;
    warnings.push("ST02 flags 不是对象，整段回默认");
  }
  for (const key of Object.keys(rawFlags)) {
    if (!isDomainFlag(key)) {
      changed = true;
      warnings.push(`ST03 丢弃未识别 flag ${key}`);
    }
  }
  const flags = {} as Record<DomainFlag, boolean>;
  for (const flag of DOMAIN_FLAGS) {
    flags[flag] = boolField(rawFlags[flag], DEFAULT_FLAGS[flag], `flags.${flag}`);
  }

  const rawCapture = isRecord(raw.capture) ? raw.capture : {};
  const rawTasks = isRecord(raw.tasks) ? raw.tasks : {};
  const rawAutomation = isRecord(raw.automation) ? raw.automation : {};
  const rawPrivacy = isRecord(raw.privacy) ? raw.privacy : {};
  const rawJournal = isRecord(raw.journal) ? raw.journal : {};

  const defaultFolder =
    typeof rawCapture.defaultFolder === "string" && isSafeFolder(rawCapture.defaultFolder)
      ? rawCapture.defaultFolder
      : (() => {
          changed = true;
          if (rawCapture.defaultFolder !== undefined) {
            warnings.push("ST02 capture.defaultFolder 非法，回默认 Inbox/Sunlight");
          }
          return "Inbox/Sunlight";
        })();

  const dependencyShift =
    rawTasks.dependencyShift === "calendar" || rawTasks.dependencyShift === "workday"
      ? rawTasks.dependencyShift
      : (() => {
          changed = true;
          if (rawTasks.dependencyShift !== undefined) {
            warnings.push("ST02 tasks.dependencyShift 非法，回默认 workday");
          }
          return "workday" as const;
        })();

  // P-25 / A2：看板分组键（C-03 §7.2「加字段」：可选、缺省 status、不升 schemaVersion）。
  let boardGroupBy: "status" | "priority" | "area" = "status";
  if (rawTasks.boardGroupBy === "status" || rawTasks.boardGroupBy === "priority" || rawTasks.boardGroupBy === "area") {
    boardGroupBy = rawTasks.boardGroupBy;
  } else {
    changed = true;
    if (rawTasks.boardGroupBy !== undefined) {
      warnings.push("ST02 tasks.boardGroupBy 非法，回默认 status");
    }
  }

  // P-37 / C-08 §8：folderTemplates 的规则级非法（键不以 / 结尾、含 .. 越界、值非字符串）
  // 不是 C-03 §5 的枚举越界，必须原样保留到 feature 层由 AU01 逐条报出并只禁用该条；
  // 迁移只记 ST02 说明，不改变取值、不整段回默认、不丢条目（不改写 data.json）。
  const folderTemplates: Record<string, string> = {};
  if (isRecord(rawAutomation.folderTemplates)) {
    const entries = Object.entries(rawAutomation.folderTemplates);
    for (const [key, value] of entries) {
      if (typeof value !== "string") {
        warnings.push(`ST02 automation.folderTemplates 值非字符串 ${key}，原样保留留给 AU01 逐条报出`);
        folderTemplates[key] = value as string;
        continue;
      }
      if (!key.endsWith("/") || key.startsWith("/") || key.includes("..") || key.includes("\\")) {
        warnings.push(`ST02 automation.folderTemplates 键非法 ${key}，原样保留留给 AU01 逐条报出`);
      }
      folderTemplates[key] = value;
    }
  } else if (rawAutomation.folderTemplates !== undefined) {
    changed = true;
    warnings.push("ST02 automation.folderTemplates 不是对象，回默认 {}");
  }

  // P-35：C-08 §1 第四键 `lastApplied`（键 = automation_id，值 = {ts,writes}）。
  // 老 data.json 缺该键时补 `{}` 且不写回；非法项丢弃并计 ST02，不让整段回默认。
  const lastApplied: Record<string, AppliedRecord> = {};
  if (isRecord(rawAutomation.lastApplied)) {
    for (const [id, entry] of Object.entries(rawAutomation.lastApplied)) {
      const valid =
        AUTOMATION_ID_RE.test(id) &&
        isRecord(entry) &&
        typeof entry.ts === "string" &&
        ISO_WITH_OFFSET_RE.test(entry.ts) &&
        typeof entry.writes === "number" &&
        Number.isInteger(entry.writes) &&
        entry.writes >= 0;
      if (!valid) {
        changed = true;
        warnings.push(`ST02 automation.lastApplied 丢弃非法项 ${id}`);
        continue;
      }
      lastApplied[id] = { ts: entry.ts as string, writes: entry.writes as number };
    }
  } else if (rawAutomation.lastApplied !== undefined) {
    changed = true;
    warnings.push("ST02 automation.lastApplied 不是对象，回默认 {}");
  }

  // P-35 / A1：嵌套未识别键按 C-03 §5 ST03 丢弃并计入 warnings（`automation.futureKey`）。
  for (const key of Object.keys(rawAutomation)) {
    if (!KNOWN_AUTOMATION_KEYS.has(key)) {
      changed = true;
      warnings.push(`ST03 丢弃未识别键 automation.${key}`);
    }
  }

  const networkEnabled = boolField(rawPrivacy.networkEnabled, false, "privacy.networkEnabled");
  let ouraEnabled = boolField(rawPrivacy.ouraEnabled, false, "privacy.ouraEnabled");
  if (!networkEnabled && ouraEnabled) {
    ouraEnabled = false;
    changed = true;
    warnings.push("ST02 privacy.networkEnabled=false 否决 privacy.ouraEnabled=true");
  }
  // B4 / C-03 §1 + §4.6：天气城市（`""` = 不取天气）。缺键补默认、不升 schemaVersion；
  // 非字符串回默认并记 ST02（合法值原样保留，设置页负责 trim/长度）。
  const weatherCity =
    typeof rawPrivacy.weatherCity === "string"
      ? rawPrivacy.weatherCity
      : (() => {
          changed = true;
          if (rawPrivacy.weatherCity !== undefined) {
            warnings.push("ST02 privacy.weatherCity 不是字符串，回默认空串");
          }
          return "";
        })();

  // P-39 / C-03 §7.2：日记段可选键；老配置缺段补默认，非法值回默认并记 ST02。
  const journalFolder =
    typeof rawJournal.folder === "string" && isSafeFolder(rawJournal.folder)
      ? rawJournal.folder
      : (() => {
          changed = true;
          if (rawJournal.folder !== undefined) {
            warnings.push("ST02 journal.folder 非法，回默认 Journal");
          }
          return "Journal";
        })();
  const journalDateFormat: "YYYY-MM-DD" =
    rawJournal.dateFormat === "YYYY-MM-DD"
      ? "YYYY-MM-DD"
      : (() => {
          changed = true;
          if (rawJournal.dateFormat !== undefined) {
            warnings.push("ST02 journal.dateFormat 非法，回默认 YYYY-MM-DD");
          }
          return "YYYY-MM-DD" as const;
        })();

  // B2 / C-03 §1 + §4.6：账本段（2026-12-07 用户授权）。老 data.json 缺段补默认、schemaVersion 不升；
  // 规则逐条校验，非法项丢弃并计 ST02（不整段回默认，免得一条坏规则吃掉全部用户规则）。
  const rawLedger = isRecord(raw.ledger) ? raw.ledger : {};
  if (raw.ledger === undefined) {
    changed = true;
  } else if (!isRecord(raw.ledger)) {
    changed = true;
    warnings.push("ST02 ledger 不是对象，整段回默认");
  }
  for (const key of Object.keys(rawLedger)) {
    if (!KNOWN_LEDGER_KEYS.has(key)) {
      changed = true;
      warnings.push(`ST03 丢弃未识别键 ledger.${key}`);
    }
  }

  const ledgerRules: LedgerRule[] = [];
  if (Array.isArray(rawLedger.rules)) {
    rawLedger.rules.forEach((item, index) => {
      const valid =
        isRecord(item) &&
        (item.kind === "merchant" || item.kind === "keyword") &&
        isOneLineText(item.match, 32) &&
        item.match.trim().length > 0 &&
        isOneLineText(item.category, 32) &&
        item.category.trim().length > 0;
      if (!valid) {
        changed = true;
        warnings.push(`ST02 ledger.rules[${index}] 非法，已丢弃`);
        return;
      }
      ledgerRules.push({
        kind: item.kind as LedgerRule["kind"],
        match: item.match as string,
        category: item.category as string,
      });
    });
  } else if (rawLedger.rules !== undefined) {
    changed = true;
    warnings.push("ST02 ledger.rules 不是数组，回默认 []");
  }

  const ledgerAmountRanges: LedgerAmountRange[] = [];
  if (Array.isArray(rawLedger.amountRanges)) {
    rawLedger.amountRanges.forEach((item, index) => {
      const min = isRecord(item) ? item.min : undefined;
      const max = isRecord(item) ? item.max : undefined;
      const category = isRecord(item) ? item.category : undefined;
      const valid =
        typeof min === "number" &&
        Number.isFinite(min) &&
        min >= 0 &&
        (max === null || (typeof max === "number" && Number.isFinite(max) && max >= min)) &&
        isOneLineText(category, 32) &&
        category.trim().length > 0;
      if (!valid) {
        changed = true;
        warnings.push(`ST02 ledger.amountRanges[${index}] 非法，已丢弃`);
        return;
      }
      ledgerAmountRanges.push({ min: min, max: max, category: category });
    });
  } else if (rawLedger.amountRanges !== undefined) {
    changed = true;
    warnings.push("ST02 ledger.amountRanges 不是数组，回默认 []");
  }

  const ledgerDefaultCategory =
    isOneLineText(rawLedger.defaultCategory, 32) && rawLedger.defaultCategory.trim().length > 0
      ? rawLedger.defaultCategory
      : (() => {
          changed = true;
          if (rawLedger.defaultCategory !== undefined) {
            warnings.push("ST02 ledger.defaultCategory 非法，回默认 未分类");
          }
          return "未分类";
        })();

  const ledgerAccounts: string[] = [];
  if (Array.isArray(rawLedger.accounts)) {
    rawLedger.accounts.forEach((item, index) => {
      if (!isOneLineText(item, 64) || item.trim().length === 0) {
        changed = true;
        warnings.push(`ST02 ledger.accounts[${index}] 非法，已丢弃`);
        return;
      }
      ledgerAccounts.push(item);
    });
  } else if (rawLedger.accounts !== undefined) {
    changed = true;
    warnings.push("ST02 ledger.accounts 不是数组，回默认 []");
  }

  const ledgerBudgetCurrency: "CNY" | "USD" | "EUR" =
    rawLedger.budgetCurrency === "CNY" || rawLedger.budgetCurrency === "USD" || rawLedger.budgetCurrency === "EUR"
      ? rawLedger.budgetCurrency
      : (() => {
          changed = true;
          if (rawLedger.budgetCurrency !== undefined) {
            warnings.push("ST02 ledger.budgetCurrency 非法，回默认 CNY");
          }
          return "CNY" as const;
        })();

  const settings: SunlightSettings = {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    flags,
    capture: {
      dedupeWindowDays: intField(rawCapture.dedupeWindowDays, 30, "capture.dedupeWindowDays"),
      defaultFolder,
    },
    tasks: {
      tablePageSize: intField(rawTasks.tablePageSize, 200, "tasks.tablePageSize"),
      dependencyShift,
      undoDepth: intField(rawTasks.undoDepth, 50, "tasks.undoDepth"),
      boardGroupBy,
    },
    automation: {
      folderTemplates,
      formatOnSave: boolField(rawAutomation.formatOnSave, true, "automation.formatOnSave"),
      updateLastModified: boolField(rawAutomation.updateLastModified, true, "automation.updateLastModified"),
      lastApplied,
    },
    privacy: { networkEnabled, ouraEnabled, weatherCity },
    journal: { folder: journalFolder, dateFormat: journalDateFormat },
    ledger: {
      rules: ledgerRules,
      amountRanges: ledgerAmountRanges,
      defaultCategory: ledgerDefaultCategory,
      accounts: ledgerAccounts,
      budgetCurrency: ledgerBudgetCurrency,
    },
  };

  return { settings, changed, warnings };
}

/** 读盘 → 迁移 → 需要时立即写回 → 写回后复读校验（边界表第 1 行）。 */
export async function loadSettings(store: SettingsStore): Promise<LoadSettingsResult> {
  const result = migrateSettings(await store.loadData());
  if (result.code === "SL-SET-002" || !result.changed) {
    return { ...result, persisted: false };
  }
  await store.saveData(result.settings);
  const verify = migrateSettings(await store.loadData());
  if (verify.changed || verify.settings.schemaVersion !== SETTINGS_SCHEMA_VERSION) {
    result.warnings.push("SL-SET-001 写回后复读校验失败");
    result.code = "SL-SET-001";
  }
  return { ...result, persisted: true };
}
