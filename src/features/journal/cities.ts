/**
 * B4 / C-03 `privacy.weatherCity` · 天气城市的**离线**解析表。
 *
 * 设计约束（用户 2026-12-07 授权）：
 *  - 只做本地查表，不调用任何地理编码/搜索服务，不新增出网主机；
 *  - 内置约 40 个中国城市（直辖市 / 省会 / 常见城市），坐标保留 2–4 位小数；
 *  - 支持 `lat,lon` 直填（空格、负号、小数、中文逗号），范围校验失败回 `null`；
 *  - 城市名支持「市」后缀别名（`北京` / `北京市`），未知城市回 `null`；
 *  - `""` / 纯空白 / 非字符串 → `null`（= 不取天气、不发请求）。
 *
 * 纯函数、零 I/O、零 `obsidian` / `fetch` import，可被日记创建与自动化模板共用。
 */

/** 天气请求所需的最小位置（只含经纬度，不含城市名）。 */
export interface WeatherLocation {
  readonly latitude: number;
  readonly longitude: number;
}

/** 内置城市条目；`name` 不带「市」后缀，解析时自动注册 `name` 与 `name市`。 */
export interface BuiltinWeatherCity {
  readonly name: string;
  /** 额外常见别名（如「羊城」→ 广州）；可省略。 */
  readonly aliases?: readonly string[];
  readonly latitude: number;
  readonly longitude: number;
}

/**
 * 内置城市表（45 个）。坐标取城市中心附近的常用值，保留 4 位小数；
 * 新增城市只改本表并补 `tests/unit/weather-city.spec.ts`，不新增网络请求。
 */
export const BUILTIN_WEATHER_CITIES: readonly BuiltinWeatherCity[] = [
  // 直辖市
  { name: "北京", latitude: 39.9042, longitude: 116.4074 },
  { name: "上海", latitude: 31.2304, longitude: 121.4737 },
  { name: "天津", latitude: 39.0842, longitude: 117.2009 },
  { name: "重庆", latitude: 29.563, longitude: 106.5516 },
  // 省会 / 自治区首府
  { name: "石家庄", latitude: 38.0428, longitude: 114.5149 },
  { name: "太原", latitude: 37.8706, longitude: 112.5489 },
  { name: "呼和浩特", latitude: 40.8426, longitude: 111.7492 },
  { name: "沈阳", latitude: 41.8057, longitude: 123.4315 },
  { name: "长春", latitude: 43.8171, longitude: 125.3235 },
  { name: "哈尔滨", latitude: 45.8038, longitude: 126.535 },
  { name: "南京", latitude: 32.0603, longitude: 118.7969 },
  { name: "杭州", latitude: 30.2741, longitude: 120.1551 },
  { name: "合肥", latitude: 31.8206, longitude: 117.2272 },
  { name: "福州", latitude: 26.0745, longitude: 119.2965 },
  { name: "南昌", latitude: 28.682, longitude: 115.8579 },
  { name: "济南", latitude: 36.6512, longitude: 117.1201 },
  { name: "郑州", latitude: 34.7466, longitude: 113.6254 },
  { name: "武汉", latitude: 30.5928, longitude: 114.3055 },
  { name: "长沙", latitude: 28.2282, longitude: 112.9388 },
  { name: "广州", latitude: 23.1291, longitude: 113.2644, aliases: ["羊城", "穗"] },
  { name: "南宁", latitude: 22.817, longitude: 108.3665 },
  { name: "海口", latitude: 20.044, longitude: 110.1999 },
  { name: "成都", latitude: 30.5728, longitude: 104.0668, aliases: ["蓉城"] },
  { name: "贵阳", latitude: 26.647, longitude: 106.6302 },
  { name: "昆明", latitude: 25.0389, longitude: 102.7183, aliases: ["春城"] },
  { name: "拉萨", latitude: 29.652, longitude: 91.1721 },
  { name: "西安", latitude: 34.3416, longitude: 108.9398 },
  { name: "兰州", latitude: 36.0611, longitude: 103.8343 },
  { name: "西宁", latitude: 36.6171, longitude: 101.7782 },
  { name: "银川", latitude: 38.4872, longitude: 106.2309 },
  { name: "乌鲁木齐", latitude: 43.8256, longitude: 87.6168 },
  // 常见城市
  { name: "深圳", latitude: 22.5431, longitude: 114.0579, aliases: ["鹏城"] },
  { name: "苏州", latitude: 31.2989, longitude: 120.5853 },
  { name: "无锡", latitude: 31.4912, longitude: 120.3119 },
  { name: "宁波", latitude: 29.8683, longitude: 121.544 },
  { name: "温州", latitude: 27.9938, longitude: 120.6994 },
  { name: "东莞", latitude: 23.0207, longitude: 113.7518 },
  { name: "佛山", latitude: 23.0218, longitude: 113.1219 },
  { name: "珠海", latitude: 22.271, longitude: 113.5767 },
  { name: "青岛", latitude: 36.0671, longitude: 120.3826 },
  { name: "大连", latitude: 38.914, longitude: 121.6147 },
  { name: "厦门", latitude: 24.4798, longitude: 118.0894 },
  { name: "三亚", latitude: 18.2528, longitude: 109.5119 },
  { name: "桂林", latitude: 25.2736, longitude: 110.29 },
  { name: "洛阳", latitude: 34.6197, longitude: 112.454 },
];

/** 名称（含 `市` 后缀与别名）→ 坐标；模块加载时建一次，查找 O(1)。 */
const CITY_INDEX: ReadonlyMap<string, WeatherLocation> = (() => {
  const index = new Map<string, WeatherLocation>();
  for (const city of BUILTIN_WEATHER_CITIES) {
    const location: WeatherLocation = { latitude: city.latitude, longitude: city.longitude };
    index.set(city.name, location);
    index.set(`${city.name}市`, location);
    for (const alias of city.aliases ?? []) {
      index.set(alias, location);
    }
  }
  return index;
})();

/** `lat,lon`（含空格/负号/小数/中文逗号）；整串匹配，避免把「31.23,121.47,5」误判。 */
const COORDINATE_RE = /^([+-]?\d+(?:\.\d+)?)\s*[,，]\s*([+-]?\d+(?:\.\d+)?)$/;

function inRange(latitude: number, longitude: number): boolean {
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

/**
 * 把 `privacy.weatherCity` 解析成经纬度；无法解析（空/未知/越界）返回 `null`。
 *
 * 调用方把 `null` 传给 `fetchWeather` 即「不取天气、0 请求」。
 */
export function resolveWeatherLocation(value: string | null | undefined): WeatherLocation | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return null;
  }

  const coordinate = COORDINATE_RE.exec(trimmed);
  if (coordinate !== null) {
    const latitude = Number.parseFloat(coordinate[1] as string);
    const longitude = Number.parseFloat(coordinate[2] as string);
    return inRange(latitude, longitude) ? { latitude, longitude } : null;
  }

  // 城市名：去掉所有空白，先按原样查（含「市」后缀），再尝试去掉「市」后缀。
  const key = trimmed.replace(/\s+/g, "");
  const direct = CITY_INDEX.get(key);
  if (direct !== undefined) {
    return { latitude: direct.latitude, longitude: direct.longitude };
  }
  if (key.endsWith("市") && key.length > 1) {
    const bare = CITY_INDEX.get(key.slice(0, -1));
    if (bare !== undefined) {
      return { latitude: bare.latitude, longitude: bare.longitude };
    }
  }
  return null;
}
