/**
 * T25 · 枚举符号展示上下文 + 其他任务视图的偏好读取（只读取偏好，不改任务）。
 */
import { getIconIds, setIcon } from "obsidian";
import { createDefaultEnumCatalog, EnumCatalog, isValidEnumIconName } from "../../../core/enums";
import type { EnumDisplayContext } from "../../../core/enums/display";
import { createFilePreferenceStorage, PreferenceAdapter } from "../../../core/prefs";

/** 真实 Obsidian 中构造符号展示上下文：icon 存在性由 getIconIds 判定，渲染用 setIcon。 */
export function enumDisplayContext(enums: EnumCatalog): EnumDisplayContext {
  let ids: Set<string> | null = null;
  try {
    ids = new Set(getIconIds());
  } catch {
    ids = null;
  }
  const registry = ids !== null && ids.size > 0 ? (ids) : null;
  const fullIconId = (iconId: string): string | null => {
    if (registry === null) {
      return isValidEnumIconName(iconId) ? iconId : null;
    }
    if (registry.has(iconId)) return iconId;
    // Obsidian 1.15 的 getIconIds 使用 lucide- 前缀，符号配置保留短名（如 check）。
    const prefixed = `lucide-${iconId}`;
    if (registry.has(prefixed)) return prefixed;
    return null;
  };
  return {
    enums,
    // 图标注册表可用时按注册表（兼容 lucide- 前缀）判定；不可用时仅允许合法短名，
    // 渲染由 setIcon 完成；无效/不可用图标在渲染层落到文本标签。
    iconExists: (iconId) => fullIconId(iconId) !== null,
    setIcon: (el, iconId) => {
      try {
        const target = fullIconId(iconId) ?? iconId;
        setIcon(el, target);
      } catch {
        // 渲染层仍保留 label 文本与 aria-label；图标失败不影响语义。
      }
    },
  };
}

interface FileAdapterLike {
  exists?: unknown;
  read?: unknown;
  write?: unknown;
  remove?: unknown;
}

/** 供看板/甘特等视图打开时读取枚举/符号偏好；失败安全回退默认目录。 */
export async function loadEnumCatalogForApp(app: unknown): Promise<EnumCatalog> {
  const vault = (app as { vault?: { adapter?: unknown; configDir?: unknown } } | null)?.vault;
  const adapter = vault?.adapter as
    | FileAdapterLike
    | undefined;
  const configDir = typeof vault?.configDir === "string" && vault.configDir.length > 0 ? vault.configDir : null;
  if (
    configDir === null ||
    adapter === undefined ||
    adapter === null ||
    typeof adapter.exists !== "function" ||
    typeof adapter.read !== "function" ||
    typeof adapter.write !== "function" ||
    typeof adapter.remove !== "function"
  ) {
    return createDefaultEnumCatalog();
  }
  try {
    const pref = new PreferenceAdapter(createFilePreferenceStorage(adapter as never, { configDir }));
    const loaded = await pref.load();
    return EnumCatalog.fromSnapshot(loaded.prefs.enums);
  } catch {
    return createDefaultEnumCatalog();
  }
}
