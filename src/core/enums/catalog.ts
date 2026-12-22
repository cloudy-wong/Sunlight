/**
 * T11 · 枚举配置目录（纯逻辑、不可变快照）。
 *
 * 核心约束：
 *  - 枚举配置只在 `EnumCatalog` 内增删改；任务 frontmatter 不经过本模块写入；
 *  - 删除枚举值 / 重置默认只产生新的目录，不触碰既有任务值；
 *  - 未知或已删除定义的在用值不被丢弃：`options()` 会把它们追加在已配置项之后；
 *  - 值身份 `value` 创建后不可修改；`updateValue()` 只允许改 label / symbols；
 *  - 所有输入都先校验并深拷贝冻结，外部改原数组不会污染目录。
 */
import { DEFAULT_ENUM_DEFINITIONS } from "./defaults";
import {
  ENUM_CATALOG_VERSION,
  ENUM_SYMBOL_MODES,
  EnumDefinitionError,
  isEnumSymbolMode,
  type EnumCatalogSnapshot,
  type EnumDefinition,
  type EnumOption,
  type EnumSymbolMode,
  type EnumValueDefinition,
  type EnumValueSymbols,
} from "./types";

const ENUM_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MAX_FIELD_LENGTH = 80;
const MAX_LABEL_LENGTH = 120;
const MAX_VALUE_LENGTH = 120;
const MAX_SYMBOL_LENGTH = 64;
const SYMBOL_KEYS = ["text", "emoji", "icon", "custom"] as const;
const SYMBOL_KEY_SET: ReadonlySet<string> = new Set(SYMBOL_KEYS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function invalid(code: ConstructorParameters<typeof EnumDefinitionError>[0], message: string): never {
  throw new EnumDefinitionError(code, message);
}

function validateId(raw: unknown): string {
  if (typeof raw !== "string" || !ENUM_ID_RE.test(raw)) {
    invalid("INVALID_ENUM_ID", "枚举 id 需为字母开头的英文/数字/下划线/连字符（≤64）：" + String(raw));
  }
  return raw;
}

function validateField(raw: unknown, enumId: string): string {
  if (typeof raw !== "string" || raw.length === 0 || raw !== raw.trim() || CONTROL_RE.test(raw)) {
    throw new EnumDefinitionError(
      "INVALID_ENUM_FIELD",
      "枚举 field 不能为空、首尾空白或含控制字符",
      { enumId },
    );
  }
  if (raw.length > MAX_FIELD_LENGTH) {
    throw new EnumDefinitionError(
      "INVALID_ENUM_FIELD",
      "枚举 field 过长（上限 " + MAX_FIELD_LENGTH + "）",
      { enumId },
    );
  }
  return raw;
}

function validateLabel(raw: unknown, code: "INVALID_ENUM_LABEL" | "INVALID_VALUE_LABEL", details: { enumId?: string; value?: string }): string {
  if (typeof raw !== "string") {
    throw new EnumDefinitionError(code, "标签必须是文本", details);
  }
  const text = raw.trim();
  if (text.length === 0) {
    throw new EnumDefinitionError(code, "标签不能为空", details);
  }
  if (CONTROL_RE.test(text)) {
    throw new EnumDefinitionError(code, "标签不能含控制字符或换行", details);
  }
  if (text.length > MAX_LABEL_LENGTH) {
    throw new EnumDefinitionError(code, "标签过长（上限 " + MAX_LABEL_LENGTH + "）", details);
  }
  return text;
}

function validateValue(raw: unknown, enumId: string): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new EnumDefinitionError("INVALID_VALUE", "枚举原始值必须是非空字符串", { enumId });
  }
  if (raw !== raw.trim()) {
    throw new EnumDefinitionError("INVALID_VALUE", "枚举原始值不能带首尾空白：" + JSON.stringify(raw), {
      enumId,
      value: raw,
    });
  }
  if (CONTROL_RE.test(raw)) {
    throw new EnumDefinitionError("INVALID_VALUE", "枚举原始值不能含控制字符或换行", {
      enumId,
      value: raw,
    });
  }
  if (raw.length > MAX_VALUE_LENGTH) {
    throw new EnumDefinitionError("INVALID_VALUE", "枚举原始值过长（上限 " + MAX_VALUE_LENGTH + "）", {
      enumId,
      value: raw,
    });
  }
  return raw;
}

