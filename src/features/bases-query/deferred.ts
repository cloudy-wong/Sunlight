/**
 * 延迟加载（P-14 动作 4 / C-02 §2.3、边界表第 5 行）。
 *
 * 硬规则：`containerEl` 查询前先 `await leaf.loadIfDeferred()`（VW03）。
 * 二次打开**复用平台缓存**：插件不重新编译、不重写 `.base`，只读文件算 sha256 证明字节未变。
 * `reopenBasesLeaf` 用接口注入 leaf / 读文件函数，便于在单测与 perf 里替换平台。
 */
import type { App, TFile, WorkspaceLeaf } from "obsidian";

export interface DeferredLeafLike {
  isDeferred: boolean;
  loadIfDeferred(): Promise<void>;
}

export interface ReopenResult {
  ok: boolean;
  reused: boolean;
  sha256Before: string;
  sha256After: string;
  ms: number;
  isDeferredBefore: boolean;
  isDeferredAfter: boolean;
}

/** 浏览器 / Node 22+ 都有 `crypto.subtle`；不用 node:crypto，避免把 node 内置带进插件包。 */
export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * 重开一次：先记 sha256 → `loadIfDeferred()` → 再读一次算 sha256。
 * `reused` = 两次 sha256 相同（平台复用原 `.base`，插件没有重新编译/写盘）。
 */
export async function reopenBasesLeaf(leaf: DeferredLeafLike, readText: () => Promise<string>): Promise<ReopenResult> {
  const before = await readText();
  const sha256Before = await sha256Hex(before);
  const isDeferredBefore = leaf.isDeferred;
  const started = performance.now();
  if (leaf.isDeferred) {
    await leaf.loadIfDeferred();
  }
  const ms = performance.now() - started;
  const after = await readText();
  const sha256After = await sha256Hex(after);
  return {
    ok: true,
    reused: sha256Before === sha256After,
    sha256Before,
    sha256After,
    ms,
    isDeferredBefore,
    isDeferredAfter: leaf.isDeferred,
  };
}

/** p95：升序后取 `ceil(0.95·n)-1`；n=0 → 0。 */
export function percentile95(samples: readonly number[]): number {
  if (samples.length === 0) {
    return 0;
  }
  const sorted = [...samples].sort((left, right) => left - right);
  const index = Math.max(0, Math.ceil(0.95 * sorted.length) - 1);
  return sorted[index] ?? 0;
}

export interface ReopenSamples {
  warmup: ReopenResult;
  samples: number[];
  p95: number;
  results: ReopenResult[];
}

/** A4 采样：第 1 次预热丢弃，随后连做 `times` 次；返回 p95（= 5 次里的最大值）。 */
export async function sampleReopen(leaf: DeferredLeafLike, readText: () => Promise<string>, times = 5): Promise<ReopenSamples> {
  const warmup = await reopenBasesLeaf(leaf, readText);
  const results: ReopenResult[] = [];
  for (let index = 0; index < times; index += 1) {
    results.push(await reopenBasesLeaf(leaf, readText));
  }
  const samples = results.map((item) => item.ms);
  return { warmup, samples, p95: percentile95(samples), results };
}

/** 平台包装：leaf 用 WorkspaceLeaf，读文件用 Vault.read。 */
export function reopenBaseFile(app: App, leaf: WorkspaceLeaf, file: TFile): Promise<ReopenResult> {
  return reopenBasesLeaf(leaf, () => app.vault.read(file));
}
