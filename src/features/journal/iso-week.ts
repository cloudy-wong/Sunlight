/**
 * 周日记（用户 2026-12-07 拍板）· ISO-8601 周口径。
 *
 * 口径：周一起始；周所属「周-年」按该周周四所在年（ISO week-year）判定；
 * key 形如 `2026-W49`（两位周号，跨年周正确落在上一/下一周-年）。
 * 用 `Date.UTC` 做纯日期算术，避免本地时区/DST 影响（C-07 §1 的同类纪律）。
 */

export interface IsoWeek {
  /** ISO 周-年（可能与本机 `getFullYear()` 不同，如 2025-12-29 → 2026-W01）。 */
  readonly year: number;
  /** ISO 周号 1…53。 */
  readonly week: number;
  /** `YYYY-Www`。 */
  readonly key: string;
}

const DAY_MS = 86_400_000;

export function isoWeekOf(date: Date): IsoWeek {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
  d.setUTCDate(d.getUTCDate() + 4 - day); // 该周周四
  const year = d.getUTCFullYear();
  const yearStart = Date.UTC(year, 0, 1);
  const week = Math.floor((d.getTime() - yearStart) / DAY_MS / 7) + 1;
  return { year, week, key: `${year}-W${String(week).padStart(2, "0")}` };
}

const ISO_WEEK_KEY_RE = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/;

export function isValidIsoWeekKey(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_WEEK_KEY_RE.test(value)) {
    return false;
  }
  const [yearText, weekText] = value.split("-W");
  const year = Number(yearText);
  const week = Number(weekText);
  // 53 周只在「该年 1 月 1 日是周四」或「闰年且 1 月 1 日是周三」时存在。
  if (week !== 53) {
    return true;
  }
  const jan1 = new Date(Date.UTC(year, 0, 1)).getUTCDay();
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return jan1 === 4 || (leap && jan1 === 3);
}
