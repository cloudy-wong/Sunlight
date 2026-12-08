/**
 * YAML 标量序列化（frontmatter 安全写入）。
 *
 * 目的：把用户输入（商户/分类/账户/标题等）写进 `---` frontmatter 时，避免
 * YAML 把 `#` 当注释、`:`+空格 当映射、`[..]`/`{..}` 当集合、`123`/`1e3`/`.inf` 当 number、
 * `@`/`&`/`%`/`*`/`!`/`|`/`>` 等首个 YAML 指示符当语法、`true`/`null` 当 boolean/null。
 *
 * 规则：只有「首字符是字母/CJK/下划线，且其余字符都在安全集内，且不像数字/布尔/null」才裸写；
 * 其余一律 JSON 双引号（JSON 转义与 YAML 双引号兼容）。`YYYY-MM-DD` 按 C-01 示例保持裸标量。
 */

const SAFE_SCALAR_RE = /^[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_./?=&%+@:\u4e00-\u9fff-]*$/;
const RESERVED_SCALAR_RE =
  /^(?:true|false|null|yes|no|on|off|[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|[-+]?\.(?:inf|nan)|\d+:\d+(?::\d+)?)$/i;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 会歧义的值加双引号；空串必须写 `""`；纯日期保持裸标量（C-01 示例）。 */
export function yamlScalar(value: string | number | boolean): string {
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value.length === 0) {
    return '""';
  }
  if (DATE_ONLY_RE.test(value)) {
    return value;
  }
  // 结尾冒号会被 YAML 读成「映射键」（js-yaml: bad indentation of a mapping entry）；结尾空白同样不安全。
  if (/[:\s]$/.test(value)) {
    return JSON.stringify(value);
  }
  if (!SAFE_SCALAR_RE.test(value) || RESERVED_SCALAR_RE.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}
