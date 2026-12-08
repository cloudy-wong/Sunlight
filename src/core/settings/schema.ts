// Sunlight · 设置模型（C-03 §1/§2）
// schemaVersion 必须是字面量数字 1（不是字符串 "1"）：A3 ① 逐字比对。
export const SETTINGS_SCHEMA_VERSION = 1 as const;

export type DomainFlag =
  | "tasks"
  | "basesQuery"
  | "automation"
  | "pdfAnnot"
  | "canvasRoom"
  | "webclip"
  | "lifeOs"
  | "crm"
  | "research"
  | "docs"
  | "projects"
  | "library"
  | "capture"
  | "journal";

/** 14 个 feature flag 的唯一顺序源；设置页、门控、测试都读这一份。 */
export const DOMAIN_FLAGS: readonly DomainFlag[] = [
  "tasks",
  "basesQuery",
  "capture",
  "journal",
  "projects",
  "automation",
  "library",
  "research",
  "docs",
  "lifeOs",
  "crm",
  "webclip",
  "pdfAnnot",
  "canvasRoom",
];

/** C-03 §1：默认开的 7 个（v1.0 必做域）。 */
export const DEFAULT_ON_FLAGS: readonly DomainFlag[] = DOMAIN_FLAGS.slice(0, 7);

/** C-03 §1：默认关的 7 个（交付降级形态，默认隐藏）。 */
export const DEFAULT_OFF_FLAGS: readonly DomainFlag[] = DOMAIN_FLAGS.slice(7);

export const DEFAULT_FLAGS: Record<DomainFlag, boolean> = {
  tasks: true,
  basesQuery: true,
  capture: true,
  journal: true,
  projects: true,
  automation: true,
  library: true,
  research: false,
  docs: false,
  lifeOs: false,
  crm: false,
  webclip: false,
  pdfAnnot: false,
  canvasRoom: false,
};

export interface CaptureSettings {
  dedupeWindowDays: number;
  defaultFolder: string;
}

export interface TaskSettings {
  tablePageSize: number;
  dependencyShift: "workday" | "calendar";
  undoDepth: number;
  /**
   * P-25 / A2：看板列头来源。C-03 冻结表没有这个键，按 §7.2「加字段」规则以可选键追加：
   * 缺省 `status`，老 data.json 零改动可跑；不升 schemaVersion。
   */
  boardGroupBy?: "status" | "priority" | "area";
}

/**
 * P-35 / C-08 §1：一条模板套用记录（键 = `automation_id`）。
 * C-08 把它算作 `automation` 的第四个键；C-03 §7.2「加字段」按可选键追加、不升 schemaVersion，
 * 老 data.json 缺 `lastApplied` 时补 `{}`，零改动可跑。
 */
export interface AppliedRecord {
  ts: string;
  writes: number;
}

export interface AutomationSettings {
  folderTemplates: Record<string, string>;
  formatOnSave: boolean;
  updateLastModified: boolean;
  lastApplied: Record<string, AppliedRecord>;
}

export interface PrivacySettings {
  networkEnabled: boolean;
  ouraEnabled: boolean;
  /**
   * B4 / C-03 §1（2026-12-07 用户授权）：手填城市（内置表）或 `lat,lon`。
   * `""` = 不取天气（不发请求）；老 data.json 缺键时迁移补空串、`schemaVersion` 不升。
   */
  weatherCity: string;
}

/** B2 / C-03 §1：账本自动分类的一条规则（`merchant` 精确 / `keyword` 包含）。 */
export interface LedgerRule {
  kind: "merchant" | "keyword";
  match: string;
  category: string;
}

/** B2 / C-03 §1：金额区间；`max: null` = 无上限，端点都含。 */
export interface LedgerAmountRange {
  min: number;
  max: number | null;
  category: string;
}

/**
 * B2 / C-03 §1（2026-12-07 用户授权）：账本段。老 `data.json` 缺段时迁移补默认，
 * `schemaVersion` 不升（键级兼容，同 `journal` 段先例）。
 */
export interface LedgerSettings {
  rules: LedgerRule[];
  amountRanges: LedgerAmountRange[];
  defaultCategory: string;
  /** 账目表单的账户下拉候选（`C-03` §1：每项 ≤64 码元）。 */
  accounts: string[];
  /** 预算默认币种；不参与跨币种换算。 */
  budgetCurrency: "CNY" | "USD" | "EUR";
}

/**
 * P-39 / C-03 §7.2「加字段」：日记段两个可选键。
 * 老 `data.json` 无 `journal` 段时迁移补默认（`Journal` / `YYYY-MM-DD`），`schemaVersion` 不升。
 */
export interface JournalSettings {
  /** 日记目录（库内相对路径，无前导/尾随斜杠）。 */
  folder: string;
  /** 日期写法；本卡只支持 `YYYY-MM-DD`（被否方案④：不猜系统 locale）。 */
  dateFormat: "YYYY-MM-DD";
}

/** 六段 + 日记段 + 账本段：flags / capture / tasks / automation / privacy / journal / ledger + 字面量版本号。 */
export interface SunlightSettings {
  schemaVersion: 1;
  flags: Record<DomainFlag, boolean>;
  capture: CaptureSettings;
  tasks: TaskSettings;
  automation: AutomationSettings;
  privacy: PrivacySettings;
  journal: JournalSettings;
  ledger: LedgerSettings;
}

/** C-03 §1 默认值：首次运行写进 data.json 的就是这一份。 */
export const DEFAULT_SETTINGS: SunlightSettings = {
  schemaVersion: SETTINGS_SCHEMA_VERSION,
  flags: DEFAULT_FLAGS,
  capture: { dedupeWindowDays: 30, defaultFolder: "Inbox/Sunlight" },
  tasks: { tablePageSize: 200, dependencyShift: "workday", undoDepth: 50, boardGroupBy: "status" },
  automation: { folderTemplates: {}, formatOnSave: true, updateLastModified: true, lastApplied: {} },
  privacy: { networkEnabled: false, ouraEnabled: false, weatherCity: "" },
  journal: { folder: "Journal", dateFormat: "YYYY-MM-DD" },
  ledger: { rules: [], amountRanges: [], defaultCategory: "未分类", accounts: [], budgetCurrency: "CNY" },
};

/** 每次都给新对象：禁止多个入口共享同一个 flags 引用（A3 三处门控同一份对象）。 */
export function createDefaultSettings(): SunlightSettings {
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    flags: { ...DEFAULT_FLAGS },
    capture: { ...DEFAULT_SETTINGS.capture },
    tasks: { ...DEFAULT_SETTINGS.tasks },
    automation: { ...DEFAULT_SETTINGS.automation, folderTemplates: {}, lastApplied: {} },
    privacy: { ...DEFAULT_SETTINGS.privacy },
    journal: { ...DEFAULT_SETTINGS.journal },
    ledger: { ...DEFAULT_SETTINGS.ledger, rules: [], amountRanges: [], accounts: [] },
  };
}
