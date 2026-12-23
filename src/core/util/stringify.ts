/**
 * 把 `unknown` 值转成可读文本，避免默认的 `[object Object]` 字符串化。
 *
 * - 字符串原样返回；
 * - 数字、布尔、bigint 走 `String()`；
 * - `null` / `undefined` 返回空串；
 * - 数组逐项转换后用逗号连接（与 `String(array)` 的既有口径一致）；
 * - 对象走 `JSON.stringify`，失败时回退为空串。
 */
export function stringifyUnknown(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value === null || value === undefined) {
    return "";
  }
  if (Array.isArray(value)) {
    return value.map((item) => stringifyUnknown(item)).join(",");
  }
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}
