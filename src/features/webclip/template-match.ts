/**
 * P-59 · 站点模板匹配（规则 `{id, host, pathPattern?, priority}`）
 *
 * 卡面动作 3 / A2：
 *  - host 归一（小写、去 `www.` 前缀）在**匹配入口**先做，所以 `www.` 前缀与大小写不改变命中；
 *  - 候选集按 `priority` 降序，同 priority 取 host 更长者（更具体），再取 pattern 更长者；
 *  - 正则预编译缓存：同一 rules 数组只排序 + 编译一次（WeakMap），单次匹配 O(T)，T ≤ 50；
 *  - 无命中返回 `{id:"default", priority:0, matchedBy:"default"}`。
 *
 * host 语义：请求 host 等于规则 host，或是其子域（`book.douban.com` 命中 `douban.com`）；
 * 更具体的 host（更长）在同 priority 下优先，因此 `book.douban.com` 规则会压过 `douban.com` 规则。
 */

export const DEFAULT_TEMPLATE_ID = "default";
/** 卡面：模板条数 ≤ 50。 */
export const MAX_TEMPLATE_RULES = 50;

export interface TemplateRule {
  id: string;
  host: string;
  pathPattern?: string;
  priority: number;
}

export type TemplateMatchedBy = "host+path" | "host" | "default";

export interface TemplateMatch {
  id: string;
  priority: number;
  matchedBy: TemplateMatchedBy;
}

/** 小写、去端口、去尾点、反复剥 `www.` 前缀（`www.www.example.com` 也归一）。 */
export function normalizeHost(raw: string): string {
  let host = raw.trim().toLowerCase();
  host = host.replace(/:\d+$/, "").replace(/\.+$/, "");
  while (host.startsWith("www.")) {
    host = host.slice(4);
  }
  return host;
}

function normalizeRequestHost(url: URL): string {
  return normalizeHost(url.host);
}

/** 规则 host 是请求 host 本身或其后缀（子域）即命中。 */
function hostMatches(requestHost: string, ruleHost: string): boolean {
  if (ruleHost.length === 0) {
    return false;
  }
  return requestHost === ruleHost || requestHost.endsWith(`.${ruleHost}`);
}

const patternCache = new Map<string, RegExp | null>();

/** 正则预编译缓存：坏 pattern 记 `null`（该规则仅按 host 命中，不抛异常）。 */
export function compilePathPattern(pattern: string): RegExp | null {
  if (patternCache.has(pattern)) {
    return patternCache.get(pattern) ?? null;
  }
  let compiled: RegExp | null = null;
  try {
    compiled = new RegExp(pattern);
  } catch {
    compiled = null;
  }
  patternCache.set(pattern, compiled);
  return compiled;
}

interface CompiledRule {
  rule: TemplateRule;
  host: string;
  pattern: RegExp | null;
  hostWeight: number;
  patternWeight: number;
}

const compiledCache = new WeakMap<readonly TemplateRule[], readonly CompiledRule[]>();

function compileRules(rules: readonly TemplateRule[]): readonly CompiledRule[] {
  const cached = compiledCache.get(rules);
  if (cached !== undefined) {
    return cached;
  }
  const compiled = rules.slice(0, MAX_TEMPLATE_RULES).map((rule) => {
    const host = normalizeHost(rule.host);
    const pattern = rule.pathPattern === undefined ? null : compilePathPattern(rule.pathPattern);
    return {
      rule,
      host,
      pattern,
      hostWeight: host.length,
      patternWeight: rule.pathPattern?.length ?? 0,
    };
  });
  compiled.sort((left, right) => {
    if (left.rule.priority !== right.rule.priority) {
      return right.rule.priority - left.rule.priority;
    }
    if (left.hostWeight !== right.hostWeight) {
      return right.hostWeight - left.hostWeight;
    }
    if (left.patternWeight !== right.patternWeight) {
      return right.patternWeight - left.patternWeight;
    }
    return left.rule.id < right.rule.id ? -1 : left.rule.id > right.rule.id ? 1 : 0;
  });
  const frozen = compiled as readonly CompiledRule[];
  compiledCache.set(rules, frozen);
  return frozen;
}

/**
 * 单遍解析候选集（已按优先级排好序），命中即返回。
 * 非法 URL 不抛异常，按无命中给 `default`（调用方在写盘前已过 `isHttpUrl`）。
 */
export function matchTemplate(input: string | URL, rules: readonly TemplateRule[]): TemplateMatch {
  let url: URL;
  try {
    url = input instanceof URL ? input : new URL(input);
  } catch {
    return { id: DEFAULT_TEMPLATE_ID, priority: 0, matchedBy: "default" };
  }
  const requestHost = normalizeRequestHost(url);
  for (const item of compileRules(rules)) {
    if (!hostMatches(requestHost, item.host)) {
      continue;
    }
    if (item.pattern !== null && !item.pattern.test(url.pathname)) {
      continue;
    }
    return {
      id: item.rule.id,
      priority: item.rule.priority,
      matchedBy: item.pattern === null ? "host" : "host+path",
    };
  }
  return { id: DEFAULT_TEMPLATE_ID, priority: 0, matchedBy: "default" };
}

/** 模板表里全部 id（含 `default`）——`buildClipFrontmatter` 校验 `site_template` 用。 */
export function templateIdsOf(rules: readonly TemplateRule[]): string[] {
  return [DEFAULT_TEMPLATE_ID, ...rules.map((rule) => rule.id)];
}
