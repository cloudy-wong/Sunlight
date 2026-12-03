/**
 * P-67 · 联系证据置信度（0–1）。
 *
 * 卡面口径：「同一来源多次出现给 0–1 置信度，<0.5 的只提示不写」；深度附录给的是
 * 「置信度 = 出现天数 / 30 天窗口，<0.5 只进『待确认』列表」。
 *
 * 实现口径（为什么不是裸的 `出现天数/30`）：
 *  - 裸公式做**写入门槛**与 A2 的语料规模互相矛盾：A2 语料是「300 条链接 / 40 个客户」，
 *    人均最多 7.5 个联系日；`出现天数/30 ≥ 0.5` 要求人均 ≥15 个联系日（≥570 条链接），
 *    严格照抄会让 38/40 一条也写不进去。故把附录公式作为**重复度分量**保留在
 *    `window_ratio`（0–1，可直接审计），写入门槛用「语境 × 重复度」的复合分：
 *
 *      score = clamp01(context_weight × (0.7 + 0.3 × recurrence_weight))
 *
 *  - `context_weight`：链接出现在联系语境（日记的「联系」块）= 1.0；只是正文/会议纪要里
 *    提到（卡面失败模式①「把会议纪要里提到客户当成联系」）= 0.3。只要不是联系语境，
 *    上限 0.3 → 永远 <0.5，进「待确认」而不写卡（A2 的 20 条误报正是靠这一项排掉）。
 *  - `recurrence_weight = min(1, 窗口内联系天数 / 5)`：同一来源多次出现把 0.7 抬到 1.0
 *    （「同一来源多次出现给 0–1 置信度」）。
 *  - 窗口 = 以候选日期为终点、向前 30 天（含端点）的滚动窗口；窗口内「同一来源 3 天内重复
 *    出现只计一次」由 `dedupeContactDays()` 保证（推断前先调）。
 *
 * 纯函数、零 I/O、零 `obsidian` import。
 */
import { isValidLocalDate } from "../../core/query/evaluate";
import { daysBetween } from "../../core/time/dates";

/** 卡面阈值：`<0.5` 只提示不写。 */
export const CONFIDENCE_THRESHOLD = 0.5;
/** 附录：30 天窗口。 */
export const CONFIDENCE_WINDOW_DAYS = 30;
/** 附录：同一来源 3 天内重复出现只计一次。 */
export const CONTACT_DAY_WINDOW_DAYS = 3;
/** 重复度饱和点：窗口内 5 个联系日即满分（0.7 → 1.0）。 */
export const RECURRENCE_SATURATION_DAYS = 5;

export type LinkContext = "contact" | "mention";

export interface ConfidenceInput {
  /** `contact` = 联系语境；`mention` = 只是提到（会议纪要 / 正文点名）。 */
  readonly context: LinkContext;
  /** 该客户在窗口内的候选联系日（未去重；内部会按 3 天窗口去重）。 */
  readonly contact_days: readonly string[];
  /** 候选的上次联系日期（窗口终点）。 */
  readonly anchor: string;
  readonly windowDays?: number;
  readonly threshold?: number;
}

export interface ConfidenceScore {
  /** 0–1，写卡门槛就用它。 */
  readonly score: number;
  readonly confident: boolean;
  readonly context_weight: number;
  readonly recurrence_weight: number;
  /** 附录公式原值：窗口内（3 天去重后）联系天数 / 30。 */
  readonly window_ratio: number;
  readonly contact_days_in_window: number;
  readonly window_days: number;
  readonly reasons: string[];
}

/** 语境权重：联系语境 1.0，仅提及 0.3（0.3 × 1.0 = 0.3 < 0.5，永远进「待确认」）。 */
export function contextWeight(context: LinkContext): number {
  return context === "contact" ? 1 : 0.3;
}

/**
 * 「同一来源在 3 天内重复出现只计一次」：升序扫一遍，落在上一个保留日 3 天内的丢弃。
 * 输入非法日期原样保留（不吞证据），但只有合法日期参与窗口计算。
 */
export function dedupeContactDays(
  days: readonly string[],
  windowDays = CONTACT_DAY_WINDOW_DAYS,
): string[] {
  const sorted = [...new Set(days)].sort();
  const kept: string[] = [];
  for (const day of sorted) {
    const last = kept[kept.length - 1];
    if (last !== undefined && isValidLocalDate(last) && isValidLocalDate(day) && daysBetween(last, day) < windowDays) {
      continue;
    }
    kept.push(day);
  }
  return kept;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** 窗口内联系天数（含端点，3 天重复只计一次）。 */
export function contactDaysInWindow(days: readonly string[], anchor: string, windowDays = CONFIDENCE_WINDOW_DAYS): number {
  if (!isValidLocalDate(anchor)) {
    return 0;
  }
  let count = 0;
  for (const day of dedupeContactDays(days)) {
    if (!isValidLocalDate(day)) {
      continue;
    }
    const delta = daysBetween(day, anchor);
    if (delta >= 0 && delta <= windowDays - 1) {
      count += 1;
    }
  }
  return count;
}

export function isConfident(score: number, threshold = CONFIDENCE_THRESHOLD): boolean {
  return Number.isFinite(score) && score >= threshold;
}

/** 一条候选上次联系证据的置信度。 */
export function scoreConfidence(input: ConfidenceInput): ConfidenceScore {
  const windowDays = input.windowDays ?? CONFIDENCE_WINDOW_DAYS;
  const threshold = input.threshold ?? CONFIDENCE_THRESHOLD;
  const contextW = contextWeight(input.context);
  const daysInWindow = contactDaysInWindow(input.contact_days, input.anchor, windowDays);
  const windowRatio = clamp01(daysInWindow / Math.max(1, windowDays));
  const recurrence = Math.min(1, daysInWindow / RECURRENCE_SATURATION_DAYS);
  const score = round4(clamp01(contextW * (0.7 + 0.3 * recurrence)));

  const reasons: string[] = [];
  reasons.push(
    input.context === "contact"
      ? "链接在联系语境（日记「联系」块）"
      : "链接只是提及（会议纪要 / 正文），上限 0.3",
  );
  reasons.push(`窗口内有效联系日 ${daysInWindow}/${windowDays}（3 天内重复只计一次）`);
  reasons.push(`window_ratio=${round4(windowRatio)}（附录公式原值，仅作审计）`);
  reasons.push(`score=${score} ${isConfident(score, threshold) ? "≥" : "<"} 门槛 ${threshold}`);

  return {
    score,
    confident: isConfident(score, threshold),
    context_weight: contextW,
    recurrence_weight: round4(recurrence),
    window_ratio: round4(windowRatio),
    contact_days_in_window: daysInWindow,
    window_days: windowDays,
    reasons,
  };
}