function validateSymbols(raw: unknown, enumId: string, value: string): EnumValueSymbols | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new EnumDefinitionError("INVALID_SYMBOL", "symbols 必须是对象", { enumId, value });
  }
  for (const key of Object.keys(raw)) {
    if (!SYMBOL_KEY_SET.has(key)) {
      throw new EnumDefinitionError("INVALID_SYMBOL", "未知的符号类型：" + key, { enumId, value });
    }
  }
  const out: { text?: string; emoji?: string; icon?: string; custom?: string } = {};
  for (const key of SYMBOL_KEYS) {
    const symbol = raw[key];
    if (symbol === undefined) {
      continue;
    }
    if (typeof symbol !== "string") {
      throw new EnumDefinitionError("INVALID_SYMBOL", "符号必须是文本：" + key, { enumId, value });
    }
    const text = symbol.trim();
    if (text.length === 0) {
      // 空符号等价于未配置，交由解析层回退；这里只做归一，不报错。
      continue;
    }
    if (CONTROL_RE.test(text)) {
      throw new EnumDefinitionError("INVALID_SYMBOL", "符号不能含控制字符或换行：" + key, {
        enumId,
        value,
      });
    }
    if (text.length > MAX_SYMBOL_LENGTH) {
      throw new EnumDefinitionError("INVALID_SYMBOL", "符号过长（上限 " + MAX_SYMBOL_LENGTH + "）：" + key, {
        enumId,
        value,
      });
    }
    out[key] = text;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/** 校验单个值定义并返回归一化深拷贝（label / 符号去首尾空白；value 保持原样）。 */
export function validateEnumValueDefinition(raw: unknown, enumId = "?"): EnumValueDefinition {
  if (!isRecord(raw)) {
    throw new EnumDefinitionError("INVALID_VALUE", "枚举值定义必须是对象", { enumId });
  }
  const value = validateValue(raw.value, enumId);
  const label = validateLabel(raw.label, "INVALID_VALUE_LABEL", { enumId, value });
  const symbols = validateSymbols(raw.symbols, enumId, value);
  return symbols === undefined ? { value, label } : { value, label, symbols };
}

/** 校验 enum 定义（未知输入也走这里），返回规范化深拷贝。 */
export function validateEnumDefinition(raw: unknown): EnumDefinition {
  if (!isRecord(raw)) {
    invalid("INVALID_ENUM_ID", "枚举定义必须是对象");
  }
  const id = validateId(raw.id);
  const field = validateField(raw.field, id);
  const label = validateLabel(raw.label, "INVALID_ENUM_LABEL", { enumId: id });
  const displayMode = raw.displayMode;
  if (!isEnumSymbolMode(displayMode)) {
    invalid("INVALID_DISPLAY_MODE", "displayMode 只接受 " + ENUM_SYMBOL_MODES.join("/"));
  }
  if (!Array.isArray(raw.values) || raw.values.length === 0) {
    throw new EnumDefinitionError("EMPTY_VALUES", "枚举至少需要一个值定义", { enumId: id });
  }
  const seen = new Set<string>();
  const values: EnumValueDefinition[] = [];
  for (const item of raw.values) {
    const valueDef = validateEnumValueDefinition(item, id);
    if (seen.has(valueDef.value)) {
      throw new EnumDefinitionError("DUPLICATE_VALUE", "枚举值重复：" + valueDef.value, {
        enumId: id,
        value: valueDef.value,
      });
    }
    seen.add(valueDef.value);
    values.push(valueDef);
  }
  return { id, field, label, displayMode, values };
}

/** 深拷贝枚举定义（不做校验，仅用于可信定义的快照/冻结）。 */
export function cloneEnumDefinition(def: EnumDefinition): EnumDefinition {
  return {
    id: def.id,
    field: def.field,
    label: def.label,
    displayMode: def.displayMode,
    values: def.values.map((valueDef) => {
      const copy: { value: string; label: string; symbols?: EnumValueSymbols } = {
        value: valueDef.value,
        label: valueDef.label,
      };
      if (valueDef.symbols !== undefined) {
        copy.symbols = { ...valueDef.symbols };
      }
      return copy;
    }),
  };
}

function freezeSymbols(symbols: EnumValueSymbols | undefined): EnumValueSymbols | undefined {
  return symbols === undefined ? undefined : Object.freeze({ ...symbols });
}

function freezeValue(def: EnumValueDefinition): EnumValueDefinition {
  const symbols = freezeSymbols(def.symbols);
  return Object.freeze(symbols === undefined ? { value: def.value, label: def.label } : { value: def.value, label: def.label, symbols });
}

function freezeDefinition(def: EnumDefinition): EnumDefinition {
  return Object.freeze({
    id: def.id,
    field: def.field,
    label: def.label,
    displayMode: def.displayMode,
    values: Object.freeze(def.values.map(freezeValue)),
  });
}

/** 默认目录的新实例（每次调用互不共享可变状态）。 */
export function createDefaultEnumCatalog(): EnumCatalog {
  return EnumCatalog.create(DEFAULT_ENUM_DEFINITIONS);
}

/**
 * 不可变枚举配置目录。所有修改方法返回新实例；`create()` 会校验并冻结定义。
 * 注意：本类没有任何任务 IO 能力，删除值/重置不会写任何 frontmatter。
 */
export class EnumCatalog {
  private readonly list: readonly EnumDefinition[];
  private readonly byId: ReadonlyMap<string, EnumDefinition>;
  private readonly fieldIndex: ReadonlyMap<string, EnumDefinition>;

  private constructor(list: readonly EnumDefinition[]) {
    const byId = new Map<string, EnumDefinition>();
    const byField = new Map<string, EnumDefinition>();
    for (const def of list) {
      byId.set(def.id, def);
      byField.set(def.field, def);
    }
    this.list = list;
    this.byId = byId;
    this.fieldIndex = byField;
  }

  /** 从定义列表创建目录；重复 id / field、坏定义会抛 EnumDefinitionError。 */
  static create(definitions: readonly unknown[] = []): EnumCatalog {
    if (!Array.isArray(definitions)) {
      invalid("INVALID_SNAPSHOT", "枚举定义列表必须是数组");
    }
    const ids = new Set<string>();
    const fields = new Set<string>();
    const list: EnumDefinition[] = [];
    for (const raw of definitions) {
      const def = freezeDefinition(validateEnumDefinition(raw));
      if (ids.has(def.id)) {
        throw new EnumDefinitionError("DUPLICATE_ENUM_ID", "枚举 id 重复：" + def.id, { enumId: def.id });
      }
      if (fields.has(def.field)) {
        throw new EnumDefinitionError("DUPLICATE_ENUM_FIELD", "多个枚举使用同一 frontmatter 字段：" + def.field, {
          enumId: def.id,
        });
      }
      ids.add(def.id);
      fields.add(def.field);
      list.push(def);
    }
    return new EnumCatalog(Object.freeze(list));
  }

  /** 默认种子：status（todo/doing/blocked/done/cancelled）+ priority（P0…P3）。 */
  static default(): EnumCatalog {
    return createDefaultEnumCatalog();
  }

  /** 恢复既有快照（例如重置前保存的配置）；不触碰任务数据。 */
  static fromSnapshot(snapshot: unknown): EnumCatalog {
    if (
      !isRecord(snapshot) ||
      snapshot.version !== ENUM_CATALOG_VERSION ||
      !Array.isArray(snapshot.enums)
    ) {
      invalid("INVALID_SNAPSHOT", "枚举配置快照格式不受支持");
    }
    return EnumCatalog.create(snapshot.enums);
  }

  /** 全部枚举定义（已冻结，按配置顺序）。 */
  get definitions(): readonly EnumDefinition[] {
    return this.list;
  }

  get size(): number {
    return this.list.length;
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  get(id: string): EnumDefinition | undefined {
    return this.byId.get(id);
  }

  byField(field: string): EnumDefinition | undefined {
    return this.fieldIndex.get(field);
  }

  /** 取配置中的值定义；未知值返回 undefined（不抛错，供宽容读取）。 */
  getValue(id: string, value: string): EnumValueDefinition | undefined {
    return this.byId.get(id)?.values.find((item) => item.value === value);
  }

  /**
   * 下拉/筛选项：先列已配置值（按配置顺序），再按入参顺序追加未知或已删除定义的在用值。
   * 未配置值的 label 即其原始值，不静默丢弃。
   */
  options(id: string, inUseValues: Iterable<unknown> = []): readonly EnumOption[] {
    const def = this.requireEnum(id);
    const seen = new Set<string>();
    const options: EnumOption[] = [];
    for (const valueDef of def.values) {
      seen.add(valueDef.value);
      options.push({ value: valueDef.value, label: valueDef.label, configured: true });
    }
    for (const raw of inUseValues) {
      if (typeof raw !== "string" || raw.length === 0 || seen.has(raw)) {
        continue;
      }
      seen.add(raw);
      options.push({ value: raw, label: raw, configured: false });
    }
    return Object.freeze(options);
  }

  /** 新增或替换枚举定义（返回新目录）。 */
  withDefinition(raw: unknown): EnumCatalog {
    const def = validateEnumDefinition(raw);
    const existing = this.byId.get(def.id);
    const fieldOwner = this.fieldIndex.get(def.field);
    if (fieldOwner !== undefined && fieldOwner.id !== def.id) {
      throw new EnumDefinitionError(
        "DUPLICATE_ENUM_FIELD",
        "字段 " + def.field + " 已被枚举 " + fieldOwner.id + " 使用",
        { enumId: def.id },
      );
    }
    const next = existing === undefined
      ? [...this.list, def]
      : this.list.map((item) => (item.id === def.id ? def : item));
    return EnumCatalog.create(next);
  }

  /** 删除整个枚举定义（只改配置；任务里的原值保持不变）。 */
  withoutEnum(id: string): EnumCatalog {
    this.requireEnum(id);
    return EnumCatalog.create(this.list.filter((item) => item.id !== id));
  }

  /** 追加一个值定义到末尾；值身份重复报 DUPLICATE_VALUE。 */
  addValue(id: string, raw: unknown): EnumCatalog {
    const def = this.requireEnum(id);
    const valueDef = validateEnumValueDefinition(raw, id);
    if (def.values.some((item) => item.value === valueDef.value)) {
      throw new EnumDefinitionError("DUPLICATE_VALUE", "枚举值重复：" + valueDef.value, {
        enumId: id,
        value: valueDef.value,
      });
    }
    return this.withDefinition({ ...def, values: [...def.values, valueDef] });
  }

  /**
   * 修改值定义：仅允许 label / symbols。传入 `value` 只能与既有值相同（否则 ENUM_VALUE_IMMUTABLE），
   * 防止界面误把“改标签”做成“改原始值”而丢任务数据。symbols 整体替换（未给则保留）。
   */
  updateValue(id: string, value: string, rawPatch: unknown): EnumCatalog {
    const def = this.requireEnum(id);
    const existing = def.values.find((item) => item.value === value);
    if (existing === undefined) {
      throw new EnumDefinitionError("UNKNOWN_VALUE", "枚举 " + id + " 没有值：" + value, { enumId: id, value });
    }
    if (!isRecord(rawPatch)) {
      throw new EnumDefinitionError("INVALID_VALUE", "值补丁必须是对象", { enumId: id, value });
    }
    for (const key of Object.keys(rawPatch)) {
      if (key !== "value" && key !== "label" && key !== "symbols") {
        throw new EnumDefinitionError("INVALID_VALUE", "不支持修改枚举值字段：" + key, { enumId: id, value });
      }
    }
    if (hasOwn(rawPatch, "value") && rawPatch.value !== value) {
      throw new EnumDefinitionError(
        "ENUM_VALUE_IMMUTABLE",
        "枚举原始值创建后不可修改（可改 label/symbols，或删除后新增）",
        { enumId: id, value },
      );
    }
    const candidate: Record<string, unknown> = { value, label: existing.label };
    if (hasOwn(rawPatch, "label")) {
      candidate.label = rawPatch.label;
    }
    if (hasOwn(rawPatch, "symbols")) {
      candidate.symbols = rawPatch.symbols;
    } else if (existing.symbols !== undefined) {
      candidate.symbols = existing.symbols;
    }
    const updated = validateEnumValueDefinition(candidate, id);
    return this.withDefinition({
      ...def,
      values: def.values.map((item) => (item.value === value ? updated : item)),
    });
  }

  /** 删除一个值定义（只改配置，不删除任务里的原始值）；不能删空整个枚举。 */
  removeValue(id: string, value: string): EnumCatalog {
    const def = this.requireEnum(id);
    if (!def.values.some((item) => item.value === value)) {
      throw new EnumDefinitionError("UNKNOWN_VALUE", "枚举 " + id + " 没有值：" + value, { enumId: id, value });
    }
    const remaining = def.values.filter((item) => item.value !== value);
    if (remaining.length === 0) {
      throw new EnumDefinitionError("EMPTY_VALUES", "不能删除枚举的最后一个值；可改为重置默认", { enumId: id });
    }
    return this.withDefinition({ ...def, values: remaining });
  }

  /** 重排值顺序；`orderedValues` 必须与当前值集合完全一致。 */
  reorderValues(id: string, orderedValues: readonly string[]): EnumCatalog {
    const def = this.requireEnum(id);
    if (!Array.isArray(orderedValues) || orderedValues.length !== def.values.length) {
      throw new EnumDefinitionError("INVALID_ORDER", "重排列表必须包含当前全部枚举值", { enumId: id });
    }
    const current = new Map(def.values.map((item) => [item.value, item]));
    const seen = new Set<string>();
    const reordered: EnumValueDefinition[] = [];
    for (const value of orderedValues) {
      if (typeof value !== "string" || !current.has(value) || seen.has(value)) {
        throw new EnumDefinitionError("INVALID_ORDER", "重排列表含未知或重复值：" + String(value), { enumId: id });
      }
      seen.add(value);
      reordered.push(current.get(value)!);
    }
    return this.withDefinition({ ...def, values: reordered });
  }

  /** 切换整个枚举的默认符号显示模式。 */
  setDisplayMode(id: string, mode: string): EnumCatalog {
    const def = this.requireEnum(id);
    if (!isEnumSymbolMode(mode)) {
      throw new EnumDefinitionError("INVALID_DISPLAY_MODE", "displayMode 只接受 " + ENUM_SYMBOL_MODES.join("/"), {
        enumId: id,
      });
    }
    return this.withDefinition({ ...def, displayMode: mode });
  }

  /** 修改枚举显示名（例如把“状态”改成自定义叫法）。 */
  setLabel(id: string, label: unknown): EnumCatalog {
    const def = this.requireEnum(id);
    return this.withDefinition({ ...def, label });
  }

  /** 恢复内置默认种子（status + priority）；只改配置，不触碰任务。 */
  reset(): EnumCatalog {
    return EnumCatalog.default();
  }

  /** 可序列化的配置快照（深拷贝，不冻结；不含任务数据）。 */
  snapshot(): EnumCatalogSnapshot {
    return {
      version: ENUM_CATALOG_VERSION,
      enums: this.list.map(cloneEnumDefinition),
    };
  }

  private requireEnum(id: string): EnumDefinition {
    const def = this.byId.get(id);
    if (def === undefined) {
      throw new EnumDefinitionError("UNKNOWN_ENUM", "未知枚举：" + id, { enumId: id });
    }
    return def;
  }
}
